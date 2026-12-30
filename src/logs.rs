use super::*;
use std::collections::BTreeSet;

pub const DEFAULT_MAX_ENTRIES: usize = 200;
pub const MIN_MAX_ENTRIES: usize = 10;
pub const MAX_MAX_ENTRIES: usize = 2000;
pub const MAX_IGNORED_PATHS: usize = 50;
pub const MAX_PATH_LEN: usize = 200;
pub const MAX_ERROR_LEN: usize = 500;
pub const LOG_PROVIDERS: [&str; 5] = ["claude", "codex", "openai", "anthropic", "acp"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusFilter {
    #[default]
    All,
    Errors,
    Success,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DetailLevel {
    Minimal,
    #[default]
    Detailed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub detail_level: DetailLevel,
    pub max_entries: usize,
    pub log_requests: bool,
    pub log_count_tokens: bool,
    pub log_models: bool,
    pub log_subscriptions: bool,
    pub status_filter: StatusFilter,
    pub ignored_providers: BTreeSet<String>,
    pub ignored_apis: BTreeSet<String>,
    pub ignored_paths: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: true,
            detail_level: DetailLevel::Detailed,
            max_entries: DEFAULT_MAX_ENTRIES,
            log_requests: true,
            log_count_tokens: true,
            log_models: true,
            log_subscriptions: true,
            status_filter: StatusFilter::All,
            ignored_providers: BTreeSet::new(),
            ignored_apis: BTreeSet::new(),
            ignored_paths: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    #[default]
    Request,
    CountTokens,
    Models,
}

#[derive(Default)]
pub struct LogMeta<'a> {
    pub provider: &'static str,
    pub source_provider: &'a str,
    pub endpoint_id: Option<&'a str>,
    pub subscription: bool,
    pub kind: Kind,
    pub path: &'a str,
    pub status: u16,
    pub account_id: Option<&'a str>,
    pub strategy: Option<&'a str>,
    pub reason: Option<&'a str>,
    pub fallback_from: Option<&'a str>,
    pub shadow_selected_id: Option<&'a str>,
    pub shadow_reason: Option<&'a str>,
}

#[derive(Clone, Debug, Default)]
pub struct LogDetail {
    pub requested_model: Option<String>,
    pub protocol: Option<&'static str>,
    pub stream: Option<bool>,
    pub streaming: Option<bool>,
    pub subscription: Option<bool>,
    pub bridged: Option<bool>,
    pub attempt: Option<u32>,
    pub ttfb_ms: Option<f64>,
    pub error: Option<String>,
    pub request_id: Option<String>,
    pub api_key_id: Option<String>,
    pub client_key_id: Option<String>,
    pub affinity_hit: Option<bool>,
    pub session_key: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct LogFinalize {
    pub status: Option<u16>,
    pub ms: f64,
    pub model: Option<String>,
    pub ttft_ms: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
    pub finish_reason: Option<String>,
    pub error: Option<String>,
    pub chunks: Option<u32>,
    pub response_bytes: Option<u64>,
}

pub fn kind_label(kind: Kind, is_websocket: bool) -> &'static str {
    if is_websocket {
        "websocket"
    } else {
        match kind {
            Kind::Request => "request",
            Kind::CountTokens => "count_tokens",
            Kind::Models => "models",
        }
    }
}

pub fn compute_timing_metrics(
    total_ms: f64,
    ttft_ms: Option<f64>,
    output_tokens: Option<u64>,
) -> (Option<f64>, Option<f64>, Option<f64>) {
    let total_ms = if total_ms.is_finite() && total_ms >= 0.0 {
        total_ms
    } else {
        0.0
    };
    let ttft_clamped = ttft_ms
        .filter(|t| t.is_finite())
        .map(|t| t.clamp(0.0, total_ms));
    let gen_ms = ttft_clamped.map(|t| (total_ms - t).max(0.0));
    let (tps, itl_ms) = match output_tokens {
        Some(out) if out > 0 => {
            let dur_ms = gen_ms
                .filter(|&g| g >= 0.05 && (out > 1 || g >= 1.0))
                .or_else(|| (total_ms >= 0.05).then_some(total_ms));
            match dur_ms {
                Some(d) => {
                    let tps = (out as f64) / (d / 1000.0);
                    let itl = d / (out as f64);
                    (
                        tps.is_finite().then_some(tps),
                        itl.is_finite().then_some(itl),
                    )
                }
                None => (None, None),
            }
        }
        _ => (None, None),
    };
    (gen_ms, tps, itl_ms)
}

pub fn truncate_error(msg: &str) -> String {
    let collapsed = msg.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= MAX_ERROR_LEN {
        return collapsed;
    }
    let mut out: String = collapsed.chars().take(MAX_ERROR_LEN - 1).collect();
    out.push('…');
    out
}

pub fn extract_error_message(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
        let candidate = value
            .pointer("/error/message")
            .or_else(|| value.pointer("/error/detail"))
            .or_else(|| value.pointer("/response/error/message"))
            .or_else(|| value.get("message"))
            .or_else(|| value.get("detail"))
            .or_else(|| value.get("error"))
            .and_then(Value::as_str);
        if let Some(msg) = candidate {
            let truncated = truncate_error(msg);
            if !truncated.is_empty() {
                return Some(truncated);
            }
        }
    }
    let text = String::from_utf8_lossy(bytes);
    let truncated = truncate_error(&text);
    if truncated.is_empty() {
        None
    } else {
        Some(truncated)
    }
}

