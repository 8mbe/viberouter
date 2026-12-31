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
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub write: u64,
    pub requests: u64,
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

pub fn validate_balance(value: Option<f64>) -> Result<(), Failure> {
    if value.is_some_and(|v| !(0.0..=1e12).contains(&v)) {
        return Err(fail(
            Code::BAD_REQUEST,
            "Enter a nonnegative USD balance up to one trillion.",
        ));
    }
    Ok(())
}

pub fn spend_of(period: &HashMap<String, Tokens>, prices: &HashMap<String, Price>) -> f64 {
    let total: f64 = period
        .iter()
        .filter_map(|(id, t)| {
            let p = prices.get(id)?;
            Some(p.cost(t.input, t.output, t.cached, t.write))
        })
        .sum();
    if total == 0.0 { 0.0 } else { total }
}

pub fn missing_prices_of(
    period: &HashMap<String, Tokens>,
    prices: &HashMap<String, Price>,
) -> bool {
    period.keys().any(|id| !prices.contains_key(id))
}

pub fn total_requests(totals: &HashMap<String, Tokens>) -> u64 {
    totals.values().map(|t| t.requests).sum()
}

pub fn record_into(
    totals: &mut HashMap<String, Tokens>,
    period: &mut HashMap<String, Tokens>,
    days: &mut BTreeMap<u64, HashMap<String, Tokens>>,
    has_balance: bool,
    id: String,
    t: Tokens,
    day: u64,
) {
    totals.entry(id.clone()).or_default().add(&t);
    if has_balance {
        period.entry(id.clone()).or_default().add(&t);
    }
    days.entry(day).or_default().entry(id).or_default().add(&t);
    days.retain(|d, _| d.saturating_add(30) > day);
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

#[allow(clippy::too_many_arguments)]
pub fn estimate_cost(
    endpoint_prices: Option<&HashMap<String, Price>>,
    model: &str,
    provider: &str,
    input: u64,
    output: u64,
    cached: u64,
    write: u64,
) -> Option<f64> {
    resolve_price(endpoint_prices, model, provider).map(|p| p.cost(input, output, cached, write))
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
        validate_balance(value)?;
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
        missing_prices_of(&self.period, &self.prices)
    }
    pub fn spent(&self) -> f64 {
        spend_of(&self.period, &self.prices)
    }
    fn record(&mut self, id: String, t: Tokens, day: u64) {
        record_into(
            &mut self.totals,
            &mut self.period,
            &mut self.days,
            self.balance.is_some(),
            id,
            t,
            day,
        );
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

const MAX_ERROR_BUF: usize = 4096;

pub struct ObserveConfig {
    pub s: App,
    pub endpoint_id: Option<String>,
    pub api_key_id: Option<String>,
    pub client_key_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub record_billing: bool,
    pub log_id: Option<u64>,
    pub start: std::time::Instant,
    pub is_success: bool,
    pub is_count_tokens: bool,
    pub is_stream: bool,
    pub footer_enabled: bool,
    pub footer_template: Option<String>,
    pub footer_provider: String,
    pub footer_account: String,
    pub footer_account_id: Option<String>,
    pub footer_strategy: Option<String>,
    pub ttfb_ms: Option<f64>,
}

struct Meter {
    model: String,
    tokens: Tokens,
    reasoning_tokens: u64,
    found: bool,
    terminal: bool,
    billing_recorded: bool,
    log_finalized: bool,
    buffer: Vec<u8>,
    skipping: bool,
    start: std::time::Instant,
    first_token_ms: Option<f64>,
    chunks: u32,
    response_bytes: u64,
    finish_reason: Option<String>,
    error: Option<String>,
    error_buf: Vec<u8>,
    is_success: bool,
    is_count_tokens: bool,
    is_stream: bool,
}

impl Default for Meter {
    fn default() -> Self {
        Self {
            model: String::new(),
            tokens: Tokens::default(),
            reasoning_tokens: 0,
            found: false,
            terminal: false,
            billing_recorded: false,
            log_finalized: false,
            buffer: Vec::new(),
            skipping: false,
            start: std::time::Instant::now(),
            first_token_ms: None,
            chunks: 0,
            response_bytes: 0,
            finish_reason: None,
            error: None,
            error_buf: Vec::new(),
            is_success: true,
            is_count_tokens: false,
            is_stream: false,
        }
    }
}

impl Meter {
    fn record_chunk_delta(&mut self) {
        if self.first_token_ms.is_none() {
            self.first_token_ms = Some(self.start.elapsed().as_micros() as f64 / 1000.0);
        }
        self.chunks = self.chunks.saturating_add(1);
    }

    fn set_error(&mut self, msg: &str) {
        if self.error.is_none() {
            let truncated = logs::truncate_error(msg);
            if !truncated.is_empty() {
                self.error = Some(truncated);
            }
        }
    }

    fn parse(&mut self) {
        let raw = self.buffer.strip_prefix(b"data:").unwrap_or(&self.buffer);
        if raw.trim_ascii() == b"[DONE]" {
            self.terminal = true;
            return;
        }
        let Ok(value) = serde_json::from_slice::<Value>(raw) else {
            return;
        };
        let ev_type = value["type"].as_str();
        self.terminal |= matches!(
            ev_type,
            Some(
                "message_stop"
                    | "response.completed"
                    | "response.incomplete"
                    | "response.failed"
                    | "error"
            )
        );
        match ev_type {
            Some("error") => {
                if self.finish_reason.is_none() {
                    self.finish_reason = Some("error".into());
                }
                if let Some(msg) = value
                    .pointer("/error/message")
                    .or_else(|| value.pointer("/error/detail"))
                    .or_else(|| value.get("message"))
                    .or_else(|| value.get("error"))
                    .and_then(Value::as_str)
                {
                    self.set_error(msg);
                }
            }
            Some("response.failed") => {
                if self.finish_reason.is_none() {
                    self.finish_reason = Some("failed".into());
                }
                if let Some(msg) = value
                    .pointer("/response/error/message")
                    .or_else(|| value.pointer("/error/message"))
                    .or_else(|| value.get("message"))
                    .and_then(Value::as_str)
                {
                    self.set_error(msg);
                }
            }
            Some("content_block_delta") => {
                let d = &value["delta"];
                let has_delta = ["text", "thinking", "partial_json"]
                    .iter()
                    .any(|k| d[*k].as_str().is_some_and(|s| !s.is_empty()));
                if has_delta {
                    self.record_chunk_delta();
                }
            }
            Some(
                "response.output_text.delta"
                | "response.refusal.delta"
                | "response.function_call_arguments.delta"
                | "response.reasoning_text.delta"
                | "response.reasoning_summary_text.delta"
                | "response.audio.delta"
                | "response.audio_transcript.delta",
            ) => {
                if value["delta"].as_str().is_some_and(|s| !s.is_empty()) {
                    self.record_chunk_delta();
                }
            }
            Some("message_delta") => {
                if let Some(reason) = value
                    .pointer("/delta/stop_reason")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    self.finish_reason = Some(reason.into());
                }
            }
            None => {
                if value.get("error").is_some_and(|e| !e.is_null()) && value["choices"].is_null() {
                    if let Some(msg) = value
                        .pointer("/error/message")
                        .or_else(|| value.get("message"))
                        .or_else(|| value.get("error"))
                        .and_then(Value::as_str)
                    {
                        self.set_error(msg);
                    }
                    if self.is_stream && self.finish_reason.is_none() {
                        self.finish_reason = Some("error".into());
                        self.terminal = true;
                    }
                }
            }
            _ => {}
        }

        if let Some(choices) = value["choices"].as_array() {
            let has_delta = choices.iter().any(|c| {
                let d = &c["delta"];
                ["content", "refusal", "reasoning", "reasoning_content"]
                    .iter()
                    .any(|k| d[*k].as_str().is_some_and(|s| !s.is_empty()))
                    || d["tool_calls"].as_array().is_some_and(|a| !a.is_empty())
            });
            if has_delta {
                self.record_chunk_delta();
            }
            if let Some(reason) = choices
                .first()
                .and_then(|c| c["finish_reason"].as_str())
                .filter(|s| !s.is_empty())
            {
                self.finish_reason = Some(reason.into());
            }
        }

        if let Some(reason) = value["stop_reason"].as_str().filter(|s| !s.is_empty()) {
            self.finish_reason = Some(reason.into());
        }

        let data = value
            .get("message")
            .or_else(|| value.get("response"))
            .unwrap_or(&value);

        if matches!(ev_type, Some("response.incomplete" | "response.completed"))
            || data["object"].as_str() == Some("response")
        {
            if let Some(reason) = data
                .pointer("/incomplete_details/reason")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.finish_reason = Some(reason.into());
            } else if ev_type == Some("response.incomplete") {
                if self.finish_reason.is_none() {
                    self.finish_reason = Some("incomplete".into());
                }
            } else if data["status"].as_str() == Some("failed") {
                self.finish_reason = Some("failed".into());
                if let Some(msg) = data
                    .pointer("/error/message")
                    .or_else(|| data.get("error"))
                    .and_then(Value::as_str)
                {
                    self.set_error(msg);
                }
            } else if data["output"].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some("function_call" | "custom_tool_call")
                    )
                })
            }) {
                self.finish_reason = Some("tool_calls".into());
            } else if let Some(status) = data["status"].as_str().filter(|s| !s.is_empty()) {
                if self.finish_reason.is_none() || ev_type == Some("response.completed") {
                    self.finish_reason = Some(status.into());
                }
            }
        }

        if self.model.is_empty() {
            if let Some(id) = data["model"].as_str().filter(|s| routing::valid_model(s)) {
                self.model = id.into();
            }
        }
        let u = &data["usage"];
        let t = &mut self.tokens;
        if self.is_count_tokens && u.is_null() {
            if let Some(n) = value["input_tokens"].as_u64() {
                self.found = true;
                t.input = n;
            }
        }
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
            t.cached = u["cache_read_input_tokens"].as_u64().unwrap_or(cached);
            let detail_write = u["input_tokens_details"]["cache_write_tokens"]
                .as_u64()
                .or_else(|| u["prompt_tokens_details"]["cache_write_tokens"].as_u64())
                .or_else(|| u["input_tokens_details"]["cache_creation_input_tokens"].as_u64())
                .or_else(|| u["prompt_tokens_details"]["cache_creation_input_tokens"].as_u64());
            let top_write = u["cache_creation_input_tokens"].as_u64();
            if let Some(w) = top_write.filter(|&w| w > 0) {
                t.input = n - cached;
                t.write = w;
            } else if let Some(w) = detail_write {
                let write_in_total = w.min(n - cached);
                t.input = n - cached - write_in_total;
                t.write = w;
            } else {
                t.input = n - cached;
                t.write = top_write
                    .or_else(|| u["cache_write_tokens"].as_u64())
                    .unwrap_or(0);
            }
        }
        if let Some(n) = u["output_tokens"]
            .as_u64()
            .or_else(|| u["completion_tokens"].as_u64())
        {
            self.found = true;
            t.output = n;
        }
        if let Some(r) = u
            .pointer("/output_tokens_details/reasoning_tokens")
            .or_else(|| u.pointer("/completion_tokens_details/reasoning_tokens"))
            .and_then(Value::as_u64)
        {
            self.reasoning_tokens = r;
        }
    }

    fn feed(&mut self, bytes: &[u8], sse: bool) {
        self.response_bytes = self.response_bytes.saturating_add(bytes.len() as u64);
        if !self.is_success {
            let remaining = MAX_ERROR_BUF.saturating_sub(self.error_buf.len());
            if remaining > 0 {
                let take = bytes.len().min(remaining);
                self.error_buf.extend_from_slice(&bytes[..take]);
            }
            return;
        }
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

    fn finish_eof(&mut self) {
        if !self.is_success {
            if self.error.is_none() && !self.error_buf.is_empty() {
                self.error = logs::extract_error_message(&self.error_buf);
            }
            return;
        }
        if !self.skipping && !self.buffer.is_empty() {
            self.parse();
            self.buffer.clear();
        }
    }

    fn build_finalize(
        &mut self,
        elapsed_ms: f64,
        cost_usd: Option<f64>,
        stream_error: Option<String>,
        dropped: bool,
    ) -> logs::LogFinalize {
        if !self.is_success && self.error.is_none() && !self.error_buf.is_empty() {
            self.error = logs::extract_error_message(&self.error_buf);
        }
        let had_stream_error = stream_error.is_some();
        if self.error.is_none() {
            self.error = stream_error.map(|e| logs::truncate_error(&e));
        }
        let finish_reason = if self.finish_reason.is_some() {
            self.finish_reason.clone()
        } else if dropped && self.is_stream && self.is_success && !self.terminal {
            Some("cancelled".into())
        } else if had_stream_error {
            Some("error".into())
        } else {
            None
        };
        let has_out = self.found && !self.is_count_tokens;
        logs::LogFinalize {
            status: None,
            ms: elapsed_ms,
            model: (!self.model.is_empty()).then(|| self.model.clone()),
            ttft_ms: self.first_token_ms,
            input_tokens: self.found.then_some(self.tokens.input),
            output_tokens: has_out.then_some(self.tokens.output),
            cached_tokens: (self.found && self.tokens.cached > 0).then_some(self.tokens.cached),
            cache_write_tokens: (self.found && self.tokens.write > 0).then_some(self.tokens.write),
            reasoning_tokens: (self.reasoning_tokens > 0).then_some(self.reasoning_tokens),
            cost_usd: has_out.then_some(cost_usd).flatten(),
            finish_reason,
            error: self.error.clone(),
            chunks: (self.is_stream || self.chunks > 0).then_some(self.chunks),
            response_bytes: Some(self.response_bytes),
        }
    }
}

