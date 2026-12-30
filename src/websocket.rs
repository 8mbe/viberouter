use super::*;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;

fn contains(headers: &HeaderMap, name: &str, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|v| v.trim().eq_ignore_ascii_case(token))
}

pub fn handshake(
    client: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
) -> Result<reqwest::RequestBuilder, Failure> {
    if !contains(headers, "connection", "upgrade")
        || !contains(headers, "upgrade", "websocket")
        || !contains(headers, "sec-websocket-version", "13")
        || !headers.contains_key("sec-websocket-key")
    {
        return Err(fail(Code::BAD_REQUEST, "Expected a WebSocket upgrade"));
    }
    let mut out = client
        .get(url)
        .version(axum::http::Version::HTTP_11)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .timeout(std::time::Duration::from_secs(30));
    for name in [
        "sec-websocket-key",
        "sec-websocket-extensions",
        "sec-websocket-protocol",
        "session-id",
        "session_id",
        "x-session-id",
        "thread-id",
        "thread_id",
        "x-codex-turn-state",
        "x-codex-parent-thread-id",
        "traceparent",
        "tracestate",
    ] {
        if let Some(value) = headers.get(name) {
            out = out.header(name, value);
        }
    }
    Ok(out)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResponseCreateHint {
    pub model: Option<String>,
    pub previous_response_id: Option<String>,
    pub session_id: Option<String>,
}

/// Inspects an initial client WebSocket JSON text frame for `response.create`
/// routing metadata (model, previous_response_id, session/conversation ID).
pub fn parse_response_create_hint(payload: &str) -> Option<ResponseCreateHint> {
    let val: Value = serde_json::from_str(payload).ok()?;
    let obj = val.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("response.create") {
        return None;
    }
    let clean = |s: Option<&str>| {
        s.map(str::trim)
            .filter(|v| !v.is_empty() && v.len() <= 256)
            .map(str::to_owned)
    };
    let model = clean(obj.get("model").and_then(Value::as_str))
        .or_else(|| clean(val.pointer("/response/model").and_then(Value::as_str)));
    let previous_response_id = clean(obj.get("previous_response_id").and_then(Value::as_str))
        .or_else(|| {
            clean(
                val.pointer("/response/previous_response_id")
                    .and_then(Value::as_str),
            )
        });
    let session_id = clean(obj.get("session_id").and_then(Value::as_str)).or_else(|| {
        clean(
            obj.get("conversation")
                .and_then(|c| c.as_str().or_else(|| c.get("id").and_then(Value::as_str))),
        )
    });
    Some(ResponseCreateHint {
        model,
        previous_response_id,
        session_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_response_create_hint_from_ws_json() {
        let hint = parse_response_create_hint(
            r#"{"type":"response.create","model":"gpt-5-codex","previous_response_id":"resp_abc","conversation":"conv_1"}"#,
        )
        .unwrap();
        assert_eq!(hint.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(hint.previous_response_id.as_deref(), Some("resp_abc"));
        assert_eq!(hint.session_id.as_deref(), Some("conv_1"));

        assert!(parse_response_create_hint(r#"{"type":"ping"}"#).is_none());
        assert!(parse_response_create_hint("not-json").is_none());
    }
}

pub async fn tunnel(
    downstream: OnUpgrade,
    upstream: reqwest::Response,
) -> Result<Response, Failure> {
    let headers = upstream.headers();
    if !contains(headers, "connection", "upgrade")
        || !contains(headers, "upgrade", "websocket")
        || !headers.contains_key("sec-websocket-accept")
    {
        return Err(fail(
            Code::BAD_GATEWAY,
            "Invalid upstream WebSocket upgrade",
        ));
    }
    let mut response = Response::builder()
        .status(Code::SWITCHING_PROTOCOLS)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket");
    for name in [
        "sec-websocket-accept",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
        "x-codex-turn-state",
        "x-request-id",
        "openai-model",
        "x-models-etag",
    ] {
        if let Some(value) = headers.get(name) {
            response = response.header(name, value);
        }
    }
    // Preserve the negotiated framing and compression across both connections.
    let mut upstream = upstream
        .upgrade()
        .await
        .map_err(|_| fail(Code::BAD_GATEWAY, "Invalid upstream WebSocket upgrade"))?;
    tokio::spawn(async move {
        if let Ok(socket) = downstream.await {
            let mut socket = TokioIo::new(socket);
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut upstream).await;
        }
    });
    response
        .body(Body::empty())
        .map_err(|_| fail(Code::BAD_GATEWAY, "Invalid upstream WebSocket upgrade"))
}
