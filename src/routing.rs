use super::*;
use std::io::Write;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub client: String,
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<Vec<String>>,
    subscription: String,
    api: String,
    api_first: bool,
    #[serde(default)]
    default_model: bool,
}

fn family(client: &str) -> Option<&'static str> {
    match client {
        "codex" => Some("openai"),
        "claude" => Some("anthropic"),
        "acp" => Some("acp"),
        _ => None,
    }
}

pub fn normalized(id: &str) -> String {
    id.trim().to_ascii_lowercase().replace(['.', '_'], "-")
}

pub fn valid_model(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id.bytes().all(|b| b.is_ascii_graphic())
}

pub fn model_disabled(cfg: &Config, endpoint: &str, id: &str) -> bool {
    cfg.disabled_models
        .get(endpoint)
        .is_some_and(|ids| ids.contains(&normalized(id)))
}

fn strip_context_suffix(id: &str) -> &str {
    if let Some(rest) = id.strip_suffix(']') {
        if let Some((base, tag)) = rest.rsplit_once('[') {
            if !base.is_empty() && !tag.is_empty() && tag.bytes().all(|b| b.is_ascii_alphanumeric())
            {
                return base;
            }
        }
    }
    id
}

fn catalog_match<'a>(
    ids: impl IntoIterator<Item = &'a String>,
    requested: &str,
    client: &str,
) -> Option<&'a str> {
    let wanted = normalized(requested);
    let wanted_base = strip_context_suffix(&wanted);
    let vendor_matches = |cand: &str, target: &str| {
        if client == "acp" {
            cand.strip_prefix("anthropic/") == Some(target)
                || cand.strip_prefix("openai/") == Some(target)
        } else {
            let vendor = if client == "codex" {
                "openai/"
            } else {
                "anthropic/"
            };
            cand.strip_prefix(vendor) == Some(target)
        }
    };
    let mut best = None;
    for id in ids {
        let candidate = normalized(id);
        let candidate_base = strip_context_suffix(&candidate);
        let score = if candidate == wanted {
            4
        } else if vendor_matches(&candidate, &wanted) {
            3
        } else if candidate_base == wanted_base {
            2
        } else if vendor_matches(candidate_base, wanted_base) {
            1
        } else {
            continue;
        };
        let rank = (score, id.contains('.'), std::cmp::Reverse(id.as_str()));
        if best.is_none_or(|(current, _)| rank > current) {
            best = Some((rank, id.as_str()));
        }
    }
    best.map(|(_, id)| id)
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            out.push(ch.to_ascii_lowercase());
            dash = false;
        } else if !out.is_empty() {
            dash = true;
        }
    }
    out
}

pub fn endpoint_slug(endpoint: &Connection) -> String {
    let slug = slugify(&endpoint.label);
    if slug.is_empty() {
        slugify(&endpoint.id)
    } else {
        slug
    }
}

fn matches_endpoint_prefix(endpoint: &Connection, prefix: &str) -> bool {
    let p = slugify(prefix);
    (!p.is_empty() && endpoint_slug(endpoint) == p)
        || endpoint.id.eq_ignore_ascii_case(prefix.trim())
}

pub fn apis_for_model<'a>(
    cfg: &'a Config,
    metrics: &HashMap<String, ranking::EndpointMetrics>,
    requested: &str,
    now_ms: u64,
) -> Vec<(&'a Connection, &'a str)> {
    let prefixed = requested.split_once('/');
    let prefix_targets_endpoint = prefixed.is_some_and(|(prefix, _)| {
        cfg.connections
            .iter()
            .any(|c| is_endpoint(&c.provider) && matches_endpoint_prefix(c, prefix))
    });
    let mut candidates = Vec::new();
    for endpoint in ranking::ranked_endpoints(cfg, metrics, now_ms) {
        let family = match endpoint.provider.as_str() {
            "openai" => "codex",
            "anthropic" => "claude",
            "acp" => "acp",
            _ => continue,
        };
        if !endpoint_ready(cfg, endpoint) {
            continue;
        }
        let (match_model, strict) = if prefix_targets_endpoint {
            let (prefix, rest) = prefixed.unwrap();
            if !matches_endpoint_prefix(endpoint, prefix) {
                continue;
            }
            (rest, true)
        } else {
            (requested, false)
        };
        if model_disabled(cfg, &endpoint.id, match_model)
            || (strict && model_disabled(cfg, &endpoint.id, requested))
        {
            continue;
        }
        let enabled: Vec<&String> = cfg
            .rules
            .iter()
            .filter(|rule| rule.endpoint == endpoint.id)
            .filter_map(|rule| rule.catalog.as_ref())
            .flatten()
            .filter(|id| !model_disabled(cfg, &endpoint.id, id))
            .collect();
        let matched = catalog_match(enabled.iter().copied(), match_model, family).or_else(|| {
            strict
                .then(|| catalog_match(enabled.iter().copied(), requested, family))
                .flatten()
        });
        if let Some(id) = matched {
            candidates.push((endpoint, id));
        }
    }
    candidates
}

