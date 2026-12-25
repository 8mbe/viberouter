mod accounts;
mod auth;
mod cache;
mod client_setup;
mod codex;
mod credentials;
mod history;
mod models;
mod proxy;
mod routing;
mod websocket;
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode as Code},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    collections::{HashMap, VecDeque},
    env, fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
const CLIS: [&str; 3] = ["claude", "codex", "agy"];
const PROVIDERS: [&str; 5] = ["claude", "codex", "agy", "openai", "anthropic"];
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
fn home() -> PathBuf {
    env::var_os("VIBEROUTER_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").expect("Set VIBEROUTER_HOME")).join(".viberouter")
        })
}
#[derive(Clone, Serialize, Deserialize)]
struct Reading {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tokens: Option<cache::Tokens>,
    time: u64,
    short: f64,
    week: f64,
    short_reset: u64,
    week_reset: u64,
}
#[derive(Clone, Serialize, Deserialize)]
struct Connection {
    id: String,
    provider: String,
    label: String,
    url: String,
    #[serde(default)]
    favicon: String,
    active: bool,
    readings: Vec<Reading>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    login: auth::Login,
    #[serde(default)]
    proxies: HashMap<String, String>,
    #[serde(default)]
    priorities: HashMap<String, bool>,
    #[serde(default)]
    rules: Vec<routing::Rule>,
    connections: Vec<Connection>,
    #[serde(default)]
    encrypted_keys: String,
    #[serde(default, skip_serializing)]
    api_keys: HashMap<String, String>,
}
fn load() -> Config {
    let path = home().join("config.json");
    if path.exists() {
        return serde_json::from_slice(&fs::read(path).expect("Read configuration"))
            .expect("Invalid configuration");
    }
    Config {
        login: Default::default(),
        proxies: Default::default(),
        priorities: Default::default(),
        rules: vec![],
        encrypted_keys: Default::default(),
        api_keys: Default::default(),
        connections: CLIS
            .map(|p| Connection {
                id: p.into(),
                provider: p.into(),
                label: "Default".into(),
                url: String::new(),
                favicon: String::new(),
                active: true,
                readings: vec![],
            })
            .into(),
    }
}
fn launch(args: &[String]) {
    let p = args.first().expect("Specify codex, claude or agy");
    assert!(CLIS.contains(&p.as_str()), "Unknown CLI");
    let mut tail = &args[1..];
    let account = if tail.first().is_some_and(|x| x == "--account") {
        let Some(label) = tail.get(1) else {
            eprintln!("Supply an account name");
            std::process::exit(2)
        };
        tail = &tail[2..];
        Some(label)
    } else {
        None
    };
    let mut cfg = load();
    history::replay(&mut cfg);
    let resume = tail.iter().any(|a| {
        matches!(
            a.as_str(),
            "--continue" | "--resume" | "resume" | "fork" | "-r"
        ) || (p == "claude" && a == "-c")
    });
    let setup = tail.iter().any(|a| {
        matches!(
            a.as_str(),
            "--help" | "--version" | "login" | "logout" | "auth" | "--relay" | "app-server"
        )
    });
    let resumed = if resume && account.is_none() && p != "agy" {
        accounts::resume_profile(&cfg, p, tail)
    } else {
        None
    };
    let selected = accounts::choose(
        &cfg,
        p,
        p != "agy" && !resume && !setup,
        account.or(resumed.as_ref()),
    );
    let mut cmd = std::process::Command::new(p);
    let mut launch_args = tail.to_vec();
    if !cfg.proxies.is_empty()
        || (!setup
            && !resume
            && account.is_none()
            && p != "agy"
            && (!cfg.rules.is_empty() || cfg.priorities.contains_key(p)))
    {
        credentials::unlock(&mut cfg).expect("Read endpoint configuration");
    }
    let api = !setup
        && !resume
        && account.is_none()
        && p != "agy"
        && (!cfg.rules.is_empty() || cfg.priorities.contains_key(p))
        && { routing::apply(&cfg, p, &mut launch_args, selected.as_ref(), &mut cmd) };
    let tail = &launch_args[..];
    let c = if api {
        accounts::choose(&cfg, p, false, None)
    } else {
        selected
    }
    .unwrap_or_else(|| {
        eprintln!("No available profile. Check Providers or specify --account.");
        std::process::exit(2)
    });
    if !setup && !resume && p != "agy" {
        accounts::remember_profile(&c);
    }
    proxy::configure(&mut cmd, &cfg, &c.id);
    accounts::profile_env(&mut cmd, p, &c.id).expect("Create profile");
    if p == "claude"
        && !api
        && !tail.iter().any(|a| {
            matches!(
                a.as_str(),
                "auth" | "--settings" | "--version" | "--help" | "--print" | "-p"
            )
        })
    {
        accounts::configure_claude(&mut cmd, &c.id);
    }
    if p == "codex" && tail.first().is_some_and(|a| a == "--relay") {
        let port = env::var("VIBEROUTER_PORT")
            .unwrap_or("8317".into())
            .parse::<u16>()
            .expect("Invalid port");
        if env::var("OPENAI_API_KEY")
            .unwrap_or_default()
            .trim()
            .is_empty()
        {
            eprintln!("Set OPENAI_API_KEY for Codex API relay mode");
            std::process::exit(2)
        }
        let headers = if env::var("VIBEROUTER_TOKEN").unwrap_or_default().is_empty() {
            ""
        } else {
            r#",env_http_headers={"X-VibeRouter-Token"="VIBEROUTER_TOKEN"}"#
        };
        cmd.args(["-c", "model_provider=\"viberouter\"", "-c", &format!(
            r#"model_providers.viberouter={{name="VibeRouter",base_url="http://127.0.0.1:{port}/v1",wire_api="responses",env_key="OPENAI_API_KEY",supports_websockets=true{headers}}}"#
        )]).args(&tail[1..]);
    } else {
        cmd.env_remove("VIBEROUTER_TOKEN").args(tail);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        panic!("{}", cmd.exec())
    }
    #[cfg(not(unix))]
    std::process::exit(cmd.status().expect("Launch CLI").code().unwrap_or(1))
}
#[derive(Clone)]
struct App {
    launcher_token: String,
    groups: Arc<Mutex<HashMap<String, Vec<accounts::Group>>>>,
    agy_wake: Arc<tokio::sync::Notify>,
    catalog_wake: Arc<tokio::sync::Notify>,
    local_setup: bool,
    port: u16,
    codex: Arc<Mutex<HashMap<String, &'static str>>>,
    wake: Arc<tokio::sync::Notify>,
    config: Arc<Mutex<Arc<Config>>>,
    logs: Arc<Mutex<VecDeque<Log>>>,
    started: u64,
    revision: Arc<AtomicU64>,
    clients: Arc<Mutex<HashMap<String, reqwest::Client>>>,
    access: Arc<Mutex<auth::Access>>,
    token: String,
    edit: Arc<tokio::sync::Mutex<()>>,
}
impl App {
    /// Marks dashboard state as changed. Call it after the change is visible.
    fn touch(&self) {
        self.revision.fetch_add(1, Ordering::Release);
    }
    fn set_codex(&self, id: String, status: &'static str) {
        if self.codex.lock().unwrap().insert(id, status) != Some(status) {
            self.touch();
        }
    }
}
#[derive(Clone, Serialize)]
struct Log {
    time: u64,
    provider: &'static str,
    label: String,
    path: String,
    status: u16,
    ms: f64,
}
#[derive(Serialize)]
struct ConnectionView<'a> {
    #[serde(flatten)]
    connection: &'a Connection,
    #[serde(rename = "hasKey")]
    has_key: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot<'a> {
    proxies: &'a HashMap<String, String>,
    password: bool,
    passkey: bool,
    priorities: &'a HashMap<String, bool>,
    rules: &'a [routing::Rule],
    groups: Vec<accounts::Group>,
    account_groups: HashMap<String, Vec<accounts::Group>>,
    codex: HashMap<String, &'static str>,
    connections: Vec<ConnectionView<'a>>,
    logs: VecDeque<Log>,
    installed: Vec<&'static str>,
    relay: bool,
    relay_token_required: bool,
    local_setup: bool,
    port: u16,
}
type Failure = (Code, Cow<'static, str>);
fn fail(code: Code, message: impl Into<Cow<'static, str>>) -> Failure {
    (code, message.into())
}
struct CleanJson<T>(T);
impl<S, T> axum::extract::FromRequest<S> for CleanJson<T>
where
    T: serde::de::DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = Failure;
    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(req, state)
            .await
            .map(|Json(value)| Self(value))
            .map_err(|_| {
                fail(
                    Code::BAD_REQUEST,
                    "The request payload is malformed. Refresh the page and try again.",
                )
            })
    }
}
fn classify_reqwest_error(err: &reqwest::Error, context: &str) -> Failure {
    if err.is_timeout() {
        return fail(
            Code::GATEWAY_TIMEOUT,
            format!(
                "Timed out while {context}. Check if the upstream endpoint is reachable and try again."
            ),
        );
    }
    if err.is_connect() {
        let mut is_tls = false;
        let mut source: Option<&(dyn std::error::Error + 'static)> = Some(err);
        while let Some(e) = source {
            let msg = e.to_string().to_ascii_lowercase();
            if msg.contains("tls")
                || msg.contains("ssl")
                || msg.contains("certificate")
                || msg.contains("handshake")
                || msg.contains("rustls")
            {
                is_tls = true;
                break;
            }
            source = e.source();
        }
        return if is_tls {
            fail(
                Code::BAD_GATEWAY,
                format!(
                    "Could not establish a TLS connection while {context}. Verify the URL and certificates."
                ),
            )
        } else {
            fail(
                Code::BAD_GATEWAY,
                format!(
                    "Could not connect to the upstream endpoint while {context}. Verify the URL, network, and proxy settings."
                ),
            )
        };
    }
    fail(
        Code::BAD_GATEWAY,
        format!(
            "Upstream request failed while {context}. Verify the endpoint URL, network, and proxy settings."
        ),
    )
}
fn management(h: &HeaderMap) -> Result<(), Failure> {
    if h.get("x-viberouter").is_some_and(|x| x == "dashboard") {
        Ok(())
    } else {
        Err(fail(Code::FORBIDDEN, "Dashboard only"))
    }
}
async fn status(State(s): State<App>, h: HeaderMap) -> Result<Response, Failure> {
    management(&h)?;
    // Read the revision first so that a concurrent change invalidates this tag.
    let revision = s.revision.load(Ordering::Acquire);
    let path = env::var_os("PATH").unwrap_or_default();
    let installed: Vec<_> = CLIS
        .into_iter()
        .filter(|p| env::split_paths(&path).any(|dir| dir.join(p).is_file()))
        .collect();
    let tag = format!("\"{:x}-{revision:x}-{}\"", s.started, installed.join("-"));
    if h.get(header::IF_NONE_MATCH)
        .is_some_and(|v| v.as_bytes() == tag.as_bytes())
    {
        return Ok((Code::NOT_MODIFIED, [(header::ETAG, tag)]).into_response());
    }
    let config = s.config.lock().unwrap().clone();
    let account_groups = s.groups.lock().unwrap().clone();
    let snapshot = Snapshot {
        proxies: &config.proxies,
        password: config.login.enabled(),
        passkey: config.login.key.is_some(),
        priorities: &config.priorities,
        rules: &config.rules,
        groups: account_groups.get("agy").cloned().unwrap_or_default(),
        account_groups,
        codex: s.codex.lock().unwrap().clone(),
        connections: config
            .connections
            .iter()
            .map(|connection| ConnectionView {
                connection,
                has_key: config.api_keys.contains_key(&connection.id),
            })
            .collect(),
        logs: s.logs.lock().unwrap().clone(),
        installed,
        relay: true,
        relay_token_required: !s.token.is_empty(),
        local_setup: s.local_setup,
        port: s.port,
    };
    Ok(([(header::ETAG, tag)], Json(snapshot)).into_response())
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Edit {
    priorities: Option<HashMap<String, bool>>,
    rules: Option<Vec<routing::Rule>>,
    action: String,
    id: String,
    provider: String,
    label: String,
    url: String,
    #[serde(default)]
    favicon: String,
    api_key: String,
    remove_key: bool,
    short: f64,
    week: f64,
    hours: f64,
    days: f64,
}
fn endpoint_url(value: &str) -> Result<reqwest::Url, Failure> {
    let raw = value.trim();
    if raw.is_empty() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Enter an endpoint URL using https:// (or http:// for localhost, 127.0.0.1, or [::1]).",
        ));
    }
    let lower = raw.to_ascii_lowercase();
    let candidate = if !raw.contains("://")
        && (lower.starts_with("localhost:")
            || lower.starts_with("127.0.0.1:")
            || lower.starts_with("[::1]:")
            || lower.starts_with("localhost/")
            || lower.starts_with("127.0.0.1/")
            || lower.starts_with("[::1]/")
            || lower == "localhost"
            || lower == "127.0.0.1"
            || lower == "[::1]")
    {
        format!("http://{raw}")
    } else {
        raw.to_owned()
    };
    if !candidate.contains("://") {
        return Err(fail(
            Code::BAD_REQUEST,
            "Include the URL scheme: use https:// (or http:// for localhost, 127.0.0.1, or [::1]).",
        ));
    }
    let u = reqwest::Url::parse(&candidate).map_err(|_| {
        fail(
            Code::BAD_REQUEST,
            "Enter a valid endpoint URL (for example, https://api.example.com/v1 or http://127.0.0.1:8080/v1).",
        )
    })?;
    if !matches!(u.scheme(), "https" | "http") {
        return Err(fail(
            Code::BAD_REQUEST,
            "Unsupported URL scheme. Use https:// (or http:// for localhost, 127.0.0.1, or [::1]).",
        ));
    }
    if u.scheme() == "http" && !matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Use https:// for remote endpoints. Plain http:// is only allowed for localhost, 127.0.0.1, or [::1].",
        ));
    }
    if u.host().is_none() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Enter an endpoint URL with a valid host name or IP address.",
        ));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Remove credentials from the endpoint URL and enter them in the API key field instead.",
        ));
    }
    if u.query().is_some() || u.fragment().is_some() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Remove query parameters and fragments from the endpoint URL.",
        ));
    }
    Ok(u)
}
fn endpoint_urls(e: &Edit) -> Result<(String, String), Failure> {
    let base = endpoint_url(&e.url)?;
    let icon = if e.favicon.trim().is_empty() {
        String::new()
    } else {
        endpoint_url(&e.favicon)
            .map_err(|(code, msg)| fail(code, format!("Favicon URL: {msg}")))?
            .into()
    };
    Ok((base.as_str().trim_end_matches('/').into(), icon))
}
fn new_connection_id(list: &[Connection], provider: &str) -> String {
    let mut sequence = now();
    loop {
        let candidate = format!("{provider}-{sequence}");
        if list.iter().all(|c| c.id != candidate)
            && !home().join("profiles").join(&candidate).exists()
        {
            return candidate;
        }
        sequence += 1;
    }
}

