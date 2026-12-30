use super::*;
use std::io::{Read, Write};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

pub fn profile_env(
    cmd: &mut std::process::Command,
    provider: &str,
    id: &str,
) -> std::io::Result<()> {
    if id == provider {
        return Ok(());
    }
    let dir = home().join("profiles").join(id);
    fs::create_dir_all(&dir)?;
    match provider {
        "codex" => {
            cmd.env("CODEX_HOME", dir);
        }
        "claude" => {
            cmd.env("CLAUDE_CONFIG_DIR", dir);
        }
        "agy" => {
            cmd.env("HOME", &dir)
                .env("XDG_CONFIG_HOME", dir.join(".config"))
                .env("XDG_DATA_HOME", dir.join(".local/share"))
                .env("XDG_CACHE_HOME", dir.join(".cache"))
                .env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1");
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn score(account: &Connection, time: u64) -> Option<f64> {
    let last = account.readings.last()?;
    if time >= last.short_reset.min(last.week_reset) || last.short <= 0. || last.week <= 0. {
        return None;
    }
    let mut short_used = 0.;
    let mut weekly_used = 0.;
    for pair in account.readings.windows(2).rev() {
        let (a, b) = (&pair[0], &pair[1]);
        if a.week_reset <= b.time || b.week > a.week {
            break;
        }
        if a.short_reset <= b.time || b.short > a.short {
            continue;
        }
        short_used += a.short - b.short;
        weekly_used += a.week - b.week;
    }
    Some(if weekly_used > 0. && short_used > 0. {
        last.short.min(last.week * short_used / weekly_used)
    } else {
        last.short
    })
}

pub fn choose(
    cfg: &Config,
    provider: &str,
    automatic: bool,
    label: Option<&String>,
) -> Option<Connection> {
    let accounts = || cfg.connections.iter().filter(|a| a.provider == provider);
    if let Some(label) = label {
        return accounts().find(|a| a.label == *label).cloned();
    }
    let preferred = accounts().find(|a| a.active);
    if !automatic {
        return preferred.cloned();
    }
    let current = now();
    accounts()
        .filter_map(|a| score(a, current).map(|score| (a, score)))
        .max_by(|(a, x), (b, y)| x.total_cmp(y).then(a.active.cmp(&b.active)))
        .map(|(a, _)| a)
        .or_else(|| {
            accounts()
                .filter(|a| {
                    a.readings.last().is_none_or(|r| {
                        (r.short > 0. || r.short_reset <= current)
                            && (r.week > 0. || r.week_reset <= current)
                    })
                })
                .max_by_key(|a| a.active)
        })
        .cloned()
}

pub fn configure_claude(cmd: &mut std::process::Command, id: &str) {
    let Ok(exe) = env::current_exe() else { return };
    let command = format!(
        "'{}' claude-status",
        exe.to_string_lossy().replace('\'', "'\\''")
    );
    cmd.env("VIBEROUTER_PROFILE", id)
        .arg("--settings")
        .arg(json!({"statusLine":{"type":"command","command":command}}).to_string());
}

pub fn claude_status() {
    let Some(id) = env::var("VIBEROUTER_PROFILE").ok() else {
        return;
    };
    let Ok(data) = serde_json::from_reader::<_, Value>(std::io::stdin().take(1024 * 1024)) else {
        return;
    };
    let read = |name: &str| {
        let v = &data["rate_limits"][name];
        let left = 100. - v["used_percentage"].as_f64()?;
        let reset = v["resets_at"].as_u64()?.checked_mul(1000)?;
        ((0.0..=100.0).contains(&left) && reset > now()).then_some((left, reset))
    };
    let (Some((short, short_reset)), Some((week, week_reset))) =
        (read("five_hour"), read("seven_day"))
    else {
        return;
    };
    println!("5h {short:.0}% · Weekly {week:.0}%");
    let Ok(port) = env::var("VIBEROUTER_PORT")
        .unwrap_or("8317".into())
        .parse::<u16>()
    else {
        return;
    };
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(300),
    ) else {
        return;
    };
    let body=json!({"tokens":cache::Tokens::from_claude(&data),"id":id,"short":short,"week":week,"short_reset":short_reset,"week_reset":week_reset}).to_string();
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let _=write!(stream,"POST /api/claude-status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-VibeRouter: dashboard\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
    let _ = stream.read(&mut [0; 128]);
}

#[derive(Deserialize)]
pub struct Limits {
    tokens: Option<cache::Tokens>,
    id: String,
    short: f64,
    week: f64,
    short_reset: u64,
    week_reset: u64,
}
pub async fn receive(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(v): CleanJson<Limits>,
) -> Result<Code, Failure> {
    management(&h)?;
    if !(0.0..=100.).contains(&v.short) {
        return Err(fail(
            Code::BAD_REQUEST,
            "5-hour remaining quota must be between 0% and 100%.",
        ));
    }
    if !(0.0..=100.).contains(&v.week) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Weekly remaining quota must be between 0% and 100%.",
        ));
    }
    let time = now();
    if v.short_reset.min(v.week_reset) <= time {
        return Err(fail(
            Code::BAD_REQUEST,
            "Quota reset timestamps must be in the future.",
        ));
    }
    record_claude(
        &s,
        &v.id,
        Reading {
            tokens: v.tokens,
            time,
            short: v.short,
            week: v.week,
            short_reset: v.short_reset,
            week_reset: v.week_reset,
        },
    )
    .await?;
    Ok(Code::NO_CONTENT)
}