pub fn advertised_models(cfg: &Config) -> Vec<String> {
    let mut names: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for rule in &cfg.rules {
        let Some(endpoint) = cfg
            .connections
            .iter()
            .find(|c| c.id == rule.endpoint && endpoint_ready(cfg, c))
        else {
            continue;
        };
        let slug = endpoint_slug(endpoint);
        for id in rule.catalog.iter().flatten() {
            if model_disabled(cfg, &rule.endpoint, id) {
                continue;
            }
            let key = normalized(id);
            let name = names.entry(key).or_insert_with(|| id.clone());
            if (id.contains('.'), std::cmp::Reverse(id.as_str()))
                > (name.contains('.'), std::cmp::Reverse(name.as_str()))
            {
                *name = id.clone();
            }
            if !slug.is_empty() {
                let prefixed = format!("{slug}/{id}");
                let prefixed_key = normalized(&prefixed);
                let entry = names
                    .entry(prefixed_key)
                    .or_insert_with(|| prefixed.clone());
                if (prefixed.contains('.'), std::cmp::Reverse(prefixed.as_str()))
                    > (entry.contains('.'), std::cmp::Reverse(entry.as_str()))
                {
                    *entry = prefixed;
                }
            }
        }
    }
    let mut names: Vec<_> = names.into_values().collect();
    names.sort_unstable();
    names
}

impl Rule {
    fn matches(&self, id: &str) -> bool {
        let name = normalized(id);
        normalized(&self.subscription) == name || normalized(&self.api) == name
    }
}

pub fn validate(rules: &mut [Rule], connections: &[Connection]) -> Result<(), Failure> {
    for rule in rules.iter_mut() {
        rule.subscription = rule.subscription.trim().to_owned();
        rule.api = rule.api.trim().to_owned();
        if let Some(ids) = rule.catalog.as_mut() {
            for id in ids.iter_mut() {
                *id = id.trim().to_owned();
            }
        }
    }
    for (i, rule) in rules.iter().enumerate() {
        let provider = family(&rule.client).ok_or_else(|| {
            fail(
                Code::BAD_REQUEST,
                "Routing rules only support 'codex', 'claude', and 'acp' clients.",
            )
        })?;
        if !connections
            .iter()
            .any(|c| c.id == rule.endpoint && c.provider == provider)
        {
            return Err(fail(Code::BAD_REQUEST, "Select a compatible endpoint"));
        }
        if let Some(ids) = &rule.catalog {
            if ids.is_empty()
                || ids.len() > 20000
                || rule.default_model
                || ids.iter().any(|id| {
                    id.is_empty()
                        || id.starts_with('-')
                        || id.len() > 256
                        || !id.bytes().all(|b| b.is_ascii_graphic())
                })
            {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Model catalog must contain 1–20,000 IDs (each 1–256 printable ASCII characters, no spaces, and cannot start with '-').",
                ));
            }
            if rules[..i]
                .iter()
                .any(|r| r.endpoint == rule.endpoint && r.catalog.is_some())
            {
                return Err(fail(Code::CONFLICT, "Duplicate endpoint catalog"));
            }
            continue;
        }
        for id in [&rule.subscription, &rule.api] {
            if id.is_empty()
                || id.starts_with('-')
                || id.len() > 256
                || !id.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Enter both model IDs (1–256 printable ASCII characters, no spaces, and cannot start with '-').",
                ));
            }
        }
        if rules[..i].iter().any(|r| {
            r.catalog.is_none()
                && r.client == rule.client
                && (r.matches(&rule.subscription)
                    || r.matches(&rule.api)
                    || (r.default_model && rule.default_model))
        }) {
            return Err(fail(
                Code::CONFLICT,
                "Use a unique model pair and one default per client",
            ));
        }
    }
    Ok(())
}