struct ObserverState {
    meter: Meter,
    s: App,
    endpoint_id: Option<String>,
    api_key_id: Option<String>,
    client_key_id: Option<String>,
    provider: String,
    record_billing: bool,
    log_id: Option<u64>,
    footer: Option<stream_footer::SseFooterTransformer>,
    footer_template: Option<String>,
    footer_provider: String,
    footer_account: String,
    footer_account_id: Option<String>,
    footer_strategy: Option<String>,
    ttfb_ms: Option<f64>,
}

impl ObserverState {
    fn build_footer_text(&self) -> String {
        let Some(template) = self.footer_template.as_deref() else {
            return String::new();
        };
        let elapsed_ms = self.meter.start.elapsed().as_micros() as f64 / 1000.0;
        let ttft_ms = self.meter.first_token_ms;
        let input_tokens = self.meter.found.then_some(self.meter.tokens.input);
        let output_tokens = (self.meter.found && !self.meter.is_count_tokens)
            .then_some(self.meter.tokens.output);
        let cached_tokens = (self.meter.found && self.meter.tokens.cached > 0)
            .then_some(self.meter.tokens.cached);
        let tps = output_tokens.filter(|&o| o > 0).and_then(|out| {
            let gen_ms = match ttft_ms {
                Some(t) if elapsed_ms > t + 1.0 => elapsed_ms - t,
                _ => elapsed_ms,
            };
            (gen_ms > 0.0).then_some(out as f64 / (gen_ms / 1000.0))
        });
        let cost_usd = self.resolve_cost_sync();
        let (quota_5h, quota_week, quota_summary) = stream_footer::lookup_quota(
            &self.s,
            self.footer_account_id.as_deref(),
            &self.provider,
        );
        let ctx = stream_footer::FooterContext {
            provider: self.footer_provider.clone(),
            account: self.footer_account.clone(),
            model: self.meter.model.clone(),
            strategy: self.footer_strategy.clone(),
            ttfb_ms: self.ttfb_ms,
            ttft_ms,
            elapsed_ms,
            tps,
            input_tokens,
            output_tokens,
            cached_tokens,
            cost_usd,
            quota_5h,
            quota_week,
            quota_summary,
        };
        stream_footer::render(template, &ctx)
    }

