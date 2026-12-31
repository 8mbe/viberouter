mod accounts;
mod acp;
mod acp_client;
mod anthropic_responses;
mod api_keys;
mod auth;
mod auto_start;
mod billing;
mod cache;
mod client_setup;
mod codex;
mod credentials;
mod history;
mod import_9router;
mod logs;
mod management_v8;
mod model_test;
mod models;
mod openai_messages;
mod providers;
mod proxy;
mod ranking;
mod routing;
mod scheduler;
mod stream_footer;
mod usage_hub;
mod websocket;
use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode as Code},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, post},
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
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};
const CLIS: [&str; 3] = ["claude", "codex", "agy"];
const PROVIDERS: [&str; 6] = ["claude", "codex", "agy", "openai", "anthropic", "acp"];
fn is_endpoint(provider: &str) -> bool {
    matches!(provider, "openai" | "anthropic" | "acp")
}
fn endpoint_ready(cfg: &Config, c: &Connection) -> bool {
    c.provider == "acp" || has_endpoint_key(cfg, c)
}
fn api_key_secret_name(conn_id: &str, key_id: &str) -> String {
    format!("apikey:{conn_id}:{key_id}")
}
fn has_endpoint_key(cfg: &Config, c: &Connection) -> bool {
    if !c.keys.is_empty() {
        c.keys
            .iter()
            .any(|k| cfg.api_keys.contains_key(&api_key_secret_name(&c.id, &k.id)))
    } else {
        cfg.api_keys.contains_key(&c.id)
    }
}
fn endpoint_api_keys<'a>(cfg: &'a Config, c: &'a Connection) -> Vec<(Option<&'a str>, &'a str)> {
    if c.keys.is_empty() {
        return cfg
            .api_keys
            .get(&c.id)
            .map(|k| (None, k.as_str()))
            .into_iter()
            .collect();
    }
    let mut available = Vec::new();
    let mut exhausted = Vec::new();
    for entry in &c.keys {
        let Some(secret) = cfg.api_keys.get(&api_key_secret_name(&c.id, &entry.id)) else {
            continue;
        };
        let is_exhausted = entry.balance.is_some_and(|start| {
            let spent = billing::spend_of(&entry.period, &c.billing.prices);
            start - spent <= 0.0
        });
        let item = (Some(entry.id.as_str()), secret.as_str());
        if is_exhausted {
            exhausted.push(item);
        } else {
            available.push(item);
        }
    }
    available.extend(exhausted);
    available
}
fn first_api_key<'a>(cfg: &'a Config, c: &'a Connection) -> Option<&'a str> {
    endpoint_api_keys(cfg, c).into_iter().next().map(|(_, k)| k)
}
fn remove_endpoint_api_keys(api_keys: &mut HashMap<String, String>, id: &str) {
    api_keys.remove(id);
    let prefix = format!("apikey:{id}:");
    api_keys.retain(|k, _| !k.starts_with(&prefix));
}
fn validate_api_key_value(key: &str) -> Result<(), Failure> {
    if key.len() > 8192 || !key.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(fail(
            Code::BAD_REQUEST,
            "API key must be at most 8192 printable ASCII characters without spaces.",
        ));
    }
    Ok(())
}
fn new_api_key_id(existing: &[ApiKeyEntry]) -> String {
    let mut n = existing.len() + 1;
    loop {
        let candidate = format!("key-{n}");
        if existing.iter().all(|k| k.id != candidate) {
            return candidate;
        }
        n += 1;
    }
}
fn apply_edit_keys(
    api_keys: &mut HashMap<String, String>,
    conn: &mut Connection,
    edit_keys: &[EditKey],
    url_changed: bool,
    is_add: bool,
) -> Result<bool, Failure> {
    let prev_keys = std::mem::take(&mut conn.keys);
    let legacy_secret = (!is_add).then(|| api_keys.get(&conn.id).cloned()).flatten();
    let legacy_had_balance = !is_add && prev_keys.is_empty() && conn.billing.balance.is_some();
    let mut old_secrets: HashMap<String, String> = HashMap::new();
    for entry in &prev_keys {
        if let Some(secret) = api_keys.get(&api_key_secret_name(&conn.id, &entry.id)) {
            old_secrets.insert(entry.id.clone(), secret.clone());
        }
    }
    let mut next_entries: Vec<ApiKeyEntry> = Vec::new();
    let mut next_secrets: Vec<(String, String)> = Vec::new();
    let mut changed = false;

    for ek in edit_keys {
        if ek.remove {
            changed = true;
            continue;
        }
        let label = ek.label.trim();
        if label.chars().count() > 80 {
            conn.keys = prev_keys;
            return Err(fail(
                Code::BAD_REQUEST,
                "API key label must be 80 characters or fewer.",
            ));
        }
        let secret_input = ek.api_key.trim();
        if let Err(err) = validate_api_key_value(secret_input) {
            conn.keys = prev_keys;
            return Err(err);
        }
        if let Err(err) = billing::validate_balance(ek.balance) {
            conn.keys = prev_keys;
            return Err(err);
        }

        let is_legacy = !is_add && prev_keys.is_empty() && ek.id == "legacy";
        let existing_pos = if !ek.id.is_empty() && !is_legacy {
            prev_keys.iter().position(|k| k.id == ek.id)
        } else {
            None
        };
        let mut entry = if let Some(pos) = existing_pos {
            prev_keys[pos].clone()
        } else if is_legacy && legacy_had_balance {
            ApiKeyEntry {
                id: "legacy".into(),
                label: String::new(),
                balance: conn.billing.balance,
                totals: Default::default(),
                period: Default::default(),
                days: Default::default(),
            }
        } else {
            let id = if !ek.id.is_empty()
                && !is_legacy
                && next_entries.iter().all(|k| k.id != ek.id)
            {
                ek.id.clone()
            } else {
                new_api_key_id(&next_entries)
            };
            ApiKeyEntry {
                id,
                ..Default::default()
            }
        };
        if next_entries.iter().any(|k| k.id == entry.id) {
            entry.id = new_api_key_id(&next_entries);
        }
        if entry.label != label {
            entry.label = label.into();
        }
        if ek.reset_balance || ek.balance.is_some() {
            entry.balance = ek.balance;
            entry.period.clear();
        }

        let secret_opt = if !secret_input.is_empty() {
            changed = true;
            Some(secret_input.to_owned())
        } else if url_changed {
            changed = true;
            None
        } else if is_legacy {
            legacy_secret.clone()
        } else {
            old_secrets.get(&entry.id).cloned()
        };

        if secret_opt.is_none() && entry.balance.is_none() && label.is_empty() && is_add {
            continue;
        }
        if let Some(secret) = secret_opt {
            next_secrets.push((api_key_secret_name(&conn.id, &entry.id), secret));
        } else if existing_pos.is_some() || is_legacy {
            changed = true;
        }
        next_entries.push(entry);
    }

    if prev_keys.len() != next_entries.len() {
        changed = true;
    }
    if is_legacy_replaced(&prev_keys, &next_entries, legacy_secret.is_some()) {
        changed = true;
    }
    remove_endpoint_api_keys(api_keys, &conn.id);
    for (k, v) in next_secrets {
        api_keys.insert(k, v);
    }
    conn.keys = next_entries;
    Ok(changed)
}
fn is_legacy_replaced(
    prev_keys: &[ApiKeyEntry],
    next_entries: &[ApiKeyEntry],
    had_legacy: bool,
) -> bool {
    prev_keys.is_empty() && had_legacy && !next_entries.iter().any(|k| k.id == "legacy")
}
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
#[derive(Clone, Default, Serialize, Deserialize)]
struct ApiKeyEntry {
    id: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    balance: Option<f64>,
    #[serde(default)]
    totals: HashMap<String, billing::Tokens>,
    #[serde(default)]
    period: HashMap<String, billing::Tokens>,
    #[serde(default)]
    days: std::collections::BTreeMap<u64, HashMap<String, billing::Tokens>>,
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
    #[serde(default)]
    favorite: bool,
    #[serde(default)]
    billing: billing::Billing,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    keys: Vec<ApiKeyEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    acp_args: Vec<String>,
    #[serde(default, skip_serializing)]
    acp_env: std::collections::BTreeMap<String, String>,
    readings: Vec<Reading>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    login: auth::Login,
    #[serde(default)]
    proxies: HashMap<String, String>,
    #[serde(default)]
    saved_proxies: Vec<proxy::SavedProxy>,
    #[serde(default)]
    priorities: HashMap<String, bool>,
    #[serde(default)]
    auto_start_limits: HashMap<String, bool>,
    #[serde(default = "default_true")]
    auto_rank: bool,
    #[serde(default)]
    pub scheduler: scheduler::strategy::SchedulerSettings,
    #[serde(default)]
    rules: Vec<routing::Rule>,
    #[serde(default)]
    log_settings: logs::Settings,
    #[serde(default)]
    model_test_settings: model_test::Settings,
    #[serde(default)]
    pub stream_footer: stream_footer::Settings,
    connections: Vec<Connection>,
    #[serde(default)]
    disabled_models: HashMap<String, std::collections::BTreeSet<String>>,
    #[serde(default)]
    encrypted_keys: String,
    #[serde(default, skip_serializing)]
    api_keys: HashMap<String, String>,
    #[serde(default)]
    client_keys: Vec<api_keys::ApiKey>,
    #[serde(default)]
    api_key_settings: api_keys::Settings,
}
fn default_true() -> bool {
    true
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
        saved_proxies: vec![],
        priorities: Default::default(),
        auto_start_limits: Default::default(),
        auto_rank: true,
        scheduler: Default::default(),
        rules: vec![],
        log_settings: Default::default(),
        model_test_settings: Default::default(),
        stream_footer: Default::default(),
        disabled_models: Default::default(),
        encrypted_keys: Default::default(),
        api_keys: Default::default(),
        client_keys: vec![],
        api_key_settings: Default::default(),
        connections: CLIS
            .map(|p| Connection {
                id: p.into(),
                provider: p.into(),
                label: "Default".into(),
                url: String::new(),
                favicon: String::new(),
                active: true,
                favorite: false,
                billing: Default::default(),
                keys: vec![],
                acp_args: vec![],
                acp_env: Default::default(),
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
    let resumed = if resume && account.is_none() {
        accounts::resume_profile(&cfg, p, tail)
    } else {
        None
    };
    let selected = if p == "agy" && !resume && !setup && account.is_none() {
        let groups = accounts::load_agy_groups(&cfg);
        providers::antigravity::choose_profile(&cfg, &groups, None, now())
            .and_then(|id| cfg.connections.iter().find(|c| c.id == id).cloned())
            .or_else(|| accounts::choose(&cfg, p, false, None))
    } else {
        accounts::choose(&cfg, p, p != "agy" && !resume && !setup, account.or(resumed.as_ref()))
    };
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
        && {
            let metrics = ranking::load(&cfg.connections);
            routing::apply(
                &cfg,
                &metrics,
                p,
                &mut launch_args,
                selected.as_ref(),
                &mut cmd,
            )
        };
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
    if !setup && !resume {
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
    acp_wake: Arc<tokio::sync::Notify>,
    auto_start_wake: Arc<tokio::sync::Notify>,
    auto_start_status: Arc<Mutex<HashMap<String, auto_start::Status>>>,
    codex_unstarted: Arc<Mutex<std::collections::HashSet<String>>>,
    catalog_wake: Arc<tokio::sync::Notify>,
    local_setup: bool,
    port: u16,
    codex: Arc<Mutex<HashMap<String, &'static str>>>,
    wake: Arc<tokio::sync::Notify>,
    config: Arc<Mutex<Arc<Config>>>,
    metrics: Arc<Mutex<HashMap<String, ranking::EndpointMetrics>>>,
    metrics_dirty: Arc<AtomicBool>,
    metrics_io: Arc<tokio::sync::Mutex<()>>,
    scheduler: Arc<scheduler::Scheduler>,
    providers: Arc<providers::ProviderRegistry>,
    logs: Arc<Mutex<VecDeque<Log>>>,
    log_seq: Arc<AtomicU64>,
    started: u64,
    revision: Arc<AtomicU64>,
    clients: Arc<Mutex<HashMap<String, reqwest::Client>>>,
    access: Arc<Mutex<auth::Access>>,
    token: String,
    edit: Arc<tokio::sync::Mutex<()>>,
    key_rate_limits: Arc<Mutex<api_keys::RateLimiter>>,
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
    async fn persist_metrics(&self, snapshot: HashMap<String, ranking::EndpointMetrics>) {
        let _guard = self.metrics_io.lock().await;
        let _ = tokio::task::spawn_blocking(move || ranking::save(&snapshot)).await;
    }
    async fn flush_dirty_metrics(&self) {
        if self.metrics_dirty.swap(false, Ordering::AcqRel) {
            let snapshot = self.metrics.lock().unwrap().clone();
            self.persist_metrics(snapshot).await;
        }
    }
    async fn record_api_success(&self, id: &str, ms: f64) {
        {
            let mut metrics = self.metrics.lock().unwrap();
            metrics
                .entry(id.to_owned())
                .or_default()
                .record_success(ms, now());
        }
        self.metrics_dirty.store(true, Ordering::Release);
        self.touch();
    }
    async fn record_api_failure(&self, id: &str) {
        {
            let mut metrics = self.metrics.lock().unwrap();
            metrics
                .entry(id.to_owned())
                .or_default()
                .record_failure(now());
        }
        self.metrics_dirty.store(true, Ordering::Release);
        self.touch();
    }
    async fn clear_api_metrics(&self, id: Option<&str>) {
        let snapshot = {
            let mut metrics = self.metrics.lock().unwrap();
            let changed = match id {
                Some(id) => metrics.remove(id).is_some(),
                None => {
                    let had_any = !metrics.is_empty();
                    metrics.clear();
                    had_any
                }
            };
            changed.then(|| metrics.clone())
        };
        if let Some(snapshot) = snapshot {
            self.metrics_dirty.store(false, Ordering::Release);
            self.touch();
            self.persist_metrics(snapshot).await;
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Log {
    id: u64,
    time: u64,
    provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_provider: Option<String>,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_model: Option<String>,
    path: String,
    status: u16,
    ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    streaming: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subscription: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttfb_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttft_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gen_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    itl_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    finish_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chunks: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_key_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    strategy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fallback_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shadow_selected_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shadow_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    affinity_hit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_key: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiKeyEntryView<'a> {
    id: &'a str,
    label: &'a str,
    has_key: bool,
    balance: Option<f64>,
    spent: f64,
    missing_prices: bool,
    requests: u64,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cooldown_until: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ewma_ms: Option<f64>,
    successes: u64,
    failures: u64,
    consecutive_failures: u32,
}
#[derive(Serialize)]
struct ConnectionView<'a> {
    #[serde(flatten)]
    connection: &'a Connection,
    #[serde(rename = "hasKey")]
    has_key: bool,
    #[serde(rename = "apiKeyCount")]
    api_key_count: usize,
    #[serde(rename = "apiKeyEntries", skip_serializing_if = "Vec::is_empty")]
    api_key_entries: Vec<ApiKeyEntryView<'a>>,
    #[serde(rename = "acpEnvNames", skip_serializing_if = "Vec::is_empty")]
    acp_env_names: Vec<&'a String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot<'a> {
    proxies: &'a HashMap<String, String>,
    saved_proxies: &'a [proxy::SavedProxy],
    password: bool,
    passkey: bool,
    priorities: &'a HashMap<String, bool>,
    auto_rank: bool,
    api_order: Vec<String>,
    api_metrics: HashMap<String, ranking::EndpointRankView>,
    auto_start_limits: &'a HashMap<String, bool>,
    auto_start_status: HashMap<String, auto_start::Status>,
    rules: &'a [routing::Rule],
    log_settings: &'a logs::Settings,
    model_test_settings: &'a model_test::Settings,
    stream_footer: &'a stream_footer::Settings,
    disabled_models: &'a HashMap<String, std::collections::BTreeSet<String>>,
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
    api_keys: Vec<api_keys::ApiKeyView>,
    api_key_settings: &'a api_keys::Settings,
    scheduler_settings: &'a scheduler::strategy::SchedulerSettings,
    cooldowns: Vec<scheduler::health::CooldownView>,
    active_sessions: Vec<scheduler::affinity::SessionAssignment>,
    routing_decisions: Vec<scheduler::decision::RoutingDecision>,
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
    let now_ms = now();
    let (api_order, mut api_metrics) = {
        let metrics = s.metrics.lock().unwrap();
        ranking::snapshot_views(&config, &metrics, now_ms)
    };
    for (id, view) in api_metrics.iter_mut() {
        if let Some(health) = s.scheduler.get_health(id) {
            if let Some(until) = health.cooldown_until.filter(|&u| u > now_ms) {
                view.cooldown_until = Some(until);
                view.degraded = true;
            }
            if health.last_failure_reason.is_some() {
                view.last_failure_reason = health.last_failure_reason;
            }
        }
    }
    let ttl_ms = config.scheduler.affinity.ttl_secs.saturating_mul(1000);
    let cooldowns = s.scheduler.cooldown_views(now_ms);
    let active_sessions = s.scheduler.active_sessions(ttl_ms, now_ms);
    let routing_decisions = s.scheduler.recent_decisions(100);
    let snapshot = Snapshot {
        proxies: &config.proxies,
        saved_proxies: &config.saved_proxies,
        password: config.login.enabled(),
        passkey: config.login.key.is_some(),
        priorities: &config.priorities,
        auto_rank: config.auto_rank,
        api_order,
        api_metrics,
        auto_start_limits: &config.auto_start_limits,
        auto_start_status: s.auto_start_status.lock().unwrap().clone(),
        rules: &config.rules,
        log_settings: &config.log_settings,
        model_test_settings: &config.model_test_settings,
        stream_footer: &config.stream_footer,
        disabled_models: &config.disabled_models,
        groups: account_groups.get("agy").cloned().unwrap_or_default(),
        account_groups,
        codex: s.codex.lock().unwrap().clone(),
        connections: config
            .connections
            .iter()
            .map(|connection| {
                let snap_now = now();
                let api_key_entries: Vec<ApiKeyEntryView<'_>> = connection
                    .keys
                    .iter()
                    .map(|k| {
                        let secret_name = api_key_secret_name(&connection.id, &k.id);
                        let has_key = config.api_keys.contains_key(&secret_name);
                        let spent = billing::spend_of(&k.period, &connection.billing.prices);
                        let exhausted = k.balance.is_some_and(|start| start - spent <= 0.0);
                        let health = s.scheduler.get_health(&secret_name);
                        let cooling_until = health
                            .as_ref()
                            .and_then(|h| h.cooldown_until.filter(|&u| u > snap_now));
                        let status = if !has_key {
                            "missing"
                        } else if exhausted {
                            "exhausted"
                        } else if cooling_until.is_some() {
                            "cooldown"
                        } else if health.as_ref().is_some_and(|h| h.is_degraded(snap_now)) {
                            "degraded"
                        } else if health.as_ref().is_some_and(|h| h.successes > 0) {
                            "ok"
                        } else {
                            "idle"
                        };
                        ApiKeyEntryView {
                            id: &k.id,
                            label: &k.label,
                            has_key,
                            balance: k.balance,
                            spent,
                            missing_prices: billing::missing_prices_of(
                                &k.period,
                                &connection.billing.prices,
                            ),
                            requests: billing::total_requests(&k.totals),
                            status,
                            cooldown_until: cooling_until,
                            last_error: health.as_ref().and_then(|h| h.last_failure_reason.clone()),
                            ewma_ms: health.as_ref().and_then(|h| h.ewma_ms),
                            successes: health.as_ref().map_or(0, |h| h.successes),
                            failures: health.as_ref().map_or(0, |h| h.failures),
                            consecutive_failures: health
                                .as_ref()
                                .map_or(0, |h| h.consecutive_failures),
                        }
                    })
                    .collect();
                let api_key_count = if !connection.keys.is_empty() {
                    api_key_entries.iter().filter(|k| k.has_key).count()
                } else if config.api_keys.contains_key(&connection.id) {
                    1
                } else {
                    0
                };
                ConnectionView {
                    connection,
                    has_key: has_endpoint_key(&config, connection),
                    api_key_count,
                    api_key_entries,
                    acp_env_names: connection.acp_env.keys().collect(),
                    email: match connection.provider.as_str() {
                        "codex" => codex::extract_email(&connection.id),
                        "claude" => providers::claude::extract_email(&connection.id),
                        "agy" => providers::antigravity::extract_email(&connection.id),
                        _ => None,
                    },
                }
            })
            .collect(),
        logs: s.logs.lock().unwrap().clone(),
        installed,
        relay: true,
        relay_token_required: !s.token.is_empty(),
        local_setup: s.local_setup,
        port: s.port,
        api_keys: config.client_keys.iter().map(|k| k.view(now_ms)).collect(),
        api_key_settings: &config.api_key_settings,
        scheduler_settings: &config.scheduler,
        cooldowns,
        active_sessions,
        routing_decisions,
    };
    Ok(([(header::ETAG, tag)], Json(snapshot)).into_response())
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct EditKey {
    id: String,
    label: String,
    api_key: String,
    remove: bool,
    balance: Option<f64>,
    reset_balance: bool,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Edit {
    balance: Option<f64>,
    reset_balance: bool,
    price: Option<billing::Price>,
    priorities: Option<HashMap<String, bool>>,
    favorite: Option<bool>,
    auto_rank: Option<bool>,
    ids: Option<Vec<String>>,
    auto_start_limits: Option<HashMap<String, bool>>,
    rules: Option<Vec<routing::Rule>>,
    log_settings: Option<logs::Settings>,
    model_test_settings: Option<model_test::Settings>,
    #[serde(alias = "streamFooter")]
    stream_footer: Option<stream_footer::Settings>,
    #[serde(alias = "settings", alias = "schedulerSettings")]
    scheduler_settings: Option<scheduler::strategy::SchedulerSettings>,
    action: String,
    id: String,
    provider: String,
    label: String,
    url: String,
    #[serde(default)]
    favicon: String,
    #[serde(default)]
    acp_args: Option<Vec<String>>,
    #[serde(default)]
    acp_env: Option<std::collections::BTreeMap<String, Option<String>>>,
    api_key: String,
    remove_key: bool,
    keys: Option<Vec<EditKey>>,
    proxy: Option<String>,
    model: String,
    disabled: Option<bool>,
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
    validate_api_key_value(key)?;
    if e.action == "clear-logs" {
        s.logs.lock().unwrap().clear();
        s.touch();
        return Ok(Code::NO_CONTENT);
    }
    if e.action == "auto-price" {
        let only_id = (!e.id.is_empty()).then_some(e.id.as_str());
        billing::fetch_and_apply(&s, true, only_id).await?;
        return Ok(Code::OK);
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
                favorite: false,
                url: String::new(),
                favicon: String::new(),
                billing: Default::default(),
                keys: vec![],
                acp_args: vec![],
                acp_env: Default::default(),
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
    let mut reset_metrics_for_update = false;
    let mut acp_touched = e.provider == "acp";
    let list = &mut cfg.connections;
    if e.action == "proxy" {
        proxy::change(&mut cfg, &e)?;
    } else if e.action == "save-proxy" {
        proxy::save(&mut cfg, &e)?;
    } else if e.action == "delete-proxy" {
        proxy::delete(&mut cfg, &e.id)?;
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
    } else if e.action == "auto-rank" {
        let enabled = e.auto_rank.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing auto-rank setting. Refresh the page and try again.",
            )
        })?;
        cfg.auto_rank = enabled;
        if enabled && cfg.scheduler.strategy == scheduler::strategy::Strategy::Manual {
            cfg.scheduler.strategy = scheduler::strategy::Strategy::Fastest;
        } else if !enabled && cfg.scheduler.strategy == scheduler::strategy::Strategy::Fastest {
            cfg.scheduler.strategy = scheduler::strategy::Strategy::Manual;
        }
    } else if e.action == "reorder" {
        let ids = e.ids.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing endpoint order. Refresh the page and try again.",
            )
        })?;
        let api_positions: Vec<usize> = list
            .iter()
            .enumerate()
            .filter(|(_, c)| is_endpoint(&c.provider))
            .map(|(i, _)| i)
            .collect();
        let by_id: HashMap<&str, usize> = api_positions
            .iter()
            .map(|&i| (list[i].id.as_str(), i))
            .collect();
        let unique: std::collections::HashSet<&str> = ids.iter().map(String::as_str).collect();
        if ids.len() != api_positions.len()
            || unique.len() != ids.len()
            || ids.iter().any(|id| !by_id.contains_key(id.as_str()))
        {
            return Err(fail(
                Code::BAD_REQUEST,
                "Provide every API endpoint ID exactly once.",
            ));
        }
        let reordered: Vec<Connection> = ids
            .iter()
            .map(|id| list[by_id[id.as_str()]].clone())
            .collect();
        for (pos, conn) in api_positions.into_iter().zip(reordered) {
            list[pos] = conn;
        }
    } else if e.action == "reset-metrics" {
        if e.id.is_empty() {
            let ids: Vec<String> = list
                .iter()
                .filter(|c| is_endpoint(&c.provider))
                .map(|c| c.id.clone())
                .collect();
            drop(_guard);
            for id in ids {
                s.scheduler.clear_cooldown(&id);
            }
            s.clear_api_metrics(None).await;
            return Ok(Code::NO_CONTENT);
        }
        if !list
            .iter()
            .any(|c| c.id == e.id && is_endpoint(&c.provider))
        {
            return Err(fail(
                Code::BAD_REQUEST,
                "API endpoint not found. Refresh the page and try again.",
            ));
        }
        drop(_guard);
        s.scheduler.clear_cooldown(&e.id);
        s.clear_api_metrics(Some(&e.id)).await;
        return Ok(Code::NO_CONTENT);
    } else if e.action == "auto-start-limits" {
        let auto_start_limits = e.auto_start_limits.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing auto-start limit settings. Refresh the page and try again.",
            )
        })?;
        if auto_start_limits.keys().any(|id| {
            !list
                .iter()
                .any(|c| c.id == *id && CLIS.contains(&c.provider.as_str()))
        }) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Auto-start limits only support subscription CLI accounts.",
            ));
        }
        cfg.auto_start_limits = auto_start_limits
            .into_iter()
            .filter(|(_, enabled)| *enabled)
            .collect();
    } else if e.action == "routing" {
        let mut rules = e.rules.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing routing rules. Refresh the page and try again.",
            )
        })?;
        routing::validate(&mut rules, list)?;
        cfg.rules = rules;
    } else if e.action == "log-settings" {
        let mut settings = e.log_settings.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing log settings. Refresh the page and try again.",
            )
        })?;
        logs::validate(&mut settings, &cfg)?;
        cfg.log_settings = settings;
    } else if e.action == "model-test-settings" {
        let mut settings = e.model_test_settings.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing model test settings. Refresh the page and try again.",
            )
        })?;
        model_test::validate(&mut settings)?;
        cfg.model_test_settings = settings;
    } else if e.action == "stream-footer" {
        let mut settings = e.stream_footer.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing stream footer settings. Refresh the page and try again.",
            )
        })?;
        stream_footer::validate(&mut settings)?;
        cfg.stream_footer = settings;
        save(&s, Arc::new(cfg)).await?;
        s.touch();
        return Ok(Code::NO_CONTENT);
    } else if e.action == "scheduler-settings" {
        let mut settings = e.scheduler_settings.ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Missing scheduler settings. Refresh the page and try again.",
            )
        })?;
        validate_scheduler_settings(&mut settings)?;
        cfg.scheduler = settings;
    } else if e.action == "add" {
        let p = e.provider.as_str();
        if !PROVIDERS.contains(&p) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Choose a supported provider: claude, codex, agy, openai, anthropic, or acp.",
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
        let (url, favicon, acp_args, acp_env) = if CLIS.contains(&p) {
            (String::new(), String::new(), vec![], Default::default())
        } else if p == "acp" {
            let cmd = acp_client::validate_command(&e.url)?;
            let icon = if e.favicon.trim().is_empty() {
                String::new()
            } else {
                endpoint_url(&e.favicon)
                    .map_err(|(code, msg)| fail(code, format!("Favicon URL: {msg}")))?
                    .into()
            };
            let args = acp_client::validate_args(e.acp_args.as_deref().unwrap_or(&[]))?;
            let env = acp_client::resolve_env(e.acp_env.as_ref(), None)?;
            (cmd, icon, args, env)
        } else {
            let (url, favicon) = endpoint_urls(&e)?;
            (url, favicon, vec![], Default::default())
        };
        if CLIS.contains(&p) {
            for a in list.iter_mut().filter(|a| a.provider == p) {
                a.active = false;
            }
        }
        let active = CLIS.contains(&p) || !list.iter().any(|a| a.provider == p);
        let id = new_connection_id(list, p);
        let mut conn = Connection {
            id: id.clone(),
            provider: p.into(),
            label: label.into(),
            active,
            favorite: !CLIS.contains(&p) && e.favorite.unwrap_or(false),
            url,
            favicon,
            billing: Default::default(),
            keys: vec![],
            acp_args,
            acp_env,
            readings: vec![],
        };
        if !CLIS.contains(&p) && p != "acp" {
            if let Some(ref edit_keys) = e.keys {
                apply_edit_keys(&mut cfg.api_keys, &mut conn, edit_keys, false, true)?;
            } else if !key.is_empty() {
                cfg.api_keys.insert(id.clone(), key.into());
            }
        }
        if !CLIS.contains(&p) && e.keys.is_none() {
            conn.billing.reset(e.balance)?;
        }
        list.push(conn);
        if let Some(selection) = e.proxy.as_deref().filter(|_| !CLIS.contains(&p)) {
            proxy::assign(&mut cfg, &id, selection)?;
        }
    } else {
        let i = list.iter().position(|a| a.id == e.id).ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Connection not found. Refresh the page and try again.",
            )
        })?;
        let p = list[i].provider.clone();
        if p == "acp" {
            acp_touched = true;
        }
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
            "price" if !CLIS.contains(&p.as_str()) => list[i].billing.price(e.model, e.price)?,
            "update" => {
                if e.reset_balance || e.balance.is_some() {
                    list[i].billing.reset(e.balance)?;
                }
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
                if p == "acp" {
                    let url = acp_client::validate_command(&e.url)?;
                    let favicon = if e.favicon.trim().is_empty() {
                        String::new()
                    } else {
                        endpoint_url(&e.favicon)
                            .map_err(|(code, msg)| fail(code, format!("Favicon URL: {msg}")))?
                            .into()
                    };
                    let new_args = match e.acp_args.as_deref() {
                        Some(args) => acp_client::validate_args(args)?,
                        None => list[i].acp_args.clone(),
                    };
                    let cmd_changed = url != list[i].url;
                    let args_changed = new_args != list[i].acp_args;
                    let saved_env = (!cmd_changed && !args_changed).then_some(&list[i].acp_env);
                    if saved_env.is_none() && e.acp_env.is_none() && !list[i].acp_env.is_empty() {
                        return Err(fail(Code::BAD_REQUEST, "Re-enter or remove the saved variables when changing the ACP command or arguments."));
                    }
                    let new_env = acp_client::resolve_env(e.acp_env.as_ref(), saved_env)?;
                    let env_changed = new_env != list[i].acp_env;
                    if cmd_changed || args_changed || env_changed {
                        cfg.rules
                            .retain(|rule| rule.endpoint != e.id || rule.catalog.is_none());
                    }
                    reset_metrics_for_update = cmd_changed;
                    list[i].label = label.into();
                    list[i].url = url;
                    list[i].favicon = favicon;
                    list[i].acp_args = new_args;
                    list[i].acp_env = new_env;
                } else {
                    let (url, favicon) = endpoint_urls(&e)?;
                    let url_changed = url != list[i].url;
                    let mut conn = list[i].clone();
                    let keys_changed = if let Some(ref edit_keys) = e.keys {
                        apply_edit_keys(&mut cfg.api_keys, &mut conn, edit_keys, url_changed, false)?
                    } else {
                        if e.remove_key || url_changed {
                            remove_endpoint_api_keys(&mut cfg.api_keys, &e.id);
                            if e.remove_key {
                                conn.keys.clear();
                            }
                        }
                        if !key.is_empty() {
                            cfg.api_keys.insert(e.id.clone(), key.into());
                        }
                        !key.is_empty() || e.remove_key
                    };
                    if url_changed || keys_changed {
                        cfg.rules
                            .retain(|rule| rule.endpoint != e.id || rule.catalog.is_none());
                    }
                    reset_metrics_for_update = url_changed;
                    conn.label = label.into();
                    conn.url = url;
                    conn.favicon = favicon;
                    list[i] = conn;
                }
                if let Some(selection) = &e.proxy {
                    proxy::assign(&mut cfg, &e.id, selection)?;
                }
            }
            "model-availability" => {
                let disabled = e.disabled.ok_or_else(|| {
                    fail(Code::BAD_REQUEST, "Specify whether to disable the model")
                })?;
                if CLIS.contains(&p.as_str()) || !routing::valid_model(&e.model) {
                    return Err(fail(Code::BAD_REQUEST, "Specify a valid API model ID"));
                }
                let model = routing::normalized(&e.model);
                if disabled {
                    cfg.disabled_models
                        .entry(e.id.clone())
                        .or_default()
                        .insert(model);
                } else if let Some(models) = cfg.disabled_models.get_mut(&e.id) {
                    models.remove(&model);
                    if models.is_empty() {
                        cfg.disabled_models.remove(&e.id);
                    }
                }
            }
            "favorite" => {
                if CLIS.contains(&p.as_str()) {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Only API endpoints can be favorited.",
                    ));
                }
                list[i].favorite = e.favorite.unwrap_or(!list[i].favorite);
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
                cfg.disabled_models.remove(&e.id);
                cfg.auto_start_limits.remove(&e.id);
                cfg.log_settings.ignored_apis.remove(&e.id);
                remove_endpoint_api_keys(&mut cfg.api_keys, &e.id);
                cfg.proxies.remove(&e.id);
                cfg.api_keys.remove(&format!("proxy:{}", e.id));
                for key in &mut cfg.client_keys {
                    key.allowed_endpoints.retain(|id| id != &e.id);
                }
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
                if readings.len() > history::LIMIT {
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
    let keys_changed = credentials::changed(&s.config.lock().unwrap(), &cfg);
    if keys_changed {
        cfg = protect_credentials(cfg).await?;
    }
    let refresh_catalogs = (!cfg.priorities.is_empty()
        || !cfg.api_keys.is_empty()
        || cfg.connections.iter().any(|c| c.provider == "acp"))
        && matches!(
            e.action.as_str(),
            "priorities" | "add" | "update" | "proxy" | "save-proxy"
        );
    save(&s, Arc::new(cfg)).await?;
    if reset_metrics_for_update {
        s.clear_api_metrics(Some(&e.id)).await;
    }
    if matches!(
        e.action.as_str(),
        "delete" | "proxy" | "save-proxy" | "delete-proxy" | "update"
    ) {
        s.clients.lock().unwrap().clear();
    }
    if refresh_catalogs {
        s.catalog_wake.notify_one();
    }
    if e.action == "log-settings" {
        let max_entries = s.config.lock().unwrap().log_settings.max_entries;
        s.logs.lock().unwrap().truncate(max_entries);
        s.touch();
    }
    if e.action == "auto-start-limits" {
        let enabled = s.config.lock().unwrap().auto_start_limits.clone();
        s.auto_start_status
            .lock()
            .unwrap()
            .retain(|id, _| enabled.get(id) == Some(&true));
        s.auto_start_wake.notify_one();
        s.touch();
    }
    if e.action == "delete" {
        s.clear_api_metrics(Some(&e.id)).await;
        s.codex.lock().unwrap().remove(&e.id);
        s.auto_start_status.lock().unwrap().remove(&e.id);
        s.codex_unstarted.lock().unwrap().remove(&e.id);
        let removed = {
            let mut groups = s.groups.lock().unwrap();
            groups.remove(&e.id).map(|_| groups.clone())
        };
        if let Some(snapshot) = removed {
            let _ = tokio::task::spawn_blocking(move || accounts::save_agy_groups(&snapshot)).await;
        }
        s.touch();
    }
    if matches!(e.action.as_str(), "scheduler-settings" | "auto-rank") {
        let settings = s.config.lock().unwrap().scheduler.clone();
        s.scheduler.update_settings(settings);
        s.touch();
    }
    if e.action == "reading" {
        s.auto_start_wake.notify_one();
    }
    if e.provider == "agy" {
        s.agy_wake.notify_one();
    }
    if e.provider == "codex" {
        s.wake.notify_one();
    }
    if acp_touched
        || matches!(
            e.action.as_str(),
            "update" | "delete" | "proxy" | "save-proxy" | "delete-proxy"
        )
    {
        s.acp_wake.notify_one();
    }
    Ok(Code::NO_CONTENT)
}
async fn protect_credentials(mut cfg: Config) -> Result<Config, Failure> {
    tokio::task::spawn_blocking(move || credentials::protect(&mut cfg).map(|_| cfg))
        .await
        .map_err(|_| {
            fail(
                Code::INTERNAL_SERVER_ERROR,
                "Encryption task failed while protecting saved credentials. Try again.",
            )
        })?
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::NotFound => fail(
                Code::INTERNAL_SERVER_ERROR,
                "Could not find /usr/bin/systemd-creds to encrypt saved credentials. Ensure systemd is installed.",
            ),
            std::io::ErrorKind::PermissionDenied => fail(
                Code::INTERNAL_SERVER_ERROR,
                "Permission denied while running systemd-creds to encrypt saved credentials.",
            ),
            _ => fail(
                Code::INTERNAL_SERVER_ERROR,
                "Could not encrypt saved credentials with systemd-creds. Verify user credential support is available and try again.",
            ),
        })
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