// The launcher authenticates locally without exposing upstream credentials to the CLI.
pub fn issue_token() -> std::io::Result<String> {
    let path = home().join("launcher.token");
    if let Ok(existing) = fs::read_to_string(&path) {
        if existing.len() == 64 && existing.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(existing);
        }
    }
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| std::io::Error::other("Random source unavailable"))?;
    let token: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let mut file = tempfile::NamedTempFile::new_in(home())?;
    file.write_all(token.as_bytes())?;
    file.persist(path)?;
    Ok(token)
}

fn native(cmd: &mut std::process::Command, client: &str) {
    if client == "codex" {
        cmd.env_remove("OPENAI_API_KEY")
            .args(["-c", "model_provider=\"openai\""]);
    } else {
        cmd.env("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_CUSTOM_HEADERS");
    }
}

pub fn catalog(client: &str, endpoint: String, ids: Vec<String>) -> Rule {
    Rule {
        client: client.into(),
        endpoint,
        catalog: Some(ids),
        subscription: String::new(),
        api: String::new(),
        default_model: false,
        api_first: false,
    }
}

fn configured_model(client: &str, profile: &Connection) -> Option<String> {
    let (var, folder) = if client == "codex" {
        ("CODEX_HOME", ".codex")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude")
    };
    let root = if profile.id != client {
        home().join("profiles").join(&profile.id)
    } else {
        env::var_os(var)
            .map(PathBuf::from)
            .or_else(|| env::var_os("HOME").map(|p| PathBuf::from(p).join(folder)))?
    };
    if client == "codex" {
        let config = fs::read_to_string(root.join("config.toml"))
            .ok()?
            .parse::<toml_edit::DocumentMut>()
            .ok()?;
        Some(config.get("model")?.as_str()?.to_owned())
    } else {
        env::var("ANTHROPIC_MODEL").ok().or_else(|| {
            let config: Value =
                serde_json::from_slice(&fs::read(root.join("settings.json")).ok()?).ok()?;
            Some(config["model"].as_str()?.to_owned())
        })
    }
}

