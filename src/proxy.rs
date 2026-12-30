use super::*;
use reqwest::{Client, Proxy, Url};

const INVALID_URL: &str =
    "Enter a proxy URL using http://, https://, socks5://, or socks5h:// (port optional if default).";
fn build(value: Option<&str>) -> Result<Client, Failure> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10));
    if let Some(url) = value {
        builder = builder.proxy(Proxy::all(url).map_err(|_| fail(Code::BAD_REQUEST, INVALID_URL))?);
    }
    builder.build().map_err(|_| {
        fail(
            Code::INTERNAL_SERVER_ERROR,
            "Could not initialize the HTTP client with these proxy settings.",
        )
    })
}
const SESSION_ID: &str = "{sessionId}";
const SAMPLE_SESSION: &str = "viberouter-session-placeholder";

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedProxy {
    pub id: String,
    pub label: String,
    pub address: String,
}

pub fn validate_url(raw: &str) -> Result<String, Failure> {
    if raw.len() > 2048 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Proxy URL must be 2048 characters or fewer.",
        ));
    }
    let sample = raw.replace(SESSION_ID, SAMPLE_SESSION);
    let url = Url::parse(&sample).map_err(|_| fail(Code::BAD_REQUEST, INVALID_URL))?;
    if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return Err(fail(Code::BAD_REQUEST, INVALID_URL));
    }
    let host = url
        .host()
        .ok_or_else(|| fail(Code::BAD_REQUEST, "Include a proxy hostname or IP address."))?;
    let port = url.port_or_known_default().ok_or_else(|| {
        fail(
            Code::BAD_REQUEST,
            "Include a proxy port number, such as 8080 or 1080.",
        )
    })?;
    if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Remove any path, query, or fragment from the proxy URL.",
        ));
    }
    build(Some(&sample))?;
    let address = format!("{}://{host}:{port}", url.scheme());
    Ok(if raw.contains(SESSION_ID) {
        address.replace(SAMPLE_SESSION, SESSION_ID)
    } else {
        address
    })
}

pub fn save(cfg: &mut Config, e: &Edit) -> Result<(), Failure> {
    let label = e.label.trim();
    if label.is_empty() || label.chars().count() > 80 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Enter a proxy name of 1 to 80 characters.",
        ));
    }
    let index = if e.id.is_empty() {
        None
    } else {
        Some(saved_index(cfg, &e.id)?)
    };
    if cfg
        .saved_proxies
        .iter()
        .any(|proxy| proxy.label == label && proxy.id != e.id)
    {
        return Err(fail(
            Code::BAD_REQUEST,
            "A proxy with this name already exists.",
        ));
    }
    let raw = e.url.trim();
    if let Some(index) = index {
        let proxy = &mut cfg.saved_proxies[index];
        if !raw.is_empty() {
            proxy.address = validate_url(raw)?;
            cfg.api_keys
                .insert(format!("proxy:{}", proxy.id), raw.into());
        }
        proxy.label = label.into();
    } else {
        let address = validate_url(raw)?;
        let id = format!("saved:{}", new_session_id());
        cfg.api_keys.insert(format!("proxy:{id}"), raw.into());
        cfg.saved_proxies.push(SavedProxy {
            id,
            label: label.into(),
            address,
        });
    }
    Ok(())
}

fn saved_index(cfg: &Config, id: &str) -> Result<usize, Failure> {
    cfg.saved_proxies
        .iter()
        .position(|proxy| proxy.id == id)
        .ok_or_else(|| fail(Code::BAD_REQUEST, "That saved proxy no longer exists."))
}

pub fn delete(cfg: &mut Config, id: &str) -> Result<(), Failure> {
    let index = saved_index(cfg, id)?;
    if cfg.proxies.values().any(|selection| selection == id) {
        return Err(fail(
            Code::CONFLICT,
            "Change the settings that use this proxy before removing it.",
        ));
    }
    cfg.saved_proxies.remove(index);
    cfg.api_keys.remove(&format!("proxy:{id}"));
    Ok(())
}

pub fn assign(cfg: &mut Config, id: &str, selection: &str) -> Result<(), Failure> {
    match selection {
        "inherit" if id == "global" => {
            return Err(fail(
                Code::BAD_REQUEST,
                "Choose Direct or a proxy for the global setting.",
            ));
        }
        "inherit" => {
            cfg.proxies.remove(id);
        }
        "direct" => {
            cfg.proxies.insert(id.into(), selection.into());
        }
        _ => {
            saved_index(cfg, selection)?;
            cfg.proxies.insert(id.into(), selection.into());
        }
    }
    cfg.api_keys.remove(&format!("proxy:{id}"));
    Ok(())
}

