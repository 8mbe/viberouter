use super::*;
use std::io::{self, Write};
use std::path::Path;
use toml_edit::{value, DocumentMut, Item, Table};

#[derive(Deserialize)]
pub struct Setup {
    client: String,
    #[serde(default)]
    base_url: Option<String>,
}

pub async fn apply(
    State(s): State<App>,
    headers: HeaderMap,
    Json(input): Json<Setup>,
) -> Result<Json<Value>, Failure> {
    management(&headers)?;
    if !s.local_setup {
        return Err((
            Code::FORBIDDEN,
            "Use the setup instructions on your computer",
        ));
    }
    if !matches!(input.client.as_str(), "codex" | "claude") {
        return Err(BAD);
    }
    let base = resolve_base_url(input.base_url.as_deref(), s.port)?;
    let _guard = s.edit.lock().await;
    tokio::task::spawn_blocking(move || update(&input.client, &base, !s.token.is_empty()))
        .await
        .map_err(|_| {
            (
                Code::INTERNAL_SERVER_ERROR,
                "Could not update client config",
            )
        })?
}

fn resolve_base_url(requested: Option<&str>, port: u16) -> Result<String, Failure> {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(format!("http://127.0.0.1:{port}"));
    };
    let parsed = reqwest::Url::parse(raw).map_err(|_| BAD)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.path() != "/"
    {
        return Err(BAD);
    }
    Ok(parsed.origin().ascii_serialization())
}

fn update(client: &str, base: &str, token_required: bool) -> Result<Json<Value>, Failure> {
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
        .ok_or((Code::CONFLICT, "Could not locate client config"))?;
    let path = folder.join(file);
    let fs_error = (
        Code::INTERNAL_SERVER_ERROR,
        "Could not read or write client config",
    );
    let original = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => Some((
            fs::read_to_string(&path).map_err(|_| fs_error)?,
            meta.permissions(),
        )),
        Ok(_) => {
            return Err((
                Code::CONFLICT,
                "Use the manual instructions for a linked or special config file",
            ))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(_) => return Err(fs_error),
    };
    let old = original.as_ref().map(|(bytes, _)| bytes.as_str());
    let updated = if client == "codex" {
        codex_config(old.unwrap_or(""), base, token_required)?
    } else {
        claude_config(old.unwrap_or("{}"), base)?
    };
    let backup = if Some(updated.as_str()) != old {
        fs::create_dir_all(&folder).map_err(|_| fs_error)?;
        let backup = old
            .map(|old| backup(&folder, file, old))
            .transpose()
            .map_err(|_| fs_error)?;
        let mut temp = tempfile::NamedTempFile::new_in(&folder).map_err(|_| fs_error)?;
        temp.write_all(updated.as_bytes()).map_err(|_| fs_error)?;
        if let Some((_, permissions)) = original {
            temp.as_file()
                .set_permissions(permissions)
                .map_err(|_| fs_error)?;
        }
        temp.persist(&path).map_err(|_| fs_error)?;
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

const INVALID: Failure = (
    Code::CONFLICT,
    "Client config has an incompatible format. Use the manual instructions.",
);

fn codex_config(old: &str, base: &str, token_required: bool) -> Result<String, Failure> {
    let mut config = old.parse::<DocumentMut>().map_err(|_| INVALID)?;
    let providers = config
        .entry("model_providers")
        .or_insert(Item::Table(Table::new()));
    let providers = providers.as_table_like_mut().ok_or(INVALID)?;
    let mut provider = Table::new();
    provider["name"] = value("VibeRouter");
    provider["base_url"] = value(format!("{base}/v1"));
    provider["wire_api"] = value("responses");
    provider["env_key"] = value("OPENAI_API_KEY");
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

fn claude_config(old: &str, base: &str) -> Result<String, Failure> {
    let mut config: Value = serde_json::from_str(old).map_err(|_| INVALID)?;
    let config_obj = config.as_object_mut().ok_or(INVALID)?;
    let vars = config_obj
        .entry("env")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or(INVALID)?;
    vars.insert("ANTHROPIC_BASE_URL".into(), json!(format!("{base}/claude")));
    Ok(serde_json::to_string_pretty(&config).unwrap() + "\n")
}
