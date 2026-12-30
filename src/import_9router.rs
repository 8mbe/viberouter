use super::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Deserialize)]
pub struct ImportRequest {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub apply: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedProxy {
    pub label: String,
    pub address: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedEndpoint {
    pub label: String,
    pub provider: String,
    pub url: String,
    pub has_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedGroup {
    pub provider: String,
    pub auth_type: String,
    pub count: usize,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub applied: bool,
    pub source: String,
    pub proxies_to_add: Vec<ImportedProxy>,
    pub proxies_skipped: usize,
    pub endpoints_to_add: Vec<ImportedEndpoint>,
    pub endpoints_skipped_duplicates: usize,
    pub skipped_groups: Vec<SkippedGroup>,
    pub proxy_links_applied: usize,
}

#[derive(Default)]
struct RawExport {
    source: String,
    nodes: Vec<Value>,
    connections: Vec<Value>,
    proxy_pools: Vec<Value>,
}

fn default_sqlite_path() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|h| h.join(".9router/db/data.sqlite"))
        .filter(|p| p.exists())
}

fn sqlite_query(path: &Path, sql: &str) -> Result<Vec<Value>, Failure> {
    let output = Command::new("sqlite3")
        .arg("-readonly")
        .arg("-json")
        .arg(path)
        .arg(sql)
        .output()
        .map_err(|err| {
            fail(
                Code::BAD_REQUEST,
                format!("Could not run sqlite3 CLI ({err}). Export JSON from 9router or install sqlite3."),
            )
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(fail(
            Code::BAD_REQUEST,
            format!("Could not read 9router SQLite database: {}", stderr.trim()),
        ));
    }
    let stdout = output.stdout;
    if stdout.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(vec![]);
    }
    serde_json::from_slice(&stdout).map_err(|err| {
        fail(
            Code::BAD_REQUEST,
            format!("Could not parse sqlite3 JSON output: {err}"),
        )
    })
}

fn merge_row_data(row: &Value) -> Value {
    let mut obj = row.as_object().cloned().unwrap_or_default();
    if let Some(data_str) = obj
        .remove("data")
        .and_then(|v| v.as_str().map(str::to_owned))
    {
        if let Ok(Value::Object(extra)) = serde_json::from_str::<Value>(&data_str) {
            for (k, v) in extra {
                obj.entry(k).or_insert(v);
            }
        }
    }
    Value::Object(obj)
}

fn load_from_sqlite(path: &Path) -> Result<RawExport, Failure> {
    if !path.is_file() {
        return Err(fail(
            Code::BAD_REQUEST,
            format!("SQLite file not found: {}", path.display()),
        ));
    }
    let nodes = sqlite_query(
        path,
        "SELECT id, type, name, data FROM providerNodes ORDER BY createdAt ASC",
    )?
    .into_iter()
    .map(|r| merge_row_data(&r))
    .collect();
    let connections = sqlite_query(
        path,
        "SELECT id, provider, authType, name, priority, isActive, data FROM providerConnections ORDER BY provider ASC, priority ASC, createdAt ASC",
    )?
    .into_iter()
    .map(|r| merge_row_data(&r))
    .collect();
    let proxy_pools = sqlite_query(
        path,
        "SELECT id, isActive, testStatus, data FROM proxyPools ORDER BY createdAt ASC",
    )?
    .into_iter()
    .map(|r| merge_row_data(&r))
    .collect();
    Ok(RawExport {
        source: path.display().to_string(),
        nodes,
        connections,
        proxy_pools,
    })
}

fn load_from_payload(payload: &Value) -> Result<RawExport, Failure> {
    let obj = payload
        .as_object()
        .ok_or_else(|| fail(Code::BAD_REQUEST, "9router JSON export must be an object."))?;
    let vec_field = |key: &str| {
        obj.get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    Ok(RawExport {
        source: "JSON export".into(),
        nodes: vec_field("providerNodes"),
        connections: vec_field("providerConnections"),
        proxy_pools: vec_field("proxyPools"),
    })
}

fn normalize_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let url = reqwest::Url::parse(trimmed).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return None;
    }
    Some(trimmed.to_owned())
}

