use super::*;
use axum::body::Bytes;
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::Mutex as StdMutex;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;

const MAX_COMMAND_LEN: usize = 1024;
const MAX_ARGS: usize = 64;
const MAX_ARG_LEN: usize = 4096;
const MAX_ENV_ENTRIES: usize = 64;
const MAX_ENV_KEY_LEN: usize = 128;
const MAX_ENV_VALUE_LEN: usize = 8192;
const STDERR_TAIL_BYTES: usize = 2048;

const INIT_TIMEOUT: Duration = Duration::from_secs(25);
const SESSION_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(45);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(180);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const MONITOR_INTERVAL: Duration = Duration::from_secs(300);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

const PROBE_PROMPT: &str =
    "Ping. Reply with only the word pong. Do not use tools, read files, or create agents.";

static NEXT_RESPONSE_ID: AtomicU64 = AtomicU64::new(1);

fn next_id(prefix: &str) -> String {
    let seq = NEXT_RESPONSE_ID.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{}-{seq}", now())
}

pub fn validate_command(value: &str) -> Result<String, Failure> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(fail(Code::BAD_REQUEST, "ACP command cannot be empty."));
    }
    if trimmed.chars().count() > MAX_COMMAND_LEN {
        return Err(fail(
            Code::BAD_REQUEST,
            "ACP command must be 1024 characters or fewer.",
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(fail(
            Code::BAD_REQUEST,
            "ACP command cannot contain control characters.",
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn validate_args(args: &[String]) -> Result<Vec<String>, Failure> {
    if args.len() > MAX_ARGS {
        return Err(fail(
            Code::BAD_REQUEST,
            "ACP arguments cannot exceed 64 entries.",
        ));
    }
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        if arg.chars().count() > MAX_ARG_LEN {
            return Err(fail(
                Code::BAD_REQUEST,
                "Each ACP argument must be 4096 characters or fewer.",
            ));
        }
        if arg.contains('\0') {
            return Err(fail(
                Code::BAD_REQUEST,
                "ACP arguments cannot contain NUL characters.",
            ));
        }
        out.push(arg.clone());
    }
    Ok(out)
}

// Omitted maps preserve the environment. A null value keeps one saved variable.
pub fn resolve_env(
    input: Option<&BTreeMap<String, Option<String>>>,
    saved: Option<&BTreeMap<String, String>>,
) -> Result<BTreeMap<String, String>, Failure> {
    let Some(input) = input else {
        return Ok(saved.cloned().unwrap_or_default());
    };
    let mut env = BTreeMap::new();
    for (name, value) in input {
        let value = value.as_ref().or_else(|| saved?.get(name)).ok_or_else(|| {
            fail(Code::BAD_REQUEST, "Re-enter or remove variables that have no saved value for this command and its arguments.")
        })?;
        env.insert(name.clone(), value.clone());
    }
    validate_env(&env)
}

fn validate_env(env: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>, Failure> {
    if env.len() > MAX_ENV_ENTRIES {
        return Err(fail(
            Code::BAD_REQUEST,
            "ACP environment overrides cannot exceed 64 entries.",
        ));
    }
    let mut out = BTreeMap::new();
    for (key, value) in env {
        let mut chars = key.chars();
        let Some(first) = chars.next() else {
            return Err(fail(
                Code::BAD_REQUEST,
                "ACP environment variable names cannot be empty.",
            ));
        };
        if key.len() > MAX_ENV_KEY_LEN
            || first.is_ascii_digit()
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(fail(
                Code::BAD_REQUEST,
                "ACP environment variable names must contain only ASCII letters, digits, or underscores and cannot start with a digit.",
            ));
        }
        if value.chars().count() > MAX_ENV_VALUE_LEN {
            return Err(fail(
                Code::BAD_REQUEST,
                "ACP environment variable values must be 8192 characters or fewer.",
            ));
        }
        if value.contains('\0') {
            return Err(fail(
                Code::BAD_REQUEST,
                "ACP environment variable values cannot contain NUL characters.",
            ));
        }
        out.insert(key.clone(), value.clone());
    }
    Ok(out)
}

fn ensure_path_entries(cmd: &mut Command) {
    let user_home = env::var_os("HOME").map(PathBuf::from);
    let Some(user_home) = user_home else {
        return;
    };
    let extras = [user_home.join(".local/bin"), user_home.join(".bun/bin")];
    let current = env::var_os("PATH").unwrap_or_default();
    let existing: Vec<PathBuf> = env::split_paths(&current).collect();
    let mut merged: Vec<PathBuf> = Vec::new();
    for extra in extras {
        if !existing.contains(&extra) {
            merged.push(extra);
        }
    }
    merged.extend(existing);
    if let Ok(joined) = env::join_paths(merged) {
        cmd.env("PATH", joined);
    }
}

struct AcpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<StdMutex<Vec<u8>>>,
    hide_diagnostics: bool,
    next_rpc_id: u64,
}

impl AcpClient {
    fn spawn(cfg: &Config, endpoint: &Connection) -> Result<Self, String> {
        let mut cmd = Command::new(&endpoint.url);
        cmd.args(&endpoint.acp_args);
        proxy::configure(cmd.as_std_mut(), cfg, &endpoint.id);
        cmd.env_remove("VIBEROUTER_TOKEN")
            .env_remove("ELECTRON_RUN_AS_NODE");
        ensure_path_entries(&mut cmd);
        for (key, value) in &endpoint.acp_env {
            cmd.env(key, value);
        }
        let hide_diagnostics = !endpoint.acp_env.is_empty();
        cmd.kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if hide_diagnostics {
                Stdio::null()
            } else {
                Stdio::piped()
            });

        let mut child = cmd
            .spawn()
            .map_err(|err| format!("Could not start ACP command '{}': {err}", endpoint.url))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "ACP stdin pipe was unavailable.".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "ACP stdout pipe was unavailable.".to_owned())?;
        let stderr_tail = Arc::new(StdMutex::new(Vec::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut buf = [0u8; 1024];
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = tail.lock().unwrap();
                            guard.extend_from_slice(&buf[..n]);
                            if guard.len() > STDERR_TAIL_BYTES {
                                let excess = guard.len() - STDERR_TAIL_BYTES;
                                guard.drain(..excess);
                            }
                        }
                    }
                }
            });
        }

        Ok(Self {
            child,
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
            stderr_tail,
            hide_diagnostics,
            next_rpc_id: 1,
        })
    }

    fn stderr_snippet(&self) -> String {
        let bytes = self.stderr_tail.lock().unwrap();
        let text = String::from_utf8_lossy(&bytes);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            String::new()
        } else {
            let summary = trimmed
                .lines()
                .rev()
                .take(4)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join(" | ");
            format!(" ({summary})")
        }
    }

    async fn write_json(&mut self, value: &Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(value)
            .map_err(|err| format!("Failed to encode ACP JSON-RPC message: {err}"))?;
        line.push(b'\n');
        let result = {
            let Some(stdin) = self.stdin.as_mut() else {
                return Err("ACP stdin is already closed.".to_owned());
            };
            match stdin.write_all(&line).await {
                Ok(()) => stdin.flush().await.map_err(|err| ("flush", err)),
                Err(err) => Err(("write", err)),
            }
        };
        if let Err((op, err)) = result {
            return Err(format!(
                "Failed to {op} ACP agent stdin: {err}{}",
                self.stderr_snippet()
            ));
        }
        Ok(())
    }

    async fn handle_agent_request(&mut self, msg: &Value) -> Result<(), String> {
        let Some(req_id) = msg.get("id") else {
            return Ok(());
        };
        let method = msg["method"].as_str().unwrap_or_default();
        if method == "session/request_permission" {
            let reply = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "outcome": { "outcome": "cancelled" } }
            });
            self.write_json(&reply).await?;
        }
        Ok(())
    }

    async fn request<F, Fut>(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        mut on_chunk: F,
    ) -> Result<Value, String>
    where
        F: FnMut(&str) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let rpc_id = self.next_rpc_id;
        self.next_rpc_id += 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": method,
            "params": params,
        });
        self.write_json(&payload).await?;

        let read_loop = async {
            let mut line = String::new();
            loop {
                line.clear();
                let read = self.stdout.read_line(&mut line).await.map_err(|err| {
                    format!(
                        "Failed reading ACP output during {method}: {err}{}",
                        self.stderr_snippet()
                    )
                })?;
                if read == 0 {
                    return Err(format!(
                        "ACP agent exited before replying to {method}{}",
                        self.stderr_snippet()
                    ));
                }
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if msg.get("method").is_some() {
                    if msg.get("id").is_some() {
                        self.handle_agent_request(&msg).await?;
                    } else if let Some(text) = extract_agent_message_chunk(&msg) {
                        if !on_chunk(&text).await {
                            return Err("Client disconnected during ACP stream.".to_owned());
                        }
                    }
                    continue;
                }
                let matches_id = msg.get("id").and_then(Value::as_u64) == Some(rpc_id);
                if !matches_id {
                    continue;
                }
                if let Some(error) = msg.get("error").filter(|v| !v.is_null()) {
                    if self.hide_diagnostics {
                        return Err(format!(
                            "ACP {method} failed. The agent's error may contain saved variables."
                        ));
                    }
                    let message = error["message"]
                        .as_str()
                        .unwrap_or("ACP agent returned an error.");
                    return Err(format!("ACP {method} failed: {message}"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        };

        tokio::time::timeout(timeout, read_loop)
            .await
            .map_err(|_| {
                format!(
                    "ACP {method} timed out after {} seconds{}",
                    timeout.as_secs(),
                    self.stderr_snippet()
                )
            })?
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.request(method, params, timeout, |_| async { true })
            .await
    }

    async fn initialize(&mut self) -> Result<Value, String> {
        self.call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "viberouter", "version": "0.1.0" }
            }),
            INIT_TIMEOUT,
        )
        .await
    }

    async fn new_session(&mut self, cwd: &std::path::Path) -> Result<(String, Value), String> {
        let result = self
            .call(
                "session/new",
                json!({
                    "cwd": cwd.to_string_lossy(),
                    "mcpServers": []
                }),
                SESSION_TIMEOUT,
            )
            .await?;
        let session_id = result["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ACP session/new did not return a sessionId.".to_owned())?
            .to_owned();
        Ok((session_id, result))
    }

    async fn set_default_mode(&mut self, session_id: &str) {
        let _ = self
            .call(
                "session/set_mode",
                json!({
                    "sessionId": session_id,
                    "modeId": "default"
                }),
                CONTROL_TIMEOUT,
            )
            .await;
    }

    async fn select_model(&mut self, session_id: &str, model: &str) -> Result<(), String> {
        if model.is_empty() {
            return Ok(());
        }
        let first_err = match self
            .call(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": "model",
                    "value": model
                }),
                CONTROL_TIMEOUT,
            )
            .await
        {
            Ok(_) => return Ok(()),
            Err(err) => err,
        };
        self.call(
            "session/set_model",
            json!({
                "sessionId": session_id,
                "modelId": model
            }),
            CONTROL_TIMEOUT,
        )
        .await
        .map(|_| ())
        .map_err(|second_err| {
            format!("Could not select model '{model}': {first_err}; fallback failed: {second_err}")
        })
    }

    async fn shutdown(mut self) {
        drop(self.stdin.take());
        let exited = tokio::time::timeout(SHUTDOWN_TIMEOUT, self.child.wait()).await;
        if exited.is_err() {
            let _ = self.child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(1), self.child.wait()).await;
        }
    }
}