    fn resolve_cost_sync(&self) -> Option<f64> {
        if !self.meter.found || self.meter.is_count_tokens || self.meter.model.is_empty() {
            return None;
        }
        let tokens = &self.meter.tokens;
        let endpoint_price = self.endpoint_id.as_deref().and_then(|eid| {
            let cfg = self.s.config.try_lock().ok()?;
            let c = cfg.connections.iter().find(|c| c.id == eid)?;
            let model = self.meter.model.trim();
            if let Some(p) = c.billing.prices.get(model) {
                return Some(p.clone());
            }
            let target = norm_key(model);
            c.billing
                .prices
                .iter()
                .find(|(k, _)| norm_key(k) == target)
                .map(|(_, p)| p.clone())
        });
        let price = endpoint_price.or_else(|| {
            catalog()
                .try_read()
                .ok()
                .and_then(|cat| cat.resolve(self.meter.model.trim(), &self.provider))
        })?;
        Some(price.cost(tokens.input, tokens.output, tokens.cached, tokens.write))
    }

    fn finalize_log(&mut self, cost_usd: Option<f64>, stream_error: Option<String>, dropped: bool) {
        if self.meter.log_finalized {
            return;
        }
        self.meter.log_finalized = true;
        let Some(log_id) = self.log_id else {
            return;
        };
        let elapsed_ms = self.meter.start.elapsed().as_micros() as f64 / 1000.0;
        let update = self
            .meter
            .build_finalize(elapsed_ms, cost_usd, stream_error, dropped);
        update_log(&self.s, log_id, update);
    }
}