fn builtin_provider(provider: &str) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match provider {
        "openai" => ("openai", "https://api.openai.com/v1", "OpenAI"),
        "anthropic" => ("anthropic", "https://api.anthropic.com", "Anthropic"),
        "openrouter" => ("openai", "https://openrouter.ai/api/v1", "OpenRouter"),
        "nvidia" => ("openai", "https://integrate.api.nvidia.com/v1", "NVIDIA"),
        "groq" => ("openai", "https://api.groq.com/openai/v1", "Groq"),
        "blackbox" => ("openai", "https://api.blackbox.ai/v1", "Blackbox"),
        "deepseek" => ("openai", "https://api.deepseek.com/v1", "DeepSeek"),
        "mistral" => ("openai", "https://api.mistral.ai/v1", "Mistral"),
        "xai" => ("openai", "https://api.x.ai/v1", "xAI"),
        "together" => ("openai", "https://api.together.xyz/v1", "Together"),
        "fireworks" => (
            "openai",
            "https://api.fireworks.ai/inference/v1",
            "Fireworks",
        ),
        "cerebras" => ("openai", "https://api.cerebras.ai/v1", "Cerebras"),
        "perplexity" => ("openai", "https://api.perplexity.ai", "Perplexity"),
        _ => return None,
    })
}

fn is_active_flag(val: Option<&Value>) -> bool {
    match val {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(1) != 0,
        _ => true,
    }
}

