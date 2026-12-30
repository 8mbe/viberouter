//! CLIProxyAPI v8-compatible management API handlers mounted under `/v8/management/*`.
//!
//! Wave 2 wiring contract (`src/main.rs` & `src/usage_hub.rs`):
//! - Change `fn authorize(...)` in `src/usage_hub.rs` to `pub fn authorize(...)`.
//! - Add `pub scheduler: crate::scheduler::strategy::SchedulerSettings` to `Config`
//!   (with `#[serde(default)]`).
//! - Add `pub scheduler: Arc<crate::scheduler::Scheduler>` and
//!   `pub providers: Arc<crate::providers::ProviderRegistry>` to `App`.
//! - Ensure `crate::scheduler::Scheduler` exposes:
//!   - `pub fn active_sessions_count(&self) -> usize`
//!   - `pub fn cooling_targets_count(&self, now_ms: u64) -> usize`
//!   - `pub fn strategy_name(&self) -> String`
//!   - `pub fn shadow_mode(&self) -> bool`
//!   - `pub fn cooldown_until(&self, id: &str, now_ms: u64) -> Option<u64>`
//!   - `pub fn cooldowns(&self, now_ms: u64) -> Vec<CooldownEntry>`
//!   - `pub fn clear_cooldown(&self, id: &str) -> bool`
//!   - `pub fn sessions(&self, now_ms: u64) -> Vec<SessionEntry>`
//!   - `pub fn decisions(&self, limit: usize) -> Vec<DecisionEntry>`
//!   - `pub fn update_settings(&self, settings: crate::scheduler::strategy::SchedulerSettings)`
//! - Mount routes in `src/main.rs`:
//!   - `GET    /v8/management/status`            -> `management_v8::status`
//!   - `GET    /v8/management/auth-files`        -> `management_v8::auth_files`
//!   - `GET    /v8/management/auth-files/models` -> `management_v8::auth_files_models`
//!   - `GET    /v8/management/scheduler`         -> `management_v8::get_scheduler`
//!   - `PATCH  /v8/management/scheduler`         -> `management_v8::patch_scheduler`
//!   - `GET    /v8/management/cooldowns`         -> `management_v8::cooldowns`
//!   - `DELETE /v8/management/cooldowns/{id}`    -> `management_v8::clear_cooldown`
//!   - `GET    /v8/management/sessions`          -> `management_v8::sessions`
//!   - `GET    /v8/management/decisions`         -> `management_v8::decisions`
//!   - `GET    /v8/management/plugins`           -> `management_v8::plugins`

use crate::{
    accounts, codex, fail, is_endpoint, now, providers, routing, save, usage_hub, App,
    CleanJson, Code, Config, Connection, Failure,
};
use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    sync::Arc,
};

const REDACTED_KEYS: &[&str] = &[
    "api_key",
    "apikey",
    "api_keys",
    "access_token",
    "accesstoken",
    "refresh_token",
    "refreshtoken",
    "id_token",
    "token",
    "secret",
    "password",
    "authorization",
    "acp_env",
    "encrypted_keys",
];

fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    REDACTED_KEYS.iter().any(|k| *k == lower)
        || lower.ends_with("_token")
        || lower.ends_with("_secret")
        || lower.ends_with("_password")
}

