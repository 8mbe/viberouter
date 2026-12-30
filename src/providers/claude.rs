use crate::{acp::CLAUDE_PROFILE_HEADER, api_keys::ct_eq, home, Config, Connection};
use axum::http::HeaderMap;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fmt, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub const CLAUDE_SUBSCRIPTION_BASE: &str = "https://api.anthropic.com";
pub const CLAUDE_OAUTH_TOKEN_URL: &str = "https://console.anthropic.com/v1/oauth/token";

pub fn subscription_base() -> &'static str {
    static BASE: OnceLock<String> = OnceLock::new();
    BASE.get_or_init(|| {
        env::var("VIBEROUTER_CLAUDE_SUBSCRIPTION_BASE")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| CLAUDE_SUBSCRIPTION_BASE.to_owned())
    })
}
pub const CLAUDE_OAUTH_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const REFRESH_BUFFER_MS: u64 = 5 * 60 * 1000;
const CREDENTIALS_FILE: &str = ".credentials.json";
const CLAUDE_STATE_FILE: &str = ".claude.json";

pub const CLAUDE_DEFAULT_MODELS: &[&str] = &[
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-opus-4-5-20251101",
    "claude-sonnet-4-5-20250929",
    "claude-haiku-4-5-20251001",
];

#[derive(Clone)]
pub struct ClaudeSubscriptionAuth {
    pub id: String,
    pub label: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<u64>,
    pub email: Option<String>,
    pub subscription_type: Option<String>,
    pub scopes: Vec<String>,
    pub models: Vec<String>,
}

impl fmt::Debug for ClaudeSubscriptionAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClaudeSubscriptionAuth")
            .field("id", &self.id)
            .field("label", &self.label)
            .field("access_token", &"<redacted>")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "<redacted>"),
            )
            .field("expires_at", &self.expires_at)
            .field("email", &self.email)
            .field("subscription_type", &self.subscription_type)
            .field("scopes", &self.scopes)
            .field("models", &self.models)
            .finish()
    }
}

/// Returns the isolated configuration directory for a Claude profile, matching
/// `accounts::profile_env`.
pub fn profile_dir(id: &str) -> PathBuf {
    if id == "claude" {
        env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os("HOME")
                    .or_else(|| env::var_os("USERPROFILE"))
                    .filter(|v| !v.is_empty())
                    .map(|h| PathBuf::from(h).join(".claude"))
            })
            .unwrap_or_else(|| PathBuf::from(".claude"))
    } else {
        home().join("profiles").join(id)
    }
}

pub fn default_models() -> Vec<String> {
    CLAUDE_DEFAULT_MODELS
        .iter()
        .map(|id| (*id).to_owned())
        .collect()
}

pub fn catalog_json() -> Value {
    let data: Vec<Value> = CLAUDE_DEFAULT_MODELS
        .iter()
        .map(|id| {
            json!({
                "id": id,
                "type": "model",
                "display_name": id,
                "owned_by": "anthropic",
            })
        })
        .collect();
    json!({
        "data": data,
        "has_more": false,
    })
}