pub fn change(cfg: &mut Config, e: &Edit) -> Result<(), Failure> {
    if e.id != "global" && !cfg.connections.iter().any(|c| c.id == e.id) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Connection not found for proxy setting.",
        ));
    }
    if e.label != "custom" {
        return assign(cfg, &e.id, &e.label);
    }
    let raw = e.url.trim();
    cfg.proxies.insert(e.id.clone(), validate_url(raw)?);
    cfg.api_keys.insert(format!("proxy:{}", e.id), raw.into());
    Ok(())
}

fn resolve<'a>(cfg: &'a Config, id: &str) -> Result<Option<&'a str>, Failure> {
    let (scope, selection) = if let Some(selection) = cfg.proxies.get(id) {
        (id, Some(selection.as_str()))
    } else {
        ("global", cfg.proxies.get("global").map(String::as_str))
    };
    let credential_id = match selection {
        Some("direct") | None => return Ok(None),
        Some(saved) if saved.starts_with("saved:") => saved,
        _ => scope,
    };
    cfg.api_keys
        .get(&format!("proxy:{credential_id}"))
        .map(|v| Some(v.as_str()))
        .ok_or_else(|| {
            fail(
                Code::INTERNAL_SERVER_ERROR,
                "Saved proxy credentials could not be read. Re-enter the proxy URL in Settings.",
            )
        })
}

pub fn new_session_id() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("Random source unavailable");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

const MAX_CLIENTS: usize = 128;

fn request_session(headers: Option<&HeaderMap>) -> Cow<'static, str> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::sync::OnceLock;

    static SERVER_SESSION: OnceLock<String> = OnceLock::new();
    if let Some(value) = headers.and_then(|headers| {
        [
            "session-id",
            "session_id",
            "x-session-id",
            "thread-id",
            "thread_id",
            "x-claude-code-session-id",
        ]
        .iter()
        .filter_map(|name| headers.get(*name).and_then(|value| value.to_str().ok()))
        .map(str::trim)
        .find(|value| !value.is_empty())
    }) {
        if value.len() <= 64
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Cow::Owned(value.into());
        }
        let mut hash = DefaultHasher::new();
        value.hash(&mut hash);
        return Cow::Owned(format!("{:016x}", hash.finish()));
    }
    Cow::Borrowed(SERVER_SESSION.get_or_init(new_session_id))
}

fn substitute_session<'a>(raw: &'a str, headers: Option<&HeaderMap>) -> Cow<'a, str> {
    if raw.contains(SESSION_ID) {
        Cow::Owned(raw.replace(SESSION_ID, &request_session(headers)))
    } else {
        Cow::Borrowed(raw)
    }
}

fn lru_get_or_insert<V: Clone>(
    pool: &mut HashMap<String, V>,
    order: &mut std::collections::VecDeque<String>,
    key: &str,
    max: usize,
    build: impl FnOnce() -> Result<V, Failure>,
) -> Result<V, Failure> {
    if pool.is_empty() && !order.is_empty() {
        order.clear();
    }
    if let Some(existing) = pool.get(key).cloned() {
        order.retain(|k| k != key);
        order.push_back(key.to_owned());
        return Ok(existing);
    }
    let value = build()?;
    while pool.len() >= max {
        let evicted = loop {
            match order.pop_front() {
                Some(oldest) if pool.remove(&oldest).is_some() => break true,
                Some(_) => continue,
                None => break false,
            }
        };
        if !evicted {
            let Some(fallback) = pool.keys().next().cloned() else {
                break;
            };
            pool.remove(&fallback);
        }
    }
    order.retain(|k| k != key);
    order.push_back(key.to_owned());
    pool.insert(key.to_owned(), value.clone());
    Ok(value)
}

pub fn client(s: &App, cfg: &Config, id: &str) -> Result<Client, Failure> {
    client_for_request(s, cfg, id, None)
}