pub fn claude_limits(headers: &HeaderMap, time: u64) -> Option<Reading> {
    fn window(headers: &HeaderMap, name: &str, time: u64) -> Option<(f64, u64)> {
        let used: f64 = headers
            .get(format!("anthropic-ratelimit-unified-{name}-utilization"))
            .or_else(|| {
                headers.get(format!(
                    "anthropic-ratelimit-unified-grace-{name}-utilization"
                ))
            })?
            .to_str()
            .ok()?
            .parse()
            .ok()?;
        let reset = headers
            .get(format!("anthropic-ratelimit-unified-{name}-reset"))?
            .to_str()
            .ok()?
            .parse::<u64>()
            .ok()?
            .checked_mul(1000)?;
        (used.is_finite() && used >= 0. && reset > time)
            .then(|| ((1. - used.min(1.)) * 100., reset))
    }
    let (short, short_reset) = window(headers, "5h", time)?;
    let (week, week_reset) = window(headers, "7d", time)?;
    Some(Reading {
        tokens: None,
        time,
        short,
        week,
        short_reset,
        week_reset,
    })
}

pub async fn record_claude(s: &App, id: &str, reading: Reading) -> Result<(), Failure> {
    let _guard = s.edit.lock().await;
    {
        let cfg = s.config.lock().unwrap();
        let c = cfg
            .connections
            .iter()
            .find(|c| c.id == id && c.provider == "claude")
            .ok_or_else(|| {
                fail(
                    Code::BAD_REQUEST,
                    "Claude profile not found. Refresh the dashboard and try again.",
                )
            })?;
        if c.readings.last().is_some_and(|r| {
            r.time > reading.time
                || (r.short == reading.short
                    && r.week == reading.week
                    && r.short_reset == reading.short_reset
                    && r.week_reset == reading.week_reset
                    && reading.time - r.time < 60000)
        }) {
            return Ok(());
        }
    }
    history::record(s, id, reading).await?;
    s.set_codex(id.into(), "Monitoring");
    s.auto_start_wake.notify_one();
    Ok(())
}

pub const AGY_HISTORY_WINDOW_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const AGY_HEARTBEAT_MS: u64 = 5 * 60 * 1000;

#[derive(Deserialize, Serialize, Clone, PartialEq)]
pub struct Group {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub buckets: Vec<Bucket>,
}
#[derive(Deserialize, Serialize, Clone, PartialEq)]
pub struct Bucket {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub window: String,
    pub remaining_fraction: Option<f64>,
    pub reset_time: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub history: VecDeque<(u64, f64)>,
}

fn agy_history_path() -> PathBuf {
    home().join("agy-groups.json")
}

pub fn load_agy_groups(cfg: &Config) -> HashMap<String, Vec<Group>> {
    let Ok(bytes) = fs::read(agy_history_path()) else {
        return HashMap::new();
    };
    let Ok(mut saved) = serde_json::from_slice::<HashMap<String, Vec<Group>>>(&bytes) else {
        return HashMap::new();
    };
    let time = now();
    saved.retain(|id, groups| {
        if !cfg
            .connections
            .iter()
            .any(|c| c.id == *id && matches!(c.provider.as_str(), "agy" | "acp"))
        {
            return false;
        }
        for group in groups {
            for bucket in &mut group.buckets {
                while bucket
                    .history
                    .front()
                    .is_some_and(|(t, _)| *t + AGY_HISTORY_WINDOW_MS < time)
                {
                    bucket.history.pop_front();
                }
            }
        }
        true
    });
    saved
}