/// Defense-in-depth sanitizer ensuring secret-bearing fields are never emitted
/// in v8 management responses.
pub fn sanitize_value(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut clean = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_secret_key(&k) {
                    continue;
                }
                clean.insert(k, sanitize_value(v));
            }
            Value::Object(clean)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sanitize_value).collect()),
        other => other,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusResponse {
    pub version: String,
    pub accounts: usize,
    pub endpoints: usize,
    pub active_sessions: usize,
    pub cooling_targets: usize,
    pub scheduler_strategy: String,
    pub shadow_mode: bool,
    pub uptime_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthFileV8 {
    pub id: String,
    pub provider: String,
    pub label: String,
    pub disabled: bool,
    pub has_credentials: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<u64>,
    pub models_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthFilesV8Response {
    pub files: Vec<AuthFileV8>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct AuthModelsQuery {
    #[serde(default)]
    pub id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthFileModelsResponse {
    pub accounts: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct DecisionsQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CooldownEntry {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub cooldown_until: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CooldownsResponse {
    pub cooldowns: Vec<CooldownEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEntry {
    pub session_id: String,
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub expires_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionsResponse {
    pub sessions: Vec<SessionEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DecisionEntry {
    pub time_ms: u64,
    pub model: String,
    pub selected_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shadow_id: Option<String>,
    pub strategy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DecisionsResponse {
    pub decisions: Vec<DecisionEntry>,
}

fn is_subscription_account(c: &Connection) -> bool {
    matches!(c.provider.as_str(), "codex" | "claude" | "agy")
}

fn codex_models_for_account(c: &Connection) -> Vec<String> {
    let Some(dir) = codex::profile_dir(&c.id) else {
        return Vec::new();
    };
    let Ok(bytes) = fs::read(dir.join("models_cache.json")) else {
        return Vec::new();
    };
    let Ok(mut cache) = serde_json::from_slice::<Value>(&bytes) else {
        return Vec::new();
    };
    codex::filter_hidden_models(&mut cache);
    cache
        .get("models")
        .and_then(Value::as_array)
        .map(|models| {
            models
                .iter()
                .filter_map(|m| m["slug"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn has_codex_credentials(c: &Connection) -> bool {
    codex::profile_dir(&c.id)
        .and_then(|dir| fs::read(dir.join("auth.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|auth| {
            let mode_ok = auth
                .get("auth_mode")
                .and_then(Value::as_str)
                .is_none_or(|m| m == "chatgpt");
            mode_ok
                && auth
                    .pointer("/tokens/access_token")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
        })
}

fn models_for_account(
    cfg: &Config,
    c: &Connection,
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
) -> Vec<String> {
    let raw = match c.provider.as_str() {
        "codex" => codex_models_for_account(c),
        "claude" => {
            if providers::claude::read_subscription_auth(c).is_some() {
                providers::claude::default_models()
            } else {
                Vec::new()
            }
        }
        "agy" => {
            let mut single = HashMap::new();
            if let Some(groups) = groups_by_id.get(&c.id) {
                single.insert(c.id.clone(), groups.clone());
            }
            providers::antigravity::catalog_models(&single)
        }
        _ => Vec::new(),
    };
    raw.into_iter()
        .filter(|m| !routing::model_disabled(cfg, &c.id, m))
        .collect()
}

fn account_has_credentials(
    c: &Connection,
    codex_status: &HashMap<String, &'static str>,
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
) -> bool {
    if matches!(
        codex_status.get(&c.id).copied(),
        Some("Signed out" | "Sign-in failed")
    ) {
        return false;
    }
    match c.provider.as_str() {
        "codex" => has_codex_credentials(c),
        "claude" => providers::claude::read_subscription_auth(c).is_some(),
        "agy" => {
            groups_by_id
                .get(&c.id)
                .is_some_and(|g| !g.is_empty())
                || providers::antigravity::profile_dir(&c.id).exists()
        }
        _ => false,
    }
}

pub fn build_status(
    cfg: &Config,
    active_sessions: usize,
    cooling_targets: usize,
    scheduler_strategy: impl Into<String>,
    shadow_mode: bool,
    started_ms: u64,
    now_ms: u64,
) -> StatusResponse {
    let accounts = cfg
        .connections
        .iter()
        .filter(|c| is_subscription_account(c))
        .count();
    let endpoints = cfg
        .connections
        .iter()
        .filter(|c| is_endpoint(&c.provider))
        .count();
    StatusResponse {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        accounts,
        endpoints,
        active_sessions,
        cooling_targets,
        scheduler_strategy: scheduler_strategy.into(),
        shadow_mode,
        uptime_ms: now_ms.saturating_sub(started_ms),
    }
}

pub fn build_auth_files(
    cfg: &Config,
    codex_status: &HashMap<String, &'static str>,
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
    cooldowns: &HashMap<String, u64>,
    now_ms: u64,
) -> AuthFilesV8Response {
    let files = cfg
        .connections
        .iter()
        .filter(|c| is_subscription_account(c))
        .map(|c| {
            let models = models_for_account(cfg, c, groups_by_id);
            let email = match c.provider.as_str() {
                "claude" => providers::claude::extract_email(&c.id),
                "agy" => providers::antigravity::extract_email(&c.id),
                _ => None,
            };
            let cooldown_until = cooldowns.get(&c.id).copied().filter(|&ts| ts > now_ms);
            AuthFileV8 {
                id: c.id.clone(),
                provider: c.provider.clone(),
                label: c.label.clone(),
                disabled: !c.active,
                has_credentials: account_has_credentials(c, codex_status, groups_by_id),
                email,
                cooldown_until,
                models_count: models.len(),
            }
        })
        .collect();
    AuthFilesV8Response { files }
}

pub fn build_auth_file_models(
    cfg: &Config,
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
    filter_id: Option<&str>,
) -> Result<AuthFileModelsResponse, Failure> {
    let filter = filter_id.map(str::trim).filter(|s| !s.is_empty());
    let mut accounts_map = BTreeMap::new();
    let mut found = false;

    for c in cfg.connections.iter().filter(|c| is_subscription_account(c)) {
        if let Some(target) = filter {
            if c.id != target {
                continue;
            }
        }
        found = true;
        accounts_map.insert(c.id.clone(), models_for_account(cfg, c, groups_by_id));
    }

    if filter.is_some() && !found {
        return Err(fail(Code::NOT_FOUND, "Account not found."));
    }
    Ok(AuthFileModelsResponse {
        accounts: accounts_map,
    })
}

pub fn merge_scheduler_patch(current: &Value, patch: &Value) -> Result<Value, Failure> {
    let Some(base_obj) = current.as_object() else {
        return Err(fail(
            Code::INTERNAL_SERVER_ERROR,
            "Current scheduler settings are not an object.",
        ));
    };
    let Some(patch_obj) = patch.as_object() else {
        return Err(fail(
            Code::BAD_REQUEST,
            "Scheduler patch payload must be a JSON object.",
        ));
    };
    let mut merged = base_obj.clone();
    for (key, value) in patch_obj {
        if !base_obj.contains_key(key) {
            return Err(fail(
                Code::BAD_REQUEST,
                format!("Unknown scheduler setting field: {key}"),
            ));
        }
        merged.insert(key.clone(), value.clone());
    }
    Ok(Value::Object(merged))
}

/// `GET /v8/management/status`
pub async fn status(State(s): State<App>, h: HeaderMap) -> Result<Json<StatusResponse>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let cfg = s.config.lock().unwrap().clone();
    let now_ms = now();
    Ok(Json(build_status(
        &cfg,
        s.scheduler.active_sessions_count(),
        s.scheduler.cooling_targets_count(now_ms),
        s.scheduler.strategy_name(),
        s.scheduler.shadow_mode(),
        s.started,
        now_ms,
    )))
}

/// `GET /v8/management/auth-files`
pub async fn auth_files(
    State(s): State<App>,
    h: HeaderMap,
) -> Result<Json<AuthFilesV8Response>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let cfg = s.config.lock().unwrap().clone();
    let codex_status = s.codex.lock().unwrap().clone();
    let groups_by_id = s.groups.lock().unwrap().clone();
    let now_ms = now();
    let cooldowns: HashMap<String, u64> = s
        .scheduler
        .cooldowns(now_ms)
        .into_iter()
        .map(|entry| (entry.id, entry.cooldown_until))
        .collect();
    Ok(Json(build_auth_files(
        &cfg,
        &codex_status,
        &groups_by_id,
        &cooldowns,
        now_ms,
    )))
}

/// `GET /v8/management/auth-files/models`
pub async fn auth_files_models(
    State(s): State<App>,
    h: HeaderMap,
    Query(query): Query<AuthModelsQuery>,
) -> Result<Json<AuthFileModelsResponse>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let cfg = s.config.lock().unwrap().clone();
    let groups_by_id = s.groups.lock().unwrap().clone();
    Ok(Json(build_auth_file_models(
        &cfg,
        &groups_by_id,
        query.id.as_deref(),
    )?))
}

/// `GET /v8/management/scheduler`
pub async fn get_scheduler(State(s): State<App>, h: HeaderMap) -> Result<Json<Value>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let cfg = s.config.lock().unwrap().clone();
    let val = serde_json::to_value(&cfg.scheduler).map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not serialize scheduler settings.",
        )
    })?;
    Ok(Json(sanitize_value(val)))
}

/// `PATCH /v8/management/scheduler`
pub async fn patch_scheduler(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(patch): CleanJson<Value>,
) -> Result<Json<Value>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let _guard = s.edit.lock().await;
    let mut next = (**s.config.lock().unwrap()).clone();
    let current = serde_json::to_value(&next.scheduler).map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not serialize scheduler settings.",
        )
    })?;
    let merged = merge_scheduler_patch(&current, &patch)?;
    let updated = serde_json::from_value(merged).map_err(|e| {
        fail(
            Code::BAD_REQUEST,
            format!("Invalid scheduler settings: {e}"),
        )
    })?;
    next.scheduler = updated;
    let response_value = serde_json::to_value(&next.scheduler).map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not serialize updated scheduler settings.",
        )
    })?;
    let settings_copy = next.scheduler.clone();
    save(&s, Arc::new(next)).await?;
    s.scheduler.update_settings(settings_copy);
    Ok(Json(sanitize_value(response_value)))
}

/// `GET /v8/management/cooldowns`
pub async fn cooldowns(
    State(s): State<App>,
    h: HeaderMap,
) -> Result<Json<CooldownsResponse>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    Ok(Json(CooldownsResponse {
        cooldowns: s.scheduler.cooldowns(now()),
    }))
}

/// `DELETE /v8/management/cooldowns/{id}`
pub async fn clear_cooldown(
    State(s): State<App>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Code, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    if s.scheduler.clear_cooldown(&id) {
        s.touch();
        Ok(Code::NO_CONTENT)
    } else {
        Err(fail(Code::NOT_FOUND, "Cooldown not found."))
    }
}

/// `GET /v8/management/sessions`
pub async fn sessions(
    State(s): State<App>,
    h: HeaderMap,
) -> Result<Json<SessionsResponse>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    Ok(Json(SessionsResponse {
        sessions: s.scheduler.sessions(now()),
    }))
}

