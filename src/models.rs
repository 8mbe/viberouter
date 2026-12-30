use super::*;
use axum::extract::Path;
use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Deserialize)]
struct ModelPage {
    data: Vec<Model>,
    #[serde(default)]
    has_more: bool,
    last_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Model {
    id: String,
    display_name: Option<String>,
    owned_by: Option<String>,
}

pub async fn list(
    State(s): State<App>,
    h: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let (endpoint, key, client) = connection(&s, &id)?;
    if endpoint.provider == "acp" {
        return acp_client::list_models(&s, &endpoint).await;
    }
    fetch(&s, endpoint, key, client).await
}

fn connection(s: &App, id: &str) -> Result<(Connection, Option<String>, reqwest::Client), Failure> {
    let config = s.config.lock().unwrap();
    let c = config
        .connections
        .iter()
        .find(|c| c.id == id && !CLIS.contains(&c.provider.as_str()))
        .ok_or_else(|| fail(Code::NOT_FOUND, "API endpoint not found"))?;
    Ok((
        c.clone(),
        first_api_key(&config, c).map(str::to_owned),
        proxy::client(s, &config, id)?,
    ))
}

async fn fetch(
    s: &App,
    endpoint: Connection,
    key: Option<String>,
    client: reqwest::Client,
) -> Result<Json<Value>, Failure> {
    let start = std::time::Instant::now();
    let log_provider = if endpoint.provider == "openai" {
        "openai"
    } else {
        "anthropic"
    };
    let endpoint_id = endpoint.id.clone();
    let log_label = endpoint.label.clone();
    let result = fetch_inner(endpoint, key, client).await;
    let status = result
        .as_ref()
        .map(|_| Code::OK)
        .unwrap_or_else(|(code, _)| *code);
    let error = result
        .as_ref()
        .err()
        .map(|(_, msg)| logs::truncate_error(msg));
    record_log(
        s,
        logs::LogMeta {
            provider: log_provider,
            source_provider: log_provider,
            endpoint_id: Some(endpoint_id.as_str()),
            subscription: false,
            kind: logs::Kind::Models,
            path: "/v1/models",
            status: status.as_u16(),
            ..Default::default()
        },
        log_label,
        None,
        logs::LogDetail {
            protocol: Some("models"),
            subscription: Some(false),
            error,
            ..Default::default()
        },
        start,
    );
    result
}

async fn fetch_inner(
    endpoint: Connection,
    key: Option<String>,
    client: reqwest::Client,
) -> Result<Json<Value>, Failure> {
    let url = api_url(&endpoint, "models")?;
    let anthropic = endpoint.provider == "anthropic";
    const MAX_PAGES: usize = 10;
    let fetch = async {
        let mut models = BTreeMap::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut req = client.get(&url).timeout(Duration::from_secs(8));
            if let Some(key) = &key {
                req = if anthropic {
                    req.header("x-api-key", key)
                } else {
                    req.bearer_auth(key)
                };
            }
            if anthropic {
                req = req.header("anthropic-version", "2023-06-01");
            }
            if let Some(cursor) = &cursor {
                req = req.query(&[(if anthropic { "after_id" } else { "after" }, cursor)]);
            }
            let mut response = req
                .send()
                .await
                .map_err(|err| classify_reqwest_error(&err, "listing models"))?;
            match response.status() {
                Code::OK => {}
                Code::NOT_FOUND | Code::METHOD_NOT_ALLOWED => {
                    return Err(fail(
                        Code::BAD_GATEWAY,
                        "This endpoint does not expose a model list.",
                    ));
                }
                Code::UNAUTHORIZED | Code::FORBIDDEN => {
                    return Err(fail(
                        Code::BAD_GATEWAY,
                        "The provider rejected the request. Check the endpoint's API key.",
                    ));
                }
                Code::TOO_MANY_REQUESTS => {
                    return Err(fail(
                        Code::TOO_MANY_REQUESTS,
                        "The provider rate-limited the model list. Try again shortly.",
                    ));
                }
                status if status.is_server_error() => {
                    return Err(fail(
                        Code::BAD_GATEWAY,
                        format!(
                            "The upstream provider returned a server error (HTTP {}). Try again shortly.",
                            status.as_u16()
                        ),
                    ));
                }
                status => {
                    return Err(fail(
                        Code::BAD_GATEWAY,
                        format!(
                            "The upstream provider returned HTTP {} when listing models.",
                            status.as_u16()
                        ),
                    ));
                }
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|err| {
                if err.is_timeout() {
                    fail(
                        Code::GATEWAY_TIMEOUT,
                        "Timed out while reading the upstream model list. Try again shortly.",
                    )
                } else {
                    fail(
                        Code::BAD_GATEWAY,
                        "Connection interrupted while reading the upstream model list. Try again shortly.",
                    )
                }
            })? {
                if body.len() + chunk.len() > 2 * 1024 * 1024 {
                    return Err(fail(
                        Code::BAD_GATEWAY,
                        "The upstream model list is too large.",
                    ));
                }
                body.extend_from_slice(&chunk);
            }
            let page: ModelPage = serde_json::from_slice(&body).map_err(|_| {
                fail(
                    Code::BAD_GATEWAY,
                    "The upstream endpoint returned an invalid JSON model list. Verify the endpoint URL and API compatibility.",
                )
            })?;
            for model in page.data.into_iter().filter(|model| !model.id.is_empty()) {
                models.insert(model.id.clone(), model);
            }
            if !page.has_more {
                return Ok(Json(
                    json!({"models": models.into_values().collect::<Vec<_>>(), "truncated": false}),
                ));
            }
            let next = page
                .last_id
                .filter(|id| !id.is_empty() && Some(id) != cursor.as_ref())
                .ok_or_else(|| {
                    fail(
                        Code::BAD_GATEWAY,
                        "The upstream endpoint returned invalid pagination metadata for its model list.",
                    )
                })?;
            cursor = Some(next);
        }
        Ok(Json(
            json!({"models": models.into_values().collect::<Vec<_>>(), "truncated": true}),
        ))
    };
    tokio::time::timeout(Duration::from_secs(20), fetch)
        .await
        .map_err(|_| {
            fail(
                Code::GATEWAY_TIMEOUT,
                "Listing models timed out after 20 seconds. Try again shortly.",
            )
        })?
}

