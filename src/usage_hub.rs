use super::*;
use axum::extract::Query;
use std::collections::HashSet;

const CODEX_USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_URL: &str =
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";

fn non_empty_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn extract_credential(headers: &HeaderMap) -> Option<&str> {
    bearer_key(headers)
        .or_else(|| non_empty_header(headers, "x-management-key"))
        .or_else(|| non_empty_header(headers, "x-viberouter-token"))
}

pub fn authorize(
    configured_token: &str,
    headers: &HeaderMap,
    require_nonempty_when_unset: bool,
) -> Result<(), Failure> {
    let provided = extract_credential(headers);
    if !configured_token.is_empty() {
        if provided == Some(configured_token) {
            Ok(())
        } else {
            Err(fail(Code::UNAUTHORIZED, "Unauthorized"))
        }
    } else if require_nonempty_when_unset && provided.is_none() {
        Err(fail(Code::UNAUTHORIZED, "Unauthorized"))
    } else {
        Ok(())
    }
}

fn iso_utc(ms: u64) -> Option<String> {
    let ms = i64::try_from(ms).ok()?;
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

fn normalize_rfc3339(raw: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| {
            dt.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        })
}

fn used_percent_from_remaining(remaining: f64) -> Option<f64> {
    remaining
        .is_finite()
        .then(|| (100.0 - remaining).clamp(0.0, 100.0))
}

fn used_percent_from_fraction(fraction: f64) -> Option<f64> {
    fraction
        .is_finite()
        .then(|| ((1.0 - fraction) * 100.0).clamp(0.0, 100.0))
}

fn provider_title(provider: &str) -> &'static str {
    match provider {
        "codex" => "Codex",
        "claude" => "Claude Code",
        "agy" => "Antigravity",
        "acp" => "ACP",
        _ => "",
    }
}

fn has_quota_status(provider: &str, status: Option<&str>) -> bool {
    if matches!(
        status,
        Some("Signed out" | "API key · no plan limits" | "Sign-in failed")
    ) {
        return false;
    }
    if provider == "codex" && matches!(status, Some("Limits unavailable" | "Codex unavailable")) {
        return false;
    }
    true
}

fn active_reading<'a>(
    connection: &'a Connection,
    status: Option<&str>,
    now_ms: u64,
) -> Option<&'a Reading> {
    if !has_quota_status(&connection.provider, status) {
        return None;
    }
    let reading = connection.readings.last()?;
    (reading.short_reset.max(reading.week_reset) > now_ms).then_some(reading)
}

fn bucket_window_kind(window: &str) -> &'static str {
    let lower = window.trim().to_ascii_lowercase();
    if lower == "5h" || lower.contains("hour") || lower.contains("session") {
        "session"
    } else if lower == "weekly" || lower.contains("week") || lower.contains("7d") {
        "weekly"
    } else if lower == "monthly" || lower.contains("month") || lower.contains("30d") {
        "monthly"
    } else {
        "other"
    }
}

