use super::*;
use std::collections::BTreeSet;

pub const DEFAULT_MAX_ENTRIES: usize = 200;
pub const MIN_MAX_ENTRIES: usize = 10;
pub const MAX_MAX_ENTRIES: usize = 2000;
pub const MAX_IGNORED_PATHS: usize = 50;
pub const MAX_PATH_LEN: usize = 200;
pub const LOG_PROVIDERS: [&str; 5] = ["claude", "codex", "openai", "anthropic", "acp"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusFilter {
    #[default]
    All,
    Errors,
    Success,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Request,
    CountTokens,
    Models,
}

pub struct LogMeta<'a> {
    pub provider: &'static str,
    pub source_provider: &'a str,
    pub endpoint_id: Option<&'a str>,
    pub subscription: bool,
    pub kind: Kind,
    pub path: &'a str,
    pub status: u16,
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
            rules: vec![],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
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
}