// Keep discovery off the launch and streaming paths. Recheck the endpoint
// under the edit lock so a late response cannot overwrite a newer key or URL.
pub async fn refresh_catalogs(s: App) {
    loop {
        let snapshot = s.config.lock().unwrap().clone();
        let mut set = tokio::task::JoinSet::new();
        for c in &snapshot.connections {
            let client = match c.provider.as_str() {
                "openai" => "codex",
                "anthropic" => "claude",
                "acp" => "acp",
                _ => continue,
            };
            if !catalog_enabled(&snapshot, client)
                || (c.provider != "acp" && !has_endpoint_key(&snapshot, c))
            {
                continue;
            }
            let s = s.clone();
            let id = c.id.clone();
            let url = c.url.clone();
            let acp_args = c.acp_args.clone();
            let acp_env = c.acp_env.clone();
            let key = first_api_key(&snapshot, c).map(str::to_owned);
            set.spawn(async move {
                let mut headers = HeaderMap::new();
                headers.insert("x-viberouter", "dashboard".parse().unwrap());
                let response = list(State(s), headers, Path(id.clone())).await;
                (client, id, url, acp_args, acp_env, key, response)
            });
        }
        drop(snapshot);
        while let Some(joined) = set.join_next().await {
            let Ok((client, id, url, acp_args, acp_env, saved_key, response)) = joined else {
                continue;
            };
            // Preserve last-known-good catalog on transient fetch failures.
            let Ok(Json(result)) = response else {
                continue;
            };
            let ids = catalog_ids(&result);
            let _guard = s.edit.lock().await;
            let current = s.config.lock().unwrap().clone();
            let unchanged = if client == "acp" {
                current.connections.iter().any(|a| {
                    a.id == id && a.url == url && a.acp_args == acp_args && a.acp_env == acp_env
                })
            } else {
                current.connections.iter().any(|a| {
                    a.id == id && a.url == url && first_api_key(&current, a) == saved_key.as_deref()
                })
            };
            if !catalog_enabled(&current, client) || !unchanged {
                continue;
            }
            let existing = current
                .rules
                .iter()
                .find(|r| r.endpoint == id && r.catalog.is_some());
            if existing
                .and_then(|r| r.catalog.as_ref())
                .is_some_and(|old| *old == ids)
                || (existing.is_none() && ids.is_empty())
            {
                continue;
            }
            let mut cfg = Config::clone(&current);
            cfg.rules
                .retain(|r| r.endpoint != id || r.catalog.is_none());
            if !ids.is_empty() {
                cfg.rules.push(routing::catalog(client, id, ids));
            }
            if save(&s, Arc::new(cfg)).await.is_err() {
                eprintln!("Could not save model catalog")
            }
        }
        tokio::select! {_=tokio::time::sleep(Duration::from_secs(900))=>{},_=s.catalog_wake.notified()=>{}}
    }
}

