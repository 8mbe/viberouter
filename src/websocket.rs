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
        "openai-beta",
        "session_id",
        "thread_id",
        "x-codex-turn-state",
        "x-codex-turn-metadata",
        "x-client-request-id",
        "originator",
        "user-agent",
    ] {
        if let Some(value) = headers.get(name) {
            out = out.header(name, value);
        }
    }
    Ok(out)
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
