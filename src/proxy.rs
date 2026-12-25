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
pub fn change(cfg: &mut Config, e: &Edit) -> Result<(), Failure> {
    if e.id != "global" && !cfg.connections.iter().any(|c| c.id == e.id) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Connection not found for proxy setting. Refresh the page and try again.",
        ));
    }
    let key = format!("proxy:{}", e.id);
    cfg.api_keys.remove(&key);
    match e.label.as_str() {
        "inherit" => {
            if e.id == "global" {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "The global proxy cannot be set to inherit. Choose direct or custom.",
                ));
            }
            cfg.proxies.remove(&e.id);
        }
        "direct" => {
            cfg.proxies.insert(e.id.clone(), "direct".into());
        }
        "custom" => {
            let raw = e.url.trim();
            if raw.is_empty() {
                return Err(fail(Code::BAD_REQUEST, INVALID_URL));
            }
            if raw.len() > 2048 {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Proxy URL must be 2048 characters or fewer.",
                ));
            }
            let url = Url::parse(raw).map_err(|_| fail(Code::BAD_REQUEST, INVALID_URL))?;
            if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h") {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Unsupported proxy scheme. Use http://, https://, socks5://, or socks5h://.",
                ));
            }
            if url.host().is_none() {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Proxy URL must include a host name or IP address.",
                ));
            }
            if url.port_or_known_default().is_none() {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Proxy URL must include a port number (for example, :8080 or :1080).",
                ));
            }
            if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some()
            {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Remove any path, query, or fragment from the proxy URL.",
                ));
            }
            build(Some(raw))?;
            cfg.proxies.insert(
                e.id.clone(),
                format!(
                    "{}://{}:{}",
                    url.scheme(),
                    url.host().unwrap(),
                    url.port_or_known_default().unwrap()
                ),
            );
            cfg.api_keys.insert(key, raw.into());
        }
        _ => {
            return Err(fail(
                Code::BAD_REQUEST,
                "Choose a valid proxy mode: inherit, direct, or custom.",
            ));
        }
    }
    Ok(())
}
fn resolve<'a>(cfg: &'a Config, id: &str) -> Result<Option<&'a str>, Failure> {
    let scope = if cfg.proxies.contains_key(id) {
        id
    } else {
        "global"
    };
    match cfg.proxies.get(scope).map(String::as_str) {
        Some("direct") | None => Ok(None),
        _ => cfg
            .api_keys
            .get(&format!("proxy:{scope}"))
            .map(|v| Some(v.as_str()))
            .ok_or_else(|| {
                fail(
                    Code::INTERNAL_SERVER_ERROR,
                    "Saved proxy credentials could not be read. Re-enter the proxy URL in Settings.",
                )
            }),
    }
}
pub fn client(s: &App, cfg: &Config, id: &str) -> Result<Client, Failure> {
    let url = resolve(cfg, id)?;
    let mut pool = s.clients.lock().unwrap();
    let key = url.unwrap_or_default();
    if let Some(client) = pool.get(key) {
        return Ok(client.clone());
    }
    let client = build(url)?;
    pool.insert(key.into(), client.clone());
    Ok(client)
}
pub fn configure(cmd: &mut std::process::Command, cfg: &Config, id: &str) {
    if !cfg.proxies.contains_key(id) && !cfg.proxies.contains_key("global") {
        return;
    }
    let url = resolve(cfg, id).expect("Unlock proxy settings");
    for key in [
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
    ] {
        if let Some(proxy) = url {
            cmd.env(key, proxy);
        } else {
            cmd.env_remove(key);
        }
    }
    for key in ["NO_PROXY", "no_proxy"] {
        cmd.env(key, "localhost,127.0.0.1,::1");
    }
}
