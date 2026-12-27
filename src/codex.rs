use super::*;
use std::{process::Stdio, sync::atomic::AtomicBool, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

fn command(id: &str) -> std::io::Result<Command> {
    let mut cmd = Command::new("codex");
    cmd.kill_on_drop(true)
        .env_remove("VIBEROUTER_TOKEN")
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    accounts::profile_env(cmd.as_std_mut(), "codex", id)?;
    Ok(cmd)
}
pub async fn signed_out(s: &App, c: &Connection) -> bool {
    timeout(Duration::from_secs(5), async {
        if c.provider == "codex" {
            return matches!(probe(s, &c.id).await, Ok(("Signed out", None, _)));
        }
        let mut cmd = Command::new(&c.provider);
        if accounts::profile_env(cmd.as_std_mut(), &c.provider, &c.id).is_err() {
            return false;
        }
        let args = if c.provider == "agy" {
            ["login", "--status"]
        } else {
            ["auth", "status"]
        };
        let Ok(out) = cmd
            .args(args)
            .kill_on_drop(true)
            .env_remove("VIBEROUTER_TOKEN")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .await
        else {
            return false;
        };
        if c.provider == "agy" {
            return out.status.code() == Some(1);
        }
        serde_json::from_slice::<Value>(&out.stdout).is_ok_and(|v| v["loggedIn"] == false)
    })
    .await
    .unwrap_or(false)
}

pub async fn login(s: App, id: String, provider: String) {
    let result = timeout(Duration::from_secs(300), async {
        let mut cmd = if provider == "codex" {
            command(&id)?
        } else {
            let mut cmd = Command::new(&provider);
            cmd.kill_on_drop(true)
                .env_remove("VIBEROUTER_TOKEN")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            accounts::profile_env(cmd.as_std_mut(), &provider, &id)?;
            if provider == "claude" {
                cmd.arg("auth");
            }
            cmd
        };
        proxy::configure(cmd.as_std_mut(), &s.config.lock().unwrap(), &id);
        cmd.arg("login").status().await
    })
    .await;
    let message = if matches!(result,Ok(Ok(code)) if code.success()) {
        if provider == "claude" {
            "Signed in"
        } else {
            "Checking limits"
        }
    } else {
        "Sign-in failed"
    };
    s.set_codex(id, message);
    if provider == "agy" {
        s.agy_wake.notify_one()
    } else if provider == "codex" {
        s.wake.notify_one()
    }
}
fn codex_limits(v: &Value) -> Option<&Value> {
    let limits = v
        .pointer("/rateLimitsByLimitId/codex")
        .filter(|x| x.is_object())
        .or_else(|| v.get("rateLimits"))?;
    if limits["limitId"].as_str().is_some_and(|id| id != "codex") {
        return None;
    }
    Some(limits)
}
fn normalize_reset_ms(v: &Value) -> Option<u64> {
    let reset = v.as_u64()?;
    Some(if reset < 100_000_000_000 {
        reset * 1000
    } else {
        reset
    })
}
fn is_5h_unstarted(v: &Value, current: u64) -> bool {
    let Some(limits) = codex_limits(v) else {
        return false;
    };
    let find_window = |minutes: u64| {
        [&limits["primary"], &limits["secondary"]]
            .into_iter()
            .find(|x| x["windowDurationMins"].as_u64() == Some(minutes))
    };
    if let Some(week) = find_window(10080) {
        let week_used = week["usedPercent"].as_f64().unwrap_or(0.0);
        let week_reset = normalize_reset_ms(&week["resetsAt"]);
        if week_used >= 100.0 && week_reset.is_some_and(|r| r > current) {
            return false;
        }
    }
    let Some(short) = find_window(300) else {
        return false;
    };
    let short_used = short["usedPercent"].as_f64().unwrap_or(0.0);
    let short_reset = normalize_reset_ms(&short["resetsAt"]);
    short_used <= 0.0 && short_reset.is_none_or(|r| r <= current)
}
fn reading(v: &Value) -> Option<Reading> {
    let limits = codex_limits(v)?;
    let window = |minutes: u64| {
        let w = [&limits["primary"], &limits["secondary"]]
            .into_iter()
            .find(|x| x["windowDurationMins"].as_u64() == Some(minutes))?;
        let used = w["usedPercent"].as_f64()?;
        let reset = normalize_reset_ms(&w["resetsAt"])?;
        if reset <= now() || used < 0. {
            return None;
        }
        Some(((100. - used).max(0.), reset))
    };
    let (short, short_reset) = window(300)?;
    let (week, week_reset) = window(10080)?;
    Some(Reading {
        tokens: None,
        time: now(),
        short,
        week,
        short_reset,
        week_reset,
    })
}
type Probe = (&'static str, Option<Reading>, bool);
/// Older Codex versions exit when asked to disable a feature they don't know.
static PLUGIN_FLAG: AtomicBool = AtomicBool::new(true);

async fn probe(s: &App, id: &str) -> std::io::Result<Probe> {
    const UNAVAILABLE: Probe = ("Codex unavailable", None, false);
    // Reading limits needs no plugins, and loading them dominates startup.
    if PLUGIN_FLAG.load(Ordering::Relaxed) {
        if let Some(result) = query(s, id, &["app-server", "--disable", "plugins"]).await? {
            return Ok(result);
        }
        let result = query(s, id, &["app-server"]).await?;
        if result.is_some() {
            PLUGIN_FLAG.store(false, Ordering::Relaxed);
        }
        return Ok(result.unwrap_or(UNAVAILABLE));
    }
    Ok(query(s, id, &["app-server"]).await?.unwrap_or(UNAVAILABLE))
}
/// Returns None if the app server exits before answering.
async fn query(s: &App, id: &str, args: &[&str]) -> std::io::Result<Option<Probe>> {
    let mut cmd = command(id)?;
    proxy::configure(cmd.as_std_mut(), &s.config.lock().unwrap(), id);
    let mut child = cmd
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    for (i, msg) in [
        json!({"method":"initialize","params":{"clientInfo":{"name":"viberouter","version":"0.1.0"}},"id":1}),
        json!({"method":"account/read","params":{"refreshToken":false},"id":2}),
        json!({"method":"account/rateLimits/read","id":3}),
    ]
    .iter()
    .enumerate()
    {
        // A failed write means the process exited.
        if input.write_all(format!("{msg}\n").as_bytes()).await.is_err() {
            return Ok(None);
        }
        loop {
            let Some(line) = lines.next_line().await? else {
                return Ok(None);
            };
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if v["id"] != i + 1 || v.get("method").is_some() {
                continue;
            }
            if v.get("error").is_some() {
                return Ok(Some(("Limits unavailable", None, false)));
            }
            let result = &v["result"];
            match i {
                0 => input.write_all(b"{\"method\":\"initialized\"}\n").await?,
                1 => match result["account"]["type"].as_str() {
                    None if result.get("account") == Some(&Value::Null) => {
                        return Ok(Some(("Signed out", None, false)))
                    }
                    None => return Ok(Some(("Codex unavailable", None, false))),
                    Some("apiKey") => return Ok(Some(("API key · no plan limits", None, false))),
                    _ => {}
                },
                _ => {
                    return Ok(Some(match reading(result) {
                        Some(r) => ("Monitoring", Some(r), false),
                        None => (
                            "5h and weekly limits unavailable",
                            None,
                            is_5h_unstarted(result, now()),
                        ),
                    }))
                }
            }
            break;
        }
    }
    Ok(None)
}
pub async fn monitor(s: App) {
    loop {
        let accounts: Vec<String> = s
            .config
            .lock()
            .unwrap()
            .connections
            .iter()
            .filter(|c| c.provider == "codex")
            .map(|c| c.id.clone())
            .collect();
        let mut set = tokio::task::JoinSet::new();
        for id in accounts {
            if s.codex.lock().unwrap().get(&id) == Some(&"Signing in") {
                continue;
            }
            let s = s.clone();
            set.spawn(async move {
                let (status, mut r, unstarted) = timeout(Duration::from_secs(15), probe(&s, &id))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or(("Codex unavailable", None, false));
                if let Some(reading) = r.as_mut() {
                    let since = s
                        .config
                        .lock()
                        .unwrap()
                        .connections
                        .iter()
                        .find(|c| c.id == id)
                        .and_then(|c| c.readings.last())
                        .map_or(0, |r| r.time)
                        .max(now().saturating_sub(120000));
                    let profile = id.clone();
                    reading.tokens =
                        tokio::task::spawn_blocking(move || cache::recent(&profile, since))
                            .await
                            .ok()
                            .flatten();
                }
                (id, status, r, unstarted)
            });
        }
        while let Some(joined) = set.join_next().await {
            let Ok((id, mut status, r, unstarted)) = joined else {
                continue;
            };
            let _guard = s.edit.lock().await;
            if s.codex.lock().unwrap().get(&id) == Some(&"Signing in") {
                continue;
            }
            if !s
                .config
                .lock()
                .unwrap()
                .connections
                .iter()
                .any(|c| c.id == id)
            {
                continue;
            }
            let mut should_wake = false;
            if let Some(r) = r {
                if history::record(&s, &id, r).await.is_err() {
                    status = "Could not save limits"
                } else {
                    should_wake = true;
                }
            }
            let unstarted_changed = {
                let mut set = s.codex_unstarted.lock().unwrap();
                if unstarted {
                    set.insert(id.clone())
                } else {
                    set.remove(&id);
                    false
                }
            };
            if unstarted_changed {
                should_wake = true;
            }
            s.set_codex(id, status);
            if should_wake {
                s.auto_start_wake.notify_one();
            }
        }
        tokio::select! {_=tokio::time::sleep(Duration::from_secs(60))=>{},_=s.wake.notified()=>{}}
    }
}