fn catalog_enabled(cfg: &Config, client: &str) -> bool {
    cfg.priorities.contains_key(client)
        || cfg.priorities.values().any(|api| *api)
        || !cfg.api_keys.is_empty()
        || cfg.connections.iter().any(|c| c.provider == "acp")
}

fn catalog_ids(result: &Value) -> Vec<String> {
    result["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str())
        .filter(|id| {
            !id.starts_with('-') && id.len() <= 256 && id.bytes().all(|b| b.is_ascii_graphic())
        })
        .take(20000)
        .map(str::to_owned)
        .collect()
}

pub async fn discover_missing(s: &App, cfg: &mut Config) {
    let mut lookups = tokio::task::JoinSet::new();
    for endpoint in &cfg.connections {
        let client_name = match endpoint.provider.as_str() {
            "anthropic" => "claude",
            "openai" => "codex",
            "acp" => "acp",
            _ => continue,
        };
        if cfg
            .rules
            .iter()
            .any(|rule| rule.endpoint == endpoint.id && rule.catalog.is_some())
        {
            continue;
        }
        if endpoint.provider == "acp" {
            let endpoint = endpoint.clone();
            let s = s.clone();
            lookups.spawn(async move {
                let id = endpoint.id.clone();
                let Json(data) = acp_client::list_models(&s, &endpoint).await.ok()?;
                Some(routing::catalog(client_name, id, catalog_ids(&data)))
            });
            continue;
        }
        let Some(key) = first_api_key(cfg, endpoint).map(str::to_owned) else {
            continue;
        };
        let Ok(client) = proxy::client(s, cfg, &endpoint.id) else {
            continue;
        };
        let endpoint = endpoint.clone();
        let s = s.clone();
        lookups.spawn(async move {
            let id = endpoint.id.clone();
            let Json(data) = fetch(&s, endpoint, Some(key), client).await.ok()?;
            Some(routing::catalog(client_name, id, catalog_ids(&data)))
        });
    }
    while let Some(result) = lookups.join_next().await {
        if let Ok(Some(rule)) = result {
            cfg.rules.push(rule);
        }
    }
}

pub(crate) fn api_url(endpoint: &Connection, path: &str) -> Result<String, Failure> {
    let base = endpoint_url(&endpoint.url)?;
    let base_str = base.as_str().trim_end_matches('/');
    let suffix = if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    };
    Ok(format!(
        "{}{suffix}",
        if base.path().trim_end_matches('/').ends_with("/v1") {
            base_str.to_owned()
        } else {
            format!("{base_str}/v1")
        }
    ))
}