async fn edit(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(e): CleanJson<Edit>,
) -> Result<Code, Failure> {
    management(&h)?;
    let key = e.api_key.trim();
    if key.len() > 8192 || !key.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(fail(
            Code::BAD_REQUEST,
            "API key must be at most 8192 printable ASCII characters without spaces.",
        ));
    }
    if e.action == "login" {
        let probe_target = {
            let _guard = s.edit.lock().await;
            if s.codex.lock().unwrap().values().any(|v| *v == "Signing in") {
                return Err(fail(Code::CONFLICT, "Finish the current sign-in first."));
            }
            let cfg = s.config.lock().unwrap();
            let current = cfg.connections.iter().find(|c| c.id == e.id);
            let provider = match current {
                Some(c) => c.provider.clone(),
                None if e.id.is_empty() => e.provider.clone(),
                _ => {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Selected profile was not found. Refresh the page and try again.",
                    ));
                }
            };
            if !CLIS.contains(&provider.as_str()) {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Sign-in is only supported for Claude, Codex, and Antigravity profiles.",
                ));
            }
            current
                .filter(|c| {
                    let status = s.codex.lock().unwrap().get(&c.id).copied();
                    c.readings.is_empty()
                        && !matches!(status, Some("Signed in" | "Monitoring" | "Checking limits"))
                })
                .cloned()
        };
        let probed_signed_out = if let Some(ref target) = probe_target {
            codex::signed_out(&s, target).await
        } else {
            false
        };
        let _guard = s.edit.lock().await;
        if s.codex.lock().unwrap().values().any(|v| *v == "Signing in") {
            return Err(fail(Code::CONFLICT, "Finish the current sign-in first."));
        }
        let mut cfg = Config::clone(&s.config.lock().unwrap());
        let list = &mut cfg.connections;
        let current = list.iter().find(|c| c.id == e.id);
        let provider = match current {
            Some(c) => c.provider.clone(),
            None if e.id.is_empty() => e.provider.clone(),
            _ => {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Selected profile was not found. Refresh the page and try again.",
                ));
            }
        };
        if !CLIS.contains(&provider.as_str()) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Sign-in is only supported for Claude, Codex, and Antigravity profiles.",
            ));
        }
        let reuse = probed_signed_out
            && probe_target.is_some()
            && current.is_some_and(|c| {
                let status = s.codex.lock().unwrap().get(&c.id).copied();
                c.readings.is_empty()
                    && !matches!(status, Some("Signed in" | "Monitoring" | "Checking limits"))
            });
        let id = if reuse {
            e.id
        } else {
            let mut number = list.iter().filter(|c| c.provider == provider).count() + 1;
            while list
                .iter()
                .any(|c| c.provider == provider && c.label == format!("Account {number}"))
            {
                number += 1;
            }
            let id = new_connection_id(list, &provider);
            let active = !list.iter().any(|c| c.provider == provider && c.active);
            list.push(Connection {
                id: id.clone(),
                provider: provider.clone(),
                label: format!("Account {number}"),
                active,
                url: String::new(),
                favicon: String::new(),
                readings: vec![],
            });
            save(&s, Arc::new(cfg)).await?;
            id
        };
        s.set_codex(id.clone(), "Signing in");
        tokio::spawn(codex::login(s.clone(), id, provider));
        return Ok(Code::NO_CONTENT);
    }
    let _guard = s.edit.lock().await;
    let mut cfg = Config::clone(&s.config.lock().unwrap());
    let list = &mut cfg.connections;
    if e.action == "proxy" {
        proxy::change(&mut cfg, &e)?;
    } else if e.action == "priorities" {
        let priorities = e.priorities.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing priority settings. Refresh the page and try again.",
            )
        })?;
        if priorities
            .keys()
            .any(|key| !matches!(key.as_str(), "codex" | "claude"))
        {
            return Err(fail(
                Code::BAD_REQUEST,
                "Priority settings only support 'codex' and 'claude'.",
            ));
        }
        cfg.priorities = priorities;
    } else if e.action == "routing" {
        let mut rules = e.rules.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing routing rules. Refresh the page and try again.",
            )
        })?;
        routing::validate(&mut rules, list)?;
        cfg.rules = rules;
    } else if e.action == "add" {
        let p = e.provider.as_str();
        if !PROVIDERS.contains(&p) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Choose a supported provider: claude, codex, agy, openai, or anthropic.",
            ));
        }
        let label = e.label.trim();
        if label.is_empty() {
            return Err(fail(Code::BAD_REQUEST, "Enter a name for this connection."));
        }
        if label.chars().count() > 80 {
            return Err(fail(
                Code::BAD_REQUEST,
                "Connection name must be 80 characters or fewer.",
            ));
        }
        if list.iter().any(|a| a.provider == p && a.label == label) {
            return Err(fail(
                Code::BAD_REQUEST,
                "A connection with this name already exists for this provider. Choose a different name.",
            ));
        }
        let (url, favicon) = if CLIS.contains(&p) {
            (String::new(), String::new())
        } else {
            endpoint_urls(&e)?
        };
        if CLIS.contains(&p) {
            for a in list.iter_mut().filter(|a| a.provider == p) {
                a.active = false;
            }
        }
        let active = CLIS.contains(&p) || !list.iter().any(|a| a.provider == p);
        let id = new_connection_id(list, p);
        if !key.is_empty() && !CLIS.contains(&p) {
            cfg.api_keys.insert(id.clone(), key.into());
        }
        list.push(Connection {
            id,
            provider: p.into(),
            label: label.into(),
            active,
            url,
            favicon,
            readings: vec![],
        });
    } else {
        let i = list.iter().position(|a| a.id == e.id).ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Connection not found. Refresh the page and try again.",
            )
        })?;
        let p = list[i].provider.clone();
        match e.action.as_str() {
            "rename" => {
                if !CLIS.contains(&p.as_str()) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Use Update to change an API endpoint name.",
                    ));
                }
                let name = e.label.trim();
                if name.is_empty() {
                    return Err(fail(Code::BAD_REQUEST, "Enter a profile name."));
                }
                if name.chars().count() > 80 {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Profile name must be 80 characters or fewer.",
                    ));
                }
                if list
                    .iter()
                    .any(|a| a.id != e.id && a.provider == p && a.label == name)
                {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Another profile for this provider already uses this name.",
                    ));
                }
                list[i].label = name.into();
            }
            "update" => {
                if CLIS.contains(&p.as_str()) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "CLI profiles cannot be updated as API endpoints. Use Rename instead.",
                    ));
                }
                let label = e.label.trim();
                if label.is_empty() {
                    return Err(fail(Code::BAD_REQUEST, "Enter an endpoint name."));
                }
                if label.chars().count() > 80 {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Endpoint name must be 80 characters or fewer.",
                    ));
                }
                if list
                    .iter()
                    .any(|a| a.id != e.id && a.provider == p && a.label == label)
                {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Another endpoint for this provider already uses this name.",
                    ));
                }
                let (url, favicon) = endpoint_urls(&e)?;
                if e.remove_key || url != list[i].url {
                    cfg.api_keys.remove(&e.id);
                }
                if !key.is_empty() {
                    cfg.api_keys.insert(e.id.clone(), key.into());
                }
                if list[i].url != url || !key.is_empty() || e.remove_key {
                    cfg.rules
                        .retain(|rule| rule.endpoint != e.id || rule.catalog.is_none());
                }
                list[i].label = label.into();
                list[i].url = url;
                list[i].favicon = favicon;
            }
            "select" => {
                for c in list.iter_mut().filter(|a| a.provider == p) {
                    c.active = c.id == e.id
                }
            }
            "delete" => {
                if s.codex.lock().unwrap().get(&e.id) == Some(&"Signing in") {
                    return Err(fail(
                        Code::CONFLICT,
                        "Finish signing in before removing this profile",
                    ));
                }
                cfg.rules.retain(|rule| rule.endpoint != e.id);
                cfg.api_keys.remove(&e.id);
                cfg.proxies.remove(&e.id);
                cfg.api_keys.remove(&format!("proxy:{}", e.id));
                if list.remove(i).active {
                    if let Some(a) = list.iter_mut().find(|a| a.provider == p) {
                        a.active = true;
                    }
                }
            }
            "reading" => {
                if !CLIS.contains(&p.as_str()) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Quota readings can only be added to Claude, Codex, or Antigravity profiles.",
                    ));
                }
                if !(0.0..=100.0).contains(&e.short) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "5-hour remaining quota must be between 0% and 100%.",
                    ));
                }
                if !(0.0..=100.0).contains(&e.week) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Weekly remaining quota must be between 0% and 100%.",
                    ));
                }
                if !(e.hours > 0. && e.hours <= 5.) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "5-hour reset window must be greater than 0 and at most 5 hours.",
                    ));
                }
                if !(e.days > 0. && e.days <= 7.) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Weekly reset window must be greater than 0 and at most 7 days.",
                    ));
                }
                let time = now();
                let readings = &mut list[i].readings;
                readings.push(Reading {
                    tokens: None,
                    time,
                    short: e.short,
                    week: e.week,
                    short_reset: time + (e.hours * 3600000.) as u64,
                    week_reset: time + (e.days * 86400000.) as u64,
                });
                if readings.len() > 1000 {
                    readings.remove(0);
                }
            }
            _ => {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Unknown action. Refresh the page and try again.",
                ));
            }
        }
    }
    let keys_changed = cfg.api_keys != s.config.lock().unwrap().api_keys;
    if keys_changed {
        cfg = tokio::task::spawn_blocking(move || credentials::protect(&mut cfg).map(|_| cfg))
            .await
            .map_err(|_| {
                fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Encryption task failed while protecting saved keys. Try again.",
                )
            })?
            .map_err(|err| match err.kind() {
                std::io::ErrorKind::NotFound => fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Could not find /usr/bin/systemd-creds to encrypt saved keys. Ensure systemd is installed.",
                ),
                std::io::ErrorKind::PermissionDenied => fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Permission denied while running systemd-creds to encrypt saved keys.",
                ),
                _ => fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Could not encrypt saved keys with systemd-creds. Verify user credential support is available and try again.",
                ),
            })?;
    }
    let refresh_catalogs = !cfg.priorities.is_empty()
        && matches!(e.action.as_str(), "priorities" | "add" | "update" | "proxy");
    save(&s, Arc::new(cfg)).await?;
    if matches!(e.action.as_str(), "delete" | "proxy") {
        s.clients.lock().unwrap().clear();
    }
    if refresh_catalogs {
        s.catalog_wake.notify_one();
    }
    if e.action == "delete" {
        s.codex.lock().unwrap().remove(&e.id);
        s.groups.lock().unwrap().remove(&e.id);
        s.touch();
    }
    if e.provider == "agy" {
        s.agy_wake.notify_one();
    }
    if e.provider == "codex" {
        s.wake.notify_one();
    }
    Ok(Code::NO_CONTENT)
}
async fn save(s: &App, cfg: Arc<Config>) -> Result<(), Failure> {
    let bytes = serde_json::to_vec_pretty(&*cfg).map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not serialize settings for config.json.",
        )
    })?;
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        use std::io::Write;
        let dir = home();
        let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
        temp.write_all(&bytes)?;
        temp.persist(dir.join("config.json"))?;
        history::clear()
    })
    .await
    .map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not save settings to config.json. Try again.",
        )
    })?
    .map_err(|err| match err.kind() {
        std::io::ErrorKind::PermissionDenied => fail(
            Code::INTERNAL_SERVER_ERROR,
            "Permission denied while saving settings to config.json. Check directory ownership and permissions.",
        ),
        _ => fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not save settings to config.json. Check disk space and directory permissions.",
        ),
    })?;
    *s.config.lock().unwrap() = cfg;
    s.touch();
    Ok(())
}
fn bearer_key(headers: &HeaderMap) -> Option<&str> {
    let (scheme, key) = headers
        .get("authorization")?
        .to_str()
        .ok()?
        .trim()
        .split_once(' ')?;
    let key = key.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !key.is_empty()).then_some(key)
}

