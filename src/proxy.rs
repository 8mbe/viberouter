use super::*;
use reqwest::{Client, Proxy, Url};

const INVALID: Failure = (
    Code::BAD_REQUEST,
    "Enter an HTTP, HTTPS, SOCKS5 or SOCKS5H proxy URL with a host and port.",
);
fn build(value: Option<&str>) -> Result<Client, Failure> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10));
    if let Some(url) = value {
        builder = builder.proxy(Proxy::all(url).map_err(|_| INVALID)?);
    }
    builder.build().map_err(|_| INVALID)
}
pub fn change(cfg: &mut Config, e: &Edit) -> Result<(), Failure> {
    if e.id != "global" && !cfg.connections.iter().any(|c| c.id == e.id) {
        return Err(BAD);
    }
    let key = format!("proxy:{}", e.id);
    cfg.api_keys.remove(&key);
    match e.label.as_str() {
        "inherit" if e.id != "global" => {
            cfg.proxies.remove(&e.id);
        }
        "direct" => {
            cfg.proxies.insert(e.id.clone(), "direct".into());
        }
        "custom" => {
            let raw = e.url.trim();
            let url = Url::parse(raw).map_err(|_| INVALID)?;
            if raw.len() > 2048
                || !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
                || url.host().is_none()
                || url.port_or_known_default().is_none()
                || !matches!(url.path(), "" | "/")
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(INVALID);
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
        _ => return Err(BAD),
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
            .ok_or(INVALID),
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
