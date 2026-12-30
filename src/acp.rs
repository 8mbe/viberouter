use crate::{accounts, credentials, history, home, load, proxy, routing};
use serde_json::{json, Value};
use std::{env, fs, io, process::Command};

const USAGE: &str = "Usage: viberouter acp <claude|codex> [--account NAME] [--model MODEL]";
pub const CLAUDE_PROFILE_HEADER: &str = "x-viberouter-claude-profile";

pub fn launch(args: &[String]) {
    if matches!(args, [help] if matches!(help.as_str(), "--help" | "-h")) {
        println!("{USAGE}");
        return;
    }
    if let Err(error) = start(args) {
        eprintln!("{error}");
        std::process::exit(2);
    }
}

fn start(args: &[String]) -> Result<(), String> {
    let (client, options) = args.split_first().ok_or(USAGE)?;
    let client = client.as_str();
    let adapter = match client {
        "claude" => "@agentclientprotocol/claude-agent-acp@0.120.1",
        "codex" => "@agentclientprotocol/codex-acp@2.18.0",
        _ => return Err(USAGE.into()),
    };
    let mut account = None;
    let mut model = None;
    for pair in options.chunks(2) {
        match pair {
            [flag, name] if flag == "--account" && account.is_none() => account = Some(name),
            [flag, id] if flag == "--model" && model.is_none() && routing::valid_model(id) => {
                model = Some(id.as_str())
            }
            _ => return Err(USAGE.into()),
        }
    }
    let port = env::var("VIBEROUTER_PORT")
        .unwrap_or_else(|_| "8317".into())
        .parse::<u16>()
        .map_err(|_| "Set VIBEROUTER_PORT to a valid port number.")?;
    let base = format!("http://127.0.0.1:{port}");
    let token = env::var("VIBEROUTER_TOKEN").unwrap_or_default();
    let mut cfg = load();
    history::replay(&mut cfg);
    let api_only = cfg.priorities.get(client).copied().unwrap_or_default();
    let selected = accounts::choose(&cfg, client, !api_only, account);
    let api_only = api_only || selected.is_none();
    let profile = match selected {
        Some(profile) => profile.id,
        None if account.is_none() => accounts::choose(&cfg, client, false, None)
            .map_or_else(|| client.to_owned(), |preferred| preferred.id),
        None => return Err(format!("No {client} profile matches the account name.")),
    };

    let mut cmd = Command::new("bun");
    // ACP supplies the workspace in session requests. Resolve the adapter outside it.
    cmd.current_dir(home())
        .args(["x", "--silent", "--bun", adapter]);
    if !cfg.proxies.is_empty() {
        credentials::unlock(&mut cfg).map_err(|_| "Could not read proxy settings.")?;
        proxy::configure(&mut cmd, &cfg, &profile);
    }
    let no_proxy = env::var("NO_PROXY")
        .or_else(|_| env::var("no_proxy"))
        .unwrap_or_default();
    let no_proxy = if no_proxy.is_empty() {
        "localhost,127.0.0.1,::1".into()
    } else {
        format!("{no_proxy},localhost,127.0.0.1,::1")
    };
    cmd.env("NO_PROXY", &no_proxy).env("no_proxy", &no_proxy);
    accounts::profile_env(&mut cmd, client, &profile)
        .map_err(|error| format!("Could not create the profile directory. {error}"))?;

    if client == "claude" {
        configure_claude(&mut cmd, &base, &token, api_only, model, &profile);
    } else {
        configure_codex(&mut cmd, &base, !token.is_empty(), api_only, model)?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(launch_error(cmd.exec()))
    }
    #[cfg(not(unix))]
    match cmd.status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => Err(launch_error(error)),
    }
}

fn launch_error(error: io::Error) -> String {
    format!("Could not start the ACP adapter with Bun. {error}")
}