fn plan_import(cfg: &mut Config, raw: &RawExport, apply: bool) -> ImportReport {
    let mut proxy_pool_to_vr: HashMap<String, (String, String)> = HashMap::new();
    let mut existing_proxy_labels: HashSet<String> = cfg
        .saved_proxies
        .iter()
        .map(|p| p.label.to_lowercase())
        .collect();
    let mut existing_proxy_addrs: HashMap<String, (String, String)> = cfg
        .saved_proxies
        .iter()
        .map(|p| (p.address.clone(), (p.id.clone(), p.label.clone())))
        .collect();

    let mut proxies_to_add = Vec::new();
    let mut proxies_skipped = 0usize;

    for pool in &raw.proxy_pools {
        if !is_active_flag(pool.get("isActive")) {
            proxies_skipped += 1;
            continue;
        }
        let pool_id = pool.get("id").and_then(Value::as_str).unwrap_or("");
        let name = pool
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("9router Proxy");
        let proxy_url = pool
            .get("proxyUrl")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let Ok(address) = proxy::validate_url(proxy_url) else {
            proxies_skipped += 1;
            continue;
        };
        if let Some((existing_id, existing_label)) = existing_proxy_addrs.get(&address) {
            if !pool_id.is_empty() {
                proxy_pool_to_vr.insert(
                    pool_id.to_owned(),
                    (existing_id.clone(), existing_label.clone()),
                );
            }
            proxies_skipped += 1;
            continue;
        }
        let mut label = name.to_owned();
        if existing_proxy_labels.contains(&label.to_lowercase()) {
            let mut n = 2;
            while existing_proxy_labels.contains(&format!("{name} {n}").to_lowercase()) {
                n += 1;
            }
            label = format!("{name} {n}");
        }
        let id = format!("saved:{}", proxy::new_session_id());
        existing_proxy_labels.insert(label.to_lowercase());
        existing_proxy_addrs.insert(address.clone(), (id.clone(), label.clone()));
        if !pool_id.is_empty() {
            proxy_pool_to_vr.insert(pool_id.to_owned(), (id.clone(), label.clone()));
        }
        proxies_to_add.push(ImportedProxy {
            label: label.clone(),
            address: address.clone(),
        });
        if apply {
            cfg.api_keys
                .insert(format!("proxy:{id}"), proxy_url.to_owned());
            cfg.saved_proxies
                .push(proxy::SavedProxy { id, label, address });
        }
    }

    // Index provider nodes by ID.
    let mut nodes_by_id: HashMap<String, (&str, String, String)> = HashMap::new();
    for node in &raw.nodes {
        let Some(id) = node.get("id").and_then(Value::as_str) else {
            continue;
        };
        let node_type = node.get("type").and_then(Value::as_str).unwrap_or("");
        let vr_provider = match node_type {
            "openai-compatible" => "openai",
            "anthropic-compatible" => "anthropic",
            _ => continue,
        };
        let Some(base_url) = node
            .get("baseUrl")
            .and_then(Value::as_str)
            .and_then(normalize_url)
        else {
            continue;
        };
        let name = node
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Custom API")
            .to_owned();
        nodes_by_id.insert(id.to_owned(), (vr_provider, base_url, name));
    }

    // Count active apikey connections per provider key so single-key nodes get clean names.
    let mut conn_counts: HashMap<String, usize> = HashMap::new();
    for conn in &raw.connections {
        if !is_active_flag(conn.get("isActive")) {
            continue;
        }
        if conn.get("authType").and_then(Value::as_str) != Some("apikey") {
            continue;
        }
        if let Some(prov) = conn.get("provider").and_then(Value::as_str) {
            *conn_counts.entry(prov.to_owned()).or_default() += 1;
        }
    }

    let mut existing_endpoints: HashSet<(String, String, String)> = cfg
        .connections
        .iter()
        .filter(|c| !CLIS.contains(&c.provider.as_str()))
        .map(|c| {
            (
                c.provider.clone(),
                c.url.trim_end_matches('/').to_lowercase(),
                c.label.trim().to_lowercase(),
            )
        })
        .collect();

    let mut endpoints_to_add = Vec::new();
    let mut endpoints_skipped_duplicates = 0usize;
    let mut proxy_links_applied = 0usize;
    let mut skipped_map: BTreeMap<(String, String, String), usize> = BTreeMap::new();
    let mut per_provider_seen: HashMap<String, usize> = HashMap::new();

    for conn in &raw.connections {
        let provider_key = conn
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let auth_type = conn
            .get("authType")
            .and_then(Value::as_str)
            .unwrap_or("unknown");

        if !is_active_flag(conn.get("isActive")) {
            *skipped_map
                .entry((
                    provider_key.into(),
                    auth_type.into(),
                    "Inactive connection".into(),
                ))
                .or_default() += 1;
            continue;
        }

        if auth_type == "oauth" {
            let reason = match provider_key {
                "codex" | "claude" | "antigravity" => {
                    "OAuth account — sign in via VibeRouter Providers"
                }
                _ => "OAuth provider not supported in VibeRouter",
            };
            *skipped_map
                .entry((provider_key.into(), auth_type.into(), reason.into()))
                .or_default() += 1;
            continue;
        }

        if auth_type != "apikey" {
            *skipped_map
                .entry((
                    provider_key.into(),
                    auth_type.into(),
                    format!("Unsupported auth type ({auth_type})"),
                ))
                .or_default() += 1;
            continue;
        }

        let (vr_provider, base_url, group_name) =
            if let Some((p, u, n)) = nodes_by_id.get(provider_key) {
                (*p, u.clone(), n.clone())
            } else if let Some((p, u, n)) = builtin_provider(provider_key) {
                (p, u.to_owned(), n.to_owned())
            } else {
                *skipped_map
                    .entry((
                        provider_key.into(),
                        auth_type.into(),
                        "Non-LLM or unknown provider".into(),
                    ))
                    .or_default() += 1;
                continue;
            };

        let api_key = conn
            .get("apiKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if api_key.is_empty() {
            *skipped_map
                .entry((group_name, auth_type.into(), "Missing API key".into()))
                .or_default() += 1;
            continue;
        }

        let total_for_group = conn_counts.get(provider_key).copied().unwrap_or(1);
        let idx = per_provider_seen
            .entry(provider_key.to_owned())
            .or_default();
        *idx += 1;
        let conn_name = conn
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let label = if total_for_group <= 1 {
            group_name.clone()
        } else if !conn_name.is_empty() {
            format!("{group_name} · {conn_name}")
        } else {
            format!("{group_name} #{idx}")
        };

        let dedup_key = (
            vr_provider.to_owned(),
            base_url.trim_end_matches('/').to_lowercase(),
            label.trim().to_lowercase(),
        );
        if existing_endpoints.contains(&dedup_key) {
            endpoints_skipped_duplicates += 1;
            continue;
        }
        existing_endpoints.insert(dedup_key);

        let proxy_pool_id = conn
            .get("providerSpecificData")
            .and_then(|v| v.get("proxyPoolId"))
            .and_then(Value::as_str)
            .or_else(|| conn.get("proxyPoolId").and_then(Value::as_str));
        let linked_proxy = proxy_pool_id.and_then(|pid| proxy_pool_to_vr.get(pid));
        if linked_proxy.is_some() {
            proxy_links_applied += 1;
        }

        endpoints_to_add.push(ImportedEndpoint {
            label: label.clone(),
            provider: vr_provider.to_owned(),
            url: base_url.clone(),
            has_key: true,
            proxy_label: linked_proxy.map(|(_, l)| l.clone()),
        });

        if apply {
            let id = new_connection_id(&cfg.connections, vr_provider);
            let active = !cfg
                .connections
                .iter()
                .any(|c| c.provider == vr_provider && c.active);
            cfg.api_keys.insert(id.clone(), api_key.to_owned());
            if let Some((vr_proxy_id, _)) = linked_proxy {
                cfg.proxies.insert(id.clone(), vr_proxy_id.clone());
            }
            cfg.connections.push(Connection {
                id,
                provider: vr_provider.to_owned(),
                label,
                url: base_url,
                favicon: String::new(),
                active,
                favorite: false,
                billing: Default::default(),
                keys: vec![],
                acp_args: vec![],
                acp_env: Default::default(),
                readings: vec![],
            });
        }
    }

    let skipped_groups = skipped_map
        .into_iter()
        .map(|((provider, auth_type, reason), count)| SkippedGroup {
            provider,
            auth_type,
            count,
            reason,
        })
        .collect();

    ImportReport {
        applied: apply,
        source: raw.source.clone(),
        proxies_to_add,
        proxies_skipped,
        endpoints_to_add,
        endpoints_skipped_duplicates,
        skipped_groups,
        proxy_links_applied,
    }
}

