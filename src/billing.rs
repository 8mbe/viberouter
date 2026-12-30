use super::*;
use futures_util::StreamExt;
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Billing {
    pub balance: Option<f64>,
    pub prices: HashMap<String, Price>,
    totals: HashMap<String, Tokens>,
    period: HashMap<String, Tokens>,
    days: BTreeMap<u64, HashMap<String, Tokens>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Price {
    pub input: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write: Option<f64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub auto: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_id: Option<String>,
}

impl Price {
    pub fn cost(&self, input: u64, output: u64, cached: u64, write: u64) -> f64 {
        (input as f64 * self.input
            + output as f64 * self.output
            + cached as f64 * self.cached.unwrap_or(self.input)
            + write as f64 * self.write.unwrap_or(self.input))
            / 1e6
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Tokens {
    input: u64,
    output: u64,
    cached: u64,
    write: u64,
    requests: u64,
}

impl Tokens {
    fn add(&mut self, t: &Self) {
        self.input = self.input.saturating_add(t.input);
        self.output = self.output.saturating_add(t.output);
        self.cached = self.cached.saturating_add(t.cached);
        self.write = self.write.saturating_add(t.write);
        self.requests += 1;
    }
}

#[derive(Clone, Debug)]
struct CatalogEntry {
    id: String,
    id_lower: String,
    id_norm: String,
    slug_norm: String,
    vendor: String,
    is_free: bool,
    has_variant: bool,
    price: Price,
}

#[derive(Default)]
struct PriceCatalog {
    entries: Vec<CatalogEntry>,
    updated_at: u64,
}

static CATALOG: OnceLock<tokio::sync::RwLock<PriceCatalog>> = OnceLock::new();

fn catalog() -> &'static tokio::sync::RwLock<PriceCatalog> {
    CATALOG.get_or_init(|| tokio::sync::RwLock::new(PriceCatalog::default()))
}

pub fn resolve_price(
    endpoint_prices: Option<&HashMap<String, Price>>,
    model: &str,
    provider: &str,
) -> Option<Price> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(prices) = endpoint_prices {
        if let Some(p) = prices.get(trimmed) {
            return Some(p.clone());
        }
        let target = norm_key(trimmed);
        if let Some((_, p)) = prices.iter().find(|(k, _)| norm_key(k) == target) {
            return Some(p.clone());
        }
    }
    catalog()
        .try_read()
        .ok()
        .and_then(|cat| cat.resolve(trimmed, provider))
}

fn prices_url() -> Option<String> {
    match env::var("VIBEROUTER_PRICES_URL") {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Err(_) => Some("https://openrouter.ai/api/v1/models".to_string()),
    }
}

fn round_rate(value: f64) -> f64 {
    (value * 1e8).round() / 1e8
}

fn parse_rate(raw: Option<&str>) -> Option<f64> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let per_token: f64 = text.parse().ok()?;
    if !per_token.is_finite() || per_token < 0.0 {
        return None;
    }
    let per_million = round_rate(per_token * 1e6);
    if per_million > 1e12 {
        return None;
    }
    Some(per_million)
}

fn norm_key(value: &str) -> String {
    value.trim().to_ascii_lowercase().replace(['.', '_'], "-")
}

fn strip_variant(value: &str) -> &str {
    value.split_once(':').map(|(base, _)| base).unwrap_or(value)
}