fn path_matches(pattern: &str, candidate: &str) -> bool {
    if let Some(prefix) = pattern.strip_suffix('*') {
        candidate.starts_with(prefix)
    } else {
        candidate == pattern
            || (candidate.starts_with(pattern)
                && candidate.as_bytes().get(pattern.len()) == Some(&b'/'))
    }
}

impl Settings {
    pub fn should_log(&self, meta: &LogMeta<'_>) -> bool {
        if !self.enabled {
            return false;
        }
        match self.status_filter {
            StatusFilter::All => {}
            StatusFilter::Errors if meta.status < 400 => return false,
            StatusFilter::Success if meta.status >= 400 => return false,
            StatusFilter::Errors | StatusFilter::Success => {}
        }
        match meta.kind {
            Kind::Request if !self.log_requests => return false,
            Kind::CountTokens if !self.log_count_tokens => return false,
            Kind::Models if !self.log_models => return false,
            Kind::Request | Kind::CountTokens | Kind::Models => {}
        }
        if meta.subscription && !self.log_subscriptions {
            return false;
        }
        if self.ignored_providers.contains(meta.source_provider) {
            return false;
        }
        if meta
            .endpoint_id
            .is_some_and(|id| self.ignored_apis.contains(id))
        {
            return false;
        }
        let stripped = meta.path.strip_prefix("/claude").unwrap_or(meta.path);
        for pattern in &self.ignored_paths {
            let matched = if pattern.starts_with("/claude") {
                path_matches(pattern, meta.path)
            } else {
                path_matches(pattern, meta.path)
                    || (stripped != meta.path && path_matches(pattern, stripped))
            };
            if matched {
                return false;
            }
        }
        true
    }
}