fn slug_segment(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn unique_window_id(group_name: &str, win_name: &str, used: &mut HashSet<String>) -> String {
    let g = slug_segment(group_name);
    let w = slug_segment(win_name);
    let base = match (g.is_empty(), w.is_empty()) {
        (false, false) => format!("{g}-{w}"),
        (false, true) => g,
        (true, false) => w,
        (true, true) => "bucket".to_owned(),
    };
    if used.insert(base.clone()) {
        return base;
    }
    let mut n = 2usize;
    loop {
        let candidate = format!("{base}-{n}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

#[derive(Deserialize, Default)]
pub struct QuotaQuery {
    #[serde(default)]
    pub provider: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct HttpQuotaResponse {
    pub version: u32,
    pub accounts: Vec<HttpQuotaAccount>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct HttpQuotaAccount {
    pub id: String,
    pub label: String,
    pub windows: Vec<HttpQuotaWindow>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HttpQuotaWindow {
    pub id: String,
    pub kind: &'static str,
    pub label: String,
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

fn parse_provider_filter(raw: Option<&str>) -> Option<Vec<String>> {
    let items: Vec<String> = raw?
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    (!items.is_empty()).then_some(items)
}

fn push_reading_windows(
    reading: &Reading,
    now_ms: u64,
    windows: &mut Vec<HttpQuotaWindow>,
    used_ids: &mut HashSet<String>,
) {
    if reading.short_reset > now_ms && !used_ids.contains("5h") {
        if let Some(used_percent) = used_percent_from_remaining(reading.short) {
            used_ids.insert("5h".to_owned());
            windows.push(HttpQuotaWindow {
                id: "5h".to_owned(),
                kind: "session",
                label: "5-hour".to_owned(),
                used_percent,
                resets_at: iso_utc(reading.short_reset),
            });
        }
    }
    if reading.week_reset > now_ms && !used_ids.contains("weekly") {
        if let Some(used_percent) = used_percent_from_remaining(reading.week) {
            used_ids.insert("weekly".to_owned());
            windows.push(HttpQuotaWindow {
                id: "weekly".to_owned(),
                kind: "weekly",
                label: "Weekly".to_owned(),
                used_percent,
                resets_at: iso_utc(reading.week_reset),
            });
        }
    }
}

pub fn build_http_quota(
    config: &Config,
    codex: &HashMap<String, &'static str>,
    account_groups: &HashMap<String, Vec<accounts::Group>>,
    provider_filter: Option<&str>,
    now_ms: u64,
) -> HttpQuotaResponse {
    let filter = parse_provider_filter(provider_filter);
    let mut accounts_out = Vec::new();
    for connection in &config.connections {
        let provider = connection.provider.as_str();

        if let Some(ref allowed) = filter {
            if !allowed.iter().any(|p| p == provider) {
                continue;
            }
        }
        let id = connection.id.trim();
        if id.is_empty() {
            continue;
        }
        if provider == "acp" {
            let mut windows = Vec::new();
            let mut used_ids = HashSet::new();
            if let Some(groups) = account_groups.get(&connection.id) {
                for group in groups {
                    let group_name = group.name.trim();
                    for bucket in &group.buckets {
                        if bucket.disabled {
                            continue;
                        }
                        let Some(used_percent) = bucket
                            .remaining_fraction
                            .and_then(used_percent_from_fraction)
                        else {
                            continue;
                        };
                        let win_name = bucket.window.trim();
                        let label = if !win_name.is_empty() {
                            if !group_name.is_empty() && group_name != connection.label.trim() {
                                format!("{group_name} · {win_name}")
                            } else {
                                win_name.to_owned()
                            }
                        } else if !group_name.is_empty() {
                            group_name.to_owned()
                        } else {
                            "Quota".to_owned()
                        };
                        let win_id = if let Some(raw_id) = bucket
                            .id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            let base = raw_id.to_owned();
                            if used_ids.insert(base.clone()) {
                                base
                            } else {
                                let mut n = 2usize;
                                loop {
                                    let candidate = format!("{base}-{n}");
                                    if used_ids.insert(candidate.clone()) {
                                        break candidate;
                                    }
                                    n += 1;
                                }
                            }
                        } else {
                            unique_window_id(group_name, win_name, &mut used_ids)
                        };
                        let kind = match bucket.kind.as_deref() {
                            Some("session") => "session",
                            Some("weekly") => "weekly",
                            Some("monthly") => "monthly",
                            Some("other") => "other",
                            _ => bucket_window_kind(win_name),
                        };
                        windows.push(HttpQuotaWindow {
                            id: win_id,
                            kind,
                            label,
                            used_percent,
                            resets_at: bucket.reset_time.as_deref().and_then(normalize_rfc3339),
                        });
                    }
                }
            }
            if !windows.is_empty() {
                accounts_out.push(HttpQuotaAccount {
                    id: id.to_owned(),
                    label: format!("ACP · {}", connection.label.trim()),
                    windows,
                });
                continue;
            }
        }
        if !CLIS.contains(&provider) {
            if !connection.keys.is_empty() {
                let mut emitted = false;
                for (idx, entry) in connection.keys.iter().enumerate() {
                    if let Some(start) = entry.balance {
                        emitted = true;
                        let spent =
                            billing::spend_of(&entry.period, &connection.billing.prices);
                        let key_label = if entry.label.trim().is_empty() {
                            format!("Key {}", idx + 1)
                        } else {
                            entry.label.trim().to_owned()
                        };
                        accounts_out.push(HttpQuotaAccount {
                            id: format!("{id}:{}", entry.id),
                            label: format!(
                                "{} · {} · ${:.2} left",
                                connection.label,
                                key_label,
                                start - spent
                            ),
                            windows: vec![HttpQuotaWindow {
                                id: "balance".into(),
                                kind: "other",
                                label: if billing::missing_prices_of(
                                    &entry.period,
                                    &connection.billing.prices,
                                ) {
                                    "API balance · Missing prices"
                                } else {
                                    "API balance"
                                }
                                .into(),
                                used_percent: if start > 0. {
                                    (100. * spent / start).min(100.)
                                } else {
                                    100.
                                },
                                resets_at: None,
                            }],
                        });
                    }
                }
                if emitted {
                    continue;
                }
            }
            if let Some(start) = connection.billing.balance {
                let spent = connection.billing.spent();
                accounts_out.push(HttpQuotaAccount {
                    id: id.into(),
                    label: format!("{} · ${:.2} left", connection.label, start - spent),
                    windows: vec![HttpQuotaWindow {
                        id: "balance".into(),
                        kind: "other",
                        label: if connection.billing.missing_prices() {
                            "API balance · Missing prices"
                        } else {
                            "API balance"
                        }
                        .into(),
                        used_percent: if start > 0. {
                            (100. * spent / start).min(100.)
                        } else {
                            100.
                        },
                        resets_at: None,
                    }],
                });
            }
            continue;
        }
        let status = codex.get(&connection.id).copied();
        let mut windows = Vec::new();
        let mut used_ids = HashSet::new();

        if provider == "agy" {
            if has_quota_status("agy", status) {
                if let Some(groups) = account_groups.get(&connection.id) {
                    for group in groups {
                        let group_name = group.name.trim();
                        for bucket in &group.buckets {
                            if bucket.disabled {
                                continue;
                            }
                            let Some(used_percent) = bucket
                                .remaining_fraction
                                .and_then(used_percent_from_fraction)
                            else {
                                continue;
                            };
                            let win_name = bucket.window.trim();
                            let label = match (group_name.is_empty(), win_name.is_empty()) {
                                (false, false) => format!("{group_name} · {win_name}"),
                                (false, true) => group_name.to_owned(),
                                (true, false) => win_name.to_owned(),
                                (true, true) => "Quota".to_owned(),
                            };
                            let win_id = unique_window_id(group_name, win_name, &mut used_ids);
                            windows.push(HttpQuotaWindow {
                                id: win_id,
                                kind: bucket_window_kind(win_name),
                                label,
                                used_percent,
                                resets_at: bucket.reset_time.as_deref().and_then(normalize_rfc3339),
                            });
                        }
                    }
                }
                if let Some(reading) = active_reading(connection, status, now_ms) {
                    push_reading_windows(reading, now_ms, &mut windows, &mut used_ids);
                }
            }
        } else if let Some(reading) = active_reading(connection, status, now_ms) {
            push_reading_windows(reading, now_ms, &mut windows, &mut used_ids);
        }

        if !windows.is_empty() {
            accounts_out.push(HttpQuotaAccount {
                id: id.to_owned(),
                label: format!("{} · {}", provider_title(provider), connection.label.trim()),
                windows,
            });
        }
    }
    HttpQuotaResponse {
        version: 1,
        accounts: accounts_out,
    }
}

pub async fn http_quota(
    State(s): State<App>,
    h: HeaderMap,
    Query(query): Query<QuotaQuery>,
) -> Result<Json<HttpQuotaResponse>, Failure> {
    authorize(&s.token, &h, false)?;
    let config = s.config.lock().unwrap().clone();
    let codex = s.codex.lock().unwrap().clone();
    let account_groups = s.groups.lock().unwrap().clone();
    Ok(Json(build_http_quota(
        &config,
        &codex,
        &account_groups,
        query.provider.as_deref(),
        now(),
    )))
}

#[derive(Debug, Serialize, PartialEq)]
pub struct AuthFilesResponse {
    pub files: Vec<AuthFile>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct AuthFile {
    pub id: String,
    pub auth_index: String,
    pub provider: String,
    pub disabled: bool,
}

pub fn build_auth_files(
    config: &Config,
    codex: &HashMap<String, &'static str>,
    now_ms: u64,
) -> AuthFilesResponse {
    let files = config
        .connections
        .iter()
        .filter(|c| matches!(c.provider.as_str(), "codex" | "claude"))
        .filter(|c| active_reading(c, codex.get(&c.id).copied(), now_ms).is_some())
        .map(|c| AuthFile {
            id: format!("{} · {}", provider_title(&c.provider), c.label.trim()),
            auth_index: c.id.clone(),
            provider: c.provider.clone(),
            disabled: false,
        })
        .collect();
    AuthFilesResponse { files }
}

pub async fn auth_files(
    State(s): State<App>,
    h: HeaderMap,
) -> Result<Json<AuthFilesResponse>, Failure> {
    authorize(&s.token, &h, true)?;
    let config = s.config.lock().unwrap().clone();
    let codex = s.codex.lock().unwrap().clone();
    Ok(Json(build_auth_files(&config, &codex, now())))
}

pub async fn auth_files_models(State(s): State<App>, h: HeaderMap) -> Result<Code, Failure> {
    authorize(&s.token, &h, true)?;
    Ok(Code::NOT_FOUND)
}

#[derive(Debug, Deserialize)]
pub struct ApiCallRequest {
    pub auth_index: String,
    pub method: String,
    pub url: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ApiCallResponse {
    pub status_code: u16,
    pub body: String,
}

fn not_found_api_call() -> ApiCallResponse {
    ApiCallResponse {
        status_code: 404,
        body: String::new(),
    }
}

pub fn synthesize_api_call(
    config: &Config,
    codex: &HashMap<String, &'static str>,
    req: &ApiCallRequest,
    now_ms: u64,
) -> ApiCallResponse {
    let Some(connection) = config
        .connections
        .iter()
        .find(|c| c.id == req.auth_index && matches!(c.provider.as_str(), "codex" | "claude"))
    else {
        return not_found_api_call();
    };
    let Some(reading) = active_reading(connection, codex.get(&connection.id).copied(), now_ms)
    else {
        return not_found_api_call();
    };

    match connection.provider.as_str() {
        "codex" => {
            if req.url == CODEX_RESET_CREDITS_URL {
                return not_found_api_call();
            }
            if req.method.eq_ignore_ascii_case("GET") && req.url == CODEX_USAGE_URL {
                let mut rate_limit = serde_json::Map::new();
                if reading.short_reset > now_ms {
                    if let Some(used) = used_percent_from_remaining(reading.short) {
                        rate_limit.insert(
                            "primary_window".to_owned(),
                            json!({
                                "used_percent": used,
                                "reset_at": (reading.short_reset / 1000) as i64,
                                "limit_window_seconds": 18000,
                            }),
                        );
                    }
                }
                if reading.week_reset > now_ms {
                    if let Some(used) = used_percent_from_remaining(reading.week) {
                        rate_limit.insert(
                            "secondary_window".to_owned(),
                            json!({
                                "used_percent": used,
                                "reset_at": (reading.week_reset / 1000) as i64,
                                "limit_window_seconds": 604800,
                            }),
                        );
                    }
                }
                if rate_limit.is_empty() {
                    return not_found_api_call();
                }
                return ApiCallResponse {
                    status_code: 200,
                    body: json!({ "rate_limit": Value::Object(rate_limit) }).to_string(),
                };
            }
        }
        "claude" => {
            if req.method.eq_ignore_ascii_case("GET") && req.url == CLAUDE_USAGE_URL {
                let mut payload = serde_json::Map::new();
                if reading.short_reset > now_ms {
                    if let Some(used) = used_percent_from_remaining(reading.short) {
                        payload.insert(
                            "five_hour".to_owned(),
                            json!({
                                "utilization": used,
                                "resets_at": iso_utc(reading.short_reset),
                            }),
                        );
                    }
                }
                if reading.week_reset > now_ms {
                    if let Some(used) = used_percent_from_remaining(reading.week) {
                        payload.insert(
                            "seven_day".to_owned(),
                            json!({
                                "utilization": used,
                                "resets_at": iso_utc(reading.week_reset),
                            }),
                        );
                    }
                }
                if payload.is_empty() {
                    return not_found_api_call();
                }
                return ApiCallResponse {
                    status_code: 200,
                    body: Value::Object(payload).to_string(),
                };
            }
        }
        _ => {}
    }

    not_found_api_call()
}

pub async fn api_call(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(req): CleanJson<ApiCallRequest>,
) -> Result<Json<ApiCallResponse>, Failure> {
    authorize(&s.token, &h, true)?;
    let config = s.config.lock().unwrap().clone();
    let codex = s.codex.lock().unwrap().clone();
    Ok(Json(synthesize_api_call(&config, &codex, &req, now())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_config(connections: Vec<Connection>) -> Config {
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
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    fn conn(id: &str, provider: &str, label: &str, readings: Vec<Reading>) -> Connection {
        Connection {
            id: id.into(),
            provider: provider.into(),
            label: label.into(),
            url: String::new(),
            favicon: String::new(),
            active: false,
            favorite: false,
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: Default::default(),
            readings,
        }
    }

    fn reading(short: f64, week: f64, short_reset: u64, week_reset: u64) -> Reading {
        Reading {
            tokens: None,
            time: 1_000,
            short,
            week,
            short_reset,
            week_reset,
        }
    }

    #[test]
    fn used_percent_helpers_clamp_and_reject_non_finite() {
        assert_eq!(used_percent_from_remaining(75.0), Some(25.0));
        assert_eq!(used_percent_from_remaining(120.0), Some(0.0));
        assert_eq!(used_percent_from_remaining(-10.0), Some(100.0));
        assert_eq!(used_percent_from_remaining(f64::NAN), None);
        assert_eq!(used_percent_from_remaining(f64::INFINITY), None);

        assert_eq!(used_percent_from_fraction(0.25), Some(75.0));
        assert_eq!(used_percent_from_fraction(1.5), Some(0.0));
        assert_eq!(used_percent_from_fraction(-0.2), Some(100.0));
        assert_eq!(used_percent_from_fraction(f64::NAN), None);
        assert_eq!(used_percent_from_fraction(f64::NEG_INFINITY), None);
    }

    #[test]
    fn time_helpers_format_and_normalize_utc() {
        assert_eq!(
            iso_utc(1_700_000_000_000),
            Some("2023-11-14T22:13:20Z".to_owned())
        );
        assert_eq!(iso_utc(u64::MAX), None);
        assert_eq!(
            normalize_rfc3339(" 2026-12-26T20:00:00+02:00 "),
            Some("2026-12-26T18:00:00Z".to_owned())
        );
        assert_eq!(normalize_rfc3339("not-a-timestamp"), None);
    }

    #[test]
    fn bucket_window_kind_classifies_windows() {
        assert_eq!(bucket_window_kind("5h"), "session");
        assert_eq!(bucket_window_kind("5-Hour Rolling"), "session");
        assert_eq!(bucket_window_kind("Session"), "session");
        assert_eq!(bucket_window_kind("weekly"), "weekly");
        assert_eq!(bucket_window_kind("7d"), "weekly");
        assert_eq!(bucket_window_kind("Last Week"), "weekly");
        assert_eq!(bucket_window_kind("monthly"), "monthly");
        assert_eq!(bucket_window_kind("30d"), "monthly");
        assert_eq!(bucket_window_kind("Monthly cap"), "monthly");
        assert_eq!(bucket_window_kind("daily"), "other");
    }

    #[test]
    fn authorize_enforces_token_and_hub_rules() {
        let empty = HeaderMap::new();
        assert!(authorize("", &empty, false).is_ok());
        assert!(authorize("", &empty, true).is_err());

        let mut bearer = HeaderMap::new();
        bearer.insert("authorization", "Bearer any-key".parse().unwrap());
        assert!(authorize("", &bearer, true).is_ok());
        assert!(authorize("secret", &bearer, false).is_err());

        let mut mgmt = HeaderMap::new();
        mgmt.insert("x-management-key", "secret".parse().unwrap());
        assert!(authorize("secret", &mgmt, true).is_ok());

        let mut vr = HeaderMap::new();
        vr.insert("x-viberouter-token", "secret".parse().unwrap());
        assert!(authorize("secret", &vr, true).is_ok());
    }

    #[test]
    fn build_http_quota_covers_providers_dedup_and_filtering() {
        let now_ms = 1_700_000_000_000;
        let short_reset = now_ms + 3_600_000;
        let week_reset = now_ms + 86_400_000;

        let config = empty_config(vec![
            conn(
                "codex-1",
                "codex",
                "Work",
                vec![reading(80.0, 50.0, short_reset, week_reset)],
            ),
            conn(
                "codex-out",
                "codex",
                "Out",
                vec![reading(80.0, 50.0, short_reset, week_reset)],
            ),
            conn(
                "claude-1",
                "claude",
                "Main",
                vec![reading(60.0, 90.0, now_ms - 1, week_reset)],
            ),
            conn(
                "claude-exp",
                "claude",
                "Expired",
                vec![reading(60.0, 90.0, now_ms - 10, now_ms - 5)],
            ),
            conn("agy-1", "agy", "Default", vec![]),
            conn("openai-1", "openai", "API", vec![]),
        ]);

        let mut codex = HashMap::new();
        codex.insert("codex-out".to_owned(), "Signed out");

        let mut groups = HashMap::new();
        groups.insert(
            "agy-1".to_owned(),
            vec![accounts::Group {
                name: "Gemini".to_owned(),
                description: None,
                buckets: vec![
                    accounts::Bucket {
                        id: None,
                        kind: None,
                        window: "5h".to_owned(),
                        remaining_fraction: Some(0.25),
                        reset_time: Some("2026-12-26T22:00:00+02:00".to_owned()),
                        disabled: false,
                        history: VecDeque::new(),
                    },
                    accounts::Bucket {
                        id: None,
                        kind: None,
                        window: "5h".to_owned(),
                        remaining_fraction: Some(0.75),
                        reset_time: None,
                        disabled: false,
                        history: VecDeque::new(),
                    },
                    accounts::Bucket {
                        id: None,
                        kind: None,
                        window: "weekly".to_owned(),
                        remaining_fraction: Some(0.5),
                        reset_time: None,
                        disabled: true,
                        history: VecDeque::new(),
                    },
                ],
            }],
        );

        let all = build_http_quota(&config, &codex, &groups, None, now_ms);
        assert_eq!(all.version, 1);
        assert_eq!(all.accounts.len(), 3);
        assert_eq!(all.accounts[0].id, "codex-1");
        assert_eq!(all.accounts[0].label, "Codex · Work");
        assert_eq!(all.accounts[0].windows.len(), 2);
        assert_eq!(all.accounts[0].windows[0].used_percent, 20.0);
        assert_eq!(all.accounts[0].windows[1].used_percent, 50.0);

        // Expired short window is skipped, leaving only weekly.
        assert_eq!(all.accounts[1].id, "claude-1");
        assert_eq!(all.accounts[1].windows.len(), 1);
        assert_eq!(all.accounts[1].windows[0].id, "weekly");
        assert_eq!(all.accounts[1].windows[0].used_percent, 10.0);

        // Disabled bucket skipped, duplicate bucket id deduplicated with -2.
        assert_eq!(all.accounts[2].id, "agy-1");
        assert_eq!(all.accounts[2].label, "Antigravity · Default");
        assert_eq!(all.accounts[2].windows.len(), 2);
        assert_eq!(all.accounts[2].windows[0].id, "gemini-5h");
        assert_eq!(all.accounts[2].windows[0].kind, "session");
        assert_eq!(all.accounts[2].windows[0].used_percent, 75.0);
        assert_eq!(
            all.accounts[2].windows[0].resets_at.as_deref(),
            Some("2026-12-26T20:00:00Z")
        );
        assert_eq!(all.accounts[2].windows[1].id, "gemini-5h-2");
        assert_eq!(all.accounts[2].windows[1].resets_at, None);

        let only_agy = build_http_quota(&config, &codex, &groups, Some(" AGY "), now_ms);
        assert_eq!(only_agy.accounts.len(), 1);
        assert_eq!(only_agy.accounts[0].id, "agy-1");
    }

    #[test]
    fn build_http_quota_exports_acp_windows_and_filters() {
        let now_ms = 1_700_000_000_000;
        let config = empty_config(vec![
            conn("codex-1", "codex", "Work", vec![]),
            conn("acp-1", "acp", "Mirasim", vec![]),
        ]);
        let codex = HashMap::new();
        let mut groups = HashMap::new();
        groups.insert(
            "acp-1".to_owned(),
            vec![accounts::Group {
                name: "Mirasim".to_owned(),
                description: None,
                buckets: vec![
                    accounts::Bucket {
                        id: Some("personal-credit".to_owned()),
                        kind: Some("monthly".to_owned()),
                        window: "Personal credit · 535.21 left · expires 23 Apr 2027, 18:59 GMT+3"
                            .to_owned(),
                        remaining_fraction: Some(0.6),
                        reset_time: Some("2027-04-23T18:59:00+03:00".to_owned()),
                        disabled: false,
                        history: VecDeque::new(),
                    },
                    accounts::Bucket {
                        id: Some("personal-credit".to_owned()),
                        kind: Some("other".to_owned()),
                        window: "Bonus credit".to_owned(),
                        remaining_fraction: Some(0.25),
                        reset_time: None,
                        disabled: false,
                        history: VecDeque::new(),
                    },
                    accounts::Bucket {
                        id: Some("ignored".to_owned()),
                        kind: Some("session".to_owned()),
                        window: "Disabled".to_owned(),
                        remaining_fraction: Some(0.1),
                        reset_time: None,
                        disabled: true,
                        history: VecDeque::new(),
                    },
                ],
            }],
        );

        let only_acp = build_http_quota(&config, &codex, &groups, Some("acp"), now_ms);
        assert_eq!(only_acp.accounts.len(), 1);
        assert_eq!(only_acp.accounts[0].id, "acp-1");
        assert_eq!(only_acp.accounts[0].label, "ACP · Mirasim");
        assert_eq!(only_acp.accounts[0].windows.len(), 2);
        assert_eq!(only_acp.accounts[0].windows[0].id, "personal-credit");
        assert_eq!(only_acp.accounts[0].windows[0].kind, "monthly");
        assert_eq!(
            only_acp.accounts[0].windows[0].label,
            "Personal credit · 535.21 left · expires 23 Apr 2027, 18:59 GMT+3"
        );
        assert!((only_acp.accounts[0].windows[0].used_percent - 40.0).abs() < 1e-9);
        assert_eq!(
            only_acp.accounts[0].windows[0].resets_at.as_deref(),
            Some("2027-04-23T15:59:00Z")
        );
        assert_eq!(only_acp.accounts[0].windows[1].id, "personal-credit-2");
        assert_eq!(only_acp.accounts[0].windows[1].kind, "other");
        assert_eq!(only_acp.accounts[0].windows[1].label, "Bonus credit");
        assert!((only_acp.accounts[0].windows[1].used_percent - 75.0).abs() < 1e-9);
        assert_eq!(only_acp.accounts[0].windows[1].resets_at, None);

        let json_val = serde_json::to_value(&only_acp).unwrap();
        assert_eq!(
            json_val["accounts"][0]["windows"][0]["id"],
            "personal-credit"
        );
        assert_eq!(json_val["accounts"][0]["windows"][0]["kind"], "monthly");
        assert!(json_val["accounts"][0]["windows"][0]["usedPercent"].is_f64());
        assert_eq!(
            json_val["accounts"][0]["windows"][0]["resetsAt"],
            "2027-04-23T15:59:00Z"
        );
    }

    #[test]
    fn build_auth_files_excludes_agy_and_inactive_accounts() {
        let now_ms = 1_700_000_000_000;
        let future = now_ms + 3_600_000;
        let config = empty_config(vec![
            conn(
                "codex-1",
                "codex",
                "Default",
                vec![reading(70.0, 40.0, future, future)],
            ),
            conn(
                "codex-2",
                "codex",
                "Unavail",
                vec![reading(70.0, 40.0, future, future)],
            ),
            conn(
                "claude-1",
                "claude",
                "Personal",
                vec![reading(50.0, 80.0, future, future)],
            ),
            conn("claude-empty", "claude", "Empty", vec![]),
            conn(
                "agy-1",
                "agy",
                "Default",
                vec![reading(50.0, 80.0, future, future)],
            ),
        ]);
        let mut codex = HashMap::new();
        codex.insert("codex-2".to_owned(), "Limits unavailable");

        let res = build_auth_files(&config, &codex, now_ms);
        assert_eq!(
            res.files,
            vec![
                AuthFile {
                    id: "Codex · Default".to_owned(),
                    auth_index: "codex-1".to_owned(),
                    provider: "codex".to_owned(),
                    disabled: false,
                },
                AuthFile {
                    id: "Claude Code · Personal".to_owned(),
                    auth_index: "claude-1".to_owned(),
                    provider: "claude".to_owned(),
                    disabled: false,
                },
            ]
        );
    }

    #[test]
    fn synthesize_api_call_handles_codex_claude_and_blocks_other_urls() {
        let now_ms = 1_700_000_000_000;
        let short_reset = now_ms + 3_600_000;
        let week_reset = now_ms + 86_400_000;
        let config = empty_config(vec![
            conn(
                "codex-1",
                "codex",
                "Default",
                vec![reading(80.0, 60.0, short_reset, week_reset)],
            ),
            conn(
                "claude-1",
                "claude",
                "Default",
                vec![reading(70.0, 50.0, short_reset, week_reset)],
            ),
        ]);
        let codex = HashMap::new();

        let cx = synthesize_api_call(
            &config,
            &codex,
            &ApiCallRequest {
                auth_index: "codex-1".into(),
                method: "get".into(),
                url: CODEX_USAGE_URL.into(),
            },
            now_ms,
        );
        assert_eq!(cx.status_code, 200);
        let cx_json: Value = serde_json::from_str(&cx.body).unwrap();
        assert_eq!(
            cx_json["rate_limit"]["primary_window"]["used_percent"],
            20.0
        );
        assert_eq!(
            cx_json["rate_limit"]["primary_window"]["limit_window_seconds"],
            18000
        );
        assert_eq!(
            cx_json["rate_limit"]["secondary_window"]["used_percent"],
            40.0
        );
        assert_eq!(
            cx_json["rate_limit"]["secondary_window"]["limit_window_seconds"],
            604800
        );

        let credits = synthesize_api_call(
            &config,
            &codex,
            &ApiCallRequest {
                auth_index: "codex-1".into(),
                method: "GET".into(),
                url: CODEX_RESET_CREDITS_URL.into(),
            },
            now_ms,
        );
        assert_eq!(credits, not_found_api_call());

        let cl = synthesize_api_call(
            &config,
            &codex,
            &ApiCallRequest {
                auth_index: "claude-1".into(),
                method: "GET".into(),
                url: CLAUDE_USAGE_URL.into(),
            },
            now_ms,
        );
        assert_eq!(cl.status_code, 200);
        let cl_json: Value = serde_json::from_str(&cl.body).unwrap();
        assert_eq!(cl_json["five_hour"]["utilization"], 30.0);
        assert_eq!(
            cl_json["five_hour"]["resets_at"],
            iso_utc(short_reset).unwrap()
        );
        assert_eq!(cl_json["seven_day"]["utilization"], 50.0);

        let ssrf = synthesize_api_call(
            &config,
            &codex,
            &ApiCallRequest {
                auth_index: "codex-1".into(),
                method: "GET".into(),
                url: "http://169.254.169.254/latest/meta-data/".into(),
            },
            now_ms,
        );
        assert_eq!(ssrf, not_found_api_call());

        let post = synthesize_api_call(
            &config,
            &codex,
            &ApiCallRequest {
                auth_index: "claude-1".into(),
                method: "POST".into(),
                url: CLAUDE_USAGE_URL.into(),
            },
            now_ms,
        );
        assert_eq!(post, not_found_api_call());
    }
}
