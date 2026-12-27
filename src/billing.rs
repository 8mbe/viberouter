use super::*;
use futures_util::StreamExt;
use std::collections::BTreeMap;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Billing {
    pub balance: Option<f64>,
    pub prices: HashMap<String, Price>,
    totals: HashMap<String, Tokens>,
    period: HashMap<String, Tokens>,
    days: BTreeMap<u64, HashMap<String, Tokens>>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Price {
    input: f64,
    output: f64,
    cached: Option<f64>,
    write: Option<f64>,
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
        if let Some(p) = price {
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
            self.prices.insert(model, p);
        } else {
            self.prices.remove(&model);
        }
        Ok(())
    }
    pub fn missing_prices(&self) -> bool {
        self.period.keys().any(|id| !self.prices.contains_key(id))
    }
    pub fn spent(&self) -> f64 {
        self.period
            .iter()
            .filter_map(|(id, t)| {
                let p = self.prices.get(id)?;
                Some(
                    (t.input as f64 * p.input
                        + t.output as f64 * p.output
                        + t.cached as f64 * p.cached.unwrap_or(p.input)
                        + t.write as f64 * p.write.unwrap_or(p.input))
                        / 1e6,
                )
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
    id: String,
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
        (stream, meter, s, id),
        move |(mut stream, mut meter, s, id)| async move {
            let chunk = stream.next().await;
            if let Some(Ok(bytes)) = &chunk {
                meter.feed(bytes, sse);
            } else if chunk.is_none() && !meter.skipping && !meter.buffer.is_empty() {
                meter.parse();
            }
            // Protocol adapters can stop reading at the final event before HTTP EOF.
            if (chunk.is_none() || meter.terminal)
                && !meter.recorded
                && meter.found
                && !meter.model.is_empty()
            {
                meter.recorded = true;
                let _guard = s.edit.lock().await;
                let mut cfg = Config::clone(&s.config.lock().unwrap());
                if let Some(c) = cfg.connections.iter_mut().find(|c| c.id == id) {
                    c.billing.record(
                        meter.model.clone(),
                        std::mem::take(&mut meter.tokens),
                        now() / 86400000,
                    );
                    if save(&s, Arc::new(cfg)).await.is_err() {
                        eprintln!("Could not save API usage");
                    }
                }
            }
            chunk.map(|item| (item, (stream, meter, s, id)))
        },
    );
    axum::http::Response::from_parts(parts, reqwest::Body::wrap_stream(tracked)).into()
}