fn has_api_key(headers: &HeaderMap) -> bool {
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|key| !key.trim().is_empty())
        || bearer_key(headers).is_some()
}

fn claude_oauth(headers: &HeaderMap) -> bool {
    bearer_key(headers).is_some()
        && headers.get_all("anthropic-beta").iter().any(|value| {
            value.to_str().is_ok_and(|value| {
                value
                    .split(',')
                    .any(|beta| beta.trim().starts_with("oauth-"))
            })
        })
}

async fn relay(State(s): State<App>, req: Request) -> Result<Response, Failure> {
    let path = req.uri().path();
    let claude_client = path.starts_with("/claude/");
    let session = req
        .headers()
        .get("x-viberouter-session")
        .is_some_and(|v| v.as_bytes() == s.launcher_token.as_bytes());
    let target = if session {
        Some(
            req.headers()
                .get("x-viberouter-endpoint")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    fail(
                        Code::BAD_REQUEST,
                        "Missing x-viberouter-endpoint header for routed session request.",
                    )
                })?,
        )
    } else {
        None
    };
    if !session {
        if s.token.is_empty() {
            if !has_api_key(req.headers()) {
                return Err(fail(
                    Code::UNAUTHORIZED,
                    "Supply a bearer token or X-API-Key",
                ));
            }
        } else if req
            .headers()
            .get("x-viberouter-token")
            .is_none_or(|v| v.as_bytes() != s.token.as_bytes())
            && !(claude_client && bearer_key(req.headers()) == Some(s.token.as_str()))
        {
            return Err(fail(Code::UNAUTHORIZED, "Local token required"));
        }
    }
    let start = Instant::now();
    let provider = if claude_client || path == "/v1/messages" {
        "anthropic"
    } else {
        "openai"
    };
    let (base, label, saved_key, client, subscription) = {
        let cfg = s.config.lock().unwrap();
        let endpoint = cfg.connections.iter().find(|c| {
            c.provider == provider
                && target.map_or(c.active, |id| {
                    c.id == id
                        && cfg.rules.iter().any(|rule| rule.endpoint == id)
                        && cfg.api_keys.contains_key(id)
                })
        });
        let api_first = cfg.priorities.get("claude") == Some(&true)
            && endpoint.is_some_and(|endpoint| cfg.api_keys.contains_key(&endpoint.id));
        if claude_client && !session && !api_first && claude_oauth(req.headers()) {
            (
                "https://api.anthropic.com".into(),
                "Claude subscription".into(),
                None,
                proxy::client(&s, &cfg, "global")?,
                true,
            )
        } else {
            let endpoint = endpoint.ok_or_else(|| {
                let message = if claude_client && !session {
                    "Sign in to Claude Code with a Claude account or select an Anthropic-compatible API in VibeRouter"
                } else {
                    "Select an API endpoint"
                };
                fail(Code::SERVICE_UNAVAILABLE, message)
            })?;
            (
                endpoint.url.clone(),
                endpoint.label.clone(),
                cfg.api_keys.get(&endpoint.id).cloned(),
                proxy::client(&s, &cfg, &endpoint.id)?,
                false,
            )
        }
    };
    if claude_client
        && !subscription
        && saved_key.is_none()
        && !req
            .headers()
            .get("x-api-key")
            .is_some_and(|key| !key.is_empty())
    {
        return Err(fail(
            Code::UNAUTHORIZED,
            "Set ANTHROPIC_API_KEY to use Claude Code through VibeRouter",
        ));
    }
    let uri = req.uri().clone();
    let route = uri.path_and_query().unwrap().as_str();
    let route = route.strip_prefix("/claude").unwrap_or(route);
    let base = base.trim_end_matches('/');
    let suffix = if base.ends_with("/v1") {
        route.strip_prefix("/v1").unwrap_or(route)
    } else {
        route
    };
    let url = format!("{base}{suffix}");
    let upgrade = req.method() == axum::http::Method::GET;
    let mut out = if upgrade {
        websocket::handshake(&client, &url, req.headers())?
    } else {
        client.post(url)
    };
    for name in [
        "authorization",
        "x-api-key",
        "anthropic-version",
        "anthropic-beta",
        "openai-organization",
        "openai-project",
        "content-type",
        "content-encoding",
        "accept",
    ] {
        if (saved_key.is_some() && matches!(name, "authorization" | "x-api-key"))
            || (claude_client && !subscription && name == "authorization")
            || (subscription && name == "x-api-key")
        {
            continue;
        }
        for value in req.headers().get_all(name) {
            out = out.header(name, value)
        }
    }
    if subscription {
        if let Some(value) = req.headers().get(header::USER_AGENT) {
            out = out.header(header::USER_AGENT, value);
        }
    }
    if let Some(key) = saved_key {
        out = if provider == "anthropic" {
            out.header("x-api-key", key)
        } else {
            out.bearer_auth(key)
        };
    }
    let mut req = req;
    let downstream = upgrade.then(|| hyper::upgrade::on(&mut req));
    if !upgrade {
        out = out.body(reqwest::Body::wrap_stream(
            req.into_body().into_data_stream(),
        ));
    }
    let response = out.send().await;
    let code = response
        .as_ref()
        .map(|r| r.status())
        .unwrap_or(Code::BAD_GATEWAY);
    {
        let mut logs = s.logs.lock().unwrap();
        logs.truncate(199);
        logs.push_front(Log {
            time: now(),
            provider,
            label,
            path: path_for_log(route).into(),
            status: code.as_u16(),
            ms: start.elapsed().as_micros() as f64 / 1000.,
        });
    }
    s.touch();
    let response =
        response.map_err(|err| classify_reqwest_error(&err, "forwarding the request"))?;
    if let Some(downstream) = downstream {
        if code == Code::SWITCHING_PROTOCOLS {
            return websocket::tunnel(downstream, response).await;
        }
        if code.is_success()
            || matches!(
                code,
                Code::NOT_FOUND
                    | Code::METHOD_NOT_ALLOWED
                    | Code::NOT_IMPLEMENTED
                    | Code::UPGRADE_REQUIRED
            )
        {
            return Err(fail(
                Code::UPGRADE_REQUIRED,
                "Use HTTP POST for this endpoint",
            ));
        }
    }
    let mut result = Response::builder().status(code);
    for name in [
        "content-type",
        "content-encoding",
        "cache-control",
        "retry-after",
        "x-request-id",
        "request-id",
    ] {
        if let Some(value) = response.headers().get(name) {
            result = result.header(name, value)
        }
    }
    if claude_client {
        for (name, value) in response.headers() {
            if name.as_str().starts_with("anthropic-ratelimit-") {
                result = result.header(name, value);
            }
        }
    }
    Ok(result
        .body(Body::from_stream(response.bytes_stream()))
        .unwrap())
}
fn path_for_log(route: &str) -> &str {
    route.split('?').next().unwrap()
}
fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "claude-status") {
        return accounts::claude_status();
    }
    if args.first().is_some_and(|a| a == "launch") {
        return launch(&args[1..]);
    }
    // The relay is I/O bound, so a few workers cover it on machines with many cores.
    let workers = std::thread::available_parallelism().map_or(2, |n| n.get().min(4));
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .enable_all()
        .build()
        .unwrap()
        .block_on(serve())
}
async fn serve() {
    fs::create_dir_all(home()).unwrap();
    let port = env::var("VIBEROUTER_PORT")
        .unwrap_or("8317".into())
        .parse::<u16>()
        .unwrap();
    // Bind first so that a duplicate instance exits before it touches saved data.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    let mut config = load();
    credentials::unlock(&mut config).expect("Unlock API keys for this user");
    let migrate = !config.api_keys.is_empty() && config.encrypted_keys.is_empty();
    if migrate {
        credentials::protect(&mut config)
            .expect("Protect existing keys before migrating configuration");
    }
    let journaled = history::replay(&mut config);
    let app = App {
        launcher_token: routing::issue_token().expect("Create private launcher token"),
        groups: Default::default(),
        agy_wake: Default::default(),
        catalog_wake: Default::default(),
        local_setup: env::var("VIBEROUTER_LOCAL_SETUP").as_deref() == Ok("1"),
        port,
        codex: Default::default(),
        wake: Default::default(),
        config: Arc::new(Mutex::new(Arc::new(config))),
        logs: Default::default(),
        started: now(),
        revision: Default::default(),
        edit: Default::default(),
        token: env::var("VIBEROUTER_TOKEN").unwrap_or_default(),
        clients: Default::default(),
        access: Default::default(),
    };
    if journaled || migrate {
        let config = app.config.lock().unwrap().clone();
        if save(&app, config).await.is_err() {
            eprintln!("Could not merge the quota journal into config.json");
        }
    }
    tokio::spawn(models::refresh_catalogs(app.clone()));
    tokio::spawn(accounts::antigravity(app.clone()));
    tokio::spawn(codex::monitor(app.clone()));
    let access = app.clone();
    let router = Router::new()
        .route("/", get(|| async { Html(include_str!("../index.html")) }))
        .route(
            "/main.js",
            get(|| async {
                (
                    [("content-type", "application/javascript")],
                    include_str!("../dist/main.js"),
                )
            }),
        )
        .route(
            "/main.css",
            get(|| async {
                (
                    [("content-type", "text/css")],
                    include_str!("../dist/main.css"),
                )
            }),
        )
        .route("/api/state", get(status))
        .route("/api/edit", post(edit))
        .route("/api/models/{id}", get(models::list))
        .route("/api/client-setup", post(client_setup::apply))
        .route("/api/auth", post(auth::handle))
        .route("/api/claude-status", post(accounts::receive))
        .route("/claude/v1/messages", post(relay))
        .route("/claude/v1/messages/count_tokens", post(relay))
        .route("/v1/chat/completions", post(relay))
        .route("/v1/messages", post(relay))
        .route("/v1/responses", post(relay).get(relay))
        .layer(axum::middleware::from_fn(
            move |req: Request, next: axum::middleware::Next| {
                let access = access.clone();
                async move {
                    let host = req
                        .headers()
                        .get("host")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
                        return fail(
                            Code::FORBIDDEN,
                            format!("Rejected Host header. Open VibeRouter via http://127.0.0.1:{port} or http://localhost:{port}."),
                        )
                        .into_response();
                    }
                    let path = req.uri().path();
                    if path.starts_with("/api/")
                        && !matches!(path, "/api/auth" | "/api/claude-status")
                        && !auth::allowed(&access, req.headers())
                    {
                        let has_key = access.config.lock().unwrap().login.key.is_some();
                        return (Code::UNAUTHORIZED, Json(json!({"passkey":has_key})))
                            .into_response();
                    }
                    let mut response = next.run(req).await;
                    response
                        .headers_mut()
                        .insert("x-frame-options", "DENY".parse().unwrap());
                    response
                }
            },
        ))
        .with_state(app);
    println!("VibeRouter http://127.0.0.1:{port}");
    axum::serve(listener, router).await.unwrap()
}