fn expand_home(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(raw)
}

pub async fn import_9router(
    State(s): State<App>,
    Json(req): Json<ImportRequest>,
) -> Result<Json<ImportReport>, Failure> {
    let raw = if let Some(payload) = req.payload.as_ref() {
        load_from_payload(payload)?
    } else {
        let path = req
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(expand_home)
            .or_else(default_sqlite_path)
            .ok_or_else(|| {
                fail(
                    Code::BAD_REQUEST,
                    "No 9router database found at ~/.9router/db/data.sqlite. Provide a file path or upload a JSON export.",
                )
            })?;
        tokio::task::spawn_blocking(move || load_from_sqlite(&path))
            .await
            .map_err(|_| {
                fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Failed to read 9router database.",
                )
            })??
    };

    if !req.apply {
        let mut cfg = Config::clone(&s.config.lock().unwrap());
        let report = plan_import(&mut cfg, &raw, false);
        return Ok(Json(report));
    }

    let _guard = s.edit.lock().await;
    let mut cfg = Config::clone(&s.config.lock().unwrap());
    let report = plan_import(&mut cfg, &raw, true);
    let protected =
        tokio::task::spawn_blocking(move || credentials::protect(&mut cfg).map(|_| cfg))
            .await
            .map_err(|_| {
                fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Failed to encrypt imported credentials.",
                )
            })?
            .map_err(|err| {
                fail(
                    Code::INTERNAL_SERVER_ERROR,
                    format!("Could not encrypt imported credentials: {err}"),
                )
            })?;
    save(&s, Arc::new(protected)).await?;
    Ok(Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dry_run_real_or_sample_export() {
        let sample = serde_json::json!({
            "providerNodes": [{
                "id": "openai-compatible-chat-1",
                "type": "openai-compatible",
                "name": "ExampleNode",
                "baseUrl": "https://api.example.com/v1/"
            }],
            "providerConnections": [
                {
                    "provider": "openai-compatible-chat-1",
                    "authType": "apikey",
                    "name": "1",
                    "isActive": true,
                    "apiKey": "sk-test-secret",
                    "providerSpecificData": { "proxyPoolId": "pool-1" }
                },
                {
                    "provider": "codex",
                    "authType": "oauth",
                    "name": "me@example.com",
                    "isActive": true
                }
            ],
            "proxyPools": [{
                "id": "pool-1",
                "name": "Main Proxy",
                "isActive": true,
                "proxyUrl": "http://user:pass@127.0.0.1:8080"
            }]
        });
        let raw = load_from_payload(&sample).unwrap();
        let mut cfg = Config {
            login: Default::default(),
            proxies: Default::default(),
            saved_proxies: vec![],
            priorities: Default::default(),
            auto_start_limits: Default::default(),
            auto_rank: true,
            scheduler: Default::default(),
            rules: vec![],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
            stream_footer: Default::default(),
            connections: vec![],
            disabled_models: Default::default(),
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        };
        let preview = plan_import(&mut cfg, &raw, false);
        assert_eq!(preview.proxies_to_add.len(), 1);
        assert_eq!(preview.endpoints_to_add.len(), 1);
        assert_eq!(
            preview.endpoints_to_add[0].url,
            "https://api.example.com/v1"
        );
        assert_eq!(
            preview.endpoints_to_add[0].proxy_label.as_deref(),
            Some("Main Proxy")
        );
        assert_eq!(preview.skipped_groups.len(), 1);
        assert!(cfg.connections.is_empty());
        assert!(!serde_json::to_string(&preview)
            .unwrap()
            .contains("sk-test-secret"));
        assert!(!serde_json::to_string(&preview)
            .unwrap()
            .contains("user:pass"));

        let applied = plan_import(&mut cfg, &raw, true);
        assert!(applied.applied);
        assert_eq!(cfg.saved_proxies.len(), 1);
        assert_eq!(cfg.connections.len(), 1);
        assert_eq!(cfg.proxies.len(), 1);
        assert_eq!(
            cfg.api_keys.get(&cfg.connections[0].id).map(String::as_str),
            Some("sk-test-secret")
        );

        // Running again skips duplicates cleanly.
        let second = plan_import(&mut cfg, &raw, false);
        assert_eq!(second.proxies_to_add.len(), 0);
        assert_eq!(second.proxies_skipped, 1);
        assert_eq!(second.endpoints_to_add.len(), 0);
        assert_eq!(second.endpoints_skipped_duplicates, 1);
    }
}
