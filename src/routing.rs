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

fn catalog_match<'a>(
    ids: impl IntoIterator<Item = &'a String>,
    requested: &str,
    client: &str,
) -> Option<&'a str> {
    let wanted = normalized(requested);
    let mut best = None;
    for id in ids {
        let candidate = normalized(id);
        let vendor_match = if client == "acp" {
            candidate.strip_prefix("anthropic/") == Some(wanted.as_str())
                || candidate.strip_prefix("openai/") == Some(wanted.as_str())
        } else {
            let vendor = if client == "codex" {
                "openai/"
            } else {
                "anthropic/"
            };
            candidate.strip_prefix(vendor) == Some(wanted.as_str())
        };
        let score = if candidate == wanted {
            2
        } else if vendor_match {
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

pub fn apis_for_model<'a>(
    cfg: &'a Config,
    metrics: &HashMap<String, ranking::EndpointMetrics>,
    requested: &str,
    now_ms: u64,
) -> Vec<(&'a Connection, &'a str)> {
    let mut candidates = Vec::new();
    for endpoint in ranking::ranked_endpoints(cfg, metrics, now_ms) {
        let family = match endpoint.provider.as_str() {
            "openai" => "codex",
            "anthropic" => "claude",
            "acp" => "acp",
            _ => continue,
        };
        if !endpoint_ready(cfg, endpoint) || model_disabled(cfg, &endpoint.id, requested) {
            continue;
        }
        let ids = cfg
            .rules
            .iter()
            .filter(|rule| rule.endpoint == endpoint.id)
            .filter_map(|rule| rule.catalog.as_ref())
            .flatten()
            .filter(|id| !model_disabled(cfg, &endpoint.id, id));
        if let Some(id) = catalog_match(ids, requested, family) {
            candidates.push((endpoint, id));
        }
    }
    candidates
}

pub fn advertised_models(cfg: &Config) -> impl Iterator<Item = &str> {
    let mut names = std::collections::BTreeMap::new();
    for rule in &cfg.rules {
        if !cfg
            .connections
            .iter()
            .any(|c| c.id == rule.endpoint && endpoint_ready(cfg, c))
        {
            continue;
        }
        for id in rule.catalog.iter().flatten() {
            if model_disabled(cfg, &rule.endpoint, id) {
                continue;
            }
            let key = normalized(id);
            let name = names.entry(key).or_insert(id.as_str());
            if (id.contains('.'), std::cmp::Reverse(id.as_str()))
                > (name.contains('.'), std::cmp::Reverse(*name))
            {
                *name = id;
            }
        }
    }
    let mut names: Vec<_> = names.into_values().collect();
    names.sort_unstable();
    names.into_iter()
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
                    let enabled = rule
                        .catalog
                        .as_ref()?
                        .iter()
                        .filter(|id| !model_disabled(cfg, &rule.endpoint, id));
                    catalog_match(enabled, &subscription_id, client).map(|id| (rule, id))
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
    }
}