fn slug(value: &str) -> &str {
    value
        .rsplit_once('/')
        .map(|(_, rest)| rest)
        .unwrap_or(value)
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// Strip snapshot/date/preview suffixes from a normalized lowercase model slug.
fn strip_suffixes(input: &str) -> String {
    let mut s = input.to_string();
    loop {
        if let Some(stripped) = s.strip_suffix("-latest") {
            s = stripped.to_string();
            continue;
        }
        // Trailing -YYYY-MM-DD (e.g. gpt-4o-2024-11-20)
        if s.len() > 11 {
            let tail = &s[s.len() - 11..];
            let b = tail.as_bytes();
            if b[0] == b'-'
                && b[5] == b'-'
                && b[8] == b'-'
                && is_digits(&tail[1..5])
                && is_digits(&tail[6..8])
                && is_digits(&tail[9..11])
            {
                s.truncate(s.len() - 11);
                continue;
            }
        }
        // Trailing -YYYYMMDD (e.g. claude-3-5-sonnet-20241022)
        if s.len() > 9 {
            let tail = &s[s.len() - 9..];
            if tail.starts_with('-') && is_digits(&tail[1..]) {
                s.truncate(s.len() - 9);
                continue;
            }
        }
        // Trailing -MM-DD only after -preview or -exp (e.g. gemini-2.5-pro-preview-06-05)
        if s.len() > 6 {
            let tail = &s[s.len() - 6..];
            let b = tail.as_bytes();
            if b[0] == b'-' && b[3] == b'-' && is_digits(&tail[1..3]) && is_digits(&tail[4..6]) {
                let prefix = &s[..s.len() - 6];
                if prefix.ends_with("-preview") || prefix.ends_with("-exp") {
                    s.truncate(s.len() - 6);
                    continue;
                }
            }
        }
        // Trailing -preview or -exp after date was removed
        if let Some(stripped) = s.strip_suffix("-preview") {
            s = stripped.to_string();
            continue;
        }
        if let Some(stripped) = s.strip_suffix("-exp") {
            s = stripped.to_string();
            continue;
        }
        break;
    }
    s
}

fn parse_openrouter_catalog(bytes: &[u8]) -> Vec<CatalogEntry> {
    let Ok(root) = serde_json::from_slice::<Value>(bytes) else {
        return Vec::new();
    };
    let Some(data) = root.get("data").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut entries = Vec::with_capacity(data.len());
    for item in data {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(pricing) = item.get("pricing") else {
            continue;
        };
        let (Some(input), Some(output)) = (
            parse_rate(pricing.get("prompt").and_then(Value::as_str)),
            parse_rate(pricing.get("completion").and_then(Value::as_str)),
        ) else {
            continue;
        };
        let cached = parse_rate(pricing.get("input_cache_read").and_then(Value::as_str));
        let write = parse_rate(pricing.get("input_cache_write").and_then(Value::as_str));
        let id_lower = id.trim().to_ascii_lowercase();
        let has_variant = id_lower.contains(':');
        let is_free = id_lower.ends_with(":free");
        let base_lower = strip_variant(&id_lower);
        let id_norm = norm_key(base_lower);
        let vendor = id_lower
            .split_once('/')
            .map(|(v, _)| v.to_string())
            .unwrap_or_default();
        let slug_norm = slug(&id_norm).to_string();
        entries.push(CatalogEntry {
            id: id.trim().to_string(),
            id_lower,
            id_norm,
            slug_norm,
            vendor,
            is_free,
            has_variant,
            price: Price {
                input,
                output,
                cached,
                write,
                auto: true,
                matched_id: Some(id.trim().to_string()),
            },
        });
    }
    entries
}

impl PriceCatalog {
    fn resolve(&self, model: &str, provider: &str) -> Option<Price> {
        let trimmed = model.trim();
        if trimmed.is_empty() || self.entries.is_empty() {
            return None;
        }
        let query_lower = trimmed.to_ascii_lowercase();
        let query_wants_free = query_lower.ends_with(":free");
        let query_base = strip_variant(&query_lower);
        let query_norm = norm_key(query_base);
        let query_slug = slug(&query_norm);
        let query_stripped = strip_suffixes(query_slug);
        let preferred_vendor = match provider {
            "openai" => "openai",
            "anthropic" => "anthropic",
            _ => "",
        };

        let mut best: Option<(
            (
                u8,
                bool,
                bool,
                bool,
                std::cmp::Reverse<usize>,
                std::cmp::Reverse<&str>,
            ),
            &Price,
        )> = None;

        for entry in &self.entries {
            let tier = if entry.id_lower == query_lower {
                100
            } else if entry.id_norm == query_norm {
                90
            } else if entry.slug_norm == query_slug {
                80
            } else if entry.slug_norm == query_stripped {
                70
            } else if strip_suffixes(&entry.slug_norm) == query_stripped
                && !query_stripped.is_empty()
            {
                60
            } else {
                continue;
            };
            let free_match = entry.is_free == query_wants_free;
            let vendor_match = !preferred_vendor.is_empty() && entry.vendor == preferred_vendor;
            let no_variant = !entry.has_variant;
            let rank = (
                tier,
                free_match,
                vendor_match,
                no_variant,
                std::cmp::Reverse(entry.id.len()),
                std::cmp::Reverse(entry.id.as_str()),
            );
            if best.is_none_or(|(current, _)| rank > current) {
                best = Some((rank, &entry.price));
            }
        }
        best.map(|(_, price)| price.clone())
    }
}

impl Billing {
    pub fn reset(&mut self, value: Option<f64>) -> Result<(), Failure> {
        if value.is_some_and(|v| !(0.0..=1e12).contains(&v)) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Enter a nonnegative USD balance up to one trillion.",
            ));
        }
        self.balance = value;
        self.period.clear();
        Ok(())
    }
    pub fn price(&mut self, model: String, price: Option<Price>) -> Result<(), Failure> {
        if !routing::valid_model(&model) {
            return Err(fail(Code::BAD_REQUEST, "Enter a valid model ID."));
        }
        if let Some(mut p) = price {
            if [Some(p.input), Some(p.output), p.cached, p.write]
                .into_iter()
                .flatten()
                .any(|v| !(0.0..=1e12).contains(&v))
            {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Enter nonnegative token prices up to one trillion.",
                ));
            }
            // Manual saves are never overwritten by background auto-resolution.
            p.auto = false;
            p.matched_id = None;
            self.prices.insert(model, p);
        } else {
            self.prices.remove(&model);
        }
        Ok(())
    }
    fn apply_catalog(&mut self, provider: &str, cat: &PriceCatalog) -> usize {
        let mut updated = 0usize;
        let mut models = Vec::new();
        for id in self.totals.keys().chain(self.period.keys()) {
            if !models.contains(id) {
                models.push(id.clone());
            }
        }
        for model in models {
            if let Some(existing) = self.prices.get(&model) {
                if !existing.auto {
                    continue;
                }
            }
            if let Some(resolved) = cat.resolve(&model, provider) {
                if self.prices.get(&model) != Some(&resolved) {
                    self.prices.insert(model, resolved);
                    updated += 1;
                }
            }
        }
        updated
    }
    pub fn missing_prices(&self) -> bool {
        self.period.keys().any(|id| !self.prices.contains_key(id))
    }
    pub fn spent(&self) -> f64 {
        self.period
            .iter()
            .filter_map(|(id, t)| {
                let p = self.prices.get(id)?;
                Some(p.cost(t.input, t.output, t.cached, t.write))
            })
            .sum()
    }
    fn record(&mut self, id: String, t: Tokens, day: u64) {
        self.totals.entry(id.clone()).or_default().add(&t);
        if self.balance.is_some() {
            self.period.entry(id.clone()).or_default().add(&t);
        }
        self.days
            .entry(day)
            .or_default()
            .entry(id)
            .or_default()
            .add(&t);
        self.days.retain(|d, _| d.saturating_add(30) > day);
    }
}