#[derive(Deserialize)]
pub struct Probe {
    model: String,
    #[serde(default)]
    use_cli: Option<bool>,
}

const MAX_ERROR_BODY: usize = 8 * 1024;

pub(crate) fn is_pong(text: &str) -> bool {
    text.trim()
        .trim_end_matches(['.', '!'])
        .eq_ignore_ascii_case("pong")
}

pub(crate) fn redact_secret(text: &str, secret: Option<&str>) -> String {
    match secret.filter(|s| !s.is_empty()) {
        Some(s) => text.replace(s, "[redacted]"),
        None => text.to_owned(),
    }
}

fn extract_provider_error(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let candidate = value
        .pointer("/error/message")
        .or_else(|| value.pointer("/error/error/message"))
        .or_else(|| value.get("message"))
        .or_else(|| value.get("detail"))
        .or_else(|| value.get("error"))
        .and_then(Value::as_str)?;
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

pub(crate) fn truncate_utf8(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], true)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn probe_fail(
    code: Code,
    error: String,
    url: &str,
    status: Option<u16>,
    ms: Option<u128>,
    content_type: Option<&str>,
    detail: Option<String>,
    body: Option<String>,
    truncated: bool,
) -> axum::response::Response {
    let mut payload = json!({
        "error": error,
        "url": url,
    });
    if let Some(status) = status {
        payload["status"] = json!(status);
    }
    if let Some(ms) = ms {
        payload["ms"] = json!(ms);
    }
    if let Some(content_type) = content_type.filter(|s| !s.is_empty()) {
        payload["content_type"] = json!(content_type);
    }
    if let Some(detail) = detail.filter(|s| !s.is_empty()) {
        payload["detail"] = json!(detail);
    }
    if let Some(body) = body.filter(|s| !s.is_empty()) {
        payload["body"] = json!(body);
    }
    if truncated {
        payload["truncated"] = json!(true);
    }
    (code, Json(payload)).into_response()
}