fn non_empty_str<'a>(v: &'a Value, pointers: &[&str]) -> Option<&'a str> {
    for ptr in pointers {
        if let Some(s) = v.pointer(ptr).and_then(Value::as_str).map(str::trim) {
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn parse_expires_at(v: &Value, pointers: &[&str]) -> Option<u64> {
    for ptr in pointers {
        let Some(field) = v.pointer(ptr) else {
            continue;
        };
        if let Some(raw) = field.as_u64() {
            // Claude Code stores epoch milliseconds; convert seconds if needed.
            return if raw > 0 && raw < 10_000_000_000 {
                raw.checked_mul(1000)
            } else if raw > 0 {
                Some(raw)
            } else {
                None
            };
        }
        if let Some(raw) = field.as_str() {
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw.trim()) {
                return u64::try_from(dt.timestamp_millis()).ok();
            }
            if let Ok(num) = raw.trim().parse::<u64>() {
                return if num > 0 && num < 10_000_000_000 {
                    num.checked_mul(1000)
                } else if num > 0 {
                    Some(num)
                } else {
                    None
                };
            }
        }
    }
    None
}

fn parse_scopes(v: &Value, pointers: &[&str]) -> Vec<String> {
    for ptr in pointers {
        let Some(field) = v.pointer(ptr) else {
            continue;
        };
        if let Some(arr) = field.as_array() {
            let scopes: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if !scopes.is_empty() {
                return scopes;
            }
        }
        if let Some(raw) = field.as_str() {
            let scopes: Vec<String> = raw
                .split_whitespace()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            if !scopes.is_empty() {
                return scopes;
            }
        }
    }
    Vec::new()
}

fn read_json_file(path: &Path) -> Option<Value> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Extracts email address strictly from the given profile directory (never
/// crossing into another profile or the global `$HOME/.claude.json`).
pub fn extract_email_from_dir(dir: &Path) -> Option<String> {
    if let Some(creds) = read_json_file(&dir.join(CREDENTIALS_FILE)) {
        if let Some(email) = non_empty_str(
            &creds,
            &[
                "/claudeAiOauth/email",
                "/claudeAiOauth/emailAddress",
                "/oauthAccount/emailAddress",
                "/email",
                "/emailAddress",
            ],
        ) {
            return Some(email.to_owned());
        }
    }
    if let Some(state) = read_json_file(&dir.join(CLAUDE_STATE_FILE)) {
        if let Some(email) = non_empty_str(
            &state,
            &["/oauthAccount/emailAddress", "/user/email", "/email"],
        ) {
            return Some(email.to_owned());
        }
    }
    None
}

pub fn extract_email(id: &str) -> Option<String> {
    extract_email_from_dir(&profile_dir(id))
}

pub fn parse_subscription_auth_from_dir(
    id: &str,
    label: &str,
    dir: &Path,
) -> Option<ClaudeSubscriptionAuth> {
    let creds = read_json_file(&dir.join(CREDENTIALS_FILE))?;
    let access_token = non_empty_str(
        &creds,
        &[
            "/claudeAiOauth/accessToken",
            "/claudeAiOauth/access_token",
            "/accessToken",
            "/access_token",
        ],
    )?
    .to_owned();
    let refresh_token = non_empty_str(
        &creds,
        &[
            "/claudeAiOauth/refreshToken",
            "/claudeAiOauth/refresh_token",
            "/refreshToken",
            "/refresh_token",
        ],
    )
    .map(str::to_owned);
    let expires_at = parse_expires_at(
        &creds,
        &[
            "/claudeAiOauth/expiresAt",
            "/claudeAiOauth/expires_at",
            "/expiresAt",
            "/expires_at",
        ],
    );
    let subscription_type = non_empty_str(
        &creds,
        &[
            "/claudeAiOauth/subscriptionType",
            "/claudeAiOauth/subscription_type",
            "/subscriptionType",
            "/subscription_type",
        ],
    )
    .map(str::to_owned);
    let scopes = parse_scopes(&creds, &["/claudeAiOauth/scopes", "/scopes"]);
    let email = extract_email_from_dir(dir);

    Some(ClaudeSubscriptionAuth {
        id: id.to_owned(),
        label: label.to_owned(),
        access_token,
        refresh_token,
        expires_at,
        email,
        subscription_type,
        scopes,
        models: default_models(),
    })
}

/// Reads OAuth credentials for a Claude connection from `<profile_dir>/.credentials.json`.
/// Safely returns `None` when missing, invalid, or macOS keychain-only.
pub fn read_subscription_auth(c: &Connection) -> Option<ClaudeSubscriptionAuth> {
    if c.provider != "claude" {
        return None;
    }
    let dir = profile_dir(&c.id);
    parse_subscription_auth_from_dir(&c.id, &c.label, &dir)
}

/// Lists all readable Claude subscription accounts, active account first.
pub fn subscription_accounts(cfg: &Config) -> Vec<ClaudeSubscriptionAuth> {
    let mut conns: Vec<&Connection> = cfg
        .connections
        .iter()
        .filter(|c| c.provider == "claude")
        .collect();
    conns.sort_by_key(|c| !c.active);
    conns
        .into_iter()
        .filter_map(read_subscription_auth)
        .collect()
}

fn is_safe_profile_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Validates `x-viberouter-claude-profile: <launcher_token> <profile_id>` using
/// constant-time token comparison and returns the verified profile ID.
pub fn verify_profile_header(headers: &HeaderMap, launcher_token: &str) -> Option<String> {
    let expected = launcher_token.trim();
    if expected.is_empty() {
        return None;
    }
    let raw = headers.get(CLAUDE_PROFILE_HEADER)?.to_str().ok()?.trim();
    let (provided_token, rest) = raw.split_once(char::is_whitespace)?;
    let profile_id = rest.trim();
    if profile_id.contains(char::is_whitespace) || !is_safe_profile_id(profile_id) {
        return None;
    }
    ct_eq(provided_token, expected).then(|| profile_id.to_owned())
}

fn profile_refresh_lock(id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    map.lock()
        .unwrap()
        .entry(id.to_owned())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// Atomically writes `.credentials.json` inside `dir` with `0o600` permissions on Unix.
pub fn write_credentials_atomic(dir: &Path, payload: &Value) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create Claude profile directory: {e}"))?;
    let bytes = serde_json::to_vec_pretty(payload)
        .map_err(|e| format!("Failed to serialize Claude credentials: {e}"))?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|e| format!("Failed to create temporary credentials file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to set credentials permissions: {e}"))?;
    }
    temp.write_all(&bytes)
        .map_err(|e| format!("Failed to write temporary credentials file: {e}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("Failed to sync credentials file: {e}"))?;
    temp.persist(dir.join(CREDENTIALS_FILE))
        .map_err(|e| format!("Failed to persist credentials file: {}", e.error))?;
    Ok(())
}

fn merge_refreshed_credentials(existing: Option<Value>, token_resp: &Value, now_ms: u64) -> Value {
    let mut root = match existing {
        Some(Value::Object(map)) => Value::Object(map),
        _ => json!({}),
    };
    let use_nested = root
        .get("claudeAiOauth")
        .is_some_and(Value::is_object)
        || !root.get("accessToken").is_some_and(Value::is_string);

    let new_access = token_resp
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let new_refresh = token_resp
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let new_expires_at = token_resp
        .get("expires_in")
        .and_then(Value::as_u64)
        .and_then(|secs| secs.checked_mul(1000))
        .and_then(|ms| now_ms.checked_add(ms))
        .or_else(|| parse_expires_at(token_resp, &["/expires_at", "/expiresAt"]));
    let new_scopes = parse_scopes(token_resp, &["/scope", "/scopes"]);

    if use_nested {
        let entry = root
            .as_object_mut()
            .unwrap()
            .entry("claudeAiOauth")
            .or_insert_with(|| json!({}));
        if !entry.is_object() {
            *entry = json!({});
        }
        let obj = entry.as_object_mut().unwrap();
        if let Some(tok) = new_access {
            obj.insert("accessToken".to_owned(), json!(tok));
        }
        if let Some(ref_tok) = new_refresh {
            obj.insert("refreshToken".to_owned(), json!(ref_tok));
        }
        if let Some(exp) = new_expires_at {
            obj.insert("expiresAt".to_owned(), json!(exp));
        }
        if !new_scopes.is_empty() {
            obj.insert("scopes".to_owned(), json!(new_scopes));
        }
    } else {
        let obj = root.as_object_mut().unwrap();
        if let Some(tok) = new_access {
            obj.insert("accessToken".to_owned(), json!(tok));
        }
        if let Some(ref_tok) = new_refresh {
            obj.insert("refreshToken".to_owned(), json!(ref_tok));
        }
        if let Some(exp) = new_expires_at {
            obj.insert("expiresAt".to_owned(), json!(exp));
        }
        if !new_scopes.is_empty() {
            obj.insert("scopes".to_owned(), json!(new_scopes));
        }
    }
    root
}

fn needs_refresh(auth: &ClaudeSubscriptionAuth, now_ms: u64) -> bool {
    auth.expires_at
        .is_some_and(|exp| exp <= now_ms.saturating_add(REFRESH_BUFFER_MS))
}

async fn refresh_in_dir(
    client: &reqwest::Client,
    id: &str,
    label: &str,
    dir: &Path,
    token_url: &str,
    now_ms: u64,
) -> Result<ClaudeSubscriptionAuth, String> {
    let lock = profile_refresh_lock(id);
    let _guard = lock.lock().await;

    let current = parse_subscription_auth_from_dir(id, label, dir)
        .ok_or_else(|| "Claude OAuth credentials are not available.".to_owned())?;
    if !needs_refresh(&current, now_ms) {
        return Ok(current);
    }
    let refresh_token = current
        .refresh_token
        .as_deref()
        .ok_or_else(|| "Claude OAuth token expired and no refresh token is stored.".to_owned())?;

    let body = json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": CLAUDE_OAUTH_CLIENT_ID,
    });
    let resp = client
        .post(token_url)
        .timeout(Duration::from_secs(20))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("Claude OAuth refresh request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Claude OAuth refresh failed with HTTP {}.",
            resp.status().as_u16()
        ));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read Claude OAuth refresh response: {e}"))?;
    let token_resp: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Claude OAuth refresh returned invalid JSON.".to_owned())?;
    if non_empty_str(&token_resp, &["/access_token"]).is_none() {
        return Err("Claude OAuth refresh response omitted access_token.".to_owned());
    }

    let existing = read_json_file(&dir.join(CREDENTIALS_FILE));
    let merged = merge_refreshed_credentials(existing, &token_resp, now_ms);
    write_credentials_atomic(dir, &merged)?;

    parse_subscription_auth_from_dir(id, label, dir)
        .ok_or_else(|| "Failed to reload refreshed Claude credentials.".to_owned())
}