pub async fn fetch_and_apply(
    s: &App,
    force: bool,
    only_id: Option<&str>,
) -> Result<usize, Failure> {
    let needs_fetch = {
        let cat = catalog().read().await;
        force || cat.entries.is_empty() || now().saturating_sub(cat.updated_at) > 10 * 60 * 1000
    };
    if needs_fetch {
        let Some(url) = prices_url() else {
            return Ok(0);
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| {
                fail(
                    Code::BAD_GATEWAY,
                    "Could not create HTTP client for pricing.",
                )
            })?;
        let response = client
            .get(&url)
            .send()
            .await
            .map_err(|_| fail(Code::BAD_GATEWAY, "Could not fetch model prices."))?;
        if !response.status().is_success() {
            return Err(fail(
                Code::BAD_GATEWAY,
                "Model price catalog returned an error.",
            ));
        }
        let body = response
            .bytes()
            .await
            .map_err(|_| fail(Code::BAD_GATEWAY, "Could not read model price catalog."))?;
        let entries = parse_openrouter_catalog(&body);
        if !entries.is_empty() {
            let mut cat = catalog().write().await;
            cat.entries = entries;
            cat.updated_at = now();
        }
    }

    let updated = {
        let cat = catalog().read().await;
        if cat.entries.is_empty() {
            return Ok(0);
        }
        let _guard = s.edit.lock().await;
        let mut cfg = Config::clone(&s.config.lock().unwrap());
        let mut changed = 0usize;
        for c in &mut cfg.connections {
            if CLIS.contains(&c.provider.as_str()) {
                continue;
            }
            if let Some(target) = only_id {
                if c.id != target {
                    continue;
                }
            }
            changed += c.billing.apply_catalog(&c.provider, &cat);
        }
        if changed > 0 {
            save(s, Arc::new(cfg)).await?;
        }
        changed
    };
    Ok(updated)
}

