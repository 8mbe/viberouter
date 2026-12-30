use super::*;
use std::{
    path::Path,
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering as AtomicOrdering},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
    sync::{Mutex as AsyncMutex, Semaphore},
    time::timeout,
};
use toml_edit::{value, DocumentMut, Item, Table};

pub const DEFAULT_CONCURRENCY: usize = 6;
pub const MIN_CONCURRENCY: usize = 1;
pub const MAX_CONCURRENCY: usize = 16;

const PROBE_PROMPT: &str = "Ping. Reply with only the word pong.";
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CAPTURE_BYTES: usize = 8 * 1024;

/// Hard upper bound on simultaneous CLI child processes spawned by model tests.
static CLI_SEMAPHORE: Semaphore = Semaphore::const_new(MAX_CONCURRENCY);
/// Serializes per-endpoint probe config.toml updates so parallel probes do not race.
static CONFIG_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());
/// Older Codex builds may exit when passed newer --disable feature flags.
static CODEX_DISABLE_FLAGS: AtomicBool = AtomicBool::new(true);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub use_cli: bool,
    pub concurrency: usize,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            use_cli: false,
            concurrency: DEFAULT_CONCURRENCY,
        }
    }
}

pub fn validate(settings: &mut Settings) -> Result<(), Failure> {
    if !(MIN_CONCURRENCY..=MAX_CONCURRENCY).contains(&settings.concurrency) {
        return Err(fail(
            Code::BAD_REQUEST,
            format!(
                "Parallel model test count must be between {MIN_CONCURRENCY} and {MAX_CONCURRENCY}."
            ),
        ));
    }
    Ok(())
}

fn sanitize_dir_name(id: &str) -> String {
    let cleaned: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "default".to_owned()
    } else {
        cleaned
    }
}

fn anthropic_base_url(endpoint: &Connection) -> Result<String, Failure> {
    let base = endpoint_url(&endpoint.url)?;
    let trimmed = base.as_str().trim_end_matches('/');
    Ok(trimmed
        .strip_suffix("/v1")
        .unwrap_or(trimmed)
        .trim_end_matches('/')
        .to_owned())
}

fn codex_config_toml(base_url: &str) -> String {
    let mut doc = DocumentMut::new();
    doc["approval_policy"] = value("never");
    doc["model_provider"] = value("viberouter_probe");
    doc["model_reasoning_effort"] = value("low");
    doc["check_for_update_on_startup"] = value(false);

    let mut analytics = Table::new();
    analytics["enabled"] = value(false);
    doc["analytics"] = Item::Table(analytics);

    let mut provider = Table::new();
    provider["name"] = value("VibeRouter Probe");
    provider["base_url"] = value(base_url);
    provider["wire_api"] = value("responses");
    provider["env_key"] = value("OPENAI_API_KEY");
    provider["supports_websockets"] = value(false);
    provider["request_max_retries"] = value(0_i64);
    provider["stream_max_retries"] = value(0_i64);

    let mut providers = Table::new();
    providers["viberouter_probe"] = Item::Table(provider);
    doc["model_providers"] = Item::Table(providers);

    doc.to_string()
}

async fn ensure_codex_dirs(
    endpoint_id: &str,
    base_url: &str,
) -> std::io::Result<(PathBuf, PathBuf)> {
    let _guard = CONFIG_LOCK.lock().await;
    let probe_root = home().join("probe");
    let codex_home = probe_root
        .join("codex")
        .join(sanitize_dir_name(endpoint_id));
    let cwd = probe_root.join("codex-cwd");
    tokio::fs::create_dir_all(&codex_home).await?;
    tokio::fs::create_dir_all(&cwd).await?;
    let config_path = codex_home.join("config.toml");
    let desired = codex_config_toml(base_url);
    let unchanged = tokio::fs::read_to_string(&config_path)
        .await
        .ok()
        .is_some_and(|existing| existing == desired);
    if !unchanged {
        let tmp_path = codex_home.join(format!("config.{}.tmp", now()));
        tokio::fs::write(&tmp_path, desired.as_bytes()).await?;
        tokio::fs::rename(&tmp_path, &config_path).await?;
    }
    Ok((codex_home, cwd))
}

async fn ensure_claude_dir() -> std::io::Result<PathBuf> {
    let dir = home().join("probe").join("claude");
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir)
}