fn extract_agent_message_chunk(msg: &Value) -> Option<String> {
    if msg["method"].as_str() != Some("session/update") {
        return None;
    }
    let update = &msg["params"]["update"];
    if update["sessionUpdate"].as_str() != Some("agent_message_chunk") {
        return None;
    }
    let content = &update["content"];
    if let Some(text) = content["text"].as_str() {
        if content["type"].as_str().unwrap_or("text") == "text" && !text.is_empty() {
            return Some(text.to_owned());
        }
    }
    if let Some(parts) = content.as_array() {
        let mut out = String::new();
        for part in parts {
            if part["type"].as_str() == Some("text") {
                if let Some(text) = part["text"].as_str() {
                    out.push_str(text);
                }
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

fn parse_usage_limits(init_result: &Value, label: &str) -> Vec<accounts::Group> {
    let Some(windows) = init_result
        .pointer("/_meta/t3code/usageLimits/windows")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut buckets = Vec::new();
    for win in windows {
        let Some(win_label) = win["label"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(used_percent) = win["usedPercent"].as_f64().filter(|v| v.is_finite()) else {
            continue;
        };
        let id = win["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let kind = win["kind"]
            .as_str()
            .map(str::trim)
            .filter(|s| matches!(*s, "session" | "weekly" | "monthly" | "other"))
            .map(str::to_owned);
        let reset_time = win["resetsAt"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let remaining_fraction = ((100.0 - used_percent) / 100.0).clamp(0.0, 1.0);
        buckets.push(accounts::Bucket {
            id,
            kind,
            window: win_label.to_owned(),
            remaining_fraction: Some(remaining_fraction),
            reset_time,
            disabled: false,
            history: VecDeque::new(),
        });
    }
    if buckets.is_empty() {
        return Vec::new();
    }
    let group_name = if label.trim().is_empty() {
        "Usage".to_owned()
    } else {
        label.trim().to_owned()
    };
    vec![accounts::Group {
        name: group_name,
        description: None,
        buckets,
    }]
}

async fn update_usage_groups(s: &App, id: &str, mut groups: Vec<accounts::Group>) {
    if groups.is_empty() {
        return;
    }
    let snapshot = {
        let mut saved = s.groups.lock().unwrap();
        let old = saved.entry(id.to_owned()).or_default();
        let time = now();
        for group in &mut groups {
            let prev = old.iter().find(|g| g.name == group.name);
            for bucket in &mut group.buckets {
                if bucket.disabled {
                    continue;
                }
                if let Some(value) = bucket.remaining_fraction {
                    let prior = prev.and_then(|g| {
                        if bucket.id.is_some() {
                            g.buckets.iter().find(|b| b.id == bucket.id)
                        } else {
                            g.buckets.iter().find(|b| b.window == bucket.window)
                        }
                    });
                    if let Some(prior) = prior {
                        bucket.history.clone_from(&prior.history);
                    }
                    bucket.history.push_back((time, value));
                    while bucket
                        .history
                        .front()
                        .is_some_and(|(t, _)| *t + accounts::AGY_HISTORY_WINDOW_MS < time)
                    {
                        bucket.history.pop_front();
                    }
                }
            }
        }
        if *old != groups {
            *old = groups;
            Some(saved.clone())
        } else {
            None
        }
    };
    if let Some(snapshot) = snapshot {
        let _ = tokio::task::spawn_blocking(move || accounts::save_agy_groups(&snapshot)).await;
        s.auto_start_wake.notify_one();
        s.touch();
    }
}

async fn record_init_usage(s: &App, endpoint: &Connection, init_result: &Value) -> bool {
    let groups = parse_usage_limits(init_result, &endpoint.label);
    if groups.is_empty() {
        return false;
    }
    s.set_codex(endpoint.id.clone(), "Monitoring");
    update_usage_groups(s, &endpoint.id, groups).await;
    true
}

pub async fn monitor(s: App) {
    loop {
        let cfg = s.config.lock().unwrap().clone();
        let mut set = tokio::task::JoinSet::new();
        for endpoint in cfg.connections.iter().filter(|c| c.provider == "acp") {
            let endpoint = endpoint.clone();
            let cfg = cfg.clone();
            set.spawn(async move {
                let id = endpoint.id.clone();
                let mut client = match AcpClient::spawn(&cfg, &endpoint) {
                    Ok(client) => client,
                    Err(_) => return (id, None),
                };
                let init = client.initialize().await;
                client.shutdown().await;
                match init {
                    Ok(result) => {
                        let groups = parse_usage_limits(&result, &endpoint.label);
                        (id, Some(groups))
                    }
                    Err(_) => (id, None),
                }
            });
        }
        while let Some(joined) = set.join_next().await {
            let Ok((id, outcome)) = joined else {
                continue;
            };
            let _guard = s.edit.lock().await;
            if !s
                .config
                .lock()
                .unwrap()
                .connections
                .iter()
                .any(|c| c.id == id && c.provider == "acp")
            {
                continue;
            }
            match outcome {
                Some(groups) if !groups.is_empty() => {
                    s.set_codex(id.clone(), "Monitoring");
                    update_usage_groups(&s, &id, groups).await;
                }
                Some(_) => {
                    s.set_codex(id, "Usage unavailable");
                }
                None => {
                    s.set_codex(id, "Unavailable");
                }
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(MONITOR_INTERVAL) => {},
            _ = s.acp_wake.notified() => {},
        }
    }
}

fn extract_models(session_result: &Value, owner: &str) -> Vec<Value> {
    let mut models: BTreeMap<String, String> = BTreeMap::new();
    let mut insert = |raw_id: Option<&str>, raw_name: Option<&str>| {
        let Some(id) = raw_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        if id.starts_with('-') || !routing::valid_model(id) {
            return;
        }
        let name = raw_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        models
            .entry(id.to_owned())
            .or_insert_with(|| name.to_owned());
    };

    if let Some(available) = session_result
        .pointer("/models/availableModels")
        .and_then(Value::as_array)
    {
        for entry in available {
            insert(entry["modelId"].as_str(), entry["name"].as_str());
        }
    }

    if let Some(options) = session_result["configOptions"].as_array() {
        for group in options {
            if group["id"].as_str() != Some("model") {
                continue;
            }
            if let Some(items) = group["options"].as_array() {
                for item in items {
                    insert(item["value"].as_str(), item["name"].as_str());
                }
            }
        }
    }

    models
        .into_iter()
        .map(|(id, display_name)| {
            json!({
                "id": id,
                "display_name": display_name,
                "owned_by": owner,
            })
        })
        .collect()
}

pub async fn list_models(s: &App, endpoint: &Connection) -> Result<Json<Value>, Failure> {
    let start = Instant::now();
    let cfg = s.config.lock().unwrap().clone();
    let log_status = |status: u16, error: Option<String>| {
        record_log(
            s,
            logs::LogMeta {
                provider: "acp",
                source_provider: "acp",
                endpoint_id: Some(&endpoint.id),
                subscription: false,
                kind: logs::Kind::Models,
                path: "/v1/models",
                status,
                ..Default::default()
            },
            endpoint.label.clone(),
            None,
            logs::LogDetail {
                protocol: Some("models"),
                subscription: Some(false),
                error: error.map(|e| logs::truncate_error(&e)),
                ..Default::default()
            },
            start,
        );
    };

    let mut client = match AcpClient::spawn(&cfg, endpoint) {
        Ok(client) => client,
        Err(msg) => {
            log_status(Code::BAD_GATEWAY.as_u16(), Some(msg.clone()));
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    let init_result = match client.initialize().await {
        Ok(result) => result,
        Err(msg) => {
            client.shutdown().await;
            log_status(Code::BAD_GATEWAY.as_u16(), Some(msg.clone()));
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };
    let _ = record_init_usage(s, endpoint, &init_result).await;

    let temp_dir = match tempfile::tempdir() {
        Ok(dir) => dir,
        Err(err) => {
            client.shutdown().await;
            let msg = format!("Could not create temporary directory for ACP session: {err}");
            log_status(Code::INTERNAL_SERVER_ERROR.as_u16(), Some(msg.clone()));
            return Err(fail(Code::INTERNAL_SERVER_ERROR, msg));
        }
    };

    let session = client.new_session(temp_dir.path()).await;
    client.shutdown().await;
    drop(temp_dir);

    let (_, session_result) = match session {
        Ok(pair) => pair,
        Err(msg) => {
            log_status(Code::BAD_GATEWAY.as_u16(), Some(msg.clone()));
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    let models = extract_models(&session_result, &endpoint.label);
    log_status(Code::OK.as_u16(), None);
    Ok(Json(json!({
        "models": models,
        "truncated": false
    })))
}

pub async fn probe(s: &App, endpoint: &Connection, model: &str) -> Result<Json<Value>, Failure> {
    let start = Instant::now();
    let cfg = s.config.lock().unwrap().clone();

    let mut client = match AcpClient::spawn(&cfg, endpoint) {
        Ok(client) => client,
        Err(msg) => {
            s.record_api_failure(&endpoint.id).await;
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    let init_result = match client.initialize().await {
        Ok(result) => result,
        Err(msg) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };
    let _ = record_init_usage(s, endpoint, &init_result).await;

    let temp_dir = match tempfile::tempdir() {
        Ok(dir) => dir,
        Err(err) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            return Err(fail(
                Code::INTERNAL_SERVER_ERROR,
                format!("Could not create temporary directory for ACP probe: {err}"),
            ));
        }
    };

    let (session_id, _) = match client.new_session(temp_dir.path()).await {
        Ok(pair) => pair,
        Err(msg) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    client.set_default_mode(&session_id).await;
    if let Err(msg) = client.select_model(&session_id, model).await {
        client.shutdown().await;
        s.record_api_failure(&endpoint.id).await;
        return Err(fail(Code::BAD_GATEWAY, msg));
    }

    let mut collected = String::new();
    let prompt_res = client
        .request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": PROBE_PROMPT }]
            }),
            PROBE_TIMEOUT,
            |chunk| {
                collected.push_str(chunk);
                async { true }
            },
        )
        .await;
    client.shutdown().await;
    drop(temp_dir);

    if let Err(msg) = prompt_res {
        s.record_api_failure(&endpoint.id).await;
        return Err(fail(Code::BAD_GATEWAY, msg));
    }

    if !collected
        .trim()
        .trim_end_matches(['.', '!'])
        .eq_ignore_ascii_case("pong")
    {
        s.record_api_failure(&endpoint.id).await;
        return Err(fail(Code::BAD_GATEWAY, "Expected a pong reply"));
    }

    let elapsed = start.elapsed();
    s.record_api_success(&endpoint.id, elapsed.as_secs_f64() * 1000.0)
        .await;
    Ok(Json(json!({ "ms": elapsed.as_millis() })))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dialect {
    AnthropicMessages,
    OpenAiResponses,
    OpenAiChat,
}

impl Dialect {
    fn from_path(path: &str) -> Self {
        if is_messages(path) {
            Self::AnthropicMessages
        } else if path == "/v1/responses" {
            Self::OpenAiResponses
        } else {
            Self::OpenAiChat
        }
    }
}

fn extract_text_content(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_owned();
    }
    let Some(parts) = value.as_array() else {
        return String::new();
    };
    let mut texts = Vec::new();
    for part in parts {
        match part["type"].as_str() {
            Some("text" | "input_text" | "output_text") => {
                if let Some(text) = part["text"].as_str() {
                    texts.push(text);
                }
            }
            _ => {}
        }
    }
    texts.join("\n")
}

fn role_label(role: &str) -> &'static str {
    match role {
        "system" | "developer" => "System",
        "assistant" => "Assistant",
        "tool" => "Tool",
        _ => "User",
    }
}

fn extract_prompt(dialect: Dialect, input: &Value) -> Result<String, Failure> {
    let mut turns: Vec<(&'static str, String)> = Vec::new();
    match dialect {
        Dialect::AnthropicMessages => {
            if let Some(system) = input.get("system").filter(|v| !v.is_null()) {
                let text = extract_text_content(system);
                if !text.trim().is_empty() {
                    turns.push(("System", text));
                }
            }
            if let Some(messages) = input["messages"].as_array() {
                for msg in messages {
                    let role = msg["role"].as_str().unwrap_or("user");
                    let text = extract_text_content(&msg["content"]);
                    if !text.trim().is_empty() {
                        turns.push((role_label(role), text));
                    }
                }
            }
        }
        Dialect::OpenAiResponses => {
            if let Some(instructions) = input.get("instructions").filter(|v| !v.is_null()) {
                let text = extract_text_content(instructions);
                if !text.trim().is_empty() {
                    turns.push(("System", text));
                }
            }
            if let Some(raw) = input.get("input") {
                if let Some(text) = raw.as_str() {
                    if !text.trim().is_empty() {
                        turns.push(("User", text.to_owned()));
                    }
                } else if let Some(items) = raw.as_array() {
                    for item in items {
                        if let Some(text) = item.as_str() {
                            if !text.trim().is_empty() {
                                turns.push(("User", text.to_owned()));
                            }
                            continue;
                        }
                        let role = item["role"].as_str().unwrap_or("user");
                        let text = extract_text_content(&item["content"]);
                        if !text.trim().is_empty() {
                            turns.push((role_label(role), text));
                        }
                    }
                }
            }
        }
        Dialect::OpenAiChat => {
            if let Some(messages) = input["messages"].as_array() {
                for msg in messages {
                    let role = msg["role"].as_str().unwrap_or("user");
                    let text = extract_text_content(&msg["content"]);
                    if !text.trim().is_empty() {
                        turns.push((role_label(role), text));
                    }
                }
            }
        }
    }

    if turns.is_empty() {
        return Err(fail(Code::BAD_REQUEST, "Prompt cannot be empty."));
    }
    if turns.len() == 1 && turns[0].0 == "User" {
        return Ok(turns.into_iter().next().unwrap().1);
    }
    Ok(turns
        .into_iter()
        .map(|(role, text)| format!("{role}: {text}"))
        .collect::<Vec<_>>()
        .join("\n\n"))
}

#[derive(Default, Clone, Copy)]
struct TokenUsage {
    input_tokens: u64,
    output_tokens: u64,
    cached_tokens: u64,
    cache_write_tokens: u64,
    reasoning_tokens: u64,
}

impl TokenUsage {
    fn from_result(result: &Value) -> Self {
        let source = result
            .pointer("/_meta/quota/model_usage")
            .or_else(|| result.get("usage"))
            .unwrap_or(&Value::Null);
        let mut usage = Self::default();
        if let Some(map) = source.as_object() {
            if map.values().any(Value::is_number) {
                usage.accumulate(source);
            } else {
                for entry in map.values() {
                    usage.accumulate(entry);
                }
            }
        }
        usage
    }

    fn accumulate(&mut self, value: &Value) {
        let cached = value["cache_read_input_tokens"]
            .as_u64()
            .or_else(|| {
                value
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .and_then(Value::as_u64)
            })
            .or_else(|| {
                value
                    .pointer("/input_tokens_details/cached_tokens")
                    .and_then(Value::as_u64)
            })
            .unwrap_or(0);
        let cache_write = value["cache_creation_input_tokens"]
            .as_u64()
            .filter(|&w| w > 0)
            .or_else(|| {
                value
                    .pointer("/prompt_tokens_details/cache_write_tokens")
                    .and_then(Value::as_u64)
            })
            .or_else(|| {
                value
                    .pointer("/input_tokens_details/cache_write_tokens")
                    .and_then(Value::as_u64)
            })
            .or_else(|| {
                value
                    .pointer("/prompt_tokens_details/cache_creation_input_tokens")
                    .and_then(Value::as_u64)
            })
            .or_else(|| {
                value
                    .pointer("/input_tokens_details/cache_creation_input_tokens")
                    .and_then(Value::as_u64)
            })
            .or_else(|| value["cache_write_tokens"].as_u64())
            .unwrap_or(0);
        let reasoning = value
            .pointer("/output_tokens_details/reasoning_tokens")
            .or_else(|| value.pointer("/completion_tokens_details/reasoning_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let input = value["input_tokens"]
            .as_u64()
            .or_else(|| value["prompt_tokens"].as_u64())
            .unwrap_or(0);
        let output = value["output_tokens"]
            .as_u64()
            .or_else(|| value["completion_tokens"].as_u64())
            .unwrap_or(0);
        self.input_tokens = self.input_tokens.saturating_add(input);
        self.output_tokens = self.output_tokens.saturating_add(output);
        self.cached_tokens = self.cached_tokens.saturating_add(cached);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(cache_write);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(reasoning);
    }

    fn for_anthropic(self) -> Value {
        json!({
            "input_tokens": self.input_tokens.saturating_sub(self.cached_tokens),
            "output_tokens": self.output_tokens,
            "cache_read_input_tokens": self.cached_tokens
        })
    }

    fn for_chat(self) -> Value {
        let total = self.input_tokens.saturating_add(self.output_tokens);
        json!({
            "prompt_tokens": self.input_tokens,
            "completion_tokens": self.output_tokens,
            "total_tokens": total,
            "prompt_tokens_details": { "cached_tokens": self.cached_tokens }
        })
    }

    fn for_responses(self) -> Value {
        let total = self.input_tokens.saturating_add(self.output_tokens);
        json!({
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "total_tokens": total,
            "input_tokens_details": { "cached_tokens": self.cached_tokens },
            "output_tokens_details": { "reasoning_tokens": self.reasoning_tokens }
        })
    }
}

fn non_stream_response(
    dialect: Dialect,
    id: &str,
    model: &str,
    text: &str,
    usage: TokenUsage,
) -> Value {
    match dialect {
        Dialect::AnthropicMessages => json!({
            "id": id,
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{ "type": "text", "text": text }],
            "stop_reason": "end_turn",
            "stop_sequence": null,
            "usage": usage.for_anthropic()
        }),
        Dialect::OpenAiResponses => json!({
            "id": id,
            "object": "response",
            "created_at": now() / 1000,
            "model": model,
            "output": [{
                "type": "message",
                "id": format!("{id}_0"),
                "role": "assistant",
                "status": "completed",
                "content": [{
                    "type": "output_text",
                    "text": text,
                    "annotations": []
                }]
            }],
            "status": "completed",
            "incomplete_details": null,
            "error": null,
            "usage": usage.for_responses()
        }),
        Dialect::OpenAiChat => json!({
            "id": id,
            "object": "chat.completion",
            "created": now() / 1000,
            "model": model,
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": text
                },
                "finish_reason": "stop"
            }],
            "usage": usage.for_chat()
        }),
    }
}

fn format_sse_event(kind: &str, value: Value) -> Bytes {
    Bytes::from(format!("event: {kind}\ndata: {value}\n\n"))
}

fn format_chat_chunk(id: &str, model: &str, delta: Value, finish: Value) -> Bytes {
    let chunk = json!({
        "id": id,
        "object": "chat.completion.chunk",
        "created": now() / 1000,
        "model": model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish
        }]
    });
    Bytes::from(format!("data: {chunk}\n\n"))
}

struct ResponsesEmitter {
    sequence: u32,
}

impl ResponsesEmitter {
    fn new() -> Self {
        Self { sequence: 0 }
    }

    fn event(&mut self, kind: &str, mut value: Value) -> Bytes {
        value["type"] = json!(kind);
        value["sequence_number"] = json!(self.sequence);
        self.sequence += 1;
        format_sse_event(kind, value)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn relay(
    s: &App,
    cfg: &Config,
    endpoint: &Connection,
    path: &str,
    input: &Value,
    upstream_model: &str,
    client_key_id: Option<&str>,
    route_meta: Option<&RouteLogContext>,
) -> Result<Response, Failure> {
    let start = Instant::now();
    let dialect = Dialect::from_path(path);
    let stream = input["stream"].as_bool().unwrap_or(false);
    let requested_model = input["model"].as_str().unwrap_or(upstream_model).to_owned();
    let log_model = (!upstream_model.is_empty()).then(|| upstream_model.to_owned());
    let log_path = path_for_log(path).to_owned();
    let prompt = extract_prompt(dialect, input)?;

    let log_meta = |status: u16| logs::LogMeta {
        provider: "acp",
        source_provider: "acp",
        endpoint_id: Some(&endpoint.id),
        subscription: false,
        kind: logs::Kind::Request,
        path: &log_path,
        status,
        account_id: route_meta.and_then(|r| r.account_id.as_deref()),
        strategy: route_meta.and_then(|r| r.strategy.as_deref()),
        reason: route_meta.and_then(|r| r.reason.as_deref()),
        fallback_from: route_meta.and_then(|r| r.fallback_from.as_deref()),
        shadow_selected_id: route_meta.and_then(|r| r.shadow_selected_id.as_deref()),
        shadow_reason: route_meta.and_then(|r| r.shadow_reason.as_deref()),
    };
    let make_detail =
        |streaming: Option<bool>, ttfb_ms: Option<f64>, error: Option<String>| logs::LogDetail {
            requested_model: (!requested_model.is_empty()).then(|| requested_model.clone()),
            protocol: Some("acp"),
            stream: Some(stream),
            streaming,
            subscription: Some(false),
            bridged: None,
            attempt: route_meta.and_then(|r| r.attempt),
            ttfb_ms,
            error: error.map(|e| logs::truncate_error(&e)),
            request_id: None,
            api_key_id: None,
            client_key_id: client_key_id.map(str::to_owned),
            affinity_hit: route_meta.map(|r| r.affinity_hit),
            session_key: route_meta.and_then(|r| r.session_key.clone()),
        };
    let default_finish = match dialect {
        Dialect::AnthropicMessages => "end_turn",
        Dialect::OpenAiResponses => "completed",
        Dialect::OpenAiChat => "stop",
    };

    let mut client = match AcpClient::spawn(cfg, endpoint) {
        Ok(client) => client,
        Err(msg) => {
            s.record_api_failure(&endpoint.id).await;
            record_log(
                s,
                log_meta(Code::BAD_GATEWAY.as_u16()),
                endpoint.label.clone(),
                log_model,
                make_detail(None, None, Some(msg.clone())),
                start,
            );
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    let init_result = match client.initialize().await {
        Ok(result) => result,
        Err(msg) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            record_log(
                s,
                log_meta(Code::BAD_GATEWAY.as_u16()),
                endpoint.label.clone(),
                log_model,
                make_detail(None, None, Some(msg.clone())),
                start,
            );
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };
    let _ = record_init_usage(s, endpoint, &init_result).await;

    let temp_dir = match tempfile::tempdir() {
        Ok(dir) => dir,
        Err(err) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            let msg = format!("Could not create temporary directory for ACP session: {err}");
            record_log(
                s,
                log_meta(Code::INTERNAL_SERVER_ERROR.as_u16()),
                endpoint.label.clone(),
                log_model,
                make_detail(None, None, Some(msg.clone())),
                start,
            );
            return Err(fail(Code::INTERNAL_SERVER_ERROR, msg));
        }
    };

    let (session_id, _) = match client.new_session(temp_dir.path()).await {
        Ok(pair) => pair,
        Err(msg) => {
            client.shutdown().await;
            s.record_api_failure(&endpoint.id).await;
            record_log(
                s,
                log_meta(Code::BAD_GATEWAY.as_u16()),
                endpoint.label.clone(),
                log_model,
                make_detail(None, None, Some(msg.clone())),
                start,
            );
            return Err(fail(Code::BAD_GATEWAY, msg));
        }
    };

    client.set_default_mode(&session_id).await;
    if let Err(msg) = client.select_model(&session_id, upstream_model).await {
        client.shutdown().await;
        s.record_api_failure(&endpoint.id).await;
        record_log(
            s,
            log_meta(Code::BAD_GATEWAY.as_u16()),
            endpoint.label.clone(),
            log_model,
            make_detail(None, None, Some(msg.clone())),
            start,
        );
        return Err(fail(Code::BAD_GATEWAY, msg));
    }

    let ttfb_ms = start.elapsed().as_micros() as f64 / 1000.0;
    let response_id = next_id(match dialect {
        Dialect::AnthropicMessages => "msg_acp",
        Dialect::OpenAiResponses => "resp_acp",
        Dialect::OpenAiChat => "chatcmpl_acp",
    });

    if !stream {
        let mut text = String::new();
        let mut first_token_ms: Option<f64> = None;
        let mut chunks: u32 = 0;
        let mut response_bytes: u64 = 0;
        let prompt_res = client
            .request(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": [{ "type": "text", "text": prompt }]
                }),
                PROMPT_TIMEOUT,
                |chunk| {
                    if !chunk.is_empty() {
                        if first_token_ms.is_none() {
                            first_token_ms = Some(start.elapsed().as_micros() as f64 / 1000.0);
                        }
                        chunks = chunks.saturating_add(1);
                        response_bytes = response_bytes.saturating_add(chunk.len() as u64);
                    }
                    text.push_str(chunk);
                    async { true }
                },
            )
            .await;
        client.shutdown().await;
        drop(temp_dir);

        let result = match prompt_res {
            Ok(result) => result,
            Err(msg) => {
                s.record_api_failure(&endpoint.id).await;
                record_log(
                    s,
                    log_meta(Code::BAD_GATEWAY.as_u16()),
                    endpoint.label.clone(),
                    log_model,
                    make_detail(None, Some(ttfb_ms), Some(msg.clone())),
                    start,
                );
                return Err(fail(Code::BAD_GATEWAY, msg));
            }
        };

        let usage = TokenUsage::from_result(&result);
        let uncached = usage.input_tokens.saturating_sub(usage.cached_tokens);
        let price_model = if upstream_model.is_empty() {
            &requested_model
        } else {
            upstream_model
        };
        let cost_usd = billing::estimate_cost(
            Some(&endpoint.billing.prices),
            price_model,
            "acp",
            uncached,
            usage.output_tokens,
            usage.cached_tokens,
            usage.cache_write_tokens,
        );
        if let Some(kid) = client_key_id {
            api_keys::record_acp_usage(
                s,
                kid,
                &endpoint.id,
                price_model,
                uncached,
                usage.output_tokens,
                usage.cached_tokens,
                usage.cache_write_tokens,
            )
            .await;
        }
        let elapsed_ms = start.elapsed().as_micros() as f64 / 1000.0;
        s.record_api_success(&endpoint.id, elapsed_ms).await;
        let finish_reason = result["stopReason"]
            .as_str()
            .filter(|r| !r.is_empty())
            .unwrap_or(default_finish)
            .to_owned();
        if let Some(log_id) = record_log(
            s,
            log_meta(Code::OK.as_u16()),
            endpoint.label.clone(),
            log_model,
            make_detail(None, Some(ttfb_ms), None),
            start,
        ) {
            update_log(
                s,
                log_id,
                logs::LogFinalize {
                    status: None,
                    ms: elapsed_ms,
                    model: None,
                    ttft_ms: first_token_ms,
                    input_tokens: Some(uncached),
                    output_tokens: Some(usage.output_tokens),
                    cached_tokens: (usage.cached_tokens > 0).then_some(usage.cached_tokens),
                    cache_write_tokens: (usage.cache_write_tokens > 0)
                        .then_some(usage.cache_write_tokens),
                    reasoning_tokens: (usage.reasoning_tokens > 0)
                        .then_some(usage.reasoning_tokens),
                    cost_usd,
                    finish_reason: Some(finish_reason),
                    error: None,
                    chunks: (chunks > 0).then_some(chunks),
                    response_bytes: Some(response_bytes),
                },
            );
        }
        return Ok(Json(non_stream_response(
            dialect,
            &response_id,
            &requested_model,
            &text,
            usage,
        ))
        .into_response());
    }

    let stream_log_id = record_log(
        s,
        log_meta(Code::OK.as_u16()),
        endpoint.label.clone(),
        log_model,
        make_detail(Some(true), Some(ttfb_ms), None),
        start,
    );
    let endpoint_prices = endpoint.billing.prices.clone();

    struct AcpStreamLogGuard {
        s: App,
        log_id: Option<u64>,
        start: Instant,
        finalized: bool,
    }
    impl AcpStreamLogGuard {
        fn finish(&mut self, update: logs::LogFinalize) {
            if self.finalized {
                return;
            }
            self.finalized = true;
            if let Some(id) = self.log_id {
                update_log(&self.s, id, update);
            }
        }
    }
    impl Drop for AcpStreamLogGuard {
        fn drop(&mut self) {
            if !self.finalized {
                if let Some(id) = self.log_id {
                    update_log(
                        &self.s,
                        id,
                        logs::LogFinalize {
                            ms: self.start.elapsed().as_micros() as f64 / 1000.0,
                            finish_reason: Some("cancelled".into()),
                            ..Default::default()
                        },
                    );
                }
            }
        }
    }

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::convert::Infallible>>(64);
    let s = s.clone();
    let endpoint_id = endpoint.id.clone();
    let client_key_id = client_key_id.map(str::to_owned);
    let acp_model = if upstream_model.is_empty() {
        requested_model.clone()
    } else {
        upstream_model.to_owned()
    };

    tokio::spawn(async move {
        let mut log_guard = AcpStreamLogGuard {
            s: s.clone(),
            log_id: stream_log_id,
            start,
            finalized: false,
        };
        let _temp_dir = temp_dir;
        let mut resp_emitter = ResponsesEmitter::new();
        let item_id = format!("{response_id}_0");

        match dialect {
            Dialect::AnthropicMessages => {
                let _ = tx
                    .send(Ok(format_sse_event(
                        "message_start",
                        json!({
                            "type": "message_start",
                            "message": {
                                "id": response_id,
                                "type": "message",
                                "role": "assistant",
                                "model": requested_model,
                                "content": [],
                                "stop_reason": null,
                                "stop_sequence": null,
                                "usage": TokenUsage::default().for_anthropic()
                            }
                        }),
                    )))
                    .await;
                let _ = tx
                    .send(Ok(format_sse_event(
                        "content_block_start",
                        json!({
                            "type": "content_block_start",
                            "index": 0,
                            "content_block": { "type": "text", "text": "" }
                        }),
                    )))
                    .await;
            }
            Dialect::OpenAiResponses => {
                let _ = tx
                    .send(Ok(resp_emitter.event(
                        "response.created",
                        json!({
                            "response": {
                                "id": response_id,
                                "object": "response",
                                "created_at": now() / 1000,
                                "model": requested_model,
                                "output": [],
                                "status": "in_progress",
                                "incomplete_details": null,
                                "error": null,
                                "usage": null
                            }
                        }),
                    )))
                    .await;
                let _ = tx
                    .send(Ok(resp_emitter.event(
                        "response.output_item.added",
                        json!({
                            "output_index": 0,
                            "item": {
                                "type": "message",
                                "id": item_id,
                                "role": "assistant",
                                "status": "in_progress",
                                "content": []
                            }
                        }),
                    )))
                    .await;
                let _ = tx
                    .send(Ok(resp_emitter.event(
                        "response.content_part.added",
                        json!({
                            "output_index": 0,
                            "content_index": 0,
                            "item_id": item_id,
                            "part": { "type": "output_text", "text": "", "annotations": [] }
                        }),
                    )))
                    .await;
            }
            Dialect::OpenAiChat => {
                let _ = tx
                    .send(Ok(format_chat_chunk(
                        &response_id,
                        &requested_model,
                        json!({ "role": "assistant" }),
                        Value::Null,
                    )))
                    .await;
            }
        }

        let mut full_text = String::new();
        let mut first_token_ms: Option<f64> = None;
        let mut chunks: u32 = 0;
        let mut response_bytes: u64 = 0;
        let tx_chunk = tx.clone();
        let prompt_res = client
            .request(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": [{ "type": "text", "text": prompt }]
                }),
                PROMPT_TIMEOUT,
                |chunk| {
                    if !chunk.is_empty() {
                        if first_token_ms.is_none() {
                            first_token_ms = Some(start.elapsed().as_micros() as f64 / 1000.0);
                        }
                        chunks = chunks.saturating_add(1);
                        response_bytes = response_bytes.saturating_add(chunk.len() as u64);
                    }
                    full_text.push_str(chunk);
                    let bytes = match dialect {
                        Dialect::AnthropicMessages => format_sse_event(
                            "content_block_delta",
                            json!({
                                "type": "content_block_delta",
                                "index": 0,
                                "delta": { "type": "text_delta", "text": chunk }
                            }),
                        ),
                        Dialect::OpenAiResponses => resp_emitter.event(
                            "response.output_text.delta",
                            json!({
                                "output_index": 0,
                                "content_index": 0,
                                "item_id": item_id,
                                "delta": chunk,
                                "logprobs": []
                            }),
                        ),
                        Dialect::OpenAiChat => format_chat_chunk(
                            &response_id,
                            &requested_model,
                            json!({ "content": chunk }),
                            Value::Null,
                        ),
                    };
                    let tx_send = tx_chunk.clone();
                    async move { tx_send.send(Ok(bytes)).await.is_ok() }
                },
            )
            .await;

        client.shutdown().await;

        match prompt_res {
            Ok(result) => {
                let usage = TokenUsage::from_result(&result);
                match dialect {
                    Dialect::AnthropicMessages => {
                        let _ = tx
                            .send(Ok(format_sse_event(
                                "content_block_stop",
                                json!({ "type": "content_block_stop", "index": 0 }),
                            )))
                            .await;
                        let _ = tx
                            .send(Ok(format_sse_event(
                                "message_delta",
                                json!({
                                    "type": "message_delta",
                                    "delta": { "stop_reason": "end_turn", "stop_sequence": null },
                                    "usage": usage.for_anthropic()
                                }),
                            )))
                            .await;
                        let _ = tx
                            .send(Ok(format_sse_event(
                                "message_stop",
                                json!({ "type": "message_stop" }),
                            )))
                            .await;
                    }
                    Dialect::OpenAiResponses => {
                        let _ = tx
                            .send(Ok(resp_emitter.event(
                                "response.output_text.done",
                                json!({
                                    "output_index": 0,
                                    "content_index": 0,
                                    "item_id": item_id,
                                    "text": full_text,
                                    "logprobs": []
                                }),
                            )))
                            .await;
                        let _ = tx
                            .send(Ok(resp_emitter.event(
                                "response.content_part.done",
                                json!({
                                    "output_index": 0,
                                    "content_index": 0,
                                    "item_id": item_id,
                                    "part": { "type": "output_text", "text": full_text, "annotations": [] }
                                }),
                            )))
                            .await;
                        let _ = tx
                            .send(Ok(resp_emitter.event(
                                "response.output_item.done",
                                json!({
                                    "output_index": 0,
                                    "item": {
                                        "type": "message",
                                        "id": item_id,
                                        "role": "assistant",
                                        "status": "completed",
                                        "content": [{
                                            "type": "output_text",
                                            "text": full_text,
                                            "annotations": []
                                        }]
                                    }
                                }),
                            )))
                            .await;
                        let _ = tx
                            .send(Ok(resp_emitter.event(
                                "response.completed",
                                json!({
                                    "response": non_stream_response(
                                        Dialect::OpenAiResponses,
                                        &response_id,
                                        &requested_model,
                                        &full_text,
                                        usage,
                                    )
                                }),
                            )))
                            .await;
                    }
                    Dialect::OpenAiChat => {
                        let _ = tx
                            .send(Ok(format_chat_chunk(
                                &response_id,
                                &requested_model,
                                json!({}),
                                json!("stop"),
                            )))
                            .await;
                        let _ = tx.send(Ok(Bytes::from_static(b"data: [DONE]\n\n"))).await;
                    }
                }
                let elapsed_ms = start.elapsed().as_micros() as f64 / 1000.0;
                s.record_api_success(&endpoint_id, elapsed_ms).await;
                let uncached = usage.input_tokens.saturating_sub(usage.cached_tokens);
                let cost_usd = billing::estimate_cost(
                    Some(&endpoint_prices),
                    &acp_model,
                    "acp",
                    uncached,
                    usage.output_tokens,
                    usage.cached_tokens,
                    usage.cache_write_tokens,
                );
                if let Some(kid) = client_key_id.as_deref() {
                    api_keys::record_acp_usage(
                        &s,
                        kid,
                        &endpoint_id,
                        &acp_model,
                        uncached,
                        usage.output_tokens,
                        usage.cached_tokens,
                        usage.cache_write_tokens,
                    )
                    .await;
                }
                let finish_reason = result["stopReason"]
                    .as_str()
                    .filter(|r| !r.is_empty())
                    .unwrap_or(default_finish)
                    .to_owned();
                log_guard.finish(logs::LogFinalize {
                    status: None,
                    ms: elapsed_ms,
                    model: None,
                    ttft_ms: first_token_ms,
                    input_tokens: Some(uncached),
                    output_tokens: Some(usage.output_tokens),
                    cached_tokens: (usage.cached_tokens > 0).then_some(usage.cached_tokens),
                    cache_write_tokens: (usage.cache_write_tokens > 0)
                        .then_some(usage.cache_write_tokens),
                    reasoning_tokens: (usage.reasoning_tokens > 0)
                        .then_some(usage.reasoning_tokens),
                    cost_usd,
                    finish_reason: Some(finish_reason),
                    error: None,
                    chunks: Some(chunks),
                    response_bytes: Some(response_bytes),
                });
            }
            Err(msg) => {
                match dialect {
                    Dialect::AnthropicMessages => {
                        let _ = tx
                            .send(Ok(format_sse_event(
                                "error",
                                json!({
                                    "type": "error",
                                    "error": { "type": "api_error", "message": msg }
                                }),
                            )))
                            .await;
                    }
                    Dialect::OpenAiResponses => {
                        let _ =
                            tx.send(Ok(resp_emitter
                                .event("error", json!({ "code": "api_error", "message": msg }))))
                                .await;
                    }
                    Dialect::OpenAiChat => {
                        let err_payload = json!({
                            "error": { "type": "api_error", "message": msg }
                        });
                        let _ = tx
                            .send(Ok(Bytes::from(format!(
                                "data: {err_payload}\n\ndata: [DONE]\n\n"
                            ))))
                            .await;
                    }
                }
                s.record_api_failure(&endpoint_id).await;
                log_guard.finish(logs::LogFinalize {
                    status: Some(Code::BAD_GATEWAY.as_u16()),
                    ms: start.elapsed().as_micros() as f64 / 1000.0,
                    ttft_ms: first_token_ms,
                    finish_reason: Some("error".into()),
                    error: Some(logs::truncate_error(&msg)),
                    chunks: Some(chunks),
                    response_bytes: Some(response_bytes),
                    ..Default::default()
                });
            }
        }
    });

    let body_stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });

    Ok(Response::builder()
        .status(Code::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from_stream(body_stream))
        .unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_command_args_and_env() {
        assert_eq!(
            validate_command("  /usr/local/bin/mirasim-acp  ").unwrap(),
            "/usr/local/bin/mirasim-acp"
        );
        assert!(validate_command("   ").is_err());
        assert!(validate_command("cmd\narg").is_err());
        assert!(validate_command("cmd\0arg").is_err());
        assert!(validate_command(&"a".repeat(MAX_COMMAND_LEN + 1)).is_err());

        assert_eq!(
            validate_args(&["--stdio".into(), "foo".into()]).unwrap(),
            vec!["--stdio".to_owned(), "foo".to_owned()]
        );
        assert!(validate_args(&["bad\0arg".into()]).is_err());
        assert!(validate_args(&["a".repeat(MAX_ARG_LEN + 1)]).is_err());
        assert!(validate_args(&vec!["x".into(); MAX_ARGS + 1]).is_err());

        let mut env_map = BTreeMap::new();
        env_map.insert("MY_VAR_1".into(), "ok".into());
        assert_eq!(validate_env(&env_map).unwrap(), env_map);

        let mut bad_key = BTreeMap::new();
        bad_key.insert("1BAD".into(), "val".into());
        assert!(validate_env(&bad_key).is_err());

        let mut bad_key_char = BTreeMap::new();
        bad_key_char.insert("BAD-KEY".into(), "val".into());
        assert!(validate_env(&bad_key_char).is_err());

        let mut bad_val = BTreeMap::new();
        bad_val.insert("OK_KEY".into(), "has\0nul".into());
        assert!(validate_env(&bad_val).is_err());

        let mut too_many = BTreeMap::new();
        for i in 0..=MAX_ENV_ENTRIES {
            too_many.insert(format!("K{i}"), "v".into());
        }
        assert!(validate_env(&too_many).is_err());
    }

    #[test]
    fn parses_usage_limits_and_clamps_values() {
        let init = json!({
            "_meta": {
                "t3code": {
                    "usageLimits": {
                        "windows": [
                            {
                                "id": "mirasim-personal-credit",
                                "kind": "other",
                                "label": "Personal credit · 535.21 left · no expiry reported",
                                "usedPercent": 25.0
                            },
                            {
                                "id": "weekly-cap",
                                "kind": "weekly",
                                "label": "Weekly",
                                "usedPercent": 140.0,
                                "resetsAt": "2026-01-01T00:00:00Z"
                            },
                            {
                                "id": "bad-nan",
                                "kind": "session",
                                "label": "Invalid",
                                "usedPercent": null
                            },
                            {
                                "id": "empty-label",
                                "kind": "session",
                                "label": "   ",
                                "usedPercent": 10.0
                            }
                        ]
                    }
                }
            }
        });
        let groups = parse_usage_limits(&init, "Mirasim");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].name, "Mirasim");
        assert_eq!(groups[0].buckets.len(), 2);

        let first = &groups[0].buckets[0];
        assert_eq!(first.id.as_deref(), Some("mirasim-personal-credit"));
        assert_eq!(first.kind.as_deref(), Some("other"));
        assert!((first.remaining_fraction.unwrap() - 0.75).abs() < 1e-9);
        assert_eq!(first.reset_time, None);

        let second = &groups[0].buckets[1];
        assert_eq!(second.id.as_deref(), Some("weekly-cap"));
        assert_eq!(second.kind.as_deref(), Some("weekly"));
        assert_eq!(second.remaining_fraction, Some(0.0));
        assert_eq!(second.reset_time.as_deref(), Some("2026-01-01T00:00:00Z"));

        assert!(parse_usage_limits(&json!({"_meta":{"t3code":{"usageLimits":{"windows":[],"unavailable":{"reason":"probeFailed"}}}}}), "Mirasim").is_empty());
        assert_eq!(
            parse_usage_limits(
                &json!({"_meta":{"t3code":{"usageLimits":{"windows":[{"label":"Credit","usedPercent":-10.0}]}}}}),
                ""
            )[0]
                .name,
            "Usage"
        );
    }

    #[test]
    fn extracts_and_deduplicates_models() {
        let session = json!({
            "models": {
                "availableModels": [
                    { "modelId": "claude-sonnet-4", "name": "Claude Sonnet 4" },
                    { "modelId": "-invalid", "name": "Bad flag" },
                    { "modelId": "has spaces", "name": "Bad id" }
                ]
            },
            "configOptions": [
                {
                    "id": "mode",
                    "options": [{ "value": "default", "name": "Default" }]
                },
                {
                    "id": "model",
                    "options": [
                        { "value": "claude-sonnet-4", "name": "Duplicate Name" },
                        { "value": "gpt-5", "name": "GPT 5" },
                        { "value": "gemini-2.5-pro" }
                    ]
                }
            ]
        });
        let models = extract_models(&session, "Mirasim");
        assert_eq!(models.len(), 3);
        assert_eq!(
            models[0],
            json!({"id":"claude-sonnet-4","display_name":"Claude Sonnet 4","owned_by":"Mirasim"})
        );
        assert_eq!(
            models[1],
            json!({"id":"gemini-2.5-pro","display_name":"gemini-2.5-pro","owned_by":"Mirasim"})
        );
        assert_eq!(
            models[2],
            json!({"id":"gpt-5","display_name":"GPT 5","owned_by":"Mirasim"})
        );
    }

    #[test]
    fn extracts_prompts_for_all_dialects() {
        let single_chat = json!({
            "messages": [{ "role": "user", "content": "Hello" }]
        });
        assert_eq!(
            extract_prompt(Dialect::OpenAiChat, &single_chat).unwrap(),
            "Hello"
        );

        let multi_chat = json!({
            "messages": [
                { "role": "system", "content": "Be brief." },
                { "role": "user", "content": [{ "type": "text", "text": "Hi" }] },
                { "role": "assistant", "content": "Hello!" },
                { "role": "user", "content": "How are you?" }
            ]
        });
        assert_eq!(
            extract_prompt(Dialect::OpenAiChat, &multi_chat).unwrap(),
            "System: Be brief.\n\nUser: Hi\n\nAssistant: Hello!\n\nUser: How are you?"
        );

        let responses_simple = json!({ "input": "Quick question" });
        assert_eq!(
            extract_prompt(Dialect::OpenAiResponses, &responses_simple).unwrap(),
            "Quick question"
        );

        let responses_multi = json!({
            "instructions": "Answer concisely.",
            "input": [
                { "role": "user", "content": [{ "type": "input_text", "text": "Ping" }] },
                { "role": "assistant", "content": [{ "type": "output_text", "text": "Pong" }] }
            ]
        });
        assert_eq!(
            extract_prompt(Dialect::OpenAiResponses, &responses_multi).unwrap(),
            "System: Answer concisely.\n\nUser: Ping\n\nAssistant: Pong"
        );

        let anthropic = json!({
            "system": [{ "type": "text", "text": "System prompt" }],
            "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "Hello Claude" }] }
            ]
        });
        assert_eq!(
            extract_prompt(Dialect::AnthropicMessages, &anthropic).unwrap(),
            "System: System prompt\n\nUser: Hello Claude"
        );

        let empty = json!({ "messages": [{ "role": "user", "content": "   " }] });
        assert!(extract_prompt(Dialect::OpenAiChat, &empty).is_err());
    }
}