pub async fn refresh_prices(s: App) {
    if let Err((_, msg)) = fetch_and_apply(&s, true, None).await {
        eprintln!("Initial model price sync skipped: {msg}");
    }
    loop {
        tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
        if let Err((_, msg)) = fetch_and_apply(&s, true, None).await {
            eprintln!("Model price refresh failed: {msg}");
        }
    }
}

#[derive(Deserialize)]
pub struct ResolveQuery {
    pub model: String,
    #[serde(default)]
    pub provider: String,
}

pub async fn resolve_handler(
    h: HeaderMap,
    axum::extract::Query(q): axum::extract::Query<ResolveQuery>,
) -> Result<Json<Value>, Failure> {
    management(&h)?;
    let model = q.model.trim();
    if model.is_empty() {
        return Ok(Json(json!({ "model": model, "price": Value::Null })));
    }
    // Ensure catalog is populated if possible.
    let empty = catalog().read().await.entries.is_empty();
    if empty {
        if let Some(url) = prices_url() {
            if let Ok(client) = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
            {
                if let Ok(resp) = client.get(&url).send().await {
                    if resp.status().is_success() {
                        if let Ok(bytes) = resp.bytes().await {
                            let entries = parse_openrouter_catalog(&bytes);
                            if !entries.is_empty() {
                                let mut cat = catalog().write().await;
                                cat.entries = entries;
                                cat.updated_at = now();
                            }
                        }
                    }
                }
            }
        }
    }
    let price = catalog().read().await.resolve(model, &q.provider);
    Ok(Json(json!({ "model": model, "price": price })))
}

#[derive(Default)]
struct Meter {
    model: String,
    tokens: Tokens,
    found: bool,
    terminal: bool,
    recorded: bool,
    buffer: Vec<u8>,
    skipping: bool,
}
impl Meter {
    fn parse(&mut self) {
        let raw = self.buffer.strip_prefix(b"data:").unwrap_or(&self.buffer);
        if raw.trim_ascii() == b"[DONE]" {
            self.terminal = true;
            return;
        }
        let Ok(value) = serde_json::from_slice::<Value>(raw) else {
            return;
        };
        self.terminal |= matches!(
            value["type"].as_str(),
            Some("message_stop" | "response.completed" | "response.incomplete")
        );
        let data = value
            .get("message")
            .or_else(|| value.get("response"))
            .unwrap_or(&value);
        if self.model.is_empty() {
            if let Some(id) = data["model"].as_str().filter(|s| routing::valid_model(s)) {
                self.model = id.into();
            }
        }
        let u = &data["usage"];
        let t = &mut self.tokens;
        if let Some(n) = u["input_tokens"]
            .as_u64()
            .or_else(|| u["prompt_tokens"].as_u64())
        {
            self.found = true;
            let cached = u["input_tokens_details"]["cached_tokens"]
                .as_u64()
                .or_else(|| u["prompt_tokens_details"]["cached_tokens"].as_u64())
                .unwrap_or(0)
                .min(n);
            t.input = n - cached;
            t.cached = u["cache_read_input_tokens"].as_u64().unwrap_or(cached);
            t.write = u["cache_creation_input_tokens"].as_u64().unwrap_or(0);
        }
        if let Some(n) = u["output_tokens"]
            .as_u64()
            .or_else(|| u["completion_tokens"].as_u64())
        {
            self.found = true;
            t.output = n;
        }
    }
    fn feed(&mut self, bytes: &[u8], sse: bool) {
        for part in bytes.split_inclusive(|b| sse && *b == b'\n') {
            if self.buffer.len() + part.len() > 32 * 1024 * 1024 {
                self.skipping = true;
            }
            if !self.skipping {
                self.buffer.extend_from_slice(part);
            }
            if sse && part.ends_with(b"\n") {
                if !self.skipping && self.buffer.starts_with(b"data:") {
                    self.parse();
                }
                self.buffer.clear();
                self.skipping = false;
            }
        }
    }
}

