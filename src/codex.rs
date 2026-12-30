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
    /// Normalized model slugs from this profile's `models_cache.json` (`visibility != "hide"`).
    /// Empty means the profile's model cache has not been populated yet.
    pub models: HashSet<String>,
    pub refresh_token: Option<String>,
    /// JWT `exp` claim in Unix seconds, parsed from `access_token` (or `id_token` fallback).
    pub expires_at: Option<u64>,
    pub email: Option<String>,
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let bytes = input.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for &b in bytes {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Some(out)
}

fn jwt_payload(token: &str) -> Option<Value> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let payload = parts.next()?;
    let decoded = decode_base64url(payload)?;
    serde_json::from_slice(&decoded).ok()
}

fn jwt_email(token: &str) -> Option<String> {
    jwt_payload(token)?
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn jwt_exp(token: &str) -> Option<u64> {
    jwt_payload(token)?.get("exp").and_then(Value::as_u64)
}

fn email_from_auth_json(auth: &Value) -> Option<String> {
    auth.pointer("/tokens/id_token")
        .and_then(Value::as_str)
        .and_then(jwt_email)
        .or_else(|| {
            auth.get("email")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
}

pub fn extract_email(profile_id: &str) -> Option<String> {
    let dir = profile_dir(profile_id)?;
    let bytes = fs::read(dir.join("auth.json")).ok()?;
    let auth: Value = serde_json::from_slice(&bytes).ok()?;
    email_from_auth_json(&auth)
}

fn read_profile_models(dir: &std::path::Path) -> HashSet<String> {
    let Ok(bytes) = fs::read(dir.join("models_cache.json")) else {
        return HashSet::new();
    };
    let Ok(mut cache) = serde_json::from_slice::<Value>(&bytes) else {
        return HashSet::new();
    };
    if !cache.is_object() {
        return HashSet::new();
    }
    filter_hidden_models(&mut cache);
    cache
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["slug"].as_str())
        .map(routing::normalized)
        .collect()
}

pub fn matches_account_model(auth: &SubscriptionAuth, requested: &str) -> bool {
    if auth.models.is_empty() {
        return true;
    }
    auth.models.contains(&routing::normalized(requested))
}

fn profile_write_lock(id: &str) -> Arc<Mutex<()>> {
    use std::sync::OnceLock;
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS.get_or_init(Default::default).lock().unwrap();
    map.entry(id.to_owned())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn write_subscription_tokens_in(
    dir: &std::path::Path,
    access_token: &str,
    refresh_token: Option<&str>,
) -> Result<(), String> {
    use std::io::Write;
    fs::create_dir_all(dir).map_err(|e| format!("Could not create profile directory: {e}"))?;
    let auth_path = dir.join("auth.json");
    let mut auth: Value = match fs::read(&auth_path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("Could not parse auth.json: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("Could not read auth.json: {e}")),
    };
    let root = auth
        .as_object_mut()
        .ok_or_else(|| "auth.json must be a JSON object.".to_owned())?;
    let tokens = root
        .entry("tokens")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| "auth.json tokens field must be an object.".to_owned())?;
    tokens.insert("access_token".into(), json!(access_token));
    if let Some(rt) = refresh_token {
        tokens.insert("refresh_token".into(), json!(rt));
    }
    let payload = serde_json::to_vec_pretty(&auth)
        .map_err(|e| format!("Could not serialize auth.json: {e}"))?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| format!("Could not create temporary auth.json: {e}"))?;
    temp.write_all(&payload)
        .and_then(|()| temp.write_all(b"\n"))
        .map_err(|e| format!("Could not write auth.json: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Could not set auth.json permissions: {e}"))?;
    }
    temp.persist(&auth_path)
        .map_err(|e| format!("Could not save auth.json: {}", e.error))?;
    Ok(())
}

pub fn write_subscription_tokens(
    id: &str,
    access_token: &str,
    refresh_token: Option<&str>,
) -> Result<(), String> {
    let dir = profile_dir(id).ok_or_else(|| "Could not locate profile directory.".to_owned())?;
    let lock = profile_write_lock(id);
    let _guard = lock.lock().unwrap();
    write_subscription_tokens_in(&dir, access_token, refresh_token)
}

pub fn profile_dir(id: &str) -> Option<PathBuf> {
    if id == "codex" {
        env::var_os("CODEX_HOME").map(PathBuf::from).or_else(|| {
            env::var_os("HOME")
                .or_else(|| env::var_os("USERPROFILE"))
                .map(|h| PathBuf::from(h).join(".codex"))
        })
    } else {
        Some(home().join("profiles").join(id))
    }
}

fn read_subscription_auth_from(dir: &std::path::Path, c: &Connection) -> Option<SubscriptionAuth> {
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
    let refresh_token = auth
        .pointer("/tokens/refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let expires_at = jwt_exp(&access_token).or_else(|| {
        auth.pointer("/tokens/id_token")
            .and_then(Value::as_str)
            .and_then(jwt_exp)
    });
    let email = email_from_auth_json(&auth);
    let models = read_profile_models(dir);
    Some(SubscriptionAuth {
        id: c.id.clone(),
        label: c.label.clone(),
        access_token,
        account_id,
        models,
        refresh_token,
        expires_at,
        email,
    })
}