pub async fn probe(
    State(s): State<App>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<Probe>,
) -> axum::response::Response {
    if let Err(e) = management(&h) {
        return e.into_response();
    }
    let (endpoint, key, client) = match connection(&s, &id) {
        Ok(conn) => conn,
        Err(e) => return e.into_response(),
    };
    if endpoint.provider == "acp" {
        return acp_client::probe(&s, &endpoint, &input.model)
            .await
            .into_response();
    }
    let use_cli = input
        .use_cli
        .unwrap_or_else(|| s.config.lock().unwrap().model_test_settings.use_cli);
    if use_cli {
        return model_test::probe_cli(&s, &endpoint, key.as_deref(), &input.model).await;
    }
    let anthropic = endpoint.provider == "anthropic";
    let path = if anthropic {
        "messages"
    } else {
        "chat/completions"
    };
    let url = match api_url(&endpoint, path) {
        Ok(url) => url,
        Err(e) => return e.into_response(),
    };
    let mut payload = json!({
        "model": input.model,
        "messages": [{"role":"user","content":"Ping. Reply with only the word pong."}]
    });
    payload[if anthropic {
        "max_tokens"
    } else {
        "max_completion_tokens"
    }] = json!(128);
    let mut request = client
        .post(&url)
        .timeout(Duration::from_secs(30))
        .header("content-type", "application/json")
        .body(payload.to_string());
    if anthropic {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = key.as_deref() {
        request = if anthropic {
            request.header("x-api-key", key)
        } else {
            request.bearer_auth(key)
        };
    }
    let secret = key.as_deref();
    let start = std::time::Instant::now();
    let mut response = match request.send().await {
        Ok(response) => response,
        Err(e) => {
            s.record_api_failure(&id).await;
            let (code, msg) = classify_reqwest_error(&e, "testing model");
            return probe_fail(
                code,
                redact_secret(&msg, secret),
                &url,
                None,
                Some(start.elapsed().as_millis()),
                None,
                None,
                None,
                false,
            );
        }
    };
    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    if !status.is_success() {
        s.record_api_failure(&id).await;
        let mut raw = Vec::new();
        let mut truncated = false;
        while let Ok(Some(chunk)) = response.chunk().await {
            let remaining = MAX_ERROR_BODY.saturating_sub(raw.len());
            if remaining == 0 {
                truncated = true;
                break;
            }
            if chunk.len() > remaining {
                raw.extend_from_slice(&chunk[..remaining]);
                truncated = true;
                break;
            }
            raw.extend_from_slice(&chunk);
        }
        let body_text = redact_secret(String::from_utf8_lossy(&raw).trim(), secret);
        let detail = extract_provider_error(&body_text).map(|msg| redact_secret(&msg, secret));
        return probe_fail(
            Code::BAD_GATEWAY,
            format!("Provider returned HTTP {}", status.as_u16()),
            &url,
            Some(status.as_u16()),
            Some(start.elapsed().as_millis()),
            content_type.as_deref(),
            detail,
            if body_text.is_empty() {
                None
            } else {
                Some(body_text)
            },
            truncated,
        );
    }
    let mut body = Vec::new();
    while let Some(chunk) = match response.chunk().await {
        Ok(chunk) => chunk,
        Err(e) => {
            let (code, msg) = classify_reqwest_error(&e, "testing model");
            return probe_fail(
                code,
                redact_secret(&msg, secret),
                &url,
                Some(status.as_u16()),
                Some(start.elapsed().as_millis()),
                content_type.as_deref(),
                None,
                None,
                false,
            );
        }
    } {
        if body.len() + chunk.len() > 1024 * 1024 {
            return probe_fail(
                Code::BAD_GATEWAY,
                "Model reply too large".to_owned(),
                &url,
                Some(status.as_u16()),
                Some(start.elapsed().as_millis()),
                content_type.as_deref(),
                None,
                None,
                true,
            );
        }
        body.extend_from_slice(&chunk);
    }
    let reply: Value = match serde_json::from_slice(&body) {
        Ok(reply) => reply,
        Err(_) => {
            let text = String::from_utf8_lossy(&body);
            let (snippet, truncated) = truncate_utf8(text.trim(), MAX_ERROR_BODY);
            let redacted = redact_secret(snippet, secret);
            return probe_fail(
                Code::BAD_GATEWAY,
                "Invalid model response".to_owned(),
                &url,
                Some(status.as_u16()),
                Some(start.elapsed().as_millis()),
                content_type.as_deref(),
                Some("Response body was not valid JSON.".to_owned()),
                if redacted.is_empty() {
                    None
                } else {
                    Some(redacted)
                },
                truncated,
            );
        }
    };
    let text = if anthropic {
        reply["content"]
            .as_array()
            .and_then(|blocks| blocks.iter().find_map(|block| block["text"].as_str()))
    } else {
        reply
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
    };
    if !text.is_some_and(is_pong) {
        let raw_text = String::from_utf8_lossy(&body);
        let (snippet, truncated) = truncate_utf8(raw_text.trim(), MAX_ERROR_BODY);
        let detail = match text.map(str::trim).filter(|t| !t.is_empty()) {
            Some(actual) => {
                let (actual_snippet, _) = truncate_utf8(actual, 240);
                format!("Model replied: {}", redact_secret(actual_snippet, secret))
            }
            None => "Response did not include text content.".to_owned(),
        };
        return probe_fail(
            Code::BAD_GATEWAY,
            "Expected a pong reply".to_owned(),
            &url,
            Some(status.as_u16()),
            Some(start.elapsed().as_millis()),
            content_type.as_deref(),
            Some(detail),
            Some(redact_secret(snippet, secret)),
            truncated,
        );
    }
    let elapsed = start.elapsed();
    s.record_api_success(&id, elapsed.as_secs_f64() * 1000.0)
        .await;
    Json(json!({"ms":elapsed.as_millis()})).into_response()
}