// Observe the upstream protocol before either compatibility adapter rewrites usage.
pub fn observe(
    s: App,
    endpoint_id: Option<String>,
    client_key_id: Option<String>,
    provider: String,
    model: String,
    response: reqwest::Response,
) -> reqwest::Response {
    let sse = response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream"));
    let response: axum::http::Response<reqwest::Body> = response.into();
    let (parts, body) = response.into_parts();
    let stream = reqwest::Response::from(axum::http::Response::new(body)).bytes_stream();
    let meter = Meter {
        model,
        ..Default::default()
    };
    let tracked = futures_util::stream::unfold(
        (stream, meter, s, endpoint_id, client_key_id, provider),
        move |(mut stream, mut meter, s, endpoint_id, client_key_id, provider)| async move {
            let chunk = stream.next().await;
            if let Some(Ok(bytes)) = &chunk {
                meter.feed(bytes, sse);
            } else if chunk.is_none() && !meter.skipping && !meter.buffer.is_empty() {
                meter.parse();
            }
            // Protocol adapters can stop reading at the final event before HTTP EOF.
            let should_record = (chunk.is_none() || meter.terminal)
                && !meter.recorded
                && (client_key_id.is_some() || (meter.found && !meter.model.is_empty()));
            if should_record {
                meter.recorded = true;
                let auto_price = {
                    let _guard = s.edit.lock().await;
                    let mut cfg = Config::clone(&s.config.lock().unwrap());
                    let mut missing_model = None;
                    let mut changed = false;
                    let now_ms = now();
                    let tokens = std::mem::take(&mut meter.tokens);
                    let mut resolved_price: Option<Price> = None;
                    if let Some(ref id) = endpoint_id {
                        if let Some(c) = cfg.connections.iter_mut().find(|c| c.id == *id) {
                            if !meter.model.is_empty() {
                                if let Some(p) = c.billing.prices.get(&meter.model) {
                                    resolved_price = Some(p.clone());
                                } else {
                                    let target = norm_key(&meter.model);
                                    if let Some((_, p)) = c
                                        .billing
                                        .prices
                                        .iter()
                                        .find(|(k, _)| norm_key(k) == target)
                                    {
                                        resolved_price = Some(p.clone());
                                    } else if let Ok(cat) = catalog().try_read() {
                                        if let Some(resolved) =
                                            cat.resolve(&meter.model, &c.provider)
                                        {
                                            resolved_price = Some(resolved.clone());
                                            if meter.found {
                                                c.billing
                                                    .prices
                                                    .insert(meter.model.clone(), resolved);
                                            }
                                        } else if meter.found && cat.entries.is_empty() {
                                            missing_model = Some(meter.model.clone());
                                        }
                                    }
                                }
                            }
                            if meter.found && !meter.model.is_empty() {
                                c.billing.record(
                                    meter.model.clone(),
                                    tokens.clone(),
                                    now_ms / 86400000,
                                );
                                changed = true;
                            }
                        }
                    }
                    if resolved_price.is_none() && !meter.model.is_empty() {
                        if let Ok(cat) = catalog().try_read() {
                            resolved_price = cat.resolve(&meter.model, &provider);
                        }
                    }
                    if let Some(ref kid) = client_key_id {
                        let cost_usd = if meter.found {
                            resolved_price
                                .as_ref()
                                .map_or(0.0, |p| p.cost(tokens.input, tokens.output, tokens.cached, tokens.write))
                        } else {
                            0.0
                        };
                        if let Some(has_tpm) = api_keys::apply_usage(
                            &mut cfg.client_keys,
                            kid,
                            tokens.input,
                            tokens.output,
                            tokens.cached,
                            tokens.write,
                            cost_usd,
                            now_ms,
                        ) {
                            changed = true;
                            if has_tpm {
                                let total_tokens = tokens
                                    .input
                                    .saturating_add(tokens.output)
                                    .saturating_add(tokens.cached)
                                    .saturating_add(tokens.write);
                                s.key_rate_limits
                                    .lock()
                                    .unwrap()
                                    .record_tokens(kid, total_tokens, now_ms);
                            }
                        }
                    }
                    if changed && save(&s, Arc::new(cfg)).await.is_err() {
                        eprintln!("Could not save API usage");
                    }
                    missing_model
                };
                if auto_price.is_some() {
                    let app = s.clone();
                    tokio::spawn(async move {
                        let _ = fetch_and_apply(&app, false, None).await;
                    });
                }
            }
            chunk.map(|item| (item, (stream, meter, s, endpoint_id, client_key_id, provider)))
        },
    );
    axum::http::Response::from_parts(parts, reqwest::Body::wrap_stream(tracked)).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_catalog() -> PriceCatalog {
        let raw = serde_json::json!({
            "data": [
                {
                    "id": "openai/gpt-4o",
                    "pricing": { "prompt": "0.0000025", "completion": "0.00001", "input_cache_read": "0.00000125" }
                },
                {
                    "id": "anthropic/claude-3.5-sonnet",
                    "pricing": { "prompt": "0.000003", "completion": "0.000015", "input_cache_read": "0.0000003", "input_cache_write": "0.00000375" }
                },
                {
                    "id": "anthropic/claude-sonnet-4.5",
                    "pricing": { "prompt": "0.000003", "completion": "0.000015" }
                },
                {
                    "id": "deepseek/deepseek-chat",
                    "pricing": { "prompt": "0.00000027", "completion": "0.0000011" }
                },
                {
                    "id": "deepseek/deepseek-chat:free",
                    "pricing": { "prompt": "0", "completion": "0" }
                },
                {
                    "id": "google/gemini-2.5-pro",
                    "pricing": { "prompt": "0.00000125", "completion": "0.00001" }
                },
                {
                    "id": "openrouter/auto",
                    "pricing": { "prompt": "-1", "completion": "-1" }
                }
            ]
        });
        PriceCatalog {
            entries: parse_openrouter_catalog(raw.to_string().as_bytes()),
            updated_at: 1,
        }
    }

    #[test]
    fn resolves_exact_normalized_date_and_prefix_models() {
        let cat = sample_catalog();
        // Exact match
        let p = cat.resolve("openai/gpt-4o", "openai").unwrap();
        assert_eq!(p.input, 2.5);
        assert_eq!(p.output, 10.0);
        assert_eq!(p.cached, Some(1.25));
        assert!(p.auto);
        assert_eq!(p.matched_id.as_deref(), Some("openai/gpt-4o"));

        // Date-suffixed OpenAI snapshot
        let p = cat.resolve("gpt-4o-2024-11-20", "openai").unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("openai/gpt-4o"));

        // Date-suffixed Anthropic snapshot with dots vs dashes
        let p = cat
            .resolve("claude-3-5-sonnet-20241022", "anthropic")
            .unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("anthropic/claude-3.5-sonnet"));
        assert_eq!(p.write, Some(3.75));

        // Latest alias + dashed minor version
        let p = cat
            .resolve("claude-sonnet-4-5-20250929", "anthropic")
            .unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("anthropic/claude-sonnet-4.5"));

        // Prefers paid entry over :free when query doesn't ask for :free
        let p = cat.resolve("deepseek-chat", "openai").unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("deepseek/deepseek-chat"));
        assert_eq!(p.input, 0.27);

        // Matches :free when explicitly requested
        let p = cat
            .resolve("deepseek/deepseek-chat:free", "openai")
            .unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("deepseek/deepseek-chat:free"));
        assert_eq!(p.input, 0.0);

        // Strips preview + date suffix
        let p = cat
            .resolve("gemini-2.5-pro-preview-06-05", "openai")
            .unwrap();
        assert_eq!(p.matched_id.as_deref(), Some("google/gemini-2.5-pro"));

        // Rejects dynamic -1 pricing
        assert!(cat.resolve("openrouter/auto", "openai").is_none());
    }

    #[test]
    fn apply_catalog_keeps_manual_prices() {
        let cat = sample_catalog();
        let mut billing = Billing::default();
        billing.record("gpt-4o".into(), Tokens::default(), 1);
        billing.record("claude-3-5-sonnet-20241022".into(), Tokens::default(), 1);
        billing
            .price(
                "gpt-4o".into(),
                Some(Price {
                    input: 9.9,
                    output: 19.9,
                    cached: None,
                    write: None,
                    auto: false,
                    matched_id: None,
                }),
            )
            .unwrap();

        let updated = billing.apply_catalog("openai", &cat);
        assert_eq!(updated, 1);
        assert_eq!(billing.prices["gpt-4o"].input, 9.9);
        assert!(!billing.prices["gpt-4o"].auto);
        assert_eq!(
            billing.prices["claude-3-5-sonnet-20241022"]
                .matched_id
                .as_deref(),
            Some("anthropic/claude-3.5-sonnet")
        );
        assert!(billing.prices["claude-3-5-sonnet-20241022"].auto);
    }
}