/// `GET /v8/management/decisions`
pub async fn decisions(
    State(s): State<App>,
    h: HeaderMap,
    Query(query): Query<DecisionsQuery>,
) -> Result<Json<DecisionsResponse>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    Ok(Json(DecisionsResponse {
        decisions: s.scheduler.decisions(limit),
    }))
}

/// `GET /v8/management/plugins`
pub async fn plugins(
    State(s): State<App>,
    h: HeaderMap,
) -> Result<Json<providers::PluginSnapshot>, Failure> {
    usage_hub::authorize(&s.token, &h, true)?;
    Ok(Json(s.providers.plugin_snapshot()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;

    fn mk_conn(id: &str, provider: &str, label: &str, active: bool) -> Connection {
        Connection {
            id: id.into(),
            provider: provider.into(),
            label: label.into(),
            url: String::new(),
            favicon: String::new(),
            active,
            favorite: false,
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: [("SECRET_ENV".into(), "super-secret".into())]
                .into_iter()
                .collect(),
            readings: vec![],
        }
    }

    fn mk_config(connections: Vec<Connection>) -> Config {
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
            connections,
            encrypted_keys: "enc-secret".into(),
            api_keys: [("openai-1".into(), "sk-secret".into())]
                .into_iter()
                .collect(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    #[test]
    fn sanitize_value_strips_all_secret_fields_recursively() {
        let dirty = json!({
            "strategy": "p2c",
            "api_key": "sk-123",
            "accessToken": "oat-123",
            "nested": {
                "refresh_token": "ort-123",
                "acp_env": {"FOO": "bar"},
                "encrypted_keys": "blob",
                "custom_token": "t",
                "safe_field": "ok"
            },
            "items": [{"password": "pw", "label": "Work"}]
        });
        let clean = sanitize_value(dirty);
        let serialized = clean.to_string();
        for forbidden in ["sk-123", "oat-123", "ort-123", "FOO", "blob", "pw"] {
            assert!(!serialized.contains(forbidden), "leaked {forbidden}");
        }
        assert_eq!(clean["strategy"], "p2c");
        assert_eq!(clean["nested"]["safe_field"], "ok");
        assert_eq!(clean["items"][0]["label"], "Work");
    }

    #[test]
    fn build_status_counts_accounts_and_endpoints() {
        let cfg = mk_config(vec![
            mk_conn("codex-1", "codex", "Codex", true),
            mk_conn("claude-1", "claude", "Claude", true),
            mk_conn("agy-1", "agy", "Agy", false),
            mk_conn("openai-1", "openai", "OpenAI", true),
            mk_conn("acp-1", "acp", "ACP", true),
        ]);
        let st = build_status(&cfg, 3, 1, "p2c", true, 1_000, 5_500);
        assert_eq!(st.accounts, 3);
        assert_eq!(st.endpoints, 2);
        assert_eq!(st.active_sessions, 3);
        assert_eq!(st.cooling_targets, 1);
        assert_eq!(st.scheduler_strategy, "p2c");
        assert!(st.shadow_mode);
        assert_eq!(st.uptime_ms, 4_500);
    }

    #[test]
    fn build_auth_files_never_exposes_secrets_and_marks_cooldown() {
        let now_ms = 1_700_000_000_000;
        let cfg = mk_config(vec![
            mk_conn("agy-test-1", "agy", "Agy Main", false),
            mk_conn("openai-1", "openai", "OpenAI API", true),
        ]);
        let mut groups = HashMap::new();
        groups.insert(
            "agy-test-1".to_owned(),
            vec![accounts::Group {
                name: "Gemini".into(),
                description: Some("gemini-2.5-pro".into()),
                buckets: vec![accounts::Bucket {
                    id: None,
                    kind: None,
                    window: "5h".into(),
                    remaining_fraction: Some(0.8),
                    reset_time: None,
                    disabled: false,
                    history: VecDeque::new(),
                }],
            }],
        );
        let mut cooldowns = HashMap::new();
        cooldowns.insert("agy-test-1".to_owned(), now_ms + 30_000);

        let resp = build_auth_files(&cfg, &HashMap::new(), &groups, &cooldowns, now_ms);
        assert_eq!(resp.files.len(), 1);
        let file = &resp.files[0];
        assert_eq!(file.id, "agy-test-1");
        assert_eq!(file.provider, "agy");
        assert!(file.disabled);
        assert!(file.has_credentials);
        assert_eq!(file.cooldown_until, Some(now_ms + 30_000));
        assert!(file.models_count >= 1);

        let serialized = serde_json::to_string(&resp).unwrap();
        assert!(!serialized.contains("super-secret"));
        assert!(!serialized.contains("sk-secret"));
        assert!(!serialized.contains("enc-secret"));
    }

    #[test]
    fn build_auth_file_models_filters_by_id_and_returns_404_when_missing() {
        let cfg = mk_config(vec![mk_conn("agy-only", "agy", "Agy", true)]);
        let mut groups = HashMap::new();
        groups.insert(
            "agy-only".to_owned(),
            vec![accounts::Group {
                name: "Gemini".into(),
                description: Some("gemini-2.5-pro".into()),
                buckets: vec![],
            }],
        );

        let all = build_auth_file_models(&cfg, &groups, None).unwrap();
        assert!(all.accounts.contains_key("agy-only"));

        let one = build_auth_file_models(&cfg, &groups, Some("agy-only")).unwrap();
        assert_eq!(one.accounts.len(), 1);

        let missing = build_auth_file_models(&cfg, &groups, Some("does-not-exist")).unwrap_err();
        assert_eq!(missing.0, Code::NOT_FOUND);
    }

    #[test]
    fn merge_scheduler_patch_rejects_unknown_fields_and_non_objects() {
        let current = json!({"strategy": "legacy", "shadow_mode": false});
        let merged = merge_scheduler_patch(&current, &json!({"shadow_mode": true})).unwrap();
        assert_eq!(merged["strategy"], "legacy");
        assert_eq!(merged["shadow_mode"], true);

        let bad_field = merge_scheduler_patch(&current, &json!({"unknown": 1})).unwrap_err();
        assert_eq!(bad_field.0, Code::BAD_REQUEST);

        let bad_type = merge_scheduler_patch(&current, &json!(["not-an-object"])).unwrap_err();
        assert_eq!(bad_type.0, Code::BAD_REQUEST);
    }

    #[test]
    fn authorize_contract_requires_nonempty_token() {
        let empty = HeaderMap::new();
        assert!(usage_hub::authorize("", &empty, true).is_err());

        let mut h = HeaderMap::new();
        h.insert("x-management-key", "mgmt-secret".parse().unwrap());
        assert!(usage_hub::authorize("mgmt-secret", &h, true).is_ok());
        assert!(usage_hub::authorize("mgmt-secret", &empty, true).is_err());
    }
}