fn read_subscription_auth(c: &Connection) -> Option<SubscriptionAuth> {
    let dir = profile_dir(&c.id)?;
    read_subscription_auth_from(&dir, c)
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
            keys: vec![],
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

    fn encode_b64url(input: &[u8]) -> String {
        const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in input.chunks(3) {
            let b0 = u32::from(chunk[0]);
            let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
            let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 63) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 63) as usize] as char);
            }
        }
        out
    }

    fn fake_jwt(payload: Value) -> String {
        let header = encode_b64url(br#"{"alg":"none","typ":"JWT"}"#);
        let body = encode_b64url(payload.to_string().as_bytes());
        format!("{header}.{body}.sig")
    }

    fn sample_conn() -> Connection {
        Connection {
            id: "codex-work".into(),
            provider: "codex".into(),
            label: "Work".into(),
            url: String::new(),
            favicon: String::new(),
            active: true,
            favorite: false,
            readings: vec![],
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: Default::default(),
        }
    }

    #[test]
    fn subscription_auth_parses_email_refresh_exp_and_models() {
        let dir = tempfile::tempdir().unwrap();
        let access_jwt = fake_jwt(json!({"exp": 1_900_000_000u64}));
        let id_jwt = fake_jwt(json!({"email": "dev@example.com", "exp": 1_800_000_000u64}));
        fs::write(
            dir.path().join("auth.json"),
            json!({
                "auth_mode": "chatgpt",
                "tokens": {
                    "access_token": access_jwt,
                    "refresh_token": "rt_secret",
                    "id_token": id_jwt,
                    "account_id": "acc_1"
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.path().join("models_cache.json"),
            json!({
                "models": [
                    {"slug": "gpt-6.3-astra", "visibility": "list"},
                    {"slug": "gpt-hidden", "visibility": "hide"},
                ]
            })
            .to_string(),
        )
        .unwrap();

        let parsed = read_subscription_auth_from(dir.path(), &sample_conn()).unwrap();
        assert_eq!(parsed.refresh_token.as_deref(), Some("rt_secret"));
        assert_eq!(parsed.expires_at, Some(1_900_000_000));
        assert_eq!(parsed.email.as_deref(), Some("dev@example.com"));
        assert!(matches_account_model(&parsed, "gpt-6.3-astra"));
        assert!(matches_account_model(&parsed, "gpt-6-3-astra"));
        assert!(!matches_account_model(&parsed, "gpt-hidden"));
        assert!(!matches_account_model(&parsed, "gpt-other"));
    }

    #[test]
    fn matches_account_model_allows_any_when_cache_empty() {
        let auth = SubscriptionAuth {
            id: "codex".into(),
            label: "Default".into(),
            access_token: "tok".into(),
            account_id: "acc".into(),
            models: HashSet::new(),
            refresh_token: None,
            expires_at: None,
            email: None,
        };
        assert!(matches_account_model(&auth, "gpt-anything"));
    }

    #[test]
    fn email_fallback_and_exp_fallback_work() {
        let dir = tempfile::tempdir().unwrap();
        let id_jwt = fake_jwt(json!({"exp": 1_850_000_000u64}));
        fs::write(
            dir.path().join("auth.json"),
            json!({
                "auth_mode": "chatgpt",
                "email": "fallback@example.com",
                "tokens": {
                    "access_token": "opaque-token",
                    "id_token": id_jwt,
                    "account_id": "acc_2"
                }
            })
            .to_string(),
        )
        .unwrap();
        let parsed = read_subscription_auth_from(dir.path(), &sample_conn()).unwrap();
        assert_eq!(parsed.email.as_deref(), Some("fallback@example.com"));
        assert_eq!(parsed.expires_at, Some(1_850_000_000));
        assert!(parsed.refresh_token.is_none());
        assert!(jwt_email("not-a-jwt").is_none());
    }

    #[test]
    fn write_subscription_tokens_preserves_fields_and_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.json");
        fs::write(
            &path,
            json!({
                "auth_mode": "chatgpt",
                "extra": "keep-me",
                "tokens": {
                    "access_token": "old_access",
                    "refresh_token": "old_refresh",
                    "account_id": "acc_9"
                }
            })
            .to_string(),
        )
        .unwrap();

        write_subscription_tokens_in(dir.path(), "new_access", Some("new_refresh")).unwrap();
        let updated: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(updated["extra"], "keep-me");
        assert_eq!(updated["tokens"]["account_id"], "acc_9");
        assert_eq!(updated["tokens"]["access_token"], "new_access");
        assert_eq!(updated["tokens"]["refresh_token"], "new_refresh");

        write_subscription_tokens_in(dir.path(), "newer_access", None).unwrap();
        let updated2: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(updated2["tokens"]["access_token"], "newer_access");
        assert_eq!(updated2["tokens"]["refresh_token"], "new_refresh");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