pub fn validate(settings: &mut Settings, cfg: &Config) -> Result<(), Failure> {
    if !(MIN_MAX_ENTRIES..=MAX_MAX_ENTRIES).contains(&settings.max_entries) {
        return Err(fail(
            Code::BAD_REQUEST,
            format!("Max log entries must be between {MIN_MAX_ENTRIES} and {MAX_MAX_ENTRIES}."),
        ));
    }
    if settings
        .ignored_providers
        .iter()
        .any(|p| !LOG_PROVIDERS.contains(&p.as_str()))
    {
        return Err(fail(
            Code::BAD_REQUEST,
            "Ignored providers only support 'claude', 'codex', 'openai', 'anthropic', and 'acp'.",
        ));
    }
    if settings.ignored_apis.iter().any(|id| {
        !cfg.connections
            .iter()
            .any(|c| c.id == *id && !CLIS.contains(&c.provider.as_str()))
    }) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Ignored APIs must reference saved API endpoints.",
        ));
    }
    let mut normalized = Vec::with_capacity(settings.ignored_paths.len());
    for raw in settings.ignored_paths.drain(..) {
        let p = raw.trim();
        if p.is_empty() {
            continue;
        }
        if !p.starts_with('/') {
            return Err(fail(
                Code::BAD_REQUEST,
                "Ignored paths must start with '/'.",
            ));
        }
        if p.len() > MAX_PATH_LEN {
            return Err(fail(
                Code::BAD_REQUEST,
                format!("Ignored paths must be {MAX_PATH_LEN} characters or fewer."),
            ));
        }
        if !p.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Ignored paths must contain only printable ASCII characters without spaces.",
            ));
        }
        if !normalized.iter().any(|existing: &String| existing == p) {
            normalized.push(p.to_owned());
        }
    }
    if normalized.len() > MAX_IGNORED_PATHS {
        return Err(fail(
            Code::BAD_REQUEST,
            format!("You can ignore at most {MAX_IGNORED_PATHS} paths."),
        ));
    }
    settings.ignored_paths = normalized;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta<'a>(
        provider: &'static str,
        source_provider: &'a str,
        endpoint_id: Option<&'a str>,
        subscription: bool,
        kind: Kind,
        path: &'a str,
        status: u16,
    ) -> LogMeta<'a> {
        LogMeta {
            provider,
            source_provider,
            endpoint_id,
            subscription,
            kind,
            path,
            status,
            ..Default::default()
        }
    }

    fn test_config() -> Config {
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
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
            connections: vec![
                Connection {
                    id: "claude".into(),
                    provider: "claude".into(),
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
                },
                Connection {
                    id: "openai-1".into(),
                    provider: "openai".into(),
                    label: "OpenAI".into(),
                    url: "https://api.openai.com/v1".into(),
                    favicon: String::new(),
                    active: true,
                    favorite: false,
                    billing: Default::default(),
                    keys: vec![],
                    acp_args: vec![],
                    acp_env: Default::default(),
                    readings: vec![],
                },
                Connection {
                    id: "anthropic-1".into(),
                    provider: "anthropic".into(),
                    label: "Anthropic".into(),
                    url: "https://api.anthropic.com".into(),
                    favicon: String::new(),
                    active: true,
                    favorite: false,
                    billing: Default::default(),
                    keys: vec![],
                    acp_args: vec![],
                    acp_env: Default::default(),
                    readings: vec![],
                },
            ],
        }
    }

    #[test]
    fn defaults_and_backward_compat_deserialize() {
        let defaults = Settings::default();
        assert!(defaults.enabled);
        assert_eq!(defaults.max_entries, DEFAULT_MAX_ENTRIES);
        assert!(defaults.log_requests);
        assert!(defaults.log_count_tokens);
        assert!(defaults.log_models);
        assert!(defaults.log_subscriptions);
        assert_eq!(defaults.status_filter, StatusFilter::All);
        assert!(defaults.ignored_providers.is_empty());
        assert!(defaults.ignored_apis.is_empty());
        assert!(defaults.ignored_paths.is_empty());

        let from_empty: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(from_empty, defaults);

        let partial: Settings =
            serde_json::from_str(r#"{"maxEntries": 50, "statusFilter": "errors"}"#).unwrap();
        assert_eq!(partial.max_entries, 50);
        assert_eq!(partial.status_filter, StatusFilter::Errors);
        assert!(partial.enabled);
        assert!(partial.log_requests);

        let serialized = serde_json::to_value(&partial).unwrap();
        assert_eq!(serialized["maxEntries"], 50);
        assert_eq!(serialized["statusFilter"], "errors");
        assert_eq!(serialized["logCountTokens"], true);
        let roundtrip: Settings = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip, partial);
    }

    #[test]
    fn enabled_and_status_filters() {
        let base = meta(
            "openai",
            "openai",
            Some("openai-1"),
            false,
            Kind::Request,
            "/v1/responses",
            200,
        );
        let err = meta(
            "openai",
            "openai",
            Some("openai-1"),
            false,
            Kind::Request,
            "/v1/responses",
            502,
        );
        let client_err = meta(
            "openai",
            "openai",
            Some("openai-1"),
            false,
            Kind::Request,
            "/v1/responses",
            400,
        );

        let mut s = Settings::default();
        assert!(s.should_log(&base));
        assert!(s.should_log(&err));
        assert!(s.should_log(&client_err));

        s.enabled = false;
        assert!(!s.should_log(&base));
        assert!(!s.should_log(&err));

        s.enabled = true;
        s.status_filter = StatusFilter::Errors;
        assert!(!s.should_log(&base));
        assert!(s.should_log(&client_err));
        assert!(s.should_log(&err));

        s.status_filter = StatusFilter::Success;
        assert!(s.should_log(&base));
        assert!(!s.should_log(&client_err));
        assert!(!s.should_log(&err));
    }

    #[test]
    fn kind_subscription_provider_and_api_filters() {
        let req = meta(
            "anthropic",
            "anthropic",
            Some("anthropic-1"),
            false,
            Kind::Request,
            "/v1/messages",
            200,
        );
        let count = meta(
            "anthropic",
            "anthropic",
            Some("anthropic-1"),
            false,
            Kind::CountTokens,
            "/v1/messages/count_tokens",
            200,
        );
        let models = meta(
            "openai",
            "openai",
            Some("openai-1"),
            false,
            Kind::Models,
            "/v1/models",
            200,
        );
        let sub_codex = meta(
            "openai",
            "codex",
            None,
            true,
            Kind::Request,
            "/v1/responses",
            200,
        );
        let sub_claude = meta(
            "anthropic",
            "claude",
            None,
            true,
            Kind::Request,
            "/v1/messages",
            200,
        );

        let mut s = Settings {
            log_requests: false,
            ..Settings::default()
        };
        assert!(!s.should_log(&req));
        assert!(s.should_log(&count));
        assert!(s.should_log(&models));

        s.log_requests = true;
        s.log_count_tokens = false;
        assert!(s.should_log(&req));
        assert!(!s.should_log(&count));
        assert!(s.should_log(&models));

        s.log_count_tokens = true;
        s.log_models = false;
        assert!(!s.should_log(&models));

        s.log_models = true;
        s.log_subscriptions = false;
        assert!(s.should_log(&req));
        assert!(!s.should_log(&sub_codex));
        assert!(!s.should_log(&sub_claude));

        s.log_subscriptions = true;
        s.ignored_providers.insert("codex".into());
        assert!(!s.should_log(&sub_codex));
        assert!(s.should_log(&sub_claude));
        assert!(s.should_log(&models));

        s.ignored_providers.insert("anthropic".into());
        assert!(!s.should_log(&req));
        assert!(s.should_log(&sub_claude));

        s.ignored_providers.clear();
        s.ignored_apis.insert("openai-1".into());
        assert!(!s.should_log(&models));
        assert!(s.should_log(&req));
        assert!(s.should_log(&sub_codex));
    }

    #[test]
    fn ignored_paths_matching() {
        let mut s = Settings {
            ignored_paths: vec![
                "/v1/models".into(),
                "/v1/messages".into(),
                "/v1/chat/*".into(),
                "/claude/v1/special".into(),
            ],
            ..Settings::default()
        };

        // Exact match and /claude stripped match
        assert!(!s.should_log(&meta(
            "openai",
            "openai",
            None,
            false,
            Kind::Models,
            "/v1/models",
            200
        )));
        assert!(!s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Models,
            "/claude/v1/models",
            200
        )));

        // Segment prefix match
        assert!(!s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::CountTokens,
            "/v1/messages/count_tokens",
            200
        )));
        assert!(s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Request,
            "/v1/messages_extra",
            200
        )));

        // Wildcard prefix match
        assert!(!s.should_log(&meta(
            "openai",
            "openai",
            None,
            false,
            Kind::Request,
            "/v1/chat/completions",
            200
        )));
        assert!(s.should_log(&meta(
            "openai",
            "openai",
            None,
            false,
            Kind::Request,
            "/v1/chat",
            200
        )));

        // Pattern starting with /claude only matches paths with /claude
        assert!(!s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Request,
            "/claude/v1/special",
            200
        )));
        assert!(s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Request,
            "/v1/special",
            200
        )));

        // Trailing wildcard on /claude-prefixed pattern
        s.ignored_paths.push("/claude/v1/beta/*".into());
        assert!(!s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Request,
            "/claude/v1/beta/foo",
            200
        )));
        assert!(s.should_log(&meta(
            "anthropic",
            "anthropic",
            None,
            false,
            Kind::Request,
            "/v1/beta/foo",
            200
        )));
    }

    #[test]
    fn validate_accepts_and_normalizes_paths() {
        let cfg = test_config();
        let mut s = Settings {
            max_entries: 500,
            ignored_providers: ["claude", "codex", "openai", "anthropic"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            ignored_apis: ["openai-1".to_owned()].into_iter().collect(),
            ignored_paths: vec![
                "  /v1/models  ".into(),
                "".into(),
                "   ".into(),
                "/v1/messages/count_tokens".into(),
                "/v1/models".into(),
                "/v1/chat/*".into(),
            ],
            ..Settings::default()
        };
        validate(&mut s, &cfg).unwrap();
        assert_eq!(
            s.ignored_paths,
            vec!["/v1/models", "/v1/messages/count_tokens", "/v1/chat/*"]
        );
    }

    #[test]
    fn validate_rejects_invalid_settings() {
        let cfg = test_config();

        let mut s = Settings {
            max_entries: MIN_MAX_ENTRIES - 1,
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        let mut s = Settings {
            max_entries: MAX_MAX_ENTRIES + 1,
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        let mut s = Settings::default();
        s.ignored_providers.insert("agy".into());
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // CLI connection ID cannot be in ignored_apis
        let mut s = Settings::default();
        s.ignored_apis.insert("claude".into());
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Unknown API ID cannot be in ignored_apis
        let mut s = Settings::default();
        s.ignored_apis.insert("missing-id".into());
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Path without leading slash
        let mut s = Settings {
            ignored_paths: vec!["v1/models".into()],
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Path with space
        let mut s = Settings {
            ignored_paths: vec!["/v1/my models".into()],
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Path with control char
        let mut s = Settings {
            ignored_paths: vec!["/v1/models\n".into()],
            ..Settings::default()
        };
        // Trimmed becomes valid; embedded control char must fail
        validate(&mut s, &cfg).unwrap();
        let mut s = Settings {
            ignored_paths: vec!["/v1/mod\x07els".into()],
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Path exceeding MAX_PATH_LEN
        let mut s = Settings {
            ignored_paths: vec![format!("/{}", "a".repeat(MAX_PATH_LEN))],
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);

        // Too many unique paths
        let mut s = Settings {
            ignored_paths: (0..=MAX_IGNORED_PATHS)
                .map(|i| format!("/v1/path/{i}"))
                .collect(),
            ..Settings::default()
        };
        assert_eq!(validate(&mut s, &cfg).unwrap_err().0, Code::BAD_REQUEST);
    }

    #[test]
    fn compute_timing_metrics_cases() {
        // Streaming with TTFT and multiple output tokens uses generation duration
        let (gen_ms, tps, itl) = compute_timing_metrics(1200.0, Some(200.0), Some(50));
        assert!((gen_ms.unwrap() - 1000.0).abs() < 1e-6);
        assert!((tps.unwrap() - 50.0).abs() < 1e-6);
        assert!((itl.unwrap() - 20.0).abs() < 1e-6);

        // Non-streaming (no TTFT) falls back to total_ms
        let (gen_ms, tps, itl) = compute_timing_metrics(500.0, None, Some(25));
        assert!(gen_ms.is_none());
        assert!((tps.unwrap() - 50.0).abs() < 1e-6);
        assert!((itl.unwrap() - 20.0).abs() < 1e-6);

        // TTFT clamped to [0, total_ms]
        let (gen_ms, tps, itl) = compute_timing_metrics(100.0, Some(250.0), Some(10));
        assert_eq!(gen_ms, Some(0.0));
        // gen_ms < 0.05 falls back to total_ms
        assert!((tps.unwrap() - 100.0).abs() < 1e-6);
        assert!((itl.unwrap() - 10.0).abs() < 1e-6);

        // Single token with tiny gen_ms (<1ms) falls back to total_ms
        let (gen_ms, tps, itl) = compute_timing_metrics(200.0, Some(199.5), Some(1));
        assert!((gen_ms.unwrap() - 0.5).abs() < 1e-6);
        assert!((tps.unwrap() - 5.0).abs() < 1e-6);
        assert!((itl.unwrap() - 200.0).abs() < 1e-6);

        // Zero or missing output tokens yields no TPS/ITL
        assert_eq!(
            compute_timing_metrics(500.0, Some(100.0), Some(0)),
            (Some(400.0), None, None)
        );
        assert_eq!(
            compute_timing_metrics(500.0, Some(100.0), None),
            (Some(400.0), None, None)
        );

        // Very short total duration (<0.05ms) yields no TPS/ITL
        assert_eq!(
            compute_timing_metrics(0.01, None, Some(5)),
            (None, None, None)
        );
    }

    #[test]
    fn truncate_error_collapses_and_respects_char_boundaries() {
        assert_eq!(truncate_error("  hello \n\t  world  "), "hello world");
        let long_ascii = "a".repeat(MAX_ERROR_LEN + 25);
        let truncated = truncate_error(&long_ascii);
        assert_eq!(truncated.chars().count(), MAX_ERROR_LEN);
        assert!(truncated.ends_with('…'));

        let long_unicode = "错误".repeat(MAX_ERROR_LEN);
        let truncated_u = truncate_error(&long_unicode);
        assert_eq!(truncated_u.chars().count(), MAX_ERROR_LEN);
        assert!(truncated_u.ends_with('…'));
    }

    #[test]
    fn extract_error_message_parses_json_and_text() {
        assert_eq!(extract_error_message(b""), None);
        assert_eq!(extract_error_message(b"   \n  "), None);
        assert_eq!(
            extract_error_message(br#"{"error":{"message":"rate limit exceeded"}}"#),
            Some("rate limit exceeded".into())
        );
        assert_eq!(
            extract_error_message(br#"{"error":{"detail":"quota exhausted"}}"#),
            Some("quota exhausted".into())
        );
        assert_eq!(
            extract_error_message(br#"{"message":"bad request"}"#),
            Some("bad request".into())
        );
        assert_eq!(
            extract_error_message(br#"{"detail":"not found"}"#),
            Some("not found".into())
        );
        assert_eq!(
            extract_error_message(br#"{"error":"simple string error"}"#),
            Some("simple string error".into())
        );
        assert_eq!(
            extract_error_message(br#"{"response":{"error":{"message":"upstream failed"}}}"#),
            Some("upstream failed".into())
        );
        assert_eq!(
            extract_error_message(b"502 Bad Gateway\nupstream closed"),
            Some("502 Bad Gateway upstream closed".into())
        );
    }
}