/// Refreshes a Claude profile's OAuth token under a per-profile mutex when close
/// to expiry, atomically persisting updated credentials back to `.credentials.json`.
pub async fn refresh_if_needed(
    client: &reqwest::Client,
    c: &Connection,
    now_ms: u64,
) -> Result<ClaudeSubscriptionAuth, String> {
    if c.provider != "claude" {
        return Err("Connection is not a Claude subscription profile.".to_owned());
    }
    let dir = profile_dir(&c.id);
    refresh_in_dir(client, &c.id, &c.label, &dir, CLAUDE_OAUTH_TOKEN_URL, now_ms).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn parses_nested_claude_ai_oauth_and_email() {
        let tmp = tempfile::tempdir().unwrap();
        let creds = json!({
            "claudeAiOauth": {
                "accessToken": "sk-ant-oat01-secret",
                "refreshToken": "sk-ant-ort01-refresh",
                "expiresAt": 1_800_000_000_000u64,
                "scopes": ["user:inference", "user:profile"],
                "subscriptionType": "max"
            },
            "mcpOAuth": { "keep": true }
        });
        fs::write(
            tmp.path().join(CREDENTIALS_FILE),
            serde_json::to_vec(&creds).unwrap(),
        )
        .unwrap();
        fs::write(
            tmp.path().join(CLAUDE_STATE_FILE),
            serde_json::to_vec(&json!({
                "oauthAccount": { "emailAddress": "alice@example.com" }
            }))
            .unwrap(),
        )
        .unwrap();

        let auth = parse_subscription_auth_from_dir("claude-1", "Work", tmp.path()).unwrap();
        assert_eq!(auth.id, "claude-1");
        assert_eq!(auth.label, "Work");
        assert_eq!(auth.access_token, "sk-ant-oat01-secret");
        assert_eq!(auth.refresh_token.as_deref(), Some("sk-ant-ort01-refresh"));
        assert_eq!(auth.expires_at, Some(1_800_000_000_000));
        assert_eq!(auth.subscription_type.as_deref(), Some("max"));
        assert_eq!(auth.scopes, vec!["user:inference", "user:profile"]);
        assert_eq!(auth.email.as_deref(), Some("alice@example.com"));
        assert!(!auth.models.is_empty());

        let dbg = format!("{auth:?}");
        assert!(!dbg.contains("sk-ant-oat01-secret"));
        assert!(!dbg.contains("sk-ant-ort01-refresh"));
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn parses_top_level_tokens_and_seconds_expiry() {
        let tmp = tempfile::tempdir().unwrap();
        let creds = json!({
            "access_token": "tok-top",
            "refresh_token": "ref-top",
            "expires_at": 1_800_000_000u64,
            "scopes": "user:inference user:profile",
            "email": "bob@example.com"
        });
        fs::write(
            tmp.path().join(CREDENTIALS_FILE),
            serde_json::to_vec(&creds).unwrap(),
        )
        .unwrap();

        let auth = parse_subscription_auth_from_dir("claude-2", "Top", tmp.path()).unwrap();
        assert_eq!(auth.access_token, "tok-top");
        assert_eq!(auth.refresh_token.as_deref(), Some("ref-top"));
        assert_eq!(auth.expires_at, Some(1_800_000_000_000));
        assert_eq!(auth.email.as_deref(), Some("bob@example.com"));
        assert_eq!(auth.scopes, vec!["user:inference", "user:profile"]);
    }

    #[test]
    fn missing_or_invalid_credentials_return_none() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(parse_subscription_auth_from_dir("c", "C", tmp.path()).is_none());
        assert!(extract_email_from_dir(tmp.path()).is_none());

        fs::write(tmp.path().join(CREDENTIALS_FILE), b"{not-json").unwrap();
        assert!(parse_subscription_auth_from_dir("c", "C", tmp.path()).is_none());

        fs::write(
            tmp.path().join(CREDENTIALS_FILE),
            serde_json::to_vec(&json!({"claudeAiOauth": {"accessToken": ""}})).unwrap(),
        )
        .unwrap();
        assert!(parse_subscription_auth_from_dir("c", "C", tmp.path()).is_none());
    }

    #[test]
    fn verifies_profile_header_constant_time_and_rejects_traversal() {
        let mut h = HeaderMap::new();
        h.insert(
            CLAUDE_PROFILE_HEADER,
            HeaderValue::from_static("tok-secret claude-work_1"),
        );
        assert_eq!(
            verify_profile_header(&h, "tok-secret").as_deref(),
            Some("claude-work_1")
        );
        assert_eq!(verify_profile_header(&h, "tok-wrong!"), None);
        assert_eq!(verify_profile_header(&h, ""), None);

        let mut traversal = HeaderMap::new();
        traversal.insert(
            CLAUDE_PROFILE_HEADER,
            HeaderValue::from_static("tok-secret ../etc"),
        );
        assert_eq!(verify_profile_header(&traversal, "tok-secret"), None);

        let mut extra = HeaderMap::new();
        extra.insert(
            CLAUDE_PROFILE_HEADER,
            HeaderValue::from_static("tok-secret a b"),
        );
        assert_eq!(verify_profile_header(&extra, "tok-secret"), None);
    }

    #[test]
    fn atomic_write_back_preserves_siblings_and_sets_mode_600() {
        let tmp = tempfile::tempdir().unwrap();
        let existing = json!({
            "mcpOAuth": { "server": "keep" },
            "claudeAiOauth": {
                "accessToken": "old-tok",
                "refreshToken": "old-ref",
                "expiresAt": 1_000_000_000_000u64,
                "subscriptionType": "pro"
            }
        });
        let merged = merge_refreshed_credentials(
            Some(existing),
            &json!({
                "access_token": "new-tok",
                "refresh_token": "new-ref",
                "expires_in": 3600,
                "scope": "user:inference user:profile"
            }),
            1_700_000_000_000,
        );
        write_credentials_atomic(tmp.path(), &merged).unwrap();

        let cred_path = tmp.path().join(CREDENTIALS_FILE);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cred_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let reloaded: Value = serde_json::from_slice(&fs::read(&cred_path).unwrap()).unwrap();
        assert_eq!(reloaded["mcpOAuth"]["server"], "keep");
        assert_eq!(reloaded["claudeAiOauth"]["accessToken"], "new-tok");
        assert_eq!(reloaded["claudeAiOauth"]["refreshToken"], "new-ref");
        assert_eq!(
            reloaded["claudeAiOauth"]["expiresAt"],
            1_700_000_000_000u64 + 3_600_000
        );
        assert_eq!(reloaded["claudeAiOauth"]["subscriptionType"], "pro");
    }

    #[test]
    fn catalog_json_contains_default_models() {
        let cat = catalog_json();
        let list = cat["data"].as_array().unwrap();
        assert_eq!(list.len(), CLAUDE_DEFAULT_MODELS.len());
        assert!(list
            .iter()
            .any(|item| item["id"].as_str() == Some("claude-sonnet-4-6")));
    }
}
