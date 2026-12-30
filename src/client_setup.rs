use super::*;
use std::io::{self, Write};
use std::path::Path;
use toml_edit::{value, DocumentMut, Item, Table};

#[derive(Deserialize)]
pub struct Setup {
    client: String,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    claude_api_only: bool,
    #[serde(default)]
    codex_api_only: bool,
    #[serde(default)]
    codex_passthrough: bool,
}

pub async fn apply(
    State(s): State<App>,
    headers: HeaderMap,
    CleanJson(input): CleanJson<Setup>,
) -> Result<Json<Value>, Failure> {
    management(&headers)?;
    if !s.local_setup {
        return Err(fail(
            Code::FORBIDDEN,
            "Use the setup instructions on your computer",
        ));
    }
    if !matches!(input.client.as_str(), "codex" | "claude") {
        return Err(fail(
            Code::BAD_REQUEST,
            "Unsupported client. Choose 'codex' or 'claude'.",
        ));
    }
    let base = resolve_base_url(input.base_url.as_deref(), s.port)?;
    let _guard = s.edit.lock().await;
    let api_only = if input.client == "codex" {
        input.codex_api_only
    } else {
        input.claude_api_only
    };
    let passthrough = input.client == "codex" && input.codex_passthrough;
    tokio::task::spawn_blocking(move || update(&input.client, &base, &s.token, api_only, passthrough))
        .await
        .map_err(|_| {
            fail(
                Code::INTERNAL_SERVER_ERROR,
                "Could not update client config. Try again or use the manual setup instructions.",
            )
        })?
}