impl Drop for ObserverState {
    fn drop(&mut self) {
        if !self.meter.log_finalized && self.log_id.is_some() {
            let cost_usd = self.resolve_cost_sync();
            self.finalize_log(cost_usd, None, true);
        }
    }
}

// Observe the upstream protocol before either compatibility adapter rewrites usage.
pub fn observe(cfg: ObserveConfig, response: reqwest::Response) -> reqwest::Response {
    let sse = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("text/event-stream"));
    let is_identity_encoding = response
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|v| {
            let trimmed = v.trim();
            trimmed.is_empty() || trimmed.eq_ignore_ascii_case("identity")
        });
    let active_footer =
        sse && cfg.is_success && cfg.footer_enabled && is_identity_encoding;
    let is_stream = cfg.is_stream || sse;
    let response: axum::http::Response<reqwest::Body> = response.into();
    let (mut parts, body) = response.into_parts();
    if active_footer {
        parts.headers.remove(header::CONTENT_LENGTH);
    }
    let stream = reqwest::Response::from(axum::http::Response::new(body)).bytes_stream();
    let meter = Meter {
        model: cfg.model,
        start: cfg.start,
        is_success: cfg.is_success,
        is_count_tokens: cfg.is_count_tokens,
        is_stream,
        ..Default::default()
    };
    let state = ObserverState {
        meter,
        s: cfg.s,
        endpoint_id: cfg.endpoint_id,
        api_key_id: cfg.api_key_id,
        client_key_id: cfg.client_key_id,
        provider: cfg.provider,
        record_billing: cfg.record_billing,
        log_id: cfg.log_id,
        footer: active_footer.then(stream_footer::SseFooterTransformer::new),
        footer_template: active_footer.then_some(cfg.footer_template).flatten(),
        footer_provider: cfg.footer_provider,
        footer_account: cfg.footer_account,
        footer_account_id: cfg.footer_account_id,
        footer_strategy: cfg.footer_strategy,
        ttfb_ms: cfg.ttfb_ms,
    };
    let tracked = futures_util::stream::unfold(
        (stream, state, false),
        move |(mut stream, mut state, mut finished)| async move {
            loop {
                if finished {
                    return None;
                }
                let chunk = stream.next().await;
                let mut stream_error = None;
                let out_item: Option<Result<axum::body::Bytes, reqwest::Error>> = match chunk {
                    Some(Ok(bytes)) => {
                        state.meter.feed(&bytes, sse);
                        if let Some(mut tf) = state.footer.take() {
                            let mut transformed = tf.push(&bytes, || state.build_footer_text());
                            if state.meter.terminal {
                                transformed.extend(tf.finish(|| state.build_footer_text()));
                            }
                            state.footer = Some(tf);
                            if !transformed.is_empty() {
                                Some(Ok(axum::body::Bytes::from(transformed)))
                            } else {
                                None
                            }
                        } else {
                            Some(Ok(bytes))
                        }
                    }
                    Some(Err(err)) => {
                        stream_error = Some(err.to_string());
                        state.meter.finish_eof();
                        finished = true;
                        Some(Err(err))
                    }
                    None => {
                        state.meter.finish_eof();
                        finished = true;
                        if let Some(mut tf) = state.footer.take() {
                            let tail = tf.finish(|| state.build_footer_text());
                            if !tail.is_empty() {
                                Some(Ok(axum::body::Bytes::from(tail)))
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    }
                };
                // Protocol adapters can stop reading at the final event before HTTP EOF.
                let done = finished || state.meter.terminal || stream_error.is_some();
                if done {
                    finished = true;
                    let should_bill = state.record_billing
                        && !state.meter.billing_recorded
                        && (state.client_key_id.is_some()
                            || (state.meter.found && !state.meter.model.is_empty()));
                    let mut resolved_cost = None;
                    if should_bill {
                        state.meter.billing_recorded = true;
                        let (auto_price, cost) = {
                            let _guard = state.s.edit.lock().await;
                            let mut cfg = Config::clone(&state.s.config.lock().unwrap());
                            let mut missing_model = None;
                            let mut changed = false;
                            let now_ms = now();
                            let tokens = state.meter.tokens.clone();
                            let mut resolved_price: Option<Price> = None;
                            if let Some(ref id) = state.endpoint_id {
                                if let Some(c) = cfg.connections.iter_mut().find(|c| c.id == *id) {
                                    if !state.meter.model.is_empty() {
                                        if let Some(p) = c.billing.prices.get(&state.meter.model) {
                                            resolved_price = Some(p.clone());
                                        } else {
                                            let target = norm_key(&state.meter.model);
                                            if let Some((_, p)) = c
                                                .billing
                                                .prices
                                                .iter()
                                                .find(|(k, _)| norm_key(k) == target)
                                            {
                                                resolved_price = Some(p.clone());
                                            } else if let Ok(cat) = catalog().try_read() {
                                                if let Some(resolved) =
                                                    cat.resolve(&state.meter.model, &c.provider)
                                                {
                                                    resolved_price = Some(resolved.clone());
                                                    if state.meter.found {
                                                        c.billing.prices.insert(
                                                            state.meter.model.clone(),
                                                            resolved,
                                                        );
                                                    }
                                                } else if state.meter.found && cat.entries.is_empty() {
                                                    missing_model = Some(state.meter.model.clone());
                                                }
                                            }
                                        }
                                    }
                                    if state.meter.found && !state.meter.model.is_empty() {
                                        let day = now_ms / 86400000;
                                        c.billing.record(
                                            state.meter.model.clone(),
                                            tokens.clone(),
                                            day,
                                        );
                                        if let Some(ref akid) = state.api_key_id {
                                            if let Some(entry) =
                                                c.keys.iter_mut().find(|k| k.id == *akid)
                                            {
                                                record_into(
                                                    &mut entry.totals,
                                                    &mut entry.period,
                                                    &mut entry.days,
                                                    entry.balance.is_some(),
                                                    state.meter.model.clone(),
                                                    tokens.clone(),
                                                    day,
                                                );
                                            }
                                        }
                                        changed = true;
                                    }
                                }
                            }
                            if resolved_price.is_none() && !state.meter.model.is_empty() {
                                if let Ok(cat) = catalog().try_read() {
                                    resolved_price = cat.resolve(&state.meter.model, &state.provider);
                                }
                            }
                            let computed_cost = if state.meter.found {
                                resolved_price.as_ref().map(|p| {
                                    p.cost(tokens.input, tokens.output, tokens.cached, tokens.write)
                                })
                            } else {
                                None
                            };
                            if let Some(ref kid) = state.client_key_id {
                                let cost_usd = computed_cost.unwrap_or(0.0);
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
                                        state.s.key_rate_limits.lock().unwrap().record_tokens(
                                            kid,
                                            total_tokens,
                                            now_ms,
                                        );
                                    }
                                }
                            }
                            if changed && save(&state.s, Arc::new(cfg)).await.is_err() {
                                eprintln!("Could not save API usage");
                            }
                            (missing_model, computed_cost)
                        };
                        resolved_cost = cost;
                        if auto_price.is_some() {
                            let app = state.s.clone();
                            tokio::spawn(async move {
                                let _ = fetch_and_apply(&app, false, None).await;
                            });
                        }
                    } else if !state.meter.log_finalized {
                        resolved_cost = state.resolve_cost_sync();
                    }
                    state.finalize_log(resolved_cost, stream_error, false);
                }
                if let Some(item) = out_item {
                    return Some((item, (stream, state, finished)));
                }
                if finished {
                    return None;
                }
            }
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

    #[test]
    fn meter_parses_anthropic_sse() {
        let mut m = Meter {
            is_stream: true,
            ..Default::default()
        };
        m.feed(
            b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-4-5\",\"usage\":{\"input_tokens\":120,\"cache_read_input_tokens\":30,\"cache_creation_input_tokens\":10}}}\n\n",
            true,
        );
        assert!(m.first_token_ms.is_none());
        m.feed(
            b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}\n\n",
            true,
        );
        assert!(m.first_token_ms.is_some());
        assert_eq!(m.chunks, 1);
        m.feed(
            b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"\"}}\n\n",
            true,
        );
        assert_eq!(m.chunks, 1);
        m.feed(
            b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n",
            true,
        );
        assert_eq!(m.chunks, 2);
        m.feed(
            b"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":42}}\n\n",
            true,
        );
        m.feed(
            b"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            true,
        );
        assert!(m.terminal);
        assert!(m.found);
        assert_eq!(m.model, "claude-sonnet-4-5");
        assert_eq!(m.tokens.input, 120);
        assert_eq!(m.tokens.cached, 30);
        assert_eq!(m.tokens.write, 10);
        assert_eq!(m.tokens.output, 42);
        assert_eq!(m.finish_reason.as_deref(), Some("end_turn"));
        assert!(m.response_bytes > 0);
    }

    #[test]
    fn meter_parses_openai_chat_sse_and_reasoning() {
        let mut m = Meter {
            is_stream: true,
            ..Default::default()
        };
        m.feed(
            b"data: {\"model\":\"gpt-4o\",\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
            true,
        );
        assert!(m.first_token_ms.is_none());
        m.feed(
            b"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think\"}}]}\n\n",
            true,
        );
        assert!(m.first_token_ms.is_some());
        assert_eq!(m.chunks, 1);
        m.feed(
            b"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\"}]}}]}\n\n",
            true,
        );
        assert_eq!(m.chunks, 2);
        m.feed(
            b"data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":30,\"prompt_tokens_details\":{\"cached_tokens\":20,\"cache_write_tokens\":15},\"completion_tokens_details\":{\"reasoning_tokens\":12}}}\n\n",
            true,
        );
        m.feed(b"data: [DONE]\n\n", true);
        assert!(m.terminal);
        assert_eq!(m.model, "gpt-4o");
        assert_eq!(m.tokens.input, 65);
        assert_eq!(m.tokens.cached, 20);
        assert_eq!(m.tokens.write, 15);
        assert_eq!(m.tokens.output, 30);
        assert_eq!(m.reasoning_tokens, 12);
        assert_eq!(m.finish_reason.as_deref(), Some("tool_calls"));
    }

    #[test]
    fn meter_parses_openai_responses_sse_and_failed() {
        let mut m = Meter {
            is_stream: true,
            ..Default::default()
        };
        m.feed(
            b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
            true,
        );
        assert!(m.first_token_ms.is_some());
        assert_eq!(m.chunks, 1);
        m.feed(
            b"data: {\"type\":\"response.completed\",\"response\":{\"model\":\"gpt-5\",\"status\":\"completed\",\"output\":[{\"type\":\"function_call\"}],\"usage\":{\"input_tokens\":50,\"output_tokens\":25,\"input_tokens_details\":{\"cached_tokens\":10,\"cache_write_tokens\":8},\"output_tokens_details\":{\"reasoning_tokens\":5}}}}\n\n",
            true,
        );
        assert!(m.terminal);
        assert_eq!(m.model, "gpt-5");
        assert_eq!(m.tokens.input, 32);
        assert_eq!(m.tokens.cached, 10);
        assert_eq!(m.tokens.write, 8);
        assert_eq!(m.tokens.output, 25);
        assert_eq!(m.reasoning_tokens, 5);
        assert_eq!(m.finish_reason.as_deref(), Some("tool_calls"));

        let mut fail_m = Meter {
            is_stream: true,
            ..Default::default()
        };
        fail_m.feed(
            b"data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"overloaded\"}}}\n\n",
            true,
        );
        assert!(fail_m.terminal);
        assert_eq!(fail_m.finish_reason.as_deref(), Some("failed"));
        assert_eq!(fail_m.error.as_deref(), Some("overloaded"));

        let mut err_m = Meter {
            is_stream: true,
            ..Default::default()
        };
        err_m.feed(
            b"data: {\"type\":\"error\",\"error\":{\"message\":\"boom\"}}\n\n",
            true,
        );
        assert!(err_m.terminal);
        assert_eq!(err_m.finish_reason.as_deref(), Some("error"));
        assert_eq!(err_m.error.as_deref(), Some("boom"));
    }

    #[test]
    fn meter_parses_non_stream_json_and_count_tokens() {
        let mut m = Meter::default();
        let body = br#"{"model":"claude-3-5-sonnet","stop_reason":"max_tokens","usage":{"input_tokens":80,"output_tokens":128,"cache_read_input_tokens":40}}"#;
        m.feed(body, false);
        m.finish_eof();
        assert!(m.found);
        assert_eq!(m.model, "claude-3-5-sonnet");
        assert_eq!(m.tokens.input, 80);
        assert_eq!(m.tokens.cached, 40);
        assert_eq!(m.tokens.output, 128);
        assert_eq!(m.finish_reason.as_deref(), Some("max_tokens"));
        assert_eq!(m.response_bytes, body.len() as u64);

        let mut ct = Meter {
            is_count_tokens: true,
            ..Default::default()
        };
        ct.feed(br#"{"input_tokens":42}"#, false);
        ct.finish_eof();
        assert!(ct.found);
        assert_eq!(ct.tokens.input, 42);
        let fin = ct.build_finalize(12.0, None, None, false);
        assert_eq!(fin.input_tokens, Some(42));
        assert_eq!(fin.output_tokens, None);
        assert_eq!(fin.cost_usd, None);

        let mut err_body = Meter {
            is_success: false,
            ..Default::default()
        };
        err_body.feed(br#"{"error":{"message":"invalid api key"}}"#, false);
        err_body.finish_eof();
        let fin = err_body.build_finalize(15.0, None, None, false);
        assert_eq!(fin.error.as_deref(), Some("invalid api key"));
        assert!(fin.input_tokens.is_none());
    }
}
