use super::*;
use std::{collections::HashSet, process::Stdio, sync::atomic::AtomicBool, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

#[derive(Clone)]
pub struct SubscriptionAuth {
    pub id: String,
    pub label: String,
    pub access_token: String,
    pub account_id: String,
}

pub fn profile_dir(id: &str) -> Option<PathBuf> {
    if id == "codex" {
        env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("HOME")
                    .or_else(|| env::var_os("USERPROFILE"))
                    .map(|h| PathBuf::from(h).join(".codex"))
            })
    } else {
        Some(home().join("profiles").join(id))
    }
}

fn read_subscription_auth(c: &Connection) -> Option<SubscriptionAuth> {
    let dir = profile_dir(&c.id)?;
    let bytes = fs::read(dir.join("auth.json")).ok()?;
    let auth: Value = serde_json::from_slice(&bytes).ok()?;
    if let Some(mode) = auth.get("auth_mode").and_then(Value::as_str) {
        if mode != "chatgpt" {
            return None;
        }
    }
    let access_token = auth
        .pointer("/tokens/access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let account_id = auth
        .pointer("/tokens/account_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(SubscriptionAuth {
        id: c.id.clone(),
        label: c.label.clone(),
        access_token,
        account_id,
    })
}

pub fn subscription_accounts(cfg: &Config) -> Vec<SubscriptionAuth> {
    let mut conns: Vec<&Connection> = cfg
        .connections
        .iter()
        .filter(|c| c.provider == "codex")
        .collect();
    conns.sort_by_key(|c| !c.active);
    conns
        .into_iter()
        .filter_map(read_subscription_auth)
        .collect()
}

pub fn filter_hidden_models(catalog: &mut Value) {
    if let Some(models) = catalog.get_mut("models").and_then(Value::as_array_mut) {
        models.retain(|entry| {
            entry["slug"].as_str().is_some_and(|s| !s.is_empty())
                && entry["visibility"].as_str() != Some("hide")
        });
    }
}

pub fn local_catalog(cfg: &Config) -> Option<Value> {
    let mut base: Option<Value> = None;
    let mut seen = HashSet::new();
    for auth in subscription_accounts(cfg) {
        let Some(dir) = profile_dir(&auth.id) else {
            continue;
        };
        let Ok(bytes) = fs::read(dir.join("models_cache.json")) else {
            continue;
        };
        let Ok(mut cache) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if !cache.is_object() {
            continue;
        }
        filter_hidden_models(&mut cache);
        let Some(models) = cache.get("models").and_then(Value::as_array).cloned() else {
            continue;
        };
        if models.is_empty() {
            continue;
        }
        if let Some(existing) = base.as_mut() {
            if let Some(list) = existing.get_mut("models").and_then(Value::as_array_mut) {
                for entry in models {
                    if let Some(slug) = entry["slug"].as_str() {
                        if seen.insert(routing::normalized(slug)) {
                            list.push(entry);
                        }
                    }
                }
            }
        } else {
            for entry in &models {
                if let Some(slug) = entry["slug"].as_str() {
                    seen.insert(routing::normalized(slug));
                }
            }
            base = Some(cache);
        }
    }
    base
}

pub fn matches_model(cfg: &Config, requested: &str) -> Option<String> {
    let catalog = local_catalog(cfg)?;
    let target = routing::normalized(requested);
    catalog
        .get("models")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|entry| entry["slug"].as_str())
        .find(|slug| routing::normalized(slug) == target)
        .map(str::to_owned)
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_hidden_models_removes_hidden_and_empty_slugs() {
        let mut catalog = json!({
            "models": [
                {"slug": "gpt-6.3-astra", "visibility": "list"},
                {"slug": "gpt-reserve", "visibility": "hide"},
                {"slug": "gpt-6.2-sol"},
                {"slug": "", "visibility": "list"},
            ]
        });
        filter_hidden_models(&mut catalog);
        let slugs: Vec<&str> = catalog["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["slug"].as_str().unwrap())
            .collect();
        assert_eq!(slugs, vec!["gpt-6.3-astra", "gpt-6.2-sol"]);
    }

    #[test]
    fn read_subscription_auth_checks_mode_and_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let auth_path = dir.path().join("auth.json");
        let conn = Connection {
            id: "codex".into(),
            provider: "codex".into(),
            label: "Default".into(),
            url: String::new(),
            favicon: String::new(),
            active: true,
            favorite: false,
            readings: vec![],
            billing: Default::default(),
            acp_args: vec![],
            acp_env: Default::default(),
        };

        fs::write(
            &auth_path,
            json!({
                "auth_mode": "chatgpt",
                "tokens": {"access_token": "tok_123", "account_id": "acc_456"}
            })
            .to_string(),
        )
        .unwrap();
        let prev = env::var_os("CODEX_HOME");
        env::set_var("CODEX_HOME", dir.path());
        let parsed = read_subscription_auth(&conn).expect("expected chatgpt auth");
        assert_eq!(parsed.access_token, "tok_123");
        assert_eq!(parsed.account_id, "acc_456");

        fs::write(
            &auth_path,
            json!({
                "auth_mode": "api_key",
                "OPENAI_API_KEY": "sk-test"
            })
            .to_string(),
        )
        .unwrap();
        assert!(read_subscription_auth(&conn).is_none());
        if let Some(val) = prev {
            env::set_var("CODEX_HOME", val);
        } else {
            env::remove_var("CODEX_HOME");
        }
    }
}