fn resolve_base_url(requested: Option<&str>, port: u16) -> Result<String, Failure> {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(format!("http://127.0.0.1:{port}"));
    };
    let parsed = reqwest::Url::parse(raw).map_err(|_| {
        fail(
            Code::BAD_REQUEST,
            "Invalid VibeRouter base URL. Use an http:// or https:// origin such as http://127.0.0.1:8317.",
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.path() != "/"
    {
        return Err(fail(
            Code::BAD_REQUEST,
            "Base URL must be an http:// or https:// origin with no path, credentials, query, or fragment.",
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

fn fs_failure(action: &str, err: io::Error) -> Failure {
    if err.kind() == io::ErrorKind::PermissionDenied {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            format!(
                "Permission denied while {action}. Check file permissions or use the manual setup instructions."
            ),
        )
    } else {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            format!(
                "Could not {action} ({}). Use the manual setup instructions.",
                err.kind()
            ),
        )
    }
}

fn update(
    client: &str,
    base: &str,
    token: &str,
    api_only: bool,
    passthrough: bool,
) -> Result<Json<Value>, Failure> {
    let (env_name, dir, file) = if client == "codex" {
        ("CODEX_HOME", ".codex", "config.toml")
    } else {
        ("CLAUDE_CONFIG_DIR", ".claude", "settings.json")
    };
    let folder = env::var_os(env_name)
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .or_else(|| env::var_os("USERPROFILE"))
                .map(|h| PathBuf::from(h).join(dir))
        })
        .ok_or_else(|| fail(Code::CONFLICT, "Could not locate client config"))?;
    let path = folder.join(file);
    let original = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => Some((
            fs::read_to_string(&path).map_err(|e| fs_failure("reading the client config", e))?,
            meta.permissions(),
        )),
        Ok(_) => {
            return Err(fail(
                Code::CONFLICT,
                "Use the manual instructions for a linked or special config file",
            ))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(fs_failure("inspecting the client config", e)),
    };
    let old = original.as_ref().map(|(bytes, _)| bytes.as_str());
    let updated = if client == "codex" {
        codex_config_with_mode(
            old.unwrap_or(""),
            base,
            !token.is_empty(),
            api_only,
            passthrough,
        )?
    } else {
        claude_config(old.unwrap_or("{}"), base, token, api_only)?
    };
    let backup = if Some(updated.as_str()) != old {
        fs::create_dir_all(&folder)
            .map_err(|e| fs_failure("creating the client config directory", e))?;
        let backup = old
            .map(|old| backup(&folder, file, old))
            .transpose()
            .map_err(|e| fs_failure("backing up the client config", e))?;
        let mut temp = tempfile::NamedTempFile::new_in(&folder)
            .map_err(|e| fs_failure("creating a temporary client config", e))?;
        temp.write_all(updated.as_bytes())
            .map_err(|e| fs_failure("writing the client config", e))?;
        if client != "claude" || token.is_empty() {
            if let Some((_, permissions)) = original {
                temp.as_file()
                    .set_permissions(permissions)
                    .map_err(|e| fs_failure("preserving client config permissions", e))?;
            }
        }
        temp.persist(&path)
            .map_err(|e| fs_failure("saving the client config", e.error))?;
        backup
    } else {
        None
    };
    Ok(Json(json!({"path": path, "backup": backup})))
}

fn backup(directory: &Path, file: &str, content: &str) -> io::Result<PathBuf> {
    let mut backup = tempfile::Builder::new()
        .prefix(&format!("{file}.viberouter-"))
        .suffix(".bak")
        .tempfile_in(directory)?;
    backup.write_all(content.as_bytes())?;
    let (_, path) = backup.keep()?;
    Ok(path)
}

fn invalid_config() -> Failure {
    fail(
        Code::CONFLICT,
        "Client config has an incompatible format. Use the manual instructions.",
    )
}

#[allow(dead_code)]
fn codex_config(
    old: &str,
    base: &str,
    token_required: bool,
    api_only: bool,
) -> Result<String, Failure> {
    codex_config_with_mode(old, base, token_required, api_only, false)
}

pub fn codex_config_with_mode(
    old: &str,
    base: &str,
    token_required: bool,
    api_only: bool,
    passthrough: bool,
) -> Result<String, Failure> {
    let mut config = old.parse::<DocumentMut>().map_err(|_| invalid_config())?;
    let providers = config
        .entry("model_providers")
        .or_insert(Item::Table(Table::new()));
    let providers = providers.as_table_like_mut().ok_or_else(invalid_config)?;
    let mut provider = Table::new();
    provider["name"] = value("VibeRouter");
    provider["base_url"] = value(format!("{base}/v1"));
    provider["wire_api"] = value("responses");
    if api_only {
        provider["env_key"] = value("OPENAI_API_KEY");
    } else if passthrough {
        provider["requires_openai_auth"] = value(true);
    } else {
        // Pooled subscription mode: route through VibeRouter's managed Codex account pool
        // instead of forcing Codex CLI to attach a single profile's auth.json token.
        provider["experimental_bearer_token"] = value("viberouter-local");
    }
    provider["supports_websockets"] = value(true);
    if token_required {
        let mut headers = Table::new();
        headers["X-VibeRouter-Token"] = value("VIBEROUTER_TOKEN");
        provider["env_http_headers"] = Item::Table(headers);
    }
    providers.insert("viberouter", Item::Table(provider));
    config["model_provider"] = value("viberouter");
    Ok(config.to_string())
}

fn claude_config(old: &str, base: &str, token: &str, api_only: bool) -> Result<String, Failure> {
    let mut config: Value = serde_json::from_str(old).map_err(|_| invalid_config())?;
    let config_obj = config.as_object_mut().ok_or_else(invalid_config)?;
    let vars = config_obj
        .entry("env")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(invalid_config)?;
    vars.insert("ANTHROPIC_BASE_URL".into(), json!(format!("{base}/claude")));
    vars.insert(
        "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY".into(),
        json!("1"),
    );
    if api_only {
        vars.insert("ANTHROPIC_AUTH_TOKEN".into(), json!("viberouter-local"));
    } else if vars.get("ANTHROPIC_AUTH_TOKEN").and_then(Value::as_str) == Some("viberouter-local") {
        vars.remove("ANTHROPIC_AUTH_TOKEN");
    }
    let mut headers: Vec<&str> = vars
        .get("ANTHROPIC_CUSTOM_HEADERS")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .lines()
        .filter(|line| {
            !line
                .split_once(':')
                .is_some_and(|(name, _)| name.trim().eq_ignore_ascii_case("x-viberouter-token"))
        })
        .collect();
    let relay_header = format!("X-VibeRouter-Token: {token}");
    if !token.is_empty() {
        headers.push(&relay_header);
    }
    if headers.is_empty() {
        vars.remove("ANTHROPIC_CUSTOM_HEADERS");
    } else {
        vars.insert("ANTHROPIC_CUSTOM_HEADERS".into(), json!(headers.join("\n")));
    }
    Ok(serde_json::to_string_pretty(&config).unwrap() + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_config_modes() {
        let pooled = codex_config("", "http://127.0.0.1:8317", false, false).unwrap();
        assert!(!pooled.contains("requires_openai_auth"));
        assert!(pooled.contains("experimental_bearer_token = \"viberouter-local\""));

        let passthrough =
            codex_config_with_mode("", "http://127.0.0.1:8317", false, false, true).unwrap();
        assert!(passthrough.contains("requires_openai_auth = true"));
        assert!(!passthrough.contains("experimental_bearer_token"));

        let api_only =
            codex_config_with_mode("", "http://127.0.0.1:8317", true, true, false).unwrap();
        assert!(api_only.contains("env_key = \"OPENAI_API_KEY\""));
        assert!(!api_only.contains("requires_openai_auth"));
        assert!(api_only.contains("X-VibeRouter-Token = \"VIBEROUTER_TOKEN\""));
    }
}