fn parse_http_status(text: &str) -> Option<u16> {
    let lower = text.to_ascii_lowercase();
    for marker in ["unexpected status ", "http ", "status "] {
        if let Some(pos) = lower.find(marker) {
            let digits: String = text[pos + marker.len()..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if digits.len() == 3 {
                if let Ok(code) = digits.parse::<u16>() {
                    if (100..=599).contains(&code) {
                        return Some(code);
                    }
                }
            }
        }
    }
    None
}

async fn read_capped(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    limit: usize,
) -> (String, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 1024];
    let mut truncated = false;
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let remaining = limit.saturating_sub(out.len());
        if remaining == 0 {
            truncated = true;
            break;
        }
        let take = n.min(remaining);
        out.extend_from_slice(&buf[..take]);
        if take < n {
            truncated = true;
            break;
        }
    }
    (String::from_utf8_lossy(&out).trim().to_owned(), truncated)
}

struct CodexRunOutcome {
    reply: Option<String>,
    error: Option<String>,
    raw_lines: String,
    truncated: bool,
    stderr: String,
    exit_code: Option<i32>,
}

async fn run_codex_once(
    cfg: &Config,
    endpoint_id: &str,
    codex_home: &Path,
    cwd: &Path,
    key: Option<&str>,
    model: &str,
    with_disable_flags: bool,
) -> std::io::Result<CodexRunOutcome> {
    let mut cmd = Command::new("codex");
    cmd.kill_on_drop(true)
        .env_remove("VIBEROUTER_TOKEN")
        .env("CODEX_HOME", codex_home)
        .env("OPENAI_API_KEY", key.unwrap_or("viberouter-probe"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    proxy::configure(cmd.as_std_mut(), cfg, endpoint_id);

    cmd.args([
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-rules",
        "--no-read-memories",
        "--no-subagents",
        "--web-search",
        "disabled",
        "--sandbox",
        "read-only",
        "--color",
        "never",
        "--json",
    ]);
    if with_disable_flags {
        cmd.args([
            "--disable",
            "plugins",
            "--disable",
            "shell_tool",
            "--disable",
            "unified_exec",
        ]);
    }
    cmd.arg("-m")
        .arg(model)
        .arg("-C")
        .arg(cwd)
        .arg(PROBE_PROMPT);

    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stderr_task = tokio::spawn(read_capped(stderr, MAX_CAPTURE_BYTES));

    let mut lines = BufReader::new(stdout).lines();
    let mut reply: Option<String> = None;
    let mut error: Option<String> = None;
    let mut raw_lines = String::new();
    let mut truncated = false;
    let mut done = false;

    while let Ok(Some(line)) = lines.next_line().await {
        if raw_lines.len() < MAX_CAPTURE_BYTES {
            let need = if raw_lines.is_empty() { 0 } else { 1 } + line.len();
            if raw_lines.len() + need <= MAX_CAPTURE_BYTES {
                if !raw_lines.is_empty() {
                    raw_lines.push('\n');
                }
                raw_lines.push_str(&line);
            } else {
                truncated = true;
            }
        } else {
            truncated = true;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("item.completed") => {
                if event.pointer("/item/type").and_then(Value::as_str) == Some("agent_message") {
                    if let Some(text) = event.pointer("/item/text").and_then(Value::as_str) {
                        reply = Some(text.to_owned());
                    }
                }
            }
            Some("turn.failed") => {
                if let Some(msg) = event.pointer("/error/message").and_then(Value::as_str) {
                    error = Some(msg.to_owned());
                }
                done = true;
                break;
            }
            Some("error") => {
                if event.get("severity").and_then(Value::as_str) != Some("warning") {
                    if let Some(msg) = event.get("message").and_then(Value::as_str) {
                        error = Some(msg.to_owned());
                    }
                }
            }
            Some("turn.completed") => {
                done = true;
                break;
            }
            _ => {}
        }
    }

    let exit_code = if done {
        let _ = child.kill().await;
        Some(if error.is_some() { 1 } else { 0 })
    } else {
        child.wait().await.ok().and_then(|s| s.code())
    };
    let (stderr_text, _) = stderr_task.await.unwrap_or_default();

    Ok(CodexRunOutcome {
        reply,
        error,
        raw_lines,
        truncated,
        stderr: stderr_text,
        exit_code,
    })
}

pub async fn probe_cli(
    s: &App,
    endpoint: &Connection,
    key: Option<&str>,
    model: &str,
) -> axum::response::Response {
    let _permit = match CLI_SEMAPHORE.acquire().await {
        Ok(permit) => permit,
        Err(_) => {
            return fail(Code::INTERNAL_SERVER_ERROR, "CLI probe queue closed").into_response()
        }
    };
    if endpoint.provider == "anthropic" {
        probe_claude(s, endpoint, key, model).await
    } else {
        probe_codex(s, endpoint, key, model).await
    }
}

async fn probe_codex(
    s: &App,
    endpoint: &Connection,
    key: Option<&str>,
    model: &str,
) -> axum::response::Response {
    let base_url = match models::api_url(endpoint, "") {
        Ok(url) => url.trim_end_matches('/').to_owned(),
        Err(e) => return e.into_response(),
    };
    let target_url = format!("{base_url}/responses");
    let (codex_home, cwd) = match ensure_codex_dirs(&endpoint.id, &base_url).await {
        Ok(dirs) => dirs,
        Err(err) => {
            return models::probe_fail(
                Code::INTERNAL_SERVER_ERROR,
                format!("Could not prepare Codex probe directory: {err}"),
                &target_url,
                None,
                None,
                None,
                None,
                None,
                false,
            );
        }
    };
    let cfg = s.config.lock().unwrap().clone();
    let start = std::time::Instant::now();
    let try_disable = CODEX_DISABLE_FLAGS.load(AtomicOrdering::Relaxed);
    let outcome = timeout(PROBE_TIMEOUT, async {
        let first = run_codex_once(
            &cfg,
            &endpoint.id,
            &codex_home,
            &cwd,
            key,
            model,
            try_disable,
        )
        .await?;
        if try_disable
            && first.exit_code != Some(0)
            && first.reply.is_none()
            && first.error.is_none()
            && (first.stderr.contains("unexpected argument")
                || first.stderr.contains("unknown feature")
                || first.stderr.contains("Unknown feature"))
        {
            CODEX_DISABLE_FLAGS.store(false, AtomicOrdering::Relaxed);
            return run_codex_once(&cfg, &endpoint.id, &codex_home, &cwd, key, model, false).await;
        }
        Ok(first)
    })
    .await;

    let elapsed = start.elapsed();
    let ms = elapsed.as_millis();
    let outcome = match outcome {
        Ok(Ok(o)) => o,
        Ok(Err(err)) => {
            s.record_api_failure(&endpoint.id).await;
            return models::probe_fail(
                Code::BAD_GATEWAY,
                format!("Could not start codex CLI: {err}"),
                &target_url,
                None,
                Some(ms),
                None,
                None,
                None,
                false,
            );
        }
        Err(_) => {
            s.record_api_failure(&endpoint.id).await;
            return models::probe_fail(
                Code::GATEWAY_TIMEOUT,
                "Codex CLI probe timed out after 30 seconds".to_owned(),
                &target_url,
                None,
                Some(ms),
                None,
                None,
                None,
                false,
            );
        }
    };

    if let Some(err_msg) = outcome.error {
        s.record_api_failure(&endpoint.id).await;
        let redacted_err = models::redact_secret(&err_msg, key);
        let status = parse_http_status(&redacted_err);
        let summary = match status {
            Some(code) => format!("Provider returned HTTP {code}"),
            None => "Codex CLI probe failed".to_owned(),
        };
        let body = if !outcome.raw_lines.is_empty() {
            Some(models::redact_secret(&outcome.raw_lines, key))
        } else if !outcome.stderr.is_empty() {
            Some(models::redact_secret(&outcome.stderr, key))
        } else {
            None
        };
        return models::probe_fail(
            Code::BAD_GATEWAY,
            summary,
            &target_url,
            status,
            Some(ms),
            None,
            Some(redacted_err),
            body,
            outcome.truncated,
        );
    }

    if let Some(reply) = outcome.reply.as_deref() {
        if models::is_pong(reply) {
            s.record_api_success(&endpoint.id, elapsed.as_secs_f64() * 1000.0)
                .await;
            return Json(json!({ "ms": ms, "mode": "cli", "cli": "codex" })).into_response();
        }
        let redacted_reply = models::redact_secret(reply.trim(), key);
        let (snippet, _) = models::truncate_utf8(&redacted_reply, 240);
        let detail = format!("Model replied: {snippet}");
        let body =
            (!outcome.raw_lines.is_empty()).then(|| models::redact_secret(&outcome.raw_lines, key));
        return models::probe_fail(
            Code::BAD_GATEWAY,
            "Expected a pong reply".to_owned(),
            &target_url,
            Some(200),
            Some(ms),
            None,
            Some(detail),
            body,
            outcome.truncated,
        );
    }

    s.record_api_failure(&endpoint.id).await;
    let body = if !outcome.stderr.is_empty() {
        Some(models::redact_secret(&outcome.stderr, key))
    } else if !outcome.raw_lines.is_empty() {
        Some(models::redact_secret(&outcome.raw_lines, key))
    } else {
        None
    };
    let status = body.as_deref().and_then(parse_http_status);
    let summary = match outcome.exit_code {
        Some(code) => format!("Codex CLI exited with code {code}"),
        None => "Codex CLI returned no response".to_owned(),
    };
    models::probe_fail(
        Code::BAD_GATEWAY,
        summary,
        &target_url,
        status,
        Some(ms),
        None,
        None,
        body,
        outcome.truncated,
    )
}

async fn probe_claude(
    s: &App,
    endpoint: &Connection,
    key: Option<&str>,
    model: &str,
) -> axum::response::Response {
    let base_url = match anthropic_base_url(endpoint) {
        Ok(url) => url,
        Err(e) => return e.into_response(),
    };
    let target_url = format!("{base_url}/v1/messages");
    let config_dir = match ensure_claude_dir().await {
        Ok(dir) => dir,
        Err(err) => {
            return models::probe_fail(
                Code::INTERNAL_SERVER_ERROR,
                format!("Could not prepare Claude probe directory: {err}"),
                &target_url,
                None,
                None,
                None,
                None,
                None,
                false,
            );
        }
    };
    let cfg = s.config.lock().unwrap().clone();
    let start = std::time::Instant::now();
    let mut cmd = Command::new("claude");
    cmd.kill_on_drop(true)
        .env_remove("VIBEROUTER_TOKEN")
        .env("ANTHROPIC_BASE_URL", &base_url)
        .env("ANTHROPIC_AUTH_TOKEN", key.unwrap_or("viberouter-probe"))
        .env("ANTHROPIC_API_KEY", "")
        .env("CLAUDE_CONFIG_DIR", &config_dir)
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .current_dir(&config_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args([
            "-p",
            "--model",
            model,
            "--output-format",
            "json",
            "--no-session-persistence",
            "--tools",
            "",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            PROBE_PROMPT,
        ]);
    proxy::configure(cmd.as_std_mut(), &cfg, &endpoint.id);

    let out = timeout(PROBE_TIMEOUT, cmd.output()).await;
    let elapsed = start.elapsed();
    let ms = elapsed.as_millis();
    let output = match out {
        Ok(Ok(o)) => o,
        Ok(Err(err)) => {
            s.record_api_failure(&endpoint.id).await;
            return models::probe_fail(
                Code::BAD_GATEWAY,
                format!("Could not start claude CLI: {err}"),
                &target_url,
                None,
                Some(ms),
                None,
                None,
                None,
                false,
            );
        }
        Err(_) => {
            s.record_api_failure(&endpoint.id).await;
            return models::probe_fail(
                Code::GATEWAY_TIMEOUT,
                "Claude CLI probe timed out after 30 seconds".to_owned(),
                &target_url,
                None,
                Some(ms),
                None,
                None,
                None,
                false,
            );
        }
    };

    let stdout_raw = String::from_utf8_lossy(&output.stdout);
    let stderr_raw = String::from_utf8_lossy(&output.stderr);
    let parsed: Option<Value> = serde_json::from_str(stdout_raw.trim()).ok();
    if let Some(json_out) = parsed {
        let is_error = json_out["is_error"].as_bool().unwrap_or(false) || !output.status.success();
        let result_text = json_out["result"].as_str().map(str::trim);
        if is_error {
            s.record_api_failure(&endpoint.id).await;
            let detail = result_text
                .filter(|t| !t.is_empty())
                .map(|t| models::redact_secret(t, key));
            let status = detail.as_deref().and_then(parse_http_status);
            let (snippet, truncated) = models::truncate_utf8(stdout_raw.trim(), MAX_CAPTURE_BYTES);
            return models::probe_fail(
                Code::BAD_GATEWAY,
                status
                    .map(|c| format!("Provider returned HTTP {c}"))
                    .unwrap_or_else(|| "Claude CLI probe failed".to_owned()),
                &target_url,
                status,
                Some(ms),
                None,
                detail,
                Some(models::redact_secret(snippet, key)),
                truncated,
            );
        }
        if result_text.is_some_and(models::is_pong) {
            s.record_api_success(&endpoint.id, elapsed.as_secs_f64() * 1000.0)
                .await;
            return Json(json!({ "ms": ms, "mode": "cli", "cli": "claude" })).into_response();
        }
        let detail = match result_text.filter(|t| !t.is_empty()) {
            Some(actual) => {
                let (snippet, _) = models::truncate_utf8(actual, 240);
                format!("Model replied: {}", models::redact_secret(snippet, key))
            }
            None => "Response did not include text content.".to_owned(),
        };
        let (snippet, truncated) = models::truncate_utf8(stdout_raw.trim(), MAX_CAPTURE_BYTES);
        return models::probe_fail(
            Code::BAD_GATEWAY,
            "Expected a pong reply".to_owned(),
            &target_url,
            Some(200),
            Some(ms),
            None,
            Some(detail),
            Some(models::redact_secret(snippet, key)),
            truncated,
        );
    }

    s.record_api_failure(&endpoint.id).await;
    let combined = if !stderr_raw.trim().is_empty() {
        stderr_raw.trim()
    } else {
        stdout_raw.trim()
    };
    let (snippet, truncated) = models::truncate_utf8(combined, MAX_CAPTURE_BYTES);
    let redacted = models::redact_secret(snippet, key);
    let status = parse_http_status(&redacted);
    models::probe_fail(
        Code::BAD_GATEWAY,
        output
            .status
            .code()
            .map(|c| format!("Claude CLI exited with code {c}"))
            .unwrap_or_else(|| "Claude CLI returned no response".to_owned()),
        &target_url,
        status,
        Some(ms),
        None,
        None,
        (!redacted.is_empty()).then_some(redacted),
        truncated,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_deserialize() {
        let defaults = Settings::default();
        assert!(!defaults.use_cli);
        assert_eq!(defaults.concurrency, DEFAULT_CONCURRENCY);

        let empty: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, defaults);

        let custom: Settings = serde_json::from_str(r#"{"useCli":true,"concurrency":10}"#).unwrap();
        assert!(custom.use_cli);
        assert_eq!(custom.concurrency, 10);

        let value = serde_json::to_value(&custom).unwrap();
        assert_eq!(value["useCli"], true);
        assert_eq!(value["concurrency"], 10);
    }

    #[test]
    fn validate_concurrency_bounds() {
        let mut s = Settings {
            use_cli: true,
            concurrency: MIN_CONCURRENCY,
        };
        assert!(validate(&mut s).is_ok());
        s.concurrency = MAX_CONCURRENCY;
        assert!(validate(&mut s).is_ok());
        s.concurrency = 0;
        assert_eq!(validate(&mut s).unwrap_err().0, Code::BAD_REQUEST);
        s.concurrency = MAX_CONCURRENCY + 1;
        assert_eq!(validate(&mut s).unwrap_err().0, Code::BAD_REQUEST);
    }

    #[test]
    fn sanitize_and_toml_config() {
        assert_eq!(sanitize_dir_name("openai-123"), "openai-123");
        assert_eq!(sanitize_dir_name("../evil/id"), "___evil_id");
        assert_eq!(sanitize_dir_name(""), "default");

        let toml = codex_config_toml("https://api.example.com/v1");
        let parsed: DocumentMut = toml.parse().expect("valid TOML");
        assert_eq!(parsed["approval_policy"].as_str(), Some("never"));
        assert_eq!(parsed["model_provider"].as_str(), Some("viberouter_probe"));
        assert_eq!(
            parsed["model_providers"]["viberouter_probe"]["base_url"].as_str(),
            Some("https://api.example.com/v1")
        );
        assert_eq!(
            parsed["model_providers"]["viberouter_probe"]["env_key"].as_str(),
            Some("OPENAI_API_KEY")
        );
        assert_eq!(
            parsed["model_providers"]["viberouter_probe"]["request_max_retries"].as_integer(),
            Some(0)
        );
    }

    #[test]
    fn parse_status_codes() {
        assert_eq!(
            parse_http_status("unexpected status 404 Not Found: model not found"),
            Some(404)
        );
        assert_eq!(parse_http_status("Provider returned HTTP 401"), Some(401));
        assert_eq!(parse_http_status("connection refused"), None);
    }
}