pub fn save_agy_groups(groups: &HashMap<String, Vec<Group>>) {
    let Ok(bytes) = serde_json::to_vec(groups) else {
        return;
    };
    let dir = home();
    if let Ok(mut temp) = tempfile::NamedTempFile::new_in(&dir) {
        if temp.write_all(&bytes).is_ok() {
            let _ = temp.persist(agy_history_path());
        }
    }
}
pub async fn antigravity(s: App) {
    loop {
        let cfg = s.config.lock().unwrap().clone();
        let mut set = tokio::task::JoinSet::new();
        for account in cfg.connections.iter().filter(|c| c.provider == "agy") {
            let id = account.id.clone();
            if s.codex.lock().unwrap().get(&id) == Some(&"Signing in") {
                continue;
            }
            let cfg = cfg.clone();
            set.spawn(async move {
                let mut cmd = Command::new("agy");
                if profile_env(cmd.as_std_mut(), "agy", &id).is_err() {
                    return None;
                }
                proxy::configure(cmd.as_std_mut(), &cfg, &id);
                let result = tokio::time::timeout(
                    Duration::from_secs(20),
                    cmd.args(["usage", "--json"])
                        .env_remove("VIBEROUTER_TOKEN")
                        .kill_on_drop(true)
                        .stdin(Stdio::null())
                        .stderr(Stdio::null())
                        .output(),
                )
                .await;
                let groups = result
                    .ok()
                    .and_then(Result::ok)
                    .filter(|r| r.status.success())
                    .and_then(|r| serde_json::from_slice::<Value>(&r.stdout).ok())
                    .and_then(|v| {
                        serde_json::from_value::<Vec<Group>>(v["command"]["data"]["groups"].clone())
                            .ok()
                    })
                    .unwrap_or_default();
                Some((id, groups))
            });
        }
        while let Some(joined) = set.join_next().await {
            let Ok(Some((id, mut groups))) = joined else {
                continue;
            };
            let _guard = s.edit.lock().await;
            if s.codex.lock().unwrap().get(&id) == Some(&"Signing in")
                || !s
                    .config
                    .lock()
                    .unwrap()
                    .connections
                    .iter()
                    .any(|c| c.id == id)
            {
                continue;
            }
            s.set_codex(
                id.clone(),
                if groups.is_empty() {
                    "Usage unavailable"
                } else {
                    "Monitoring"
                },
            );
            if groups.is_empty() {
                continue;
            }
            let snapshot = {
                let mut saved = s.groups.lock().unwrap();
                let old = saved.entry(id.clone()).or_default();
                let time = now();
                for group in &mut groups {
                    let prev = old.iter().find(|g| g.name == group.name);
                    for bucket in &mut group.buckets {
                        if bucket.disabled {
                            continue;
                        }
                        if let Some(value) = bucket.remaining_fraction {
                            if let Some(prior) = prev
                                .and_then(|g| g.buckets.iter().find(|b| b.window == bucket.window))
                            {
                                bucket.history.clone_from(&prior.history);
                            }
                            let should_append =
                                bucket.history.back().is_none_or(|(last_t, last_v)| {
                                    *last_v != value
                                        || time.saturating_sub(*last_t) >= AGY_HEARTBEAT_MS
                                });
                            if should_append {
                                bucket.history.push_back((time, value));
                            }
                            while bucket
                                .history
                                .front()
                                .is_some_and(|(t, _)| *t + AGY_HISTORY_WINDOW_MS < time)
                            {
                                bucket.history.pop_front();
                            }
                        }
                    }
                }
                if *old != groups {
                    *old = groups;
                    Some(saved.clone())
                } else {
                    None
                }
            };
            if let Some(snapshot) = snapshot {
                let _ = tokio::task::spawn_blocking(move || save_agy_groups(&snapshot)).await;
                s.auto_start_wake.notify_one();
                s.touch();
            }
        }
        tokio::select! {_=tokio::time::sleep(Duration::from_secs(300))=>{},_=s.agy_wake.notified()=>{}}
    }
}

// A directory-specific last launch covers --continue. Explicit session IDs
// are resolved against the vendor's own history filenames.
fn last_launch(provider: &str) -> Option<PathBuf> {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    env::current_dir().ok()?.hash(&mut hash);
    Some(
        home()
            .join("launches")
            .join(format!("{provider}-{:x}", hash.finish())),
    )
}
pub fn remember_profile(c: &Connection) {
    let Some(file) = last_launch(&c.provider) else {
        return;
    };
    let Some(parent) = file.parent() else { return };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    if let Ok(mut temp) = tempfile::NamedTempFile::new_in(parent) {
        if temp.write_all(c.id.as_bytes()).is_ok() {
            let _ = temp.persist(file);
        }
    }
}
fn owns_session(dir: &std::path::Path, suffix: &str, depth: usize) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() && entry.file_name().to_string_lossy().ends_with(suffix) {
            return true;
        }
        if kind.is_dir() && depth > 0 && owns_session(&entry.path(), suffix, depth - 1) {
            return true;
        }
    }
    false
}
pub fn resume_profile(cfg: &Config, provider: &str, args: &[String]) -> Option<String> {
    let accounts = || cfg.connections.iter().filter(|c| c.provider == provider);
    if provider != "agy" {
        if let Some(session) = args
            .iter()
            .find(|arg| arg.len() == 36 && arg.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
        {
            let (var, default, subdir, depth) = if provider == "codex" {
                ("CODEX_HOME", ".codex", "sessions", 3)
            } else {
                ("CLAUDE_CONFIG_DIR", ".claude", "projects", 1)
            };
            let suffix = format!("{session}.jsonl");
            for account in accounts() {
                let root = if account.id == provider {
                    env::var_os(var)
                        .map(PathBuf::from)
                        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(default)))?
                } else {
                    home().join("profiles").join(&account.id)
                };
                if owns_session(&root.join(subdir), &suffix, depth) {
                    return Some(account.label.clone());
                }
            }
            return None;
        }
    }
    let id = fs::read_to_string(last_launch(provider)?).ok()?;
    accounts().find(|c| c.id == id).map(|c| c.label.clone())
}
