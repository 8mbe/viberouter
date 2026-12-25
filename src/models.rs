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
    let (endpoint, key, client) = {
        let config = s.config.lock().unwrap();
        let c = config
            .connections
            .iter()
            .find(|c| c.id == id && !CLIS.contains(&c.provider.as_str()))
            .ok_or((Code::NOT_FOUND, "API endpoint not found"))?;
        (
            c.clone(),
            config.api_keys.get(&id).cloned(),
            proxy::client(&s, &config, &id)?,
        )
    };
    let failed = (Code::BAD_GATEWAY, "Could not read the upstream model list");
    let base = endpoint_url(&endpoint.url)?;
    let url = format!(
        "{}/models",
        if base.path().ends_with("/v1") {
            endpoint.url
        } else {
            format!("{}/v1", endpoint.url)
        }
    );
    let anthropic = endpoint.provider == "anthropic";
    let mut models = BTreeMap::new();
    let mut cursor: Option<String> = None;
    const MAX_PAGES: usize = 10;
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
        let mut response = req.send().await.map_err(|_| failed)?;
        match response.status() {
            Code::OK => {}
            Code::NOT_FOUND | Code::METHOD_NOT_ALLOWED => {
                return Err((
                    Code::BAD_GATEWAY,
                    "This endpoint does not expose a model list",
                ));
            }
            Code::UNAUTHORIZED | Code::FORBIDDEN => {
                return Err((
                    Code::BAD_GATEWAY,
                    "The provider rejected the request. Check the endpoint's API key.",
                ));
            }
            Code::TOO_MANY_REQUESTS => {
                return Err((
                    Code::TOO_MANY_REQUESTS,
                    "The provider rate-limited the model list. Try again shortly.",
                ));
            }
            _ => return Err(failed),
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failed)? {
            if body.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err((Code::BAD_GATEWAY, "The upstream model list is too large"));
            }
            body.extend_from_slice(&chunk);
        }
        let page: ModelPage = serde_json::from_slice(&body).map_err(|_| failed)?;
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
            .ok_or(failed)?;
        cursor = Some(next);
    }
    Ok(Json(
        json!({"models": models.into_values().collect::<Vec<_>>(), "truncated": true}),
    ))
}

// Keep discovery off the launch and streaming paths. Recheck the endpoint
// under the edit lock so a late response cannot overwrite a newer key or URL.
pub async fn refresh_catalogs(s: App) {
    loop {
        let snapshot = s.config.lock().unwrap().clone();
        for c in &snapshot.connections {
            let client = match c.provider.as_str() {
                "openai" => "codex",
                "anthropic" => "claude",
                _ => continue,
            };
            if !snapshot.priorities.contains_key(client) || !snapshot.api_keys.contains_key(&c.id) {
                continue;
            }
            let mut headers = HeaderMap::new();
            headers.insert("x-viberouter", "dashboard".parse().unwrap());
            let response = list(State(s.clone()), headers, Path(c.id.clone())).await;
            let ids: Vec<String> = match response {
                Ok(Json(result)) => result["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| m["id"].as_str())
                    .filter(|id| {
                        !id.starts_with('-')
                            && id.len() <= 256
                            && id.bytes().all(|b| b.is_ascii_graphic())
                    })
                    .take(20000)
                    .map(str::to_owned)
                    .collect(),
                Err(_) => Vec::new(),
            };
            let _guard = s.edit.lock().await;
            let current = s.config.lock().unwrap().clone();
            if !current.priorities.contains_key(client)
                || current.api_keys.get(&c.id) != snapshot.api_keys.get(&c.id)
                || !current
                    .connections
                    .iter()
                    .any(|a| a.id == c.id && a.url == c.url)
            {
                continue;
            }
            let existing = current
                .rules
                .iter()
                .find(|r| r.endpoint == c.id && r.catalog.is_some());
            if existing
                .and_then(|r| r.catalog.as_ref())
                .is_some_and(|old| *old == ids)
                || (existing.is_none() && ids.is_empty())
            {
                continue;
            }
            let mut cfg = Config::clone(&current);
            cfg.rules
                .retain(|r| r.endpoint != c.id || r.catalog.is_none());
            if !ids.is_empty() {
                cfg.rules.push(routing::catalog(client, c.id.clone(), ids));
            }
            if save(&s, Arc::new(cfg)).await.is_err() {
                eprintln!("Could not save model catalog")
            }
        }
        drop(snapshot);
        tokio::select! {_=tokio::time::sleep(Duration::from_secs(900))=>{},_=s.catalog_wake.notified()=>{}}
    }
}