pub fn client_for_request(
    s: &App,
    cfg: &Config,
    id: &str,
    headers: Option<&HeaderMap>,
) -> Result<Client, Failure> {
    use std::collections::VecDeque;
    use std::sync::OnceLock;

    static CLIENT_LRU: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();
    let url = resolve(cfg, id)?.map(|url| substitute_session(url, headers));
    let key = url.as_deref().unwrap_or_default();
    let mut pool = s.clients.lock().unwrap();
    let mut order = CLIENT_LRU.get_or_init(Default::default).lock().unwrap();
    lru_get_or_insert(&mut pool, &mut order, key, MAX_CLIENTS, || {
        build(url.as_deref())
    })
}

pub fn configure(cmd: &mut std::process::Command, cfg: &Config, id: &str) {
    if !cfg.proxies.contains_key(id) && !cfg.proxies.contains_key("global") {
        return;
    }
    let url = resolve(cfg, id).expect("Unlock proxy settings").map(|url| {
        if url.contains(SESSION_ID) {
            Cow::Owned(url.replace(SESSION_ID, &new_session_id()))
        } else {
            Cow::Borrowed(url)
        }
    });
    for key in [
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
    ] {
        if let Some(proxy) = url.as_deref() {
            cmd.env(key, proxy);
        } else {
            cmd.env_remove(key);
        }
    }
    for key in ["AG_LS_PROXY", "ag_ls_proxy"] {
        cmd.env_remove(key);
    }
    for key in ["NO_PROXY", "no_proxy"] {
        cmd.env(key, "localhost,127.0.0.1,::1");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::collections::VecDeque;

    #[test]
    fn validate_url_accepts_valid_and_rejects_invalid() {
        assert_eq!(
            validate_url("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            validate_url("socks5h://user:{sessionId}@proxy.example.com:1080").unwrap(),
            "socks5h://proxy.example.com:1080"
        );
        assert_eq!(
            validate_url("http://{sessionId}.proxy.example.com:8080").unwrap(),
            "http://{sessionId}.proxy.example.com:8080"
        );
        assert!(validate_url("ftp://127.0.0.1:21").is_err());
        assert!(validate_url("http://127.0.0.1:8080/path").is_err());
        assert!(validate_url("http://127.0.0.1:8080?q=1").is_err());
        assert!(validate_url("socks5://127.0.0.1").is_err());
        assert!(validate_url(&format!("http://{}", "a".repeat(2050))).is_err());
    }

    #[test]
    fn request_session_supports_all_headers_and_sanitizes() {
        for header in [
            "session-id",
            "session_id",
            "x-session-id",
            "thread-id",
            "thread_id",
            "x-claude-code-session-id",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header, HeaderValue::from_static("abc-123"));
            assert_eq!(request_session(Some(&headers)), "abc-123", "header={header}");
        }

        let mut headers = HeaderMap::new();
        headers.insert("session-id", HeaderValue::from_static("   "));
        headers.insert("thread-id", HeaderValue::from_static("thread-9"));
        assert_eq!(request_session(Some(&headers)), "thread-9");

        let mut unsafe_headers = HeaderMap::new();
        unsafe_headers.insert("session-id", HeaderValue::from_static("bad/value:with spaces"));
        let sanitized = request_session(Some(&unsafe_headers));
        assert_eq!(sanitized.len(), 16);
        assert!(sanitized.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(
            substitute_session("http://u:{sessionId}@p:8080", Some(&unsafe_headers)),
            format!("http://u:{sanitized}@p:8080")
        );

        let fallback_a = request_session(None);
        let fallback_b = request_session(None);
        assert_eq!(fallback_a, fallback_b);
        assert!(!fallback_a.is_empty());
    }

    #[test]
    fn lru_pool_evicts_oldest_without_clearing() {
        let mut pool: HashMap<String, usize> = HashMap::new();
        let mut order: VecDeque<String> = VecDeque::new();
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "a", 3, || Ok(1)).unwrap(), 1);
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "b", 3, || Ok(2)).unwrap(), 2);
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "c", 3, || Ok(3)).unwrap(), 3);
        // Touch "a" so "b" becomes least recently used.
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "a", 3, || Ok(99)).unwrap(), 1);
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "d", 3, || Ok(4)).unwrap(), 4);
        assert_eq!(pool.len(), 3);
        assert!(pool.contains_key("a"));
        assert!(!pool.contains_key("b"));
        assert!(pool.contains_key("c"));
        assert!(pool.contains_key("d"));
        // External clear should be tolerated cleanly.
        pool.clear();
        assert_eq!(lru_get_or_insert(&mut pool, &mut order, "e", 3, || Ok(5)).unwrap(), 5);
        assert_eq!(pool.len(), 1);
        assert_eq!(order.len(), 1);
    }
}
