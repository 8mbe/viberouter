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
    let (endpoint, key) = {
        let config = s.config.lock().unwrap();
        let c = config
            .connections
            .iter()
            .find(|c| c.id == id && !CLIS.contains(&c.provider.as_str()))
            .ok_or((Code::NOT_FOUND, "API endpoint not found"))?;
        (c.clone(), config.api_keys.get(&id).cloned())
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
        let mut req = s.client.get(&url).timeout(Duration::from_secs(8));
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