fn configure_claude(
    cmd: &mut Command,
    base: &str,
    token: &str,
    api_only: bool,
    model: Option<&str>,
    profile: &str,
) {
    cmd.env("ANTHROPIC_BASE_URL", format!("{base}/claude"))
        .env("CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "1")
        .env_remove("VIBEROUTER_TOKEN");
    if let Some(model) = model {
        cmd.env("ANTHROPIC_MODEL", model);
    }
    if api_only {
        cmd.env_remove("CLAUDE_CODE_OAUTH_TOKEN")
            .env_remove("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR")
            .env_remove("ANTHROPIC_API_KEY")
            .env("ANTHROPIC_AUTH_TOKEN", "viberouter-local");
    }
    let mut headers = Vec::new();
    if !token.is_empty() {
        headers.push(format!("X-VibeRouter-Token: {token}"));
    }
    if !api_only {
        if let Ok(launcher_token) = fs::read_to_string(home().join("launcher.token")) {
            headers.push(format!(
                "{CLAUDE_PROFILE_HEADER}: {} {profile}",
                launcher_token.trim()
            ));
        }
    }
    if !headers.is_empty() {
        cmd.env("ANTHROPIC_CUSTOM_HEADERS", headers.join("\n"));
    }
}

fn build_codex_config(
    existing_raw: Option<&str>,
    base: &str,
    token_required: bool,
    model: Option<&str>,
) -> Result<Value, String> {
    let mut config = match existing_raw {
        Some(raw) => serde_json::from_str::<Value>(raw)
            .map_err(|_| "CODEX_CONFIG must be a JSON object.".to_owned())?,
        None => json!({}),
    };
    let config = config
        .as_object_mut()
        .ok_or("CODEX_CONFIG must be a JSON object.")?;
    let providers = config
        .entry("model_providers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("CODEX_CONFIG model_providers must be an object.")?;
    let mut provider = json!({
        "name": "VibeRouter",
        "base_url": format!("{base}/v1"),
        "wire_api": "responses",
        "supports_websockets": false,
        "env_key": "VIBEROUTER_ACP_API_KEY",
    });
    if token_required {
        provider["env_http_headers"] = json!({"X-VibeRouter-Token": "VIBEROUTER_TOKEN"});
    }
    providers.insert("viberouter".into(), provider);
    config.insert("model_provider".into(), json!("viberouter"));
    if let Some(model) = model {
        config.insert("model".into(), json!(model));
    }
    Ok(json!(config))
}

fn configure_codex(
    cmd: &mut Command,
    base: &str,
    token_required: bool,
    _api_only: bool,
    model: Option<&str>,
) -> Result<(), String> {
    let existing = match env::var("CODEX_CONFIG") {
        Ok(raw) => Some(raw),
        Err(env::VarError::NotPresent) => None,
        Err(_) => return Err("CODEX_CONFIG must be a JSON object.".into()),
    };
    let config = build_codex_config(existing.as_deref(), base, token_required, model)?;
    // Use a managed local placeholder key in both pooled subscription and API-only modes
    // so ACP Codex routes through VibeRouter's account pool instead of binding to one profile.
    cmd.env("VIBEROUTER_ACP_API_KEY", "viberouter-local")
        .env("MODEL_PROVIDER", "viberouter")
        .env("CODEX_CONFIG", config.to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_codex_config_uses_pooled_managed_auth() {
        let cfg = build_codex_config(None, "http://127.0.0.1:8317", true, Some("gpt-6")).unwrap();
        let provider = &cfg["model_providers"]["viberouter"];
        assert!(provider.get("requires_openai_auth").is_none());
        assert_eq!(provider["env_key"], "VIBEROUTER_ACP_API_KEY");
        assert_eq!(
            provider["env_http_headers"]["X-VibeRouter-Token"],
            "VIBEROUTER_TOKEN"
        );
        assert_eq!(cfg["model_provider"], "viberouter");
        assert_eq!(cfg["model"], "gpt-6");
    }
}