const CODEX_SUBSCRIPTION_BASE: &str = "https://chatgpt.com/backend-api/codex";

fn codex_subscription_base() -> &'static str {
    static BASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BASE.get_or_init(|| {
        env::var("VIBEROUTER_CODEX_SUBSCRIPTION_BASE")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| CODEX_SUBSCRIPTION_BASE.to_owned())
    })
}

fn codex_oauth(headers: &HeaderMap) -> bool {
    bearer_key(headers).is_some() && headers.contains_key("chatgpt-account-id")
}

async fn relay_models(State(s): State<App>, req: Request) -> Result<Response, Failure> {
    let headers = req.headers();
    let claude = req.uri().path().starts_with("/claude/");
    let anthropic_client = claude || headers.contains_key("anthropic-version");
    let cfg = s.config.lock().unwrap().clone();
    let auth_key = api_keys::authorize_relay(&s, &cfg, headers, claude, true)?;
    let start = std::time::Instant::now();
    let client = if anthropic_client { "claude" } else { "codex" };
    let restricted_endpoints = auth_key
        .as_ref()
        .is_some_and(|k| !k.allowed_endpoints.is_empty());
    let has_saved_api = cfg.connections.iter().any(|c| {
        is_endpoint(&c.provider)
            && endpoint_ready(&cfg, c)
            && auth_key.as_ref().is_none_or(|k| k.allows_endpoint(&c.id))
    });
    let subscription_allowed = !restricted_endpoints
        && !cfg.priorities.get(client).copied().unwrap_or(false);
    let subscription = subscription_allowed && !anthropic_client && codex_oauth(headers);
    let log_path = path_for_log(req.uri().path()).to_owned();
    let mut native_catalog = None;
    if subscription {
        let response = codex_catalog(
            &s,
            &cfg,
            "global",
            headers,
            req.uri().query(),
            &log_path,
            !has_saved_api,
        )
        .await;
        if !has_saved_api {
            return response.map(codex_catalog_response);
        }
        if let Ok(response) = response {
            if response.status().is_success() {
                let body = Body::from_stream(response.bytes_stream());
                if let Ok(bytes) = axum::body::to_bytes(body, 4 * 1024 * 1024).await {
                    native_catalog = serde_json::from_slice::<Value>(&bytes)
                        .ok()
                        .filter(Value::is_object);
                }
            }
        }
    } else if subscription_allowed && anthropic_client {
        if !providers::claude::subscription_accounts(&cfg).is_empty() {
            native_catalog = Some(providers::claude::catalog_json());
        }
    } else if subscription_allowed {
        native_catalog = codex::local_catalog(&cfg);
        if native_catalog.is_none() {
            if let Some(auth) = codex::subscription_accounts(&cfg).into_iter().next() {
                let mut auth_headers = HeaderMap::new();
                if let (Ok(bearer), Ok(account)) = (
                    format!("Bearer {}", auth.access_token).parse(),
                    auth.account_id.parse(),
                ) {
                    auth_headers.insert("authorization", bearer);
                    auth_headers.insert("chatgpt-account-id", account);
                    if let Ok(response) =
                        codex_catalog(&s, &cfg, &auth.id, &auth_headers, req.uri().query(), &log_path, false)
                            .await
                    {
                        if response.status().is_success() {
                            let body = Body::from_stream(response.bytes_stream());
                            if let Ok(bytes) = axum::body::to_bytes(body, 4 * 1024 * 1024).await {
                                native_catalog = serde_json::from_slice::<Value>(&bytes)
                                    .ok()
                                    .filter(Value::is_object);
                                if let Some(catalog) = native_catalog.as_mut() {
                                    codex::filter_hidden_models(catalog);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let mut cfg = Config::clone(&cfg);
    if has_saved_api && !cfg.rules.iter().any(|rule| rule.catalog.is_some()) {
        models::discover_missing(&s, &mut cfg).await;
    }
    let mut ids = std::collections::BTreeMap::new();
    if let Some(native) = native_catalog.as_mut() {
        for (field, id_field) in [("models", "slug"), ("data", "id")] {
            if let Some(entries) = native[field].as_array_mut() {
                let mut seen = std::collections::HashSet::new();
                entries.retain(|entry| {
                    let Some(id) = entry[id_field].as_str() else {
                        return true;
                    };
                    let key = routing::normalized(id);
                    ids.entry(key.clone()).or_insert_with(|| id.to_owned());
                    seen.insert(key)
                });
            }
        }
    }
    if restricted_endpoints {
        if let Some(key) = auth_key.as_ref() {
            cfg.connections
                .retain(|c| !is_endpoint(&c.provider) || key.allows_endpoint(&c.id));
        }
    }
    for id in routing::advertised_models(&cfg) {
        ids.entry(routing::normalized(&id)).or_insert(id);
    }
    if let Some(key) = auth_key
        .as_ref()
        .filter(|k| !k.allowed_models.is_empty())
    {
        ids.retain(|_, id| api_keys::allows_model(&key.allowed_models, id));
        if let Some(native) = native_catalog.as_mut() {
            if let Some(entries) = native["models"].as_array_mut() {
                entries.retain(|entry| {
                    entry["slug"]
                        .as_str()
                        .is_none_or(|id| api_keys::allows_model(&key.allowed_models, id))
                });
            }
            if let Some(entries) = native["data"].as_array_mut() {
                entries.retain(|entry| {
                    entry["id"]
                        .as_str()
                        .is_none_or(|id| api_keys::allows_model(&key.allowed_models, id))
                });
            }
        }
    }
    let mut ids: Vec<_> = ids.into_values().collect();
    ids.sort_unstable();
    let data: Vec<_> = ids.into_iter().map(|id| {
        if anthropic_client {
            json!({"id":id,"type":"model","display_name":id,"created_at":"1970-01-01T00:00:00Z"})
        } else {
            json!({"id":id,"object":"model","created":0,"owned_by":"viberouter"})
        }
    }).collect();
    let log_provider = if anthropic_client {
        "anthropic"
    } else {
        "openai"
    };
    record_log(
        &s,
        logs::LogMeta {
            provider: log_provider,
            source_provider: log_provider,
            endpoint_id: None,
            subscription: false,
            kind: logs::Kind::Models,
            path: &log_path,
            status: Code::OK.as_u16(),
            ..Default::default()
        },
        "API catalog".into(),
        None,
        logs::LogDetail {
            protocol: Some("models"),
            subscription: Some(false),
            ..Default::default()
        },
        start,
    );
    if anthropic_client {
        Ok(Json(
            json!({"first_id":data.first().map(|m| &m["id"]),"last_id":data.last().map(|m| &m["id"]),"data":data,"has_more":false}),
        ).into_response())
    } else {
        let mut catalog = native_catalog.unwrap_or_else(|| json!({"models":[]}));
        catalog["object"] = json!("list");
        catalog["data"] = json!(data);
        Ok(Json(catalog).into_response())
    }
}

async fn codex_catalog(
    s: &App,
    cfg: &Config,
    proxy_scope: &str,
    headers: &HeaderMap,
    query: Option<&str>,
    log_path: &str,
    allow_cached: bool,
) -> Result<reqwest::Response, Failure> {
    let start = Instant::now();
    let client = proxy::client_for_request(s, cfg, proxy_scope, Some(headers))?;
    let mut url = reqwest::Url::parse(&format!("{}/models", codex_subscription_base())).unwrap();
    url.set_query(query);
    let mut upstream = client.get(url).timeout(std::time::Duration::from_secs(15));
    for name in [
        "authorization",
        "chatgpt-account-id",
        "originator",
        "user-agent",
        "if-none-match",
    ] {
        if name != "if-none-match" || allow_cached {
            if let Some(value) = headers.get(name) {
                upstream = upstream.header(name, value);
            }
        }
    }
    let response = upstream
        .send()
        .await
        .map_err(|err| classify_reqwest_error(&err, "loading the Codex subscription catalog"));
    let error = response
        .as_ref()
        .err()
        .map(|(_, msg)| logs::truncate_error(msg));
    let request_id = response.as_ref().ok().and_then(|r| {
        r.headers()
            .get("x-request-id")
            .or_else(|| r.headers().get("request-id"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });
    record_log(
        s,
        logs::LogMeta {
            provider: "openai",
            source_provider: "codex",
            endpoint_id: None,
            subscription: true,
            kind: logs::Kind::Models,
            path: log_path,
            status: response
                .as_ref()
                .map_or_else(|(code, _)| *code, reqwest::Response::status)
                .as_u16(),
            ..Default::default()
        },
        "ChatGPT subscription".into(),
        None,
        logs::LogDetail {
            protocol: Some("models"),
            subscription: Some(true),
            ttfb_ms: response
                .is_ok()
                .then(|| start.elapsed().as_micros() as f64 / 1000.0),
            error,
            request_id,
            ..Default::default()
        },
        start,
    );
    response
}

fn codex_catalog_response(response: reqwest::Response) -> Response {
    let mut result = Response::builder().status(response.status());
    for name in [
        "content-type",
        "content-encoding",
        "etag",
        "x-models-etag",
        "x-request-id",
    ] {
        if let Some(value) = response.headers().get(name) {
            result = result.header(name, value);
        }
    }
    result
        .body(Body::from_stream(response.bytes_stream()))
        .unwrap()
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
                .map(str::to_owned)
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
    let cfg = s.config.lock().unwrap().clone();
    let auth_key = if !session {
        api_keys::authorize_relay(&s, &cfg, req.headers(), claude_client, false)?
    } else {
        None
    };
    let client_key_id = auth_key.as_ref().map(|k| k.id.as_str());
    let restricted_endpoints = auth_key
        .as_ref()
        .is_some_and(|k| !k.allowed_endpoints.is_empty());
    let messages = is_messages(path);
    let native = if messages { "anthropic" } else { "openai" };
    let client_name = if messages { "claude" } else { "codex" };
    let api_first = cfg.priorities.get(client_name).copied();
    let explicit_passthrough = req
        .headers()
        .get("x-viberouter-passthrough")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"));
    let subscription = if session || restricted_endpoints || api_first == Some(true) {
        None
    } else if messages && claude_oauth(req.headers()) {
        Some(RelayTarget::subscription(
            providers::claude::subscription_base(),
            "Claude subscription",
            native,
        ))
    } else if path == "/v1/responses" && codex_oauth(req.headers()) {
        Some(RelayTarget::subscription(
            codex_subscription_base(),
            "ChatGPT subscription",
            native,
        ))
    } else {
        None
    };
    let local_codex_accounts = if !session
        && !restricted_endpoints
        && !explicit_passthrough
        && api_first != Some(true)
        && !messages
    {
        codex::subscription_accounts(&cfg)
    } else {
        Vec::new()
    };
    let local_claude_accounts = if !session
        && !restricted_endpoints
        && !explicit_passthrough
        && api_first != Some(true)
        && messages
        && subscription.is_none()
    {
        providers::claude::subscription_accounts(&cfg)
    } else {
        Vec::new()
    };
    let mut saved_apis = cfg.connections.iter().filter(|c| {
        is_endpoint(&c.provider)
            && endpoint_ready(&cfg, c)
            && auth_key.as_ref().is_none_or(|k| k.allows_endpoint(&c.id))
    });
    let first_api = saved_apis.next();
    if !session
        && (auth_key.is_some()
            || first_api.is_some()
            || api_first == Some(true)
            || (!local_codex_accounts.is_empty()
                && (req.method() == axum::http::Method::POST
                    || req.method() == axum::http::Method::GET))
            || (!local_claude_accounts.is_empty() && req.method() == axum::http::Method::POST))
    {
        if req.method() == axum::http::Method::GET {
            if auth_key
                .as_ref()
                .is_some_and(api_keys::AuthorizedKey::has_restrictions)
            {
                return Err(fail(
                    Code::UPGRADE_REQUIRED,
                    "Use HTTP POST for restricted API keys",
                ));
            }
            if explicit_passthrough {
                if let Some(sub) = subscription {
                    return forward(&s, &cfg, req, sub, None, client_key_id)
                        .await?
                        .respond()
                        .await;
                }
            }
            let ws_candidates = build_ws_candidates(
                &cfg,
                &s,
                &local_codex_accounts,
                auth_key.as_ref(),
                api_first,
                now(),
            );
            if !ws_candidates.is_empty() {
                let signal = scheduler::affinity::extract_session_signal(req.headers(), None);
                let allowed_eps = auth_key
                    .as_ref()
                    .filter(|k| !k.allowed_endpoints.is_empty())
                    .map(|k| k.allowed_endpoints.as_slice());
                let ctx = scheduler::eligibility::SelectContext {
                    provider: "openai",
                    model: "*",
                    session: signal.as_ref(),
                    allowed_endpoints: allowed_eps,
                    allowed_models: None,
                    excluded_ids: &[],
                    now_ms: now(),
                };
                let select_res = s.scheduler.select(ws_candidates, &ctx, &cfg.scheduler);
                if let Some(chosen) = select_res.selected {
                    let route_ctx = RouteLogContext::from_decision(&select_res.decision, &chosen.id);
                let _guard = s.scheduler.acquire_inflight(&chosen.id);
                let start = Instant::now();
                let result = match chosen.kind {
                    scheduler::eligibility::TargetKind::CodexSubscription => {
                        if let Some(auth) =
                            local_codex_accounts.iter().find(|a| a.id == chosen.id)
                        {
                            let mut target = RelayTarget::local_codex(auth);
                            target.route = Some(&route_ctx);
                            forward(&s, &cfg, req, target, None, client_key_id).await
                        } else {
                            Err(fail(Code::SERVICE_UNAVAILABLE, "Codex account unavailable"))
                        }
                    }
                    scheduler::eligibility::TargetKind::ApiEndpoint => {
                        if let Some(ep) = cfg.connections.iter().find(|c| c.id == chosen.id) {
                            let mut target = RelayTarget::api(&cfg, ep);
                            target.route = Some(&route_ctx);
                            forward(&s, &cfg, req, target, None, client_key_id).await
                        } else {
                            Err(fail(Code::SERVICE_UNAVAILABLE, "API endpoint unavailable"))
                        }
                    }
                    _ => Err(fail(Code::UPGRADE_REQUIRED, "Use HTTP POST for this provider")),
                };
                    let ms = start.elapsed().as_secs_f64() * 1000.0;
                    let is_pooled = matches!(
                        chosen.kind,
                        scheduler::eligibility::TargetKind::CodexSubscription
                    );
                    match &result {
                        Ok(fwd)
                            if fwd.upstream.status() == Code::SWITCHING_PROTOCOLS
                                || fwd.upstream.status().is_success() =>
                        {
                            s.scheduler.record_outcome(
                                &chosen.id,
                                true,
                                Some(ms),
                                Some(fwd.upstream.status().as_u16()),
                                None,
                                None,
                                None,
                                is_pooled,
                                &cfg.scheduler.cooldown,
                                now(),
                            );
                        }
                        Ok(fwd) => {
                            let ra = scheduler::health::parse_retry_after(
                                fwd.upstream.headers(),
                                now(),
                            );
                            s.scheduler.record_outcome(
                                &chosen.id,
                                false,
                                Some(ms),
                                Some(fwd.upstream.status().as_u16()),
                                None,
                                None,
                                ra,
                                is_pooled,
                                &cfg.scheduler.cooldown,
                                now(),
                            );
                        }
                        Err((code, msg)) => {
                            let class = if *code == Code::GATEWAY_TIMEOUT || code.is_server_error() {
                                Some(scheduler::health::ErrorClass::Network)
                            } else {
                                None
                            };
                            s.scheduler.record_outcome(
                                &chosen.id,
                                false,
                                Some(ms),
                                Some(code.as_u16()),
                                class,
                                Some(msg.as_ref()),
                                None,
                                is_pooled,
                                &cfg.scheduler.cooldown,
                                now(),
                            );
                        }
                    }
                    return result?.respond().await;
                }
            }
            if let Some(sub) = subscription {
                return forward(&s, &cfg, req, sub, None, client_key_id)
                    .await?
                    .respond()
                    .await;
            }
            return Err(fail(
                Code::UPGRADE_REQUIRED,
                "Use HTTP POST for per-request model routing",
            ));
        }
        return relay_for_model(
            &s,
            cfg,
            req,
            subscription,
            local_codex_accounts,
            local_claude_accounts,
            explicit_passthrough,
            auth_key.as_ref(),
        )
        .await;
    }
    if let Some(subscription) = subscription {
        return forward(&s, &cfg, req, subscription, None, client_key_id)
            .await?
            .respond()
            .await;
    }
    if !session && api_first == Some(false) {
        return Err(fail(
            Code::UNAUTHORIZED,
            "Sign in to use the subscription or save an API key",
        ));
    }
    let endpoint = cfg
        .connections
        .iter()
        .find(|c| {
            if let Some(id) = target.as_deref() {
                c.id == id
                    && (c.provider == native || c.provider == "acp")
                    && cfg.rules.iter().any(|rule| rule.endpoint == id)
                    && endpoint_ready(&cfg, c)
            } else {
                c.provider == native && c.active
            }
        })
        .ok_or_else(|| {
            fail(
                Code::SERVICE_UNAVAILABLE,
                "Add an API endpoint or save an API key in APIs",
            )
        })?;

    if endpoint.provider == "acp" {
        if req.method() == axum::http::Method::GET {
            return Err(fail(
                Code::UPGRADE_REQUIRED,
                "Use HTTP POST for ACP endpoints",
            ));
        }
        let (parts, body) = req.into_parts();
        let body = read_relay_body(body).await?;
        let (input, model) = model_request(&body)?;
        if routing::model_disabled(&cfg, &endpoint.id, &model) {
            return Err(fail(
                Code::NOT_FOUND,
                "This model is disabled on the selected API endpoint",
            ));
        }
        return acp_client::relay(
            &s,
            &cfg,
            endpoint,
            parts.uri.path(),
            &input,
            &model,
            client_key_id,
            None,
        )
        .await;
    }

    let restricted = cfg.disabled_models.contains_key(&endpoint.id);
    let mut input = None;
    let req = if req.method() == axum::http::Method::GET {
        if restricted {
            return Err(fail(
                Code::UPGRADE_REQUIRED,
                "Use HTTP POST to apply model availability",
            ));
        }
        req
    } else if restricted
        || (!req.headers().contains_key(header::CONTENT_ENCODING)
            && req
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|v| v.as_bytes().starts_with(b"application/json")))
    {
        let (parts, body) = req.into_parts();
        let body = read_relay_body(body).await?;
        match model_request(&body) {
            Ok((value, model)) => {
                if routing::model_disabled(&cfg, &endpoint.id, &model) {
                    return Err(fail(
                        Code::NOT_FOUND,
                        "This model is disabled on the selected API endpoint",
                    ));
                }
                input = Some((value, model, body.clone()));
            }
            Err(err) if restricted => return Err(err),
            Err(_) => {}
        }
        Request::from_parts(parts, Body::from(body))
    } else {
        req
    };
    let routed = input
        .as_ref()
        .map(|(value, model, body)| (value, model.as_str(), body));
    forward(
        &s,
        &cfg,
        req,
        RelayTarget::api(&cfg, endpoint),
        routed,
        client_key_id,
    )
    .await?
    .respond()
    .await
}

fn is_messages(path: &str) -> bool {
    path.starts_with("/claude/") || matches!(path, "/v1/messages" | "/v1/messages/count_tokens")
}

#[derive(Default)]
struct RouteLogContext {
    account_id: Option<String>,
    strategy: Option<String>,
    reason: Option<String>,
    fallback_from: Option<String>,
    shadow_selected_id: Option<String>,
    shadow_reason: Option<String>,
    affinity_hit: bool,
    session_key: Option<String>,
    attempt: Option<u32>,
    allow_sse_peek: bool,
}

impl RouteLogContext {
    fn from_decision(d: &scheduler::decision::RoutingDecision, target_id: &str) -> Self {
        Self {
            account_id: Some(target_id.to_owned()),
            strategy: Some(d.strategy.as_str().to_owned()),
            reason: Some(d.reason.clone()),
            fallback_from: d.fallback_from.clone(),
            shadow_selected_id: d.shadow_selected_id.clone(),
            shadow_reason: d.shadow_reason.clone(),
            affinity_hit: d.affinity_hit,
            session_key: d.session_key.clone(),
            attempt: None,
            allow_sse_peek: false,
        }
    }
}

struct RelayTarget<'a> {
    base: &'a str,
    label: &'a str,
    provider: &'a str,
    key_id: Option<&'a str>,
    key: Option<&'a str>,
    chatgpt_account_id: Option<&'a str>,
    proxy: &'a str,
    endpoint_id: Option<&'a str>,
    subscription: bool,
    local_codex: bool,
    claude_oauth_account: bool,
    claude_profile_id: Option<&'a str>,
    route: Option<&'a RouteLogContext>,
}

impl<'a> RelayTarget<'a> {
    fn api(cfg: &'a Config, endpoint: &'a Connection) -> Self {
        let (key_id, key) = endpoint_api_keys(cfg, endpoint)
            .into_iter()
            .next()
            .unwrap_or((None, ""));
        Self::api_with_key(endpoint, key_id, (!key.is_empty()).then_some(key))
    }

    fn api_with_key(
        endpoint: &'a Connection,
        key_id: Option<&'a str>,
        key: Option<&'a str>,
    ) -> Self {
        Self {
            base: &endpoint.url,
            label: &endpoint.label,
            provider: &endpoint.provider,
            key_id,
            key,
            chatgpt_account_id: None,
            proxy: &endpoint.id,
            endpoint_id: Some(&endpoint.id),
            subscription: false,
            local_codex: false,
            claude_oauth_account: false,
            claude_profile_id: None,
            route: None,
        }
    }

    fn subscription(base: &'a str, label: &'a str, provider: &'a str) -> Self {
        Self {
            base,
            label,
            provider,
            key_id: None,
            key: None,
            chatgpt_account_id: None,
            proxy: "global",
            endpoint_id: None,
            subscription: true,
            local_codex: false,
            claude_oauth_account: false,
            claude_profile_id: None,
            route: None,
        }
    }

    fn local_codex(auth: &'a codex::SubscriptionAuth) -> Self {
        Self {
            base: codex_subscription_base(),
            label: &auth.label,
            provider: "openai",
            key_id: None,
            key: Some(&auth.access_token),
            chatgpt_account_id: Some(&auth.account_id),
            proxy: &auth.id,
            endpoint_id: None,
            subscription: true,
            local_codex: true,
            claude_oauth_account: false,
            claude_profile_id: None,
            route: None,
        }
    }

    fn local_claude(auth: &'a providers::claude::ClaudeSubscriptionAuth) -> Self {
        Self {
            base: providers::claude::subscription_base(),
            label: &auth.label,
            provider: "anthropic",
            key_id: None,
            key: Some(&auth.access_token),
            chatgpt_account_id: None,
            proxy: &auth.id,
            endpoint_id: None,
            subscription: true,
            local_codex: false,
            claude_oauth_account: true,
            claude_profile_id: Some(&auth.id),
            route: None,
        }
    }
}

async fn read_relay_body(body: Body) -> Result<axum::body::Bytes, Failure> {
    axum::body::to_bytes(body, 32 * 1024 * 1024)
        .await
        .map_err(|_| {
            fail(
                Code::PAYLOAD_TOO_LARGE,
                "Could not read the request within 32 MiB",
            )
        })
}

fn model_request(body: &[u8]) -> Result<(Value, String), Failure> {
    let input: Value = serde_json::from_slice(body)
        .map_err(|_| fail(Code::BAD_REQUEST, "Expected a JSON model request"))?;
    let model = input["model"]
        .as_str()
        .filter(|id| routing::valid_model(id))
        .ok_or_else(|| fail(Code::BAD_REQUEST, "Specify a valid model ID"))?
        .to_owned();
    Ok((input, model))
}

enum Attempt {
    Forwarded(Forwarded),
    Direct(Response),
}

impl Attempt {
    fn is_success(&self) -> bool {
        match self {
            Self::Forwarded(f) => f.upstream.status().is_success(),
            Self::Direct(r) => r.status().is_success(),
        }
    }

    async fn respond(self) -> Result<Response, Failure> {
        match self {
            Self::Forwarded(f) => f.respond().await,
            Self::Direct(r) => Ok(r),
        }
    }
}

fn quota_snapshot_for_account(cfg: &Config, id: &str, now_ms: u64) -> scheduler::quota::QuotaSnapshot {
    cfg.connections
        .iter()
        .find(|c| c.id == id)
        .map(|c| scheduler::quota::from_readings(&c.readings, now_ms))
        .unwrap_or_else(scheduler::quota::QuotaSnapshot::unknown)
}

fn build_ws_candidates(
    cfg: &Config,
    s: &App,
    local_codex_accounts: &[codex::SubscriptionAuth],
    auth_key: Option<&api_keys::AuthorizedKey>,
    api_first: Option<bool>,
    now_ms: u64,
) -> Vec<scheduler::eligibility::Candidate> {
    let mut out = Vec::new();
    let mut idx = 0usize;
    let restricted_endpoints = auth_key.is_some_and(|k| !k.allowed_endpoints.is_empty());
    let mut push_codex = |out: &mut Vec<scheduler::eligibility::Candidate>| {
        if !restricted_endpoints {
            for auth in local_codex_accounts {
                let policy = cfg.scheduler.policy_for(&auth.id);
                out.push(scheduler::eligibility::Candidate {
                    id: auth.id.clone(),
                    label: auth.label.clone(),
                    provider: "codex".into(),
                    kind: scheduler::eligibility::TargetKind::CodexSubscription,
                    upstream_model: "*".into(),
                    proxy_scope: Some(auth.id.clone()),
                    favorite: false,
                    tier: policy.tier,
                    weight: policy.weight,
                    quota: quota_snapshot_for_account(cfg, &auth.id, now_ms),
                    latency_ms: None,
                    degraded: false,
                    cooldown_until: None,
                    in_flight: 0,
                    manual_index: idx,
                });
                idx += 1;
            }
        }
    };
    let push_apis = |out: &mut Vec<scheduler::eligibility::Candidate>| {
        let ready_api_count = cfg
            .connections
            .iter()
            .filter(|ep| {
                is_endpoint(&ep.provider)
                    && endpoint_ready(cfg, ep)
                    && auth_key.is_none_or(|k| k.allows_endpoint(&ep.id))
            })
            .count();
        // GET /v1/responses does not include the requested model yet; only allow
        // WebSocket upgrades directly to an API endpoint when there is a single
        // unambiguous ready endpoint.
        if ready_api_count != 1 {
            return;
        }
        let metrics = s.metrics.lock().unwrap();
        for (pos, ep) in cfg.connections.iter().enumerate() {
            if ep.provider != "openai" || !endpoint_ready(cfg, ep) {
                continue;
            }
            if cfg.disabled_models.contains_key(&ep.id) {
                continue;
            }
            if auth_key.is_some_and(|k| !k.allows_endpoint(&ep.id)) {
                continue;
            }
            let policy = cfg.scheduler.policy_for(&ep.id);
            let m = metrics.get(&ep.id);
            out.push(scheduler::eligibility::Candidate {
                id: ep.id.clone(),
                label: ep.label.clone(),
                provider: ep.provider.clone(),
                kind: scheduler::eligibility::TargetKind::ApiEndpoint,
                upstream_model: "*".into(),
                proxy_scope: Some(ep.id.clone()),
                favorite: ep.favorite,
                tier: policy.tier,
                weight: policy.weight,
                quota: scheduler::quota::QuotaSnapshot::unknown(),
                latency_ms: m.and_then(|x| x.ewma_ms),
                degraded: m.is_some_and(|x| x.is_degraded(now_ms)),
                cooldown_until: None,
                in_flight: 0,
                manual_index: pos,
            });
        }
    };
    if api_first == Some(true) {
        push_apis(&mut out);
        push_codex(&mut out);
    } else {
        push_codex(&mut out);
        push_apis(&mut out);
    }
    out
}

fn is_sse_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"))
}

fn is_sse_pre_content_error(chunk: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(chunk).ok()?;
    let mut saw_error_event = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(ev) = trimmed.strip_prefix("event:") {
            let name = ev.trim();
            if name == "error" || name == "response.failed" {
                saw_error_event = true;
            } else if name.contains("delta")
                || name == "content_block_start"
                || name == "response.output_text.delta"
                || name == "message_start"
            {
                return None;
            }
        } else if let Some(data) = trimmed.strip_prefix("data:") {
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(payload) {
                let kind = val.get("type").and_then(Value::as_str);
                if saw_error_event || matches!(kind, Some("error" | "response.failed")) {
                    let msg = val
                        .pointer("/error/message")
                        .or_else(|| val.pointer("/response/error/message"))
                        .or_else(|| val.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("upstream SSE error before first content token");
                    return Some(msg.to_owned());
                }
                if val.get("error").is_some_and(|e| !e.is_null()) && kind.is_none() {
                    let msg = val
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("upstream SSE error");
                    return Some(msg.to_owned());
                }
                if matches!(
                    kind,
                    Some(
                        "content_block_delta"
                            | "response.output_text.delta"
                            | "content_block_start"
                            | "message_start"
                    )
                ) || val
                    .pointer("/choices/0/delta/content")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    return None;
                }
            }
        }
    }
    saw_error_event.then(|| "upstream SSE error event".to_owned())
}

async fn peek_sse_response(
    response: reqwest::Response,
) -> Result<reqwest::Response, (Code, String)> {
    use futures_util::StreamExt;
    let raw: axum::http::Response<reqwest::Body> = response.into();
    let (parts, body) = raw.into_parts();
    let mut stream = reqwest::Response::from(axum::http::Response::new(body)).bytes_stream();
    let first = tokio::time::timeout(std::time::Duration::from_secs(30), stream.next())
        .await
        .map_err(|_| {
            (
                Code::GATEWAY_TIMEOUT,
                "Timed out waiting for first SSE chunk".into(),
            )
        })?;
    match first {
        None => Err((
            Code::BAD_GATEWAY,
            "Empty SSE stream before first chunk".into(),
        )),
        Some(Err(err)) => Err((
            Code::BAD_GATEWAY,
            format!("SSE stream failed before first chunk: {err}"),
        )),
        Some(Ok(bytes)) => {
            if let Some(msg) = is_sse_pre_content_error(&bytes) {
                return Err((Code::BAD_GATEWAY, msg));
            }
            let combined =
                futures_util::stream::once(async move { Ok::<_, reqwest::Error>(bytes) })
                    .chain(stream);
            let rebuilt = axum::http::Response::from_parts(parts, reqwest::Body::wrap_stream(combined));
            Ok(reqwest::Response::from(rebuilt))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn relay_for_model(
    s: &App,
    mut cfg: Arc<Config>,
    req: Request,
    subscription: Option<RelayTarget<'_>>,
    local_codex_accounts: Vec<codex::SubscriptionAuth>,
    local_claude_accounts: Vec<providers::claude::ClaudeSubscriptionAuth>,
    explicit_passthrough: bool,
    auth_key: Option<&api_keys::AuthorizedKey>,
) -> Result<Response, Failure> {
    let client_key_id = auth_key.map(|k| k.id.as_str());
    let restricted_endpoints = auth_key.is_some_and(|k| !k.allowed_endpoints.is_empty());
    let (parts, body) = req.into_parts();
    let body = read_relay_body(body).await?;
    let parsed_request = model_request(&body);
    if let Some(key) = auth_key {
        let (input, model) = match &parsed_request {
            Ok(pair) => pair,
            Err(error) => return Err(error.clone()),
        };
        if !api_keys::allows_model(&key.allowed_models, model) {
            return Err(fail(
                Code::FORBIDDEN,
                format!("API key is not allowed to use model {model}"),
            ));
        }
        api_keys::check_max_tokens(key.max_tokens_per_request, input)?;
    }
    let session_signal = scheduler::affinity::extract_session_signal(
        &parts.headers,
        parsed_request.as_ref().ok().map(|(v, _)| v),
    );
    let mut last_attempt = None;
    let mut attempt_num: u32 = 0;
    let should_try_sub_first = !restricted_endpoints;
    if should_try_sub_first {
        if let Some(mut sub) = subscription {
            attempt_num += 1;
            let sub_route = RouteLogContext {
                attempt: Some(attempt_num),
                ..Default::default()
            };
            sub.route = Some(&sub_route);
            let req = Request::from_parts(parts.clone(), Body::from(body.clone()));
            let attempt = forward(s, &cfg, req, sub, None, client_key_id)
                .await
                .map(Attempt::Forwarded);
            match &attempt {
                Ok(Attempt::Forwarded(f)) if f.upstream.status().is_success() => {
                    return attempt?.respond().await;
                }
                Ok(Attempt::Forwarded(f)) => {
                    let class = scheduler::health::classify_status(
                        f.upstream.status().as_u16(),
                        true,
                    );
                    if !scheduler::health::is_retryable(class) || explicit_passthrough {
                        return attempt?.respond().await;
                    }
                }
                Err(_) if explicit_passthrough => return attempt?.respond().await,
                _ => {}
            }
            last_attempt = Some(attempt);
        }
    }
    let (input, model) = match parsed_request {
        Ok(request) => request,
        Err(error) => return last_attempt.unwrap_or(Err(error))?.respond().await,
    };
    let count_tokens = parts.uri.path().ends_with("/count_tokens");
    let messages = is_messages(parts.uri.path());
    let now_ms = now();
    let allowed_eps = auth_key
        .filter(|k| !k.allowed_endpoints.is_empty())
        .map(|k| k.allowed_endpoints.as_slice());
    let allowed_models = auth_key
        .filter(|k| !k.allowed_models.is_empty())
        .map(|k| k.allowed_models.as_slice());

    // Build unified subscription pool candidates (Codex or Claude).
    if !count_tokens && !restricted_endpoints && !explicit_passthrough {
        let mut pool_candidates = Vec::new();
        if !messages && !local_codex_accounts.is_empty() {
            let api_first = cfg.priorities.get("codex").copied();
            let has_api_match = {
                let metrics = s.metrics.lock().unwrap();
                !routing::apis_for_model(&cfg, &metrics, &model, now_ms).is_empty()
            };
            let resolved_model = codex::matches_model(&cfg, &model).unwrap_or_else(|| model.clone());
            for (idx, auth) in local_codex_accounts.iter().enumerate() {
                let eligible = if auth.models.is_empty() {
                    !has_api_match || api_first == Some(false)
                } else {
                    codex::matches_account_model(auth, &model)
                };
                if eligible {
                    let policy = cfg.scheduler.policy_for(&auth.id);
                    pool_candidates.push(scheduler::eligibility::Candidate {
                        id: auth.id.clone(),
                        label: auth.label.clone(),
                        provider: "codex".into(),
                        kind: scheduler::eligibility::TargetKind::CodexSubscription,
                        upstream_model: resolved_model.clone(),
                        proxy_scope: Some(auth.id.clone()),
                        favorite: false,
                        tier: policy.tier,
                        weight: policy.weight,
                        quota: quota_snapshot_for_account(&cfg, &auth.id, now_ms),
                        latency_ms: None,
                        degraded: false,
                        cooldown_until: None,
                        in_flight: 0,
                        manual_index: idx,
                    });
                }
            }
        } else if messages && !local_claude_accounts.is_empty() {
            for (idx, auth) in local_claude_accounts.iter().enumerate() {
                let policy = cfg.scheduler.policy_for(&auth.id);
                pool_candidates.push(scheduler::eligibility::Candidate {
                    id: auth.id.clone(),
                    label: auth.label.clone(),
                    provider: "claude".into(),
                    kind: scheduler::eligibility::TargetKind::ClaudeSubscription,
                    upstream_model: model.clone(),
                    proxy_scope: Some(auth.id.clone()),
                    favorite: false,
                    tier: policy.tier,
                    weight: policy.weight,
                    quota: quota_snapshot_for_account(&cfg, &auth.id, now_ms),
                    latency_ms: None,
                    degraded: false,
                    cooldown_until: None,
                    in_flight: 0,
                    manual_index: idx,
                });
            }
        }

        if !pool_candidates.is_empty() {
            let mut excluded = Vec::new();
            let total_pool = pool_candidates.len();
            let pool_provider = if messages { "claude" } else { "codex" };
            for attempt_idx in 0..total_pool {
                let ctx = scheduler::eligibility::SelectContext {
                    provider: pool_provider,
                    model: &model,
                    session: session_signal.as_ref(),
                    allowed_endpoints: allowed_eps,
                    allowed_models,
                    excluded_ids: &excluded,
                    now_ms: now(),
                };
                let sel = s
                    .scheduler
                    .select(pool_candidates.clone(), &ctx, &cfg.scheduler);
                let Some(chosen) = sel.selected else {
                    break;
                };
                let has_more = sel.ordered.len() > 1 || attempt_idx + 1 < total_pool;
                attempt_num += 1;
                let mut route_ctx = RouteLogContext::from_decision(&sel.decision, &chosen.id);
                route_ctx.attempt = Some(attempt_num);
                route_ctx.allow_sse_peek = has_more;
                let _guard = s.scheduler.acquire_inflight(&chosen.id);
                let start = Instant::now();
                let req = Request::from_parts(parts.clone(), Body::empty());
                let raw_attempt = match chosen.kind {
                    scheduler::eligibility::TargetKind::CodexSubscription => {
                        let Some(auth) = local_codex_accounts.iter().find(|a| a.id == chosen.id)
                        else {
                            excluded.push(chosen.id);
                            continue;
                        };
                        let mut target = RelayTarget::local_codex(auth);
                        target.route = Some(&route_ctx);
                        forward(
                            s,
                            &cfg,
                            req,
                            target,
                            Some((&input, chosen.upstream_model.as_str(), &body)),
                            client_key_id,
                        )
                        .await
                    }
                    scheduler::eligibility::TargetKind::ClaudeSubscription => {
                        let Some(auth) = local_claude_accounts.iter().find(|a| a.id == chosen.id)
                        else {
                            excluded.push(chosen.id);
                            continue;
                        };
                        let mut target = RelayTarget::local_claude(auth);
                        target.route = Some(&route_ctx);
                        forward(
                            s,
                            &cfg,
                            req,
                            target,
                            Some((&input, chosen.upstream_model.as_str(), &body)),
                            client_key_id,
                        )
                        .await
                    }
                    _ => unreachable!(),
                };
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                match raw_attempt {
                    Ok(fwd) if fwd.upstream.status().is_success() => {
                        s.scheduler.record_outcome(
                            &chosen.id,
                            true,
                            Some(ms),
                            Some(fwd.upstream.status().as_u16()),
                            None,
                            None,
                            None,
                            true,
                            &cfg.scheduler.cooldown,
                            now(),
                        );
                        return fwd.respond().await;
                    }
                    Ok(fwd) => {
                        let status = fwd.upstream.status().as_u16();
                        let ra =
                            scheduler::health::parse_retry_after(fwd.upstream.headers(), now());
                        let class = s.scheduler.record_outcome(
                            &chosen.id,
                            false,
                            Some(ms),
                            Some(status),
                            None,
                            None,
                            ra,
                            true,
                            &cfg.scheduler.cooldown,
                            now(),
                        );
                        let retryable = class.is_some_and(scheduler::health::is_retryable);
                        last_attempt = Some(Ok(Attempt::Forwarded(fwd)));
                        if !retryable {
                            return last_attempt.unwrap()?.respond().await;
                        }
                        excluded.push(chosen.id);
                    }
                    Err((code, msg)) => {
                        let class = if msg.starts_with("SSE:") {
                            Some(scheduler::health::ErrorClass::PreFirstByteStream)
                        } else if code == Code::GATEWAY_TIMEOUT || code.is_server_error() {
                            Some(scheduler::health::ErrorClass::Network)
                        } else {
                            None
                        };
                        s.scheduler.record_outcome(
                            &chosen.id,
                            false,
                            Some(ms),
                            Some(code.as_u16()),
                            class,
                            Some(msg.strip_prefix("SSE:").unwrap_or(msg.as_ref())),
                            None,
                            true,
                            &cfg.scheduler.cooldown,
                            now(),
                        );
                        last_attempt = Some(Err((code, msg)));
                        excluded.push(chosen.id);
                    }
                }
            }
        }
    }

    let mut tried = std::collections::HashSet::new();
    for discover in [false, true] {
        if discover {
            models::discover_missing(s, Arc::make_mut(&mut cfg)).await;
        }
        let metrics = s.metrics.lock().unwrap().clone();
        let api_matches = routing::apis_for_model(&cfg, &metrics, &model, now());
        let mut api_candidates = Vec::new();
        let mut upstream_by_id: HashMap<String, (&Connection, String)> = HashMap::new();
        for (pos, (endpoint, upstream_model)) in api_matches.into_iter().enumerate() {
            if auth_key.is_some_and(|k| !k.allows_endpoint(&endpoint.id)) {
                continue;
            }
            if (count_tokens && matches!(endpoint.provider.as_str(), "openai" | "acp"))
                || tried.contains(&endpoint.id)
            {
                continue;
            }
            let policy = cfg.scheduler.policy_for(&endpoint.id);
            let m = metrics.get(&endpoint.id);
            api_candidates.push(scheduler::eligibility::Candidate {
                id: endpoint.id.clone(),
                label: endpoint.label.clone(),
                provider: endpoint.provider.clone(),
                kind: scheduler::eligibility::TargetKind::ApiEndpoint,
                upstream_model: upstream_model.to_owned(),
                proxy_scope: Some(endpoint.id.clone()),
                favorite: endpoint.favorite,
                tier: policy.tier,
                weight: policy.weight,
                quota: scheduler::quota::QuotaSnapshot::unknown(),
                latency_ms: m.and_then(|x| x.ewma_ms),
                degraded: m.is_some_and(|x| x.is_degraded(now())),
                cooldown_until: None,
                in_flight: 0,
                manual_index: pos,
            });
            upstream_by_id.insert(endpoint.id.clone(), (endpoint, upstream_model.to_owned()));
        }

        let mut excluded: Vec<String> = tried.iter().cloned().collect();
        let total_apis = api_candidates.len();
        for attempt_idx in 0..total_apis {
            let ctx = scheduler::eligibility::SelectContext {
                provider: if messages { "anthropic" } else { "openai" },
                model: &model,
                session: session_signal.as_ref(),
                allowed_endpoints: allowed_eps,
                allowed_models,
                excluded_ids: &excluded,
                now_ms: now(),
            };
            let sel = s
                .scheduler
                .select(api_candidates.clone(), &ctx, &cfg.scheduler);
            let Some(chosen) = sel.selected else {
                break;
            };
            let Some(&(endpoint, ref upstream_model)) = upstream_by_id.get(&chosen.id) else {
                excluded.push(chosen.id);
                continue;
            };
            tried.insert(chosen.id.clone());
            excluded.push(chosen.id.clone());
            let has_more = sel.ordered.len() > 1 || attempt_idx + 1 < total_apis;
            let mut route_ctx = RouteLogContext::from_decision(&sel.decision, &chosen.id);
            route_ctx.allow_sse_peek = has_more;
            let _guard = s.scheduler.acquire_inflight(&chosen.id);
            let start = Instant::now();
            let attempt = if endpoint.provider == "acp" {
                attempt_num += 1;
                route_ctx.attempt = Some(attempt_num);
                acp_client::relay(
                    s,
                    &cfg,
                    endpoint,
                    parts.uri.path(),
                    &input,
                    upstream_model,
                    client_key_id,
                    Some(&route_ctx),
                )
                .await
                .map(Attempt::Direct)
            } else {
                let mut keys = endpoint_api_keys(&cfg, endpoint);
                if keys.is_empty() {
                    attempt_num += 1;
                    route_ctx.attempt = Some(attempt_num);
                    let req = Request::from_parts(parts.clone(), Body::empty());
                    let mut target = RelayTarget::api(&cfg, endpoint);
                    target.route = Some(&route_ctx);
                    forward(
                        s,
                        &cfg,
                        req,
                        target,
                        Some((&input, upstream_model.as_str(), &body)),
                        client_key_id,
                    )
                    .await
                    .map(Attempt::Forwarded)
                } else {
                    let mut result = None;
                    let is_key_pool = keys.len() > 1;
                    if is_key_pool {
                        let order_now = now();
                        let exhausted_ids: std::collections::HashSet<&str> = endpoint
                            .keys
                            .iter()
                            .filter(|entry| {
                                entry.balance.is_some_and(|start| {
                                    let spent =
                                        billing::spend_of(&entry.period, &endpoint.billing.prices);
                                    start - spent <= 0.0
                                })
                            })
                            .map(|entry| entry.id.as_str())
                            .collect();
                        keys.sort_by_key(|(key_id, _)| {
                            let exhausted = key_id.is_some_and(|kid| exhausted_ids.contains(kid));
                            let health = key_id.and_then(|kid| {
                                s.scheduler
                                    .get_health(&api_key_secret_name(&endpoint.id, kid))
                            });
                            let cooling = health.as_ref().is_some_and(|h| h.is_cooling(order_now));
                            let degraded =
                                health.as_ref().is_some_and(|h| h.is_degraded(order_now));
                            (exhausted, cooling, degraded)
                        });
                    }
                    for (key_idx, (key_id, secret)) in keys.iter().enumerate() {
                        attempt_num += 1;
                        let key_start = Instant::now();
                        let req = Request::from_parts(parts.clone(), Body::empty());
                        let mut target = RelayTarget::api_with_key(endpoint, *key_id, Some(*secret));
                        let mut key_route_ctx = RouteLogContext::from_decision(&sel.decision, &chosen.id);
                        key_route_ctx.attempt = Some(attempt_num);
                        key_route_ctx.allow_sse_peek = has_more || key_idx + 1 < keys.len();
                        target.route = Some(&key_route_ctx);
                        let key_attempt = forward(
                            s,
                            &cfg,
                            req,
                            target,
                            Some((&input, upstream_model.as_str(), &body)),
                            client_key_id,
                        )
                        .await
                        .map(Attempt::Forwarded);
                        let key_ms = key_start.elapsed().as_secs_f64() * 1000.0;
                        if let (true, Some(kid)) = (is_key_pool, *key_id) {
                            let key_target_id = api_key_secret_name(&endpoint.id, kid);
                            match &key_attempt {
                                Ok(Attempt::Forwarded(f)) if f.upstream.status().is_success() => {
                                    s.scheduler.record_outcome(
                                        &key_target_id,
                                        true,
                                        Some(key_ms),
                                        Some(f.upstream.status().as_u16()),
                                        None,
                                        None,
                                        None,
                                        true,
                                        &cfg.scheduler.cooldown,
                                        now(),
                                    );
                                }
                                Ok(Attempt::Forwarded(f)) => {
                                    let status = f.upstream.status().as_u16();
                                    let ra = scheduler::health::parse_retry_after(
                                        f.upstream.headers(),
                                        now(),
                                    );
                                    s.scheduler.record_outcome(
                                        &key_target_id,
                                        false,
                                        Some(key_ms),
                                        Some(status),
                                        None,
                                        None,
                                        ra,
                                        true,
                                        &cfg.scheduler.cooldown,
                                        now(),
                                    );
                                }
                                Err((code, msg)) => {
                                    let class = if msg.starts_with("SSE:") {
                                        Some(scheduler::health::ErrorClass::PreFirstByteStream)
                                    } else if *code == Code::GATEWAY_TIMEOUT
                                        || code.is_server_error()
                                    {
                                        Some(scheduler::health::ErrorClass::Network)
                                    } else {
                                        None
                                    };
                                    s.scheduler.record_outcome(
                                        &key_target_id,
                                        false,
                                        Some(key_ms),
                                        Some(code.as_u16()),
                                        class,
                                        Some(msg.strip_prefix("SSE:").unwrap_or(msg.as_ref())),
                                        None,
                                        true,
                                        &cfg.scheduler.cooldown,
                                        now(),
                                    );
                                }
                                _ => {}
                            }
                        }
                        if key_attempt.as_ref().is_ok_and(Attempt::is_success) {
                            result = Some(key_attempt);
                            break;
                        }
                        let retry_next_key = match &key_attempt {
                            Ok(Attempt::Forwarded(f)) => {
                                let class = scheduler::health::classify_status(
                                    f.upstream.status().as_u16(),
                                    is_key_pool && key_idx + 1 < keys.len(),
                                );
                                scheduler::health::is_retryable(class)
                                    || matches!(
                                        f.upstream.status(),
                                        Code::UNAUTHORIZED
                                            | Code::PAYMENT_REQUIRED
                                            | Code::FORBIDDEN
                                            | Code::TOO_MANY_REQUESTS
                                    )
                            }
                            Err((code, _)) => {
                                *code == Code::GATEWAY_TIMEOUT || code.is_server_error()
                            }
                            _ => false,
                        };
                        result = Some(key_attempt);
                        if !retry_next_key {
                            break;
                        }
                    }
                    result.unwrap()
                }
            };
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            match attempt {
                Ok(Attempt::Forwarded(fwd)) if fwd.upstream.status().is_success() => {
                    s.scheduler.record_outcome(
                        &chosen.id,
                        true,
                        Some(ms),
                        Some(fwd.upstream.status().as_u16()),
                        None,
                        None,
                        None,
                        false,
                        &cfg.scheduler.cooldown,
                        now(),
                    );
                    return fwd.respond().await;
                }
                Ok(Attempt::Direct(resp)) if resp.status().is_success() => {
                    s.scheduler.record_outcome(
                        &chosen.id,
                        true,
                        Some(ms),
                        Some(resp.status().as_u16()),
                        None,
                        None,
                        None,
                        false,
                        &cfg.scheduler.cooldown,
                        now(),
                    );
                    return Ok(resp);
                }
                Ok(Attempt::Forwarded(fwd)) => {
                    let status = fwd.upstream.status().as_u16();
                    let ra = scheduler::health::parse_retry_after(fwd.upstream.headers(), now());
                    let class = s.scheduler.record_outcome(
                        &chosen.id,
                        false,
                        Some(ms),
                        Some(status),
                        None,
                        None,
                        ra,
                        false,
                        &cfg.scheduler.cooldown,
                        now(),
                    );
                    let retryable = class.is_some_and(scheduler::health::is_retryable);
                    last_attempt = Some(Ok(Attempt::Forwarded(fwd)));
                    if !retryable {
                        return last_attempt.unwrap()?.respond().await;
                    }
                }
                Ok(Attempt::Direct(resp)) => {
                    let status = resp.status().as_u16();
                    let class = s.scheduler.record_outcome(
                        &chosen.id,
                        false,
                        Some(ms),
                        Some(status),
                        None,
                        None,
                        None,
                        false,
                        &cfg.scheduler.cooldown,
                        now(),
                    );
                    let retryable = class.is_some_and(scheduler::health::is_retryable);
                    last_attempt = Some(Ok(Attempt::Direct(resp)));
                    if !retryable {
                        return last_attempt.unwrap()?.respond().await;
                    }
                }
                Err((code, msg)) => {
                    let class = if msg.starts_with("SSE:") {
                        Some(scheduler::health::ErrorClass::PreFirstByteStream)
                    } else if code == Code::GATEWAY_TIMEOUT || code.is_server_error() {
                        Some(scheduler::health::ErrorClass::Network)
                    } else {
                        None
                    };
                    s.scheduler.record_outcome(
                        &chosen.id,
                        false,
                        Some(ms),
                        Some(code.as_u16()),
                        class,
                        Some(msg.strip_prefix("SSE:").unwrap_or(msg.as_ref())),
                        None,
                        false,
                        &cfg.scheduler.cooldown,
                        now(),
                    );
                    last_attempt = Some(Err((code, msg)));
                }
            }
        }
    }
    last_attempt
        .unwrap_or_else(|| {
            if restricted_endpoints {
                Err(fail(
                    Code::FORBIDDEN,
                    format!("API key does not allow any endpoint offering {model}"),
                ))
            } else {
                Err(fail(
                    Code::NOT_FOUND,
                    format!("No enabled API endpoint offers {model}"),
                ))
            }
        })?
        .respond()
        .await
}

async fn forward(
    s: &App,
    cfg: &Config,
    mut req: Request,
    target: RelayTarget<'_>,
    routed: Option<(&Value, &str, &axum::body::Bytes)>,
    client_key_id: Option<&str>,
) -> Result<Forwarded, Failure> {
    let start = Instant::now();
    let RelayTarget {
        base,
        label,
        provider,
        key_id,
        key: saved_key,
        chatgpt_account_id,
        proxy,
        endpoint_id,
        subscription,
        local_codex,
        claude_oauth_account,
        claude_profile_id,
        route: route_meta,
    } = target;
    let req_headers_snapshot = req.headers().clone();
    let client = proxy::client_for_request(s, cfg, proxy, Some(req.headers()))?;
    let path = req.uri().path();
    let claude_client = path.starts_with("/claude/");
    let messages = is_messages(path);
    let chat = path == "/v1/chat/completions";
    let response_path = path == "/v1/responses";
    let mut payload = None;
    let mut requested_model = None;
    let mut reverse_bridge = None;
    let mut alternate_openai = None;
    let mut responses = false;
    let mut client_stream = None;
    let native_codex = response_path && provider == "openai";
    let native_claude = messages && provider == "anthropic";
    let mut original_body = None;
    if let Some((input, upstream_model, bytes)) = routed {
        if !local_codex && (native_codex || native_claude) && input["model"] == upstream_model {
            original_body = Some(bytes.clone());
        }
        let mut input = input.clone();
        let model = input["model"].as_str().unwrap_or_default().to_owned();
        client_stream = input["stream"].as_bool();
        input["model"] = json!(upstream_model);
        payload = Some(if local_codex {
            let mut body = if response_path {
                input
            } else {
                responses = true;
                if messages {
                    requested_model = Some(model);
                } else if chat {
                    alternate_openai = Some(anthropic_responses::Adapter::chat(model));
                }
                openai_messages::responses_request(&input)
            };
            body["store"] = json!(false);
            if body.get("instructions").is_none() || body["instructions"].is_null() {
                body["instructions"] = json!("");
            }
            body["stream"] = json!(true);
            body
        } else {
            match (messages, provider) {
                (true, "openai") => {
                    requested_model = Some(model);
                    openai_messages::request(input)?
                }
                (false, "anthropic") => {
                    let (body, adapter) = anthropic_responses::request(input, chat, model)?;
                    reverse_bridge = Some(adapter);
                    body
                }
                _ => input,
            }
        });
    }
    if client_key_id.is_some() && !subscription && saved_key.is_none() {
        return Err(fail(
            Code::SERVICE_UNAVAILABLE,
            "Target API endpoint has no saved upstream API key configured",
        ));
    }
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
    let bridge = requested_model.is_some();
    let upstream_path = if local_codex {
        "/v1/responses"
    } else if bridge {
        "/v1/chat/completions"
    } else if reverse_bridge.is_some() {
        "/v1/messages"
    } else {
        route
    };
    let suffix = if base.ends_with("/v1") || (subscription && provider == "openai") {
        upstream_path.strip_prefix("/v1").unwrap_or(upstream_path)
    } else {
        upstream_path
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
        if ((saved_key.is_some() || (client_key_id.is_some() && !subscription))
            && matches!(name, "authorization" | "x-api-key"))
            || (claude_client && !subscription && name == "authorization")
            || (subscription && name == "x-api-key")
            || (bridge && name.starts_with("anthropic-"))
            || (payload.is_some() && name == "content-encoding")
            || (payload.is_some() && original_body.is_none() && name == "content-type")
        {
            continue;
        }
        for value in req.headers().get_all(name) {
            if routed.is_some() && !claude_oauth_account && name == "anthropic-beta" {
                let Ok(flags) = value.to_str() else { continue };
                if flags
                    .split(',')
                    .any(|flag| flag.trim().starts_with("oauth-"))
                {
                    let beta = flags
                        .split(',')
                        .map(str::trim)
                        .filter(|flag| !flag.is_empty() && !flag.starts_with("oauth-"))
                        .collect::<Vec<_>>()
                        .join(",");
                    if !beta.is_empty() {
                        out = out.header(name, beta);
                    }
                    continue;
                }
            }
            out = out.header(name, value);
        }
    }
    if claude_oauth_account {
        let has_oauth_beta = req.headers().get_all("anthropic-beta").iter().any(|v| {
            v.to_str()
                .is_ok_and(|s| s.split(',').any(|b| b.trim().starts_with("oauth-")))
        });
        if !has_oauth_beta {
            out = out.header("anthropic-beta", "oauth-2025-04-20");
        }
        if !req.headers().contains_key("anthropic-version") {
            out = out.header("anthropic-version", "2023-06-01");
        }
    }
    if reverse_bridge.is_some() {
        out = out.header("anthropic-version", "2023-06-01");
    }
    if let Some(sig) = scheduler::affinity::extract_session_signal(
        &req_headers_snapshot,
        routed.map(|(v, _, _)| v),
    ) {
        if !req_headers_snapshot.contains_key("x-session-id") {
            out = out.header("x-session-id", sig.key.as_str());
        }
    }
    if !upgrade {
        // reqwest is built without gzip/br/zstd decompression; request identity
        // so SSE telemetry, billing, and stream footer injection always see plain text.
        out = out.header(header::ACCEPT_ENCODING, "identity");
    }
    if native_codex || native_claude {
        for (name, value) in req.headers() {
            let field = name.as_str();
            let shared = matches!(
                field,
                "user-agent" | "x-client-request-id" | "traceparent" | "tracestate"
            );
            let client_header = if native_codex {
                field.starts_with("x-codex-")
                    || matches!(
                        field,
                        "originator"
                            | "openai-beta"
                            | "session-id"
                            | "thread-id"
                            | "session_id"
                            | "thread_id"
                    )
            } else {
                field.starts_with("x-stainless-")
                    || matches!(
                        field,
                        "x-app"
                            | "x-claude-code-session-id"
                            | "anthropic-dangerous-direct-browser-access"
                    )
            };
            if shared || client_header {
                out = out.header(name, value);
            }
        }
    }
    if subscription {
        if let Some(account) = chatgpt_account_id {
            out = out.header("chatgpt-account-id", account);
        } else if let Some(account) = req.headers().get("chatgpt-account-id") {
            out = out.header("chatgpt-account-id", account);
        }
        if local_codex && !req.headers().contains_key("originator") {
            out = out.header("originator", "codex_cli_rs");
        }
    }
    if let Some(key) = saved_key {
        out = if provider == "anthropic" && !claude_oauth_account {
            out.header("x-api-key", key)
        } else {
            out.bearer_auth(key)
        };
    }
    if chat && provider == "openai" && !subscription {
        if let Some(input) = payload.as_mut().filter(|v| {
            v["stream"] == true
                && (v["stream_options"].is_null() || v["stream_options"].is_object())
        }) {
            input["stream_options"]["include_usage"] = json!(true);
        }
    }
    let downstream = upgrade.then(|| hyper::upgrade::on(&mut req));
    let stream = client_stream
        .or_else(|| payload.as_ref().and_then(|body| body["stream"].as_bool()))
        .unwrap_or(false);
    if let Some(bytes) = original_body {
        if !req.headers().contains_key(header::CONTENT_TYPE) {
            out = out.header(header::CONTENT_TYPE, "application/json");
        }
        out = out.body(bytes);
    } else if let Some(payload) = &payload {
        out = out
            .header(header::CONTENT_TYPE, "application/json")
            .body(payload.to_string());
    } else if !upgrade {
        out = out.body(reqwest::Body::wrap_stream(
            req.into_body().into_data_stream(),
        ));
    }
    let mut response = send_upstream(out, routed.is_some() || subscription).await;
    // Live Claude rate-limit header hook for both 2xx and 429 responses.
    if let Ok(ref resp) = response {
        if provider == "anthropic" && (resp.status().is_success() || resp.status() == Code::TOO_MANY_REQUESTS) {
            if let Some(reading) = accounts::claude_limits(resp.headers(), now()) {
                let profile_id = claude_profile_id
                    .map(str::to_owned)
                    .or_else(|| providers::claude::verify_profile_header(&req_headers_snapshot, &s.launcher_token))
                    .or_else(|| {
                        if subscription {
                            cfg.connections
                                .iter()
                                .find(|c| c.provider == "claude" && c.active)
                                .map(|c| c.id.clone())
                        } else {
                            None
                        }
                    });
                if let Some(pid) = profile_id {
                    let s_clone = s.clone();
                    tokio::spawn(async move {
                        let _ = accounts::record_claude(&s_clone, &pid, reading).await;
                    });
                }
            }
        }
    }
    if routed.is_some()
        && !local_codex
        && provider == "openai"
        && response.as_ref().is_ok_and(|r| {
            matches!(
                r.status(),
                Code::NOT_FOUND | Code::METHOD_NOT_ALLOWED | Code::NOT_IMPLEMENTED
            )
        })
    {
        if let (Some(key), Some(input)) = (saved_key, payload.as_ref()) {
            let alternative = if response_path {
                let model = input["model"].as_str().unwrap_or_default().to_owned();
                anthropic_responses::request(input.clone(), false, model)
                    .ok()
                    .and_then(|(body, adapter)| {
                        let chat = openai_messages::request(body).ok()?;
                        alternate_openai = Some(adapter);
                        Some(("/v1/chat/completions", chat))
                    })
            } else {
                responses = true;
                if chat {
                    let model = input["model"].as_str().unwrap_or_default().to_owned();
                    alternate_openai = Some(anthropic_responses::Adapter::chat(model));
                }
                Some(("/v1/responses", openai_messages::responses_request(input)))
            };
            if let Some((path, body)) = alternative {
                let suffix = if base.ends_with("/v1") {
                    path.strip_prefix("/v1").unwrap_or(path)
                } else {
                    path
                };
                let mut alternate = client
                    .post(format!("{base}{suffix}"))
                    .bearer_auth(key)
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::ACCEPT_ENCODING, "identity");
                for (name, value) in &req_headers_snapshot {
                    let field = name.as_str();
                    if field.starts_with("x-codex-")
                        || matches!(
                            field,
                            "user-agent"
                                | "x-client-request-id"
                                | "traceparent"
                                | "tracestate"
                                | "originator"
                                | "openai-beta"
                                | "openai-organization"
                                | "openai-project"
                                | "session-id"
                                | "thread-id"
                                | "session_id"
                                | "thread_id"
                                | "x-session-id"
                        )
                    {
                        alternate = alternate.header(name, value);
                    }
                }
                alternate = alternate.body(body.to_string());
                response = send_upstream(alternate, true).await;
            }
        }
    }
    let ttfb_ms = response
        .is_ok()
        .then(|| start.elapsed().as_micros() as f64 / 1000.0);
    // Pre-first-byte SSE peek before billing, success metrics, or 200 log.
    let allow_sse_peek = route_meta.is_some_and(|r| r.allow_sse_peek);
    if allow_sse_peek && stream {
        if let Ok(resp) = response {
            if resp.status().is_success() && is_sse_content_type(resp.headers()) {
                response = peek_sse_response(resp)
                    .await
                    .map_err(|(code, msg)| fail(code, format!("SSE:{msg}")));
            } else {
                response = Ok(resp);
            }
        }
    }
    let code = response
        .as_ref()
        .map_or_else(|(status, _)| *status, reqwest::Response::status);
    let log_provider = if provider == "openai" {
        "openai"
    } else {
        "anthropic"
    };
    let source_provider = if subscription {
        if provider == "openai" {
            "codex"
        } else {
            "claude"
        }
    } else {
        provider
    };
    let log_path = path_for_log(route);
    let count_tokens = log_path.ends_with("count_tokens");
    let kind = if count_tokens {
        logs::Kind::CountTokens
    } else {
        logs::Kind::Request
    };
    let protocol = if upgrade {
        "websocket"
    } else if count_tokens {
        "count_tokens"
    } else if responses || response_path {
        "openai-responses"
    } else if chat || log_path.ends_with("/chat/completions") {
        "openai-chat"
    } else if messages || log_path.ends_with("/messages") {
        "anthropic-messages"
    } else {
        "http"
    };
    let is_sse_resp = response
        .as_ref()
        .is_ok_and(|r| r.status().is_success() && is_sse_content_type(r.headers()));
    let bridged =
        requested_model.is_some() || reverse_bridge.is_some() || alternate_openai.is_some();
    let req_model = routed
        .and_then(|(v, _, _)| v["model"].as_str())
        .or_else(|| payload.as_ref().and_then(|v| v["model"].as_str()))
        .filter(|m| !m.is_empty())
        .map(str::to_owned);
    let request_id = response.as_ref().ok().and_then(|r| {
        r.headers()
            .get("x-request-id")
            .or_else(|| r.headers().get("request-id"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });
    let init_error = response
        .as_ref()
        .err()
        .map(|(_, msg)| logs::truncate_error(msg.strip_prefix("SSE:").unwrap_or(msg.as_ref())));
    let log_model = routed
        .map(|(_, upstream_model, _)| upstream_model)
        .filter(|m| !m.is_empty())
        .map(str::to_owned);
    let log_id = record_log(
        s,
        logs::LogMeta {
            provider: log_provider,
            source_provider,
            endpoint_id,
            subscription,
            kind,
            path: log_path,
            status: code.as_u16(),
            account_id: route_meta.and_then(|r| r.account_id.as_deref()),
            strategy: route_meta.and_then(|r| r.strategy.as_deref()),
            reason: route_meta.and_then(|r| r.reason.as_deref()),
            fallback_from: route_meta.and_then(|r| r.fallback_from.as_deref()),
            shadow_selected_id: route_meta.and_then(|r| r.shadow_selected_id.as_deref()),
            shadow_reason: route_meta.and_then(|r| r.shadow_reason.as_deref()),
        },
        label.to_owned(),
        log_model,
        logs::LogDetail {
            requested_model: req_model,
            protocol: Some(protocol),
            stream: (!upgrade && !count_tokens).then_some(stream || is_sse_resp),
            streaming: (is_sse_resp && !upgrade && !count_tokens).then_some(true),
            subscription: Some(subscription),
            bridged: bridged.then_some(true),
            attempt: route_meta.and_then(|r| r.attempt),
            ttfb_ms,
            error: init_error,
            request_id,
            api_key_id: (!subscription)
                .then_some(key_id)
                .flatten()
                .map(str::to_owned),
            client_key_id: client_key_id.map(str::to_owned),
            affinity_hit: route_meta.map(|r| r.affinity_hit),
            session_key: route_meta.and_then(|r| r.session_key.clone()),
        },
        start,
    );
    if let Some(id) = endpoint_id {
        if !count_tokens {
            if code == Code::SWITCHING_PROTOCOLS || code.is_success() {
                s.record_api_success(id, start.elapsed().as_secs_f64() * 1000.0)
                    .await;
            } else if !upgrade && code != Code::BAD_REQUEST {
                s.record_api_failure(id).await;
            }
        }
    }
    let record_billing =
        code.is_success() && !count_tokens && (!subscription || client_key_id.is_some());
    if code.is_success() && count_tokens {
        if let Some(kid) = client_key_id {
            api_keys::record_usage(s, kid, endpoint_id, "", provider, 0, 0, 0, 0).await;
        }
    }
    let footer_enabled = code.is_success()
        && is_sse_resp
        && !upgrade
        && !count_tokens
        && cfg.stream_footer.enabled
        && !stream_footer::is_structured_json_output(
            routed.map(|(v, _, _)| v).or(payload.as_ref()),
        );
    let footer_account_id = route_meta
        .and_then(|r| r.account_id.clone())
        .or_else(|| claude_profile_id.map(str::to_owned))
        .or_else(|| endpoint_id.map(str::to_owned))
        .or_else(|| {
            subscription.then(|| {
                cfg.connections
                    .iter()
                    .find(|c| c.active && c.provider == source_provider)
                    .or_else(|| cfg.connections.iter().find(|c| c.provider == source_provider))
                    .map(|c| c.id.clone())
            }).flatten()
        });
    let upstream = match response {
        Ok(resp) if !upgrade && (record_billing || log_id.is_some() || footer_enabled) => {
            billing::observe(
                billing::ObserveConfig {
                    s: s.clone(),
                    endpoint_id: (!subscription).then(|| proxy.to_owned()),
                    api_key_id: (!subscription)
                        .then_some(key_id)
                        .flatten()
                        .map(str::to_owned),
                    client_key_id: client_key_id.map(str::to_owned),
                    provider: provider.to_owned(),
                    model: payload
                        .as_ref()
                        .and_then(|v| v["model"].as_str())
                        .unwrap_or_default()
                        .into(),
                    record_billing,
                    log_id,
                    start,
                    is_success: code.is_success(),
                    is_count_tokens: count_tokens,
                    is_stream: is_sse_resp,
                    footer_enabled,
                    footer_template: footer_enabled.then(|| cfg.stream_footer.template.clone()),
                    footer_provider: if !subscription && !label.trim().is_empty() {
                        label.to_owned()
                    } else {
                        stream_footer::provider_display_name(source_provider).to_owned()
                    },
                    footer_account: label.to_owned(),
                    footer_account_id,
                    footer_strategy: route_meta.and_then(|r| r.strategy.clone()),
                    ttfb_ms,
                },
                resp,
            )
        }
        Ok(resp) => resp,
        Err(err) => return Err(err),
    };
    Ok(Forwarded {
        upstream,
        requested_model,
        reverse_bridge,
        alternate_openai,
        downstream,
        stream,
        responses,
        claude_client,
    })
}

struct Forwarded {
    upstream: reqwest::Response,
    requested_model: Option<String>,
    reverse_bridge: Option<anthropic_responses::Adapter>,
    alternate_openai: Option<anthropic_responses::Adapter>,
    downstream: Option<hyper::upgrade::OnUpgrade>,
    stream: bool,
    responses: bool,
    claude_client: bool,
}

impl Forwarded {
    async fn respond(self) -> Result<Response, Failure> {
        let Self {
            upstream: response,
            requested_model,
            reverse_bridge,
            alternate_openai,
            downstream,
            stream,
            responses,
            claude_client,
        } = self;
        let code = response.status();
        if let Some(model) = requested_model {
            return openai_messages::response(response, model, stream, responses).await;
        }
        if let Some(adapter) = reverse_bridge {
            return adapter.response(response, stream).await;
        }
        if let Some(adapter) = alternate_openai {
            return adapter.from_openai(response, stream, responses).await;
        }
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
            "x-codex-turn-state",
            "openai-model",
            "x-models-etag",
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
}

async fn send_upstream(
    request: reqwest::RequestBuilder,
    timeout_headers: bool,
) -> Result<reqwest::Response, Failure> {
    let send = request.send();
    let response = if timeout_headers {
        tokio::time::timeout(std::time::Duration::from_secs(60), send)
            .await
            .map_err(|_| {
                fail(
                    Code::GATEWAY_TIMEOUT,
                    "Timed out waiting for the provider to respond",
                )
            })?
    } else {
        send.await
    };
    response.map_err(|err| classify_reqwest_error(&err, "forwarding the request"))
}

fn path_for_log(route: &str) -> &str {
    route.split('?').next().unwrap()
}
fn record_log(
    s: &App,
    meta: logs::LogMeta<'_>,
    label: String,
    model: Option<String>,
    detail: logs::LogDetail,
    start: std::time::Instant,
) -> Option<u64> {
    let (max_entries, detailed) = {
        let cfg = s.config.lock().unwrap();
        if !cfg.log_settings.should_log(&meta) {
            return None;
        }
        (
            cfg.log_settings.max_entries,
            cfg.log_settings.detail_level == logs::DetailLevel::Detailed,
        )
    };
    let id = s.log_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let is_ws = detail.protocol == Some("websocket");
    let source_provider =
        (!meta.source_provider.is_empty()).then(|| meta.source_provider.to_owned());
    {
        let mut logs = s.logs.lock().unwrap();
        logs.truncate(max_entries.saturating_sub(1));
        logs.push_front(Log {
            id,
            time: now(),
            provider: meta.provider,
            source_provider: detailed.then_some(source_provider).flatten(),
            label,
            model,
            requested_model: detailed.then_some(detail.requested_model).flatten(),
            path: meta.path.to_owned(),
            status: meta.status,
            ms: start.elapsed().as_micros() as f64 / 1000.,
            kind: detailed.then(|| logs::kind_label(meta.kind, is_ws)),
            protocol: detailed.then_some(detail.protocol).flatten(),
            stream: detailed.then_some(detail.stream).flatten(),
            streaming: detailed.then_some(detail.streaming).flatten(),
            subscription: detailed
                .then(|| detail.subscription.or(Some(meta.subscription)))
                .flatten(),
            bridged: detailed.then_some(detail.bridged).flatten(),
            attempt: detailed.then_some(detail.attempt).flatten(),
            ttfb_ms: detailed.then_some(detail.ttfb_ms).flatten(),
            ttft_ms: None,
            gen_ms: None,
            tps: None,
            itl_ms: None,
            input_tokens: None,
            output_tokens: None,
            cached_tokens: None,
            cache_write_tokens: None,
            reasoning_tokens: None,
            total_tokens: None,
            cost_usd: None,
            finish_reason: None,
            error: detail.error.map(|e| logs::truncate_error(&e)),
            chunks: None,
            response_bytes: None,
            request_id: detailed.then_some(detail.request_id).flatten(),
            account_id: meta.account_id.map(str::to_owned),
            api_key_id: detailed.then_some(detail.api_key_id).flatten(),
            client_key_id: detailed.then_some(detail.client_key_id).flatten(),
            strategy: meta.strategy.map(str::to_owned),
            reason: meta.reason.map(str::to_owned),
            fallback_from: meta.fallback_from.map(str::to_owned),
            shadow_selected_id: detailed
                .then(|| meta.shadow_selected_id.map(str::to_owned))
                .flatten(),
            shadow_reason: detailed
                .then(|| meta.shadow_reason.map(str::to_owned))
                .flatten(),
            affinity_hit: detail.affinity_hit,
            session_key: detail.session_key,
        });
    }
    s.touch();
    Some(id)
}

pub(crate) fn update_log(s: &App, id: u64, update: logs::LogFinalize) {
    let detailed = {
        let cfg = s.config.lock().unwrap();
        cfg.log_settings.detail_level == logs::DetailLevel::Detailed
    };
    let found = {
        let mut logs = s.logs.lock().unwrap();
        if let Some(entry) = logs.iter_mut().find(|l| l.id == id) {
            if let Some(status) = update.status {
                entry.status = status;
            }
            entry.ms = update.ms;
            entry.streaming = None;
            if entry.model.is_none() {
                entry.model = update.model;
            }
            if update.error.is_some() {
                entry.error = update.error.map(|e| logs::truncate_error(&e));
            }
            if detailed {
                if update.ttft_ms.is_some() {
                    entry.ttft_ms = update.ttft_ms;
                }
                if update.input_tokens.is_some() {
                    entry.input_tokens = update.input_tokens;
                }
                if update.output_tokens.is_some() {
                    entry.output_tokens = update.output_tokens;
                }
                if update.cached_tokens.is_some() {
                    entry.cached_tokens = update.cached_tokens;
                }
                if update.cache_write_tokens.is_some() {
                    entry.cache_write_tokens = update.cache_write_tokens;
                }
                if update.reasoning_tokens.is_some() {
                    entry.reasoning_tokens = update.reasoning_tokens;
                }
                if entry.input_tokens.is_some()
                    || entry.cached_tokens.is_some()
                    || entry.cache_write_tokens.is_some()
                    || entry.output_tokens.is_some()
                {
                    entry.total_tokens = Some(
                        entry
                            .input_tokens
                            .unwrap_or(0)
                            .saturating_add(entry.cached_tokens.unwrap_or(0))
                            .saturating_add(entry.cache_write_tokens.unwrap_or(0))
                            .saturating_add(entry.output_tokens.unwrap_or(0)),
                    );
                }
                if update.cost_usd.is_some() {
                    entry.cost_usd = update.cost_usd;
                }
                if update.finish_reason.is_some() {
                    entry.finish_reason = update.finish_reason;
                }
                if update.chunks.is_some() {
                    entry.chunks = update.chunks;
                }
                if update.response_bytes.is_some() {
                    entry.response_bytes = update.response_bytes;
                }
                let (gen_ms, tps, itl_ms) =
                    logs::compute_timing_metrics(entry.ms, entry.ttft_ms, entry.output_tokens);
                entry.gen_ms = gen_ms;
                entry.tps = tps;
                entry.itl_ms = itl_ms;
            }
            true
        } else {
            false
        }
    };
    if found {
        s.touch();
    }
}

fn validate_scheduler_settings(
    settings: &mut scheduler::strategy::SchedulerSettings,
) -> Result<(), Failure> {
    if settings.affinity.ttl_secs == 0 || settings.affinity.ttl_secs > 7 * 24 * 3600 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Affinity TTL must be between 1 and 604800 seconds.",
        ));
    }
    for (name, val) in [
        ("Rate-limit cooldown", settings.cooldown.rate_limit_secs),
        ("Auth cooldown", settings.cooldown.auth_secs),
        ("Transient cooldown", settings.cooldown.transient_secs),
    ] {
        if val > 24 * 3600 {
            return Err(fail(
                Code::BAD_REQUEST,
                format!("{name} must be 86400 seconds or fewer."),
            ));
        }
    }
    for policy in settings.policies.values_mut() {
        if policy.weight == 0 {
            policy.weight = 1;
        }
    }
    Ok(())
}

#[derive(Deserialize, Default)]
struct LimitQuery {
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize, Default)]
struct QuotaHistoryQuery {
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    window: Option<String>,
    #[serde(default)]
    step: Option<u64>,
}

async fn api_sessions(State(s): State<App>, h: HeaderMap) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let ttl_ms = s
        .config
        .lock()
        .unwrap()
        .scheduler
        .affinity
        .ttl_secs
        .saturating_mul(1000);
    let sessions = s.scheduler.active_sessions(ttl_ms, now());
    Ok(Json(json!({ "sessions": sessions })))
}

async fn api_routing_decisions(
    State(s): State<App>,
    h: HeaderMap,
    Query(q): Query<LimitQuery>,
) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let decisions = s.scheduler.recent_decisions(limit);
    Ok(Json(json!({ "decisions": decisions })))
}

async fn api_cooldowns(State(s): State<App>, h: HeaderMap) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let cooldowns = s.scheduler.cooldown_views(now());
    Ok(Json(json!({ "cooldowns": cooldowns })))
}

async fn api_clear_cooldown(
    State(s): State<App>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Code, Failure> {
    management(&h)?;
    if s.scheduler.clear_cooldown(&id) {
        s.touch();
        Ok(Code::NO_CONTENT)
    } else {
        Err(fail(Code::NOT_FOUND, "Cooldown not found."))
    }
}

async fn api_quotas_history(
    State(s): State<App>,
    h: HeaderMap,
    Query(q): Query<QuotaHistoryQuery>,
) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let now_ms = now();
    let provider = q
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("all");
    let (window_ms, default_step) = match q.window.as_deref().unwrap_or("24h") {
        "1h" => (3_600_000u64, 60_000u64),
        "6h" => (6 * 3_600_000u64, 300_000u64),
        "7d" => (7 * 24 * 3_600_000u64, 3_600_000u64),
        _ => (24 * 3_600_000u64, 900_000u64),
    };
    let min_step = (window_ms / 500).max(10_000);
    let step_ms = q.step.unwrap_or(default_step).max(min_step).min(window_ms);
    let start_ms = now_ms.saturating_sub(window_ms);

    let cfg = s.config.lock().unwrap().clone();
    let groups_map = s.groups.lock().unwrap().clone();
    let matches_provider = |p: &str| provider == "all" || provider.split(',').any(|x| x.trim() == p);

    // Collect per-account tracks: for `agy`, keep each active bucket separate so we take the
    // limiting (minimum) bucket at every timestamp instead of mixing buckets from different groups.
    enum AccountTrack {
        Single(Vec<(u64, f64)>),
        Buckets(Vec<Vec<(u64, f64)>>),
    }

    let mut tracks: Vec<(String, AccountTrack)> = Vec::new();
    for conn in &cfg.connections {
        if !CLIS.contains(&conn.provider.as_str()) || !matches_provider(&conn.provider) {
            continue;
        }
        if conn.provider == "agy" {
            if let Some(groups) = groups_map.get(&conn.id) {
                let mut bucket_tracks: Vec<Vec<(u64, f64)>> = Vec::new();
                for g in groups {
                    for b in &g.buckets {
                        if b.disabled {
                            continue;
                        }
                        let mut pts: Vec<(u64, f64)> = b
                            .history
                            .iter()
                            .filter(|&&(t, frac)| t <= now_ms && frac.is_finite())
                            .map(|&(t, frac)| (t, (frac * 100.0).clamp(0.0, 100.0)))
                            .collect();
                        if let Some(frac) = b.remaining_fraction.filter(|f| f.is_finite()) {
                            let pct = (frac * 100.0).clamp(0.0, 100.0);
                            if pts.last().map(|&(t, _)| t < now_ms).unwrap_or(true) {
                                pts.push((now_ms, pct));
                            }
                        }
                        pts.sort_by_key(|(t, _)| *t);
                        if !pts.is_empty() {
                            bucket_tracks.push(pts);
                        }
                    }
                }
                if !bucket_tracks.is_empty() {
                    tracks.push((conn.id.clone(), AccountTrack::Buckets(bucket_tracks)));
                }
            }
        } else {
            let mut pts: Vec<(u64, f64)> = conn
                .readings
                .iter()
                .filter(|r| r.time <= now_ms)
                .map(|r| {
                    let short = if r.short_reset <= r.time {
                        100.0
                    } else {
                        r.short.clamp(0.0, 100.0)
                    };
                    let week = if r.week_reset <= r.time {
                        100.0
                    } else {
                        r.week.clamp(0.0, 100.0)
                    };
                    (r.time, short.min(week))
                })
                .collect();
            pts.sort_by_key(|(t, _)| *t);
            if !pts.is_empty() {
                tracks.push((conn.id.clone(), AccountTrack::Single(pts)));
            }
        }
    }

    let sample_track = |pts: &[(u64, f64)], t: u64| -> Option<f64> {
        pts.iter()
            .rev()
            .find(|(pt, _)| *pt <= t)
            .map(|&(_, val)| val)
    };

    let mut series = Vec::new();
    let mut t = start_ms;
    while t <= now_ms {
        let mut by_account = serde_json::Map::new();
        let mut total_remaining = 0.0f64;
        let mut total_capacity = 0.0f64;
        let mut account_count = 0usize;
        for (id, track) in &tracks {
            let val_opt = match track {
                AccountTrack::Single(pts) => sample_track(pts, t),
                AccountTrack::Buckets(buckets) => {
                    let mut min_val: Option<f64> = None;
                    for b_pts in buckets {
                        if let Some(v) = sample_track(b_pts, t) {
                            min_val = Some(match min_val {
                                Some(cur) => cur.min(v),
                                None => v,
                            });
                        }
                    }
                    min_val
                }
            };
            if let Some(val) = val_opt {
                let rounded = (val * 10.0).round() / 10.0;
                by_account.insert(id.clone(), json!(rounded));
                total_remaining += val;
                total_capacity += 100.0;
                account_count += 1;
            }
        }
        if account_count > 0 {
            series.push(json!({
                "time": t,
                "totalRemaining": (total_remaining * 10.0).round() / 10.0,
                "totalCapacity": total_capacity,
                "accountCount": account_count,
                "byAccount": Value::Object(by_account),
            }));
        }
        if t == now_ms {
            break;
        }
        t = t.saturating_add(step_ms).min(now_ms);
    }

    Ok(Json(json!({
        "provider": provider,
        "windowMs": window_ms,
        "stepMs": step_ms,
        "nowMs": now_ms,
        "series": series,
    })))
}
fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "claude-status") {
        return accounts::claude_status();
    }
    if args.first().is_some_and(|a| a == "launch") {
        return launch(&args[1..]);
    }
    if args.first().is_some_and(|a| a == "acp") {
        return acp::launch(&args[1..]);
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
    let host = env::var("VIBEROUTER_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    // Bind first so that a duplicate instance exits before it touches saved data.
    let listener = tokio::net::TcpListener::bind((host.as_str(), port))
        .await
        .unwrap();
    let mut config = load();
    let migrate =
        !config.api_keys.is_empty() || config.connections.iter().any(|c| !c.acp_env.is_empty());
    credentials::unlock(&mut config).expect("Unlock credentials for this user");
    if migrate {
        credentials::protect(&mut config)
            .expect("Protect existing keys before migrating configuration");
    }
    let journaled = history::replay(&mut config);
    let agy_groups = accounts::load_agy_groups(&config);
    let api_metrics = ranking::load(&config.connections);
    let sched = Arc::new(scheduler::Scheduler::new());
    sched.update_settings(config.scheduler.clone());
    let providers = Arc::new(providers::default_registry());
    let app = App {
        launcher_token: routing::issue_token().expect("Create private launcher token"),
        groups: Arc::new(Mutex::new(agy_groups)),
        agy_wake: Default::default(),
        acp_wake: Default::default(),
        auto_start_wake: Default::default(),
        auto_start_status: Default::default(),
        codex_unstarted: Default::default(),
        catalog_wake: Default::default(),
        local_setup: env::var("VIBEROUTER_LOCAL_SETUP").as_deref() == Ok("1"),
        port,
        codex: Default::default(),
        wake: Default::default(),
        config: Arc::new(Mutex::new(Arc::new(config))),
        metrics: Arc::new(Mutex::new(api_metrics)),
        metrics_dirty: Arc::new(AtomicBool::new(false)),
        metrics_io: Default::default(),
        scheduler: sched,
        providers,
        logs: Default::default(),
        log_seq: Default::default(),
        started: now(),
        revision: Default::default(),
        edit: Default::default(),
        key_rate_limits: Default::default(),
        token: env::var("VIBEROUTER_TOKEN").unwrap_or_default(),
        clients: Default::default(),
        access: Default::default(),
    };
    if journaled || migrate {
        let config = app.config.lock().unwrap().clone();
        if save(&app, config).await.is_err() {
            if migrate {
                eprintln!("Could not save encrypted credentials. Check the data directory permissions before restarting.");
                std::process::exit(1);
            }
            eprintln!("Could not merge the quota journal into config.json");
        }
    }
    tokio::spawn(models::refresh_catalogs(app.clone()));
    tokio::spawn(billing::refresh_prices(app.clone()));
    tokio::spawn(accounts::antigravity(app.clone()));
    tokio::spawn(acp_client::monitor(app.clone()));
    tokio::spawn(codex::monitor(app.clone()));
    tokio::spawn(auto_start::monitor(app.clone()));
    {
        let bg = app.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(250));
            let mut tick: u64 = 0;
            loop {
                interval.tick().await;
                bg.flush_dirty_metrics().await;
                tick = tick.wrapping_add(1);
                if tick % 20 == 0 {
                    let ttl_ms = bg
                        .config
                        .lock()
                        .unwrap()
                        .scheduler
                        .affinity
                        .ttl_secs
                        .saturating_mul(1000);
                    bg.scheduler.prune(ttl_ms, now());
                }
            }
        });
    }
    let allowed_hosts: Vec<String> = env::var("VIBEROUTER_ALLOWED_HOSTS")
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let access = app.clone();
    let router = Router::new()
        .route("/", get(|| async { Html(include_str!("../index.html")) }))
        .route(
            "/favicon.svg",
            get(|| async {
                (
                    [("content-type", "image/svg+xml")],
                    include_str!("../assets/favicon.svg"),
                )
            }),
        )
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
        .route("/api/keys", post(api_keys::manage))
        .route("/api/import/9router", post(import_9router::import_9router))
        .route("/api/models/{id}", get(models::list))
        .route("/api/models/{id}/test", post(models::probe))
        .route("/api/prices/resolve", get(billing::resolve_handler))
        .route("/api/client-setup", post(client_setup::apply))
        .route("/api/auth", post(auth::handle))
        .route("/api/claude-status", post(accounts::receive))
        .route("/api/sessions", get(api_sessions))
        .route("/api/routing-decisions", get(api_routing_decisions))
        .route("/api/cooldowns", get(api_cooldowns))
        .route("/api/cooldowns/{id}", delete(api_clear_cooldown))
        .route("/api/quotas/history", get(api_quotas_history))
        .route("/quota.json", get(usage_hub::http_quota))
        .route("/v0/management/auth-files", get(usage_hub::auth_files))
        .route(
            "/v0/management/auth-files/models",
            get(usage_hub::auth_files_models),
        )
        .route("/v0/management/api-call", post(usage_hub::api_call))
        .route("/v8/management/status", get(management_v8::status))
        .route("/v8/management/auth-files", get(management_v8::auth_files))
        .route(
            "/v8/management/auth-files/models",
            get(management_v8::auth_files_models),
        )
        .route(
            "/v8/management/scheduler",
            get(management_v8::get_scheduler).patch(management_v8::patch_scheduler),
        )
        .route("/v8/management/cooldowns", get(management_v8::cooldowns))
        .route(
            "/v8/management/cooldowns/{id}",
            delete(management_v8::clear_cooldown),
        )
        .route("/v8/management/sessions", get(management_v8::sessions))
        .route("/v8/management/decisions", get(management_v8::decisions))
        .route("/v8/management/plugins", get(management_v8::plugins))
        .route("/claude/v1/messages", post(relay))
        .route("/claude/v1/messages/count_tokens", post(relay))
        .route("/claude/v1/models", get(relay_models))
        .route("/v1/models", get(relay_models))
        .route("/v1/chat/completions", post(relay))
        .route("/v1/messages", post(relay))
        .route("/v1/messages/count_tokens", post(relay))
        .route("/v1/responses", post(relay).get(relay))
        .layer(axum::middleware::from_fn(
            move |req: Request, next: axum::middleware::Next| {
                let access = access.clone();
                let allowed_hosts = allowed_hosts.clone();
                async move {
                    let host = req
                        .headers()
                        .get("host")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let host_allowed = host == format!("127.0.0.1:{port}")
                        || host == format!("localhost:{port}")
                        || allowed_hosts.iter().any(|h| h == host);
                    if !host_allowed {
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
        .with_state(app.clone());
    println!("VibeRouter http://127.0.0.1:{port}");
    let shutdown_app = app;
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
    shutdown_app.flush_dirty_metrics().await;
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