pub fn apply(
    cfg: &Config,
    metrics: &HashMap<String, ranking::EndpointMetrics>,
    client: &str,
    args: &mut Vec<String>,
    selected: Option<&Connection>,
    cmd: &mut std::process::Command,
) -> bool {
    let mut model = None;
    for (i, arg) in args.iter().enumerate() {
        if arg == "--" {
            break;
        }
        if arg == "--model" || (client == "codex" && arg == "-m") {
            if let Some(value) = args.get(i + 1) {
                model = Some((i + 1, "", value.as_str()));
            }
        } else if let Some(value) = arg.strip_prefix("--model=") {
            model = Some((i, "--model=", value));
        }
    }
    let subscription = selected.is_some();
    let preferred = cfg.priorities.get(client).copied();
    let configured = if model.is_none() && preferred.is_some() {
        selected
            .or_else(|| {
                cfg.connections
                    .iter()
                    .find(|c| c.provider == client && c.active)
            })
            .and_then(|c| configured_model(client, c))
    } else {
        None
    };
    let requested = model.map(|(_, _, id)| id).or(configured.as_deref());
    let rules = cfg.rules.iter().filter(|r| r.client == client);
    let manual = rules
        .clone()
        .find(|r| r.catalog.is_none() && requested.map_or(r.default_model, |id| r.matches(id)));
    let subscription_id = manual.map(|r| r.subscription.as_str()).or(requested);
    let Some(subscription_id) = subscription_id.map(str::to_owned) else {
        if preferred.is_some() && subscription {
            native(cmd, client);
        }
        return false;
    };
    let candidate = manual
        .filter(|r| {
            cfg.connections
                .iter()
                .any(|c| c.id == r.endpoint && endpoint_ready(cfg, c))
                && !model_disabled(cfg, &r.endpoint, &r.api)
        })
        .map(|r| (r, r.api.as_str()))
        .or_else(|| {
            let prefixed = subscription_id.split_once('/');
            let prefix_targets_endpoint = prefixed.is_some_and(|(prefix, _)| {
                cfg.connections.iter().any(|c| {
                    Some(c.provider.as_str()) == family(client)
                        && matches_endpoint_prefix(c, prefix)
                })
            });
            ranking::ranked_endpoints(cfg, metrics, now())
                .into_iter()
                .filter(|endpoint| Some(endpoint.provider.as_str()) == family(client))
                .find_map(|endpoint| {
                    let rule = rules
                        .clone()
                        .find(|rule| rule.endpoint == endpoint.id && rule.catalog.is_some())?;
                    if !endpoint_ready(cfg, endpoint) {
                        return None;
                    }
                    let (match_model, strict) = if prefix_targets_endpoint {
                        let (prefix, rest) = prefixed.unwrap();
                        if !matches_endpoint_prefix(endpoint, prefix) {
                            return None;
                        }
                        (rest, true)
                    } else {
                        (subscription_id.as_str(), false)
                    };
                    let enabled = rule
                        .catalog
                        .as_ref()?
                        .iter()
                        .filter(|id| !model_disabled(cfg, &rule.endpoint, id));
                    catalog_match(enabled, match_model, client)
                        .or_else(|| {
                            strict
                                .then(|| {
                                    let enabled = rule
                                        .catalog
                                        .as_ref()?
                                        .iter()
                                        .filter(|id| !model_disabled(cfg, &rule.endpoint, id));
                                    catalog_match(enabled, &subscription_id, client)
                                })
                                .flatten()
                        })
                        .map(|id| (rule, id))
                })
        });
    let Some((rule, api_id)) = candidate else {
        if preferred.is_some() && subscription {
            native(cmd, client);
        }
        return false;
    };
    let token = fs::read_to_string(home().join("launcher.token"))
        .ok()
        .filter(|s| !s.is_empty());
    let port = env::var("VIBEROUTER_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(8317);
    let api = (preferred.unwrap_or(rule.api_first) || !subscription)
        && token.is_some()
        && cfg
            .connections
            .iter()
            .any(|c| c.id == rule.endpoint && endpoint_ready(cfg, c))
        && std::net::TcpStream::connect_timeout(
            &([127, 0, 0, 1], port).into(),
            std::time::Duration::from_millis(250),
        )
        .is_ok();
    let name = if api { api_id } else { &subscription_id };
    if let Some((i, prefix, _)) = model {
        args[i] = format!("{prefix}{name}");
    } else {
        args.splice(0..0, ["--model".into(), name.to_owned()]);
    }
    if !api {
        native(cmd, client);
        return false;
    }
    let base = format!("http://127.0.0.1:{port}");
    let token = token.unwrap();
    if client == "codex" {
        cmd.env("VIBEROUTER_SESSION",token).env("VIBEROUTER_ENDPOINT",&rule.endpoint)
            .args(["-c","model_provider=\"viberouter_session\"","-c",&format!(r#"model_providers.viberouter_session={{name="VibeRouter",base_url="{base}/v1",wire_api="responses",supports_websockets=true,env_http_headers={{"X-VibeRouter-Session"="VIBEROUTER_SESSION","X-VibeRouter-Endpoint"="VIBEROUTER_ENDPOINT"}}}}"#)]);
    } else {
        cmd.env("ANTHROPIC_BASE_URL", format!("{base}/claude"))
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env("ANTHROPIC_API_KEY", "viberouter-local")
            .env(
                "ANTHROPIC_CUSTOM_HEADERS",
                format!(
                    "X-VibeRouter-Session: {token}\nX-VibeRouter-Endpoint: {}",
                    rule.endpoint
                ),
            );
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_normalized_aliases() {
        let mut ids = vec!["gpt-6-3-astra".to_string(), "gpt-6-3-astra-mini".into()];
        assert_eq!(
            catalog_match(&ids, "gpt-6.3-astra", "codex"),
            Some("gpt-6-3-astra")
        );
        assert_eq!(catalog_match(&ids, "gpt-6.3", "codex"), None);
        ids.push("gpt_6_3_astra".into());
        assert_eq!(
            catalog_match(&ids, "gpt-6.3-astra", "codex"),
            Some("gpt-6-3-astra")
        );
        assert_eq!(
            catalog_match(&ids, "gpt-6-3-astra", "codex"),
            Some("gpt-6-3-astra")
        );
        let ids = vec!["anthropic/claude-sonnet-4-6".into()];
        assert_eq!(
            catalog_match(&ids, "claude-sonnet-4.6", "claude"),
            Some("anthropic/claude-sonnet-4-6")
        );
        assert_eq!(catalog_match(&ids, "claude-sonnet-4.6", "codex"), None);

        let ids = vec!["claude-opus-5-6[1m]".into()];
        assert_eq!(
            catalog_match(&ids, "claude-opus-5-6", "acp"),
            Some("claude-opus-5-6[1m]")
        );
        let ids = vec!["claude-opus-5-6".into(), "claude-opus-5-6[1m]".into()];
        assert_eq!(
            catalog_match(&ids, "claude-opus-5-6", "acp"),
            Some("claude-opus-5-6")
        );
        assert_eq!(
            catalog_match(&ids, "claude-opus-5-6[1m]", "acp"),
            Some("claude-opus-5-6[1m]")
        );
        let ids = vec!["anthropic/claude-opus-5-6[1m]".into()];
        assert_eq!(
            catalog_match(&ids, "claude-opus-5-6", "acp"),
            Some("anthropic/claude-opus-5-6[1m]")
        );
    }

    #[test]
    fn advertises_and_routes_provider_prefixed_models() {
        let mk_conn = |id: &str, label: &str| Connection {
            id: id.into(),
            provider: "openai".into(),
            label: label.into(),
            url: "https://example.com".into(),
            favicon: String::new(),
            acp_args: vec![],
            acp_env: Default::default(),
            active: false,
            favorite: false,
            billing: Default::default(),
            keys: vec![],
            readings: vec![],
        };
        let cfg = Config {
            login: Default::default(),
            proxies: Default::default(),
            saved_proxies: vec![],
            priorities: Default::default(),
            auto_start_limits: Default::default(),
            auto_rank: false,
            scheduler: Default::default(),
            rules: vec![
                catalog("codex", "ep-1".into(), vec!["gpt-6.3-astra".into()]),
                catalog(
                    "codex",
                    "ep-2".into(),
                    vec!["gpt-6.3-astra".into(), "gpt-6.2-sol".into()],
                ),
            ],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
            stream_footer: Default::default(),
            connections: vec![mk_conn("ep-1", "First API"), mk_conn("ep-2", "Pirten")],
            disabled_models: Default::default(),
            encrypted_keys: String::new(),
            api_keys: [("ep-1".into(), "k1".into()), ("ep-2".into(), "k2".into())]
                .into_iter()
                .collect(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        };
        let advertised = advertised_models(&cfg);
        assert!(advertised.contains(&"gpt-6.3-astra".to_string()));
        assert!(advertised.contains(&"first-api/gpt-6.3-astra".to_string()));
        assert!(advertised.contains(&"pirten/gpt-6.3-astra".to_string()));
        assert!(advertised.contains(&"pirten/gpt-6.2-sol".to_string()));

        let metrics = HashMap::new();
        let all = apis_for_model(&cfg, &metrics, "gpt-6.3-astra", 0);
        assert_eq!(all.len(), 2);

        let only_pirten = apis_for_model(&cfg, &metrics, "pirten/gpt-6.3-astra", 0);
        assert_eq!(only_pirten.len(), 1);
        assert_eq!(only_pirten[0].0.id, "ep-2");
        assert_eq!(only_pirten[0].1, "gpt-6.3-astra");

        let missing_on_first = apis_for_model(&cfg, &metrics, "first-api/gpt-6.2-sol", 0);
        assert!(missing_on_first.is_empty());
    }
}
