use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EnforcementMode {
    #[default]
    Auto,
    Required,
    Optional,
}

#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SpendWindow {
    #[default]
    Total,
    Daily,
    Monthly,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enforcement: EnforcementMode,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub note: String,
    pub prefix: String,
    pub hash: String,
    #[serde(default, skip_serializing)]
    pub secret: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend_limit_usd: Option<f64>,
    #[serde(default)]
    pub spend_window: SpendWindow,
    #[serde(default)]
    pub allowed_models: Vec<String>,
    #[serde(default)]
    pub allowed_endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rpm_limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tpm_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens_per_request: Option<u64>,
    #[serde(default)]
    pub spent_usd: f64,
    #[serde(default)]
    pub period_spent_usd: f64,
    #[serde(default)]
    pub period_key: String,
    #[serde(default)]
    pub requests: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cached_tokens: u64,
    #[serde(default)]
    pub write_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyView {
    pub id: String,
    pub name: String,
    pub note: String,
    pub prefix: String,
    pub has_secret: bool,
    pub enabled: bool,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spend_limit_usd: Option<f64>,
    pub spend_window: SpendWindow,
    pub allowed_models: Vec<String>,
    pub allowed_endpoints: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rpm_limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tpm_limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens_per_request: Option<u64>,
    pub spent_usd: f64,
    pub period_spent_usd: f64,
    pub period_key: String,
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub write_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<u64>,
    pub effective_period_spent_usd: f64,
    pub expired: bool,
    pub spend_exceeded: bool,
    pub status: &'static str,
}

impl ApiKey {
    pub fn effective_period_spent_usd(&self, now_ms: u64) -> f64 {
        match self.spend_window {
            SpendWindow::Total => self.spent_usd,
            SpendWindow::Daily | SpendWindow::Monthly => {
                if self.period_key == current_period_key(self.spend_window, now_ms) {
                    self.period_spent_usd
                } else {
                    0.0
                }
            }
        }
    }

    pub fn is_expired(&self, now_ms: u64) -> bool {
        self.expires_at.is_some_and(|exp| now_ms >= exp)
    }

    pub fn is_spend_exceeded(&self, now_ms: u64) -> bool {
        self.spend_limit_usd
            .is_some_and(|limit| self.effective_period_spent_usd(now_ms) >= limit)
    }

    pub fn view(&self, now_ms: u64) -> ApiKeyView {
        let effective_period_spent_usd = self.effective_period_spent_usd(now_ms);
        let expired = self.is_expired(now_ms);
        let spend_exceeded = self
            .spend_limit_usd
            .is_some_and(|limit| effective_period_spent_usd >= limit);
        let status = if !self.enabled {
            "disabled"
        } else if expired {
            "expired"
        } else if spend_exceeded {
            "limit_reached"
        } else {
            "active"
        };
        ApiKeyView {
            id: self.id.clone(),
            name: self.name.clone(),
            note: self.note.clone(),
            prefix: self.prefix.clone(),
            has_secret: !self.secret.is_empty(),
            enabled: self.enabled,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_used_at: self.last_used_at,
            expires_at: self.expires_at,
            spend_limit_usd: self.spend_limit_usd,
            spend_window: self.spend_window,
            allowed_models: self.allowed_models.clone(),
            allowed_endpoints: self.allowed_endpoints.clone(),
            rpm_limit: self.rpm_limit,
            tpm_limit: self.tpm_limit,
            max_tokens_per_request: self.max_tokens_per_request,
            spent_usd: self.spent_usd,
            period_spent_usd: self.period_spent_usd,
            period_key: self.period_key.clone(),
            requests: self.requests,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cached_tokens: self.cached_tokens,
            write_tokens: self.write_tokens,
            reset_at: self.reset_at,
            effective_period_spent_usd,
            expired,
            spend_exceeded,
            status,
        }
    }

    fn reset_usage(&mut self, now_ms: u64) {
        self.spent_usd = 0.0;
        self.period_spent_usd = 0.0;
        self.period_key = current_period_key(self.spend_window, now_ms);
        self.requests = 0;
        self.input_tokens = 0;
        self.output_tokens = 0;
        self.cached_tokens = 0;
        self.write_tokens = 0;
        self.reset_at = Some(now_ms);
    }

    fn record(
        &mut self,
        input: u64,
        output: u64,
        cached: u64,
        write: u64,
        cost_usd: f64,
        now_ms: u64,
    ) {
        self.requests = self.requests.saturating_add(1);
        self.input_tokens = self.input_tokens.saturating_add(input);
        self.output_tokens = self.output_tokens.saturating_add(output);
        self.cached_tokens = self.cached_tokens.saturating_add(cached);
        self.write_tokens = self.write_tokens.saturating_add(write);
        self.last_used_at = Some(now_ms);

        let delta = if cost_usd.is_finite() && cost_usd > 0.0 {
            cost_usd
        } else {
            0.0
        };
        self.spent_usd += delta;
        match self.spend_window {
            SpendWindow::Total => {
                self.period_key.clear();
                self.period_spent_usd = self.spent_usd;
            }
            SpendWindow::Daily | SpendWindow::Monthly => {
                let key = current_period_key(self.spend_window, now_ms);
                if self.period_key != key {
                    self.period_key = key;
                    self.period_spent_usd = 0.0;
                }
                self.period_spent_usd += delta;
            }
        }
    }
}

pub fn generate_secret() -> Result<String, Failure> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes)
        .map_err(|_| fail(Code::INTERNAL_SERVER_ERROR, "Random source unavailable"))?;
    let mut secret = String::with_capacity(3 + 48);
    secret.push_str("vr_");
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut secret, "{b:02x}");
    }
    Ok(secret)
}

pub fn secret_prefix(secret: &str) -> String {
    if secret.len() <= 15 {
        return secret.to_owned();
    }
    format!("{}…{}", &secret[..11], &secret[secret.len() - 4..])
}

pub fn hash_secret(secret: &str) -> String {
    let digest = Sha256::digest(secret.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn current_period_key(window: SpendWindow, now_ms: u64) -> String {
    match window {
        SpendWindow::Total => String::new(),
        SpendWindow::Daily => chrono::DateTime::from_timestamp_millis(now_ms as i64)
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_default(),
        SpendWindow::Monthly => chrono::DateTime::from_timestamp_millis(now_ms as i64)
            .map(|dt| dt.format("%Y-%m").to_string())
            .unwrap_or_default(),
    }
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn allows_model(allowed: &[String], requested: &str) -> bool {
    if allowed.is_empty() {
        return true;
    }
    let req_norm = routing::normalized(requested);
    let bare = req_norm.split_once('/').map(|(_, rest)| rest);
    for entry in allowed {
        let pat = routing::normalized(entry);
        if pat.is_empty() {
            continue;
        }
        if pat.contains('/') {
            if glob_match(&pat, &req_norm) {
                return true;
            }
        } else if glob_match(&pat, &req_norm) || bare.is_some_and(|model| glob_match(&pat, model)) {
            return true;
        }
    }
    false
}

pub fn check_max_tokens(limit: Option<u64>, input: &Value) -> Result<(), Failure> {
    let Some(limit) = limit else {
        return Ok(());
    };
    for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
        if let Some(requested) = input.get(field).and_then(Value::as_u64) {
            if requested > limit {
                return Err(fail(
                    Code::BAD_REQUEST,
                    format!("Requested {field} ({requested}) exceeds API key limit ({limit})"),
                ));
            }
        }
    }
    Ok(())
}

#[derive(Default)]
struct KeyBuckets {
    requests: VecDeque<u64>,
    tokens: VecDeque<(u64, u64)>,
}

impl KeyBuckets {
    fn prune(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(60_000);
        while self.requests.front().is_some_and(|&ts| ts <= cutoff) {
            self.requests.pop_front();
        }
        while self.tokens.front().is_some_and(|&(ts, _)| ts <= cutoff) {
            self.tokens.pop_front();
        }
    }
}

#[derive(Default)]
pub struct RateLimiter {
    buckets: HashMap<String, KeyBuckets>,
}

impl RateLimiter {
    pub fn check_and_record_request(
        &mut self,
        key_id: &str,
        rpm: Option<u32>,
        tpm: Option<u64>,
        now_ms: u64,
    ) -> Result<(), String> {
        if rpm.is_none() && tpm.is_none() {
            return Ok(());
        }
        let bucket = self.buckets.entry(key_id.to_owned()).or_default();
        bucket.prune(now_ms);
        if let Some(limit) = rpm {
            if bucket.requests.len() as u64 >= limit as u64 {
                return Err(format!("API key rate limit reached ({limit} RPM)"));
            }
        }
        if let Some(limit) = tpm {
            let used = bucket
                .tokens
                .iter()
                .fold(0u64, |acc, &(_, n)| acc.saturating_add(n));
            if used >= limit {
                return Err(format!("API key token rate limit reached ({limit} TPM)"));
            }
        }
        bucket.requests.push_back(now_ms);
        Ok(())
    }

    pub fn record_tokens(&mut self, key_id: &str, tokens: u64, now_ms: u64) {
        if tokens == 0 {
            return;
        }
        let bucket = self.buckets.entry(key_id.to_owned()).or_default();
        bucket.prune(now_ms);
        bucket.tokens.push_back((now_ms, tokens));
    }

    pub fn clear(&mut self, key_id: &str) {
        self.buckets.remove(key_id);
    }
}

#[derive(Clone, Debug)]
pub struct AuthorizedKey {
    pub id: String,
    #[allow(dead_code)]
    pub name: String,
    pub allowed_models: Vec<String>,
    pub allowed_endpoints: Vec<String>,
    pub max_tokens_per_request: Option<u64>,
    #[allow(dead_code)]
    pub rpm_limit: Option<u32>,
    #[allow(dead_code)]
    pub tpm_limit: Option<u64>,
}

impl AuthorizedKey {
    pub fn allows_endpoint(&self, endpoint_id: &str) -> bool {
        self.allowed_endpoints.is_empty()
            || self.allowed_endpoints.iter().any(|id| id == endpoint_id)
    }

    pub fn has_restrictions(&self) -> bool {
        !self.allowed_models.is_empty()
            || !self.allowed_endpoints.is_empty()
            || self.max_tokens_per_request.is_some()
    }
}

fn header_trimmed<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn authorize_relay(
    s: &App,
    cfg: &Config,
    headers: &HeaderMap,
    claude: bool,
    is_models: bool,
) -> Result<Option<AuthorizedKey>, Failure> {
    let mut candidates: Vec<&str> = Vec::with_capacity(3);
    if let Some(v) = header_trimmed(headers, "x-api-key") {
        candidates.push(v);
    }
    if let Some(v) = bearer_key(headers) {
        candidates.push(v);
    }
    if let Some(v) = header_trimmed(headers, "x-viberouter-token") {
        if s.token.is_empty() || v != s.token {
            candidates.push(v);
        }
    }

    if !cfg.client_keys.is_empty() {
        for cand in &candidates {
            let digest = hash_secret(cand);
            if let Some(key) = cfg.client_keys.iter().find(|k| ct_eq(&k.hash, &digest)) {
                let now_ms = now();
                if !key.enabled {
                    return Err(fail(Code::UNAUTHORIZED, "API key is disabled"));
                }
                if key.is_expired(now_ms) {
                    return Err(fail(Code::UNAUTHORIZED, "API key has expired"));
                }
                if !is_models && key.is_spend_exceeded(now_ms) {
                    return Err(fail(
                        Code::TOO_MANY_REQUESTS,
                        "API key spend limit reached",
                    ));
                }
                if !is_models {
                    if let Err(msg) = s.key_rate_limits.lock().unwrap().check_and_record_request(
                        &key.id,
                        key.rpm_limit,
                        key.tpm_limit,
                        now_ms,
                    ) {
                        return Err(fail(Code::TOO_MANY_REQUESTS, msg));
                    }
                }
                return Ok(Some(AuthorizedKey {
                    id: key.id.clone(),
                    name: key.name.clone(),
                    allowed_models: key.allowed_models.clone(),
                    allowed_endpoints: key.allowed_endpoints.clone(),
                    max_tokens_per_request: key.max_tokens_per_request,
                    rpm_limit: key.rpm_limit,
                    tpm_limit: key.tpm_limit,
                }));
            }
        }
    }

    if candidates.iter().any(|c| c.starts_with("vr_")) {
        return Err(fail(Code::UNAUTHORIZED, "Invalid API key"));
    }

    if !s.token.is_empty()
        && (headers
            .get("x-viberouter-token")
            .is_some_and(|v| v.as_bytes() == s.token.as_bytes())
            || (claude && bearer_key(headers) == Some(s.token.as_str())))
    {
        return Ok(None);
    }

    let enforced = match cfg.api_key_settings.enforcement {
        EnforcementMode::Required => true,
        EnforcementMode::Optional => false,
        EnforcementMode::Auto => !cfg.client_keys.is_empty(),
    };
    if enforced {
        return Err(fail(Code::UNAUTHORIZED, "Valid API key required"));
    }

    if s.token.is_empty() {
        if !has_api_key(headers) {
            return Err(fail(
                Code::UNAUTHORIZED,
                "Supply a bearer token or X-API-Key",
            ));
        }
        Ok(None)
    } else {
        Err(fail(Code::UNAUTHORIZED, "Local token required"))
    }
}

pub fn apply_usage(
    keys: &mut [ApiKey],
    key_id: &str,
    input: u64,
    output: u64,
    cached: u64,
    write: u64,
    cost_usd: f64,
    now_ms: u64,
) -> Option<bool> {
    let key = keys.iter_mut().find(|k| k.id == key_id)?;
    key.record(input, output, cached, write, cost_usd, now_ms);
    Some(key.tpm_limit.is_some())
}

pub async fn record_usage(
    s: &App,
    key_id: &str,
    endpoint_id: Option<&str>,
    model: &str,
    provider: &str,
    input: u64,
    output: u64,
    cached: u64,
    write: u64,
) {
    let _guard = s.edit.lock().await;
    let mut cfg = Config::clone(&s.config.lock().unwrap());
    let endpoint_prices = endpoint_id.and_then(|eid| {
        cfg.connections
            .iter()
            .find(|c| c.id == eid)
            .map(|c| &c.billing.prices)
    });
    let cost_usd = if input > 0 || output > 0 || cached > 0 || write > 0 {
        billing::resolve_price(endpoint_prices, model, provider)
            .map_or(0.0, |p| p.cost(input, output, cached, write))
    } else {
        0.0
    };
    let now_ms = now();
    let Some(has_tpm) = apply_usage(
        &mut cfg.client_keys,
        key_id,
        input,
        output,
        cached,
        write,
        cost_usd,
        now_ms,
    ) else {
        return;
    };
    if has_tpm {
        let total_tokens = input
            .saturating_add(output)
            .saturating_add(cached)
            .saturating_add(write);
        s.key_rate_limits
            .lock()
            .unwrap()
            .record_tokens(key_id, total_tokens, now_ms);
    }
    if save(s, Arc::new(cfg)).await.is_err() {
        eprintln!("Could not save API key usage");
    }
}

pub async fn record_acp_usage(
    s: &App,
    key_id: &str,
    endpoint_id: &str,
    model: &str,
    input: u64,
    output: u64,
    cached: u64,
    write: u64,
) {
    record_usage(
        s,
        key_id,
        Some(endpoint_id),
        model,
        "acp",
        input,
        output,
        cached,
        write,
    )
    .await;
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Patch<T> {
    #[default]
    Missing,
    Clear,
    Set(T),
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Patch<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        match Option::<T>::deserialize(deserializer)? {
            Some(value) => Ok(Self::Set(value)),
            None => Ok(Self::Clear),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ManageInput {
    pub action: String,
    pub id: String,
    pub name: Option<String>,
    pub note: Option<String>,
    pub enabled: Option<bool>,
    pub expires_at: Patch<u64>,
    pub spend_limit_usd: Patch<f64>,
    pub spend_window: Option<SpendWindow>,
    pub allowed_models: Option<Vec<String>>,
    pub allowed_endpoints: Option<Vec<String>>,
    pub rpm_limit: Patch<u32>,
    pub tpm_limit: Patch<u64>,
    pub max_tokens_per_request: Patch<u64>,
    pub reset_usage: Option<bool>,
    pub enforcement: Option<EnforcementMode>,
}

fn validate_name(raw: &str, keys: &[ApiKey], exclude_id: Option<&str>) -> Result<String, Failure> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(fail(Code::BAD_REQUEST, "Enter a name for the API key."));
    }
    if name.chars().count() > 80 {
        return Err(fail(
            Code::BAD_REQUEST,
            "API key name must be 80 characters or fewer.",
        ));
    }
    if keys
        .iter()
        .any(|k| exclude_id != Some(k.id.as_str()) && k.name.eq_ignore_ascii_case(name))
    {
        return Err(fail(
            Code::BAD_REQUEST,
            "Another API key already uses this name.",
        ));
    }
    Ok(name.to_owned())
}

fn validate_note(raw: &str) -> Result<String, Failure> {
    let note = raw.trim();
    if note.chars().count() > 240 {
        return Err(fail(
            Code::BAD_REQUEST,
            "API key note must be 240 characters or fewer.",
        ));
    }
    Ok(note.to_owned())
}

fn validate_spend_limit(value: f64) -> Result<f64, Failure> {
    if !value.is_finite() || value <= 0.0 || value > 1_000_000.0 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Spend limit must be greater than $0 and at most $1,000,000.",
        ));
    }
    Ok(value)
}

fn validate_models(models: Vec<String>) -> Result<Vec<String>, Failure> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in models {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(fail(
                Code::BAD_REQUEST,
                "Allowed model patterns cannot be empty.",
            ));
        }
        if trimmed.len() > 256 || !trimmed.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(fail(
                Code::BAD_REQUEST,
                "Allowed model patterns must be 1-256 printable ASCII characters without spaces.",
            ));
        }
        let norm = routing::normalized(trimmed);
        if seen.insert(norm) {
            out.push(trimmed.to_owned());
        }
    }
    if out.len() > 200 {
        return Err(fail(
            Code::BAD_REQUEST,
            "Allowed models cannot exceed 200 entries.",
        ));
    }
    Ok(out)
}

fn validate_endpoints(endpoints: Vec<String>, connections: &[Connection]) -> Result<Vec<String>, Failure> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in endpoints {
        let id = raw.trim();
        if !connections
            .iter()
            .any(|c| c.id == id && is_endpoint(&c.provider))
        {
            return Err(fail(
                Code::BAD_REQUEST,
                format!("Allowed endpoint '{id}' was not found."),
            ));
        }
        if seen.insert(id.to_owned()) {
            out.push(id.to_owned());
        }
    }
    Ok(out)
}

fn next_key_id(keys: &[ApiKey]) -> String {
    let mut seq = keys
        .iter()
        .filter_map(|k| k.id.strip_prefix("key-")?.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        .saturating_add(1);
    loop {
        let candidate = format!("key-{seq}");
        if keys.iter().all(|k| k.id != candidate) {
            return candidate;
        }
        seq = seq.saturating_add(1);
    }
}

pub async fn manage(
    State(s): State<App>,
    h: HeaderMap,
    CleanJson(input): CleanJson<ManageInput>,
) -> Result<Response, Failure> {
    management(&h)?;
    let _guard = s.edit.lock().await;
    let mut cfg = Config::clone(&s.config.lock().unwrap());
    let now_ms = now();

    match input.action.as_str() {
        "create" => {
            let name = validate_name(input.name.as_deref().unwrap_or(""), &cfg.client_keys, None)?;
            let note = validate_note(input.note.as_deref().unwrap_or(""))?;
            let spend_limit_usd = match input.spend_limit_usd {
                Patch::Set(v) => Some(validate_spend_limit(v)?),
                Patch::Missing | Patch::Clear => None,
            };
            let spend_window = input.spend_window.unwrap_or_default();
            let expires_at = match input.expires_at {
                Patch::Set(v) => Some(v),
                Patch::Missing | Patch::Clear => None,
            };
            let rpm_limit = match input.rpm_limit {
                Patch::Set(v) if v >= 1 => Some(v),
                Patch::Set(_) => {
                    return Err(fail(Code::BAD_REQUEST, "RPM limit must be at least 1."));
                }
                Patch::Missing | Patch::Clear => None,
            };
            let tpm_limit = match input.tpm_limit {
                Patch::Set(v) if v >= 1 => Some(v),
                Patch::Set(_) => {
                    return Err(fail(Code::BAD_REQUEST, "TPM limit must be at least 1."));
                }
                Patch::Missing | Patch::Clear => None,
            };
            let max_tokens_per_request = match input.max_tokens_per_request {
                Patch::Set(v) if v >= 1 => Some(v),
                Patch::Set(_) => {
                    return Err(fail(
                        Code::BAD_REQUEST,
                        "Max tokens per request must be at least 1.",
                    ));
                }
                Patch::Missing | Patch::Clear => None,
            };
            let allowed_models = validate_models(input.allowed_models.unwrap_or_default())?;
            let allowed_endpoints =
                validate_endpoints(input.allowed_endpoints.unwrap_or_default(), &cfg.connections)?;
            let secret = generate_secret()?;
            let prefix = secret_prefix(&secret);
            let hash = hash_secret(&secret);
            let id = next_key_id(&cfg.client_keys);
            let key = ApiKey {
                id,
                name,
                note,
                prefix,
                hash,
                secret: secret.clone(),
                enabled: input.enabled.unwrap_or(true),
                created_at: now_ms,
                updated_at: now_ms,
                last_used_at: None,
                expires_at,
                spend_limit_usd,
                spend_window,
                allowed_models,
                allowed_endpoints,
                rpm_limit,
                tpm_limit,
                max_tokens_per_request,
                spent_usd: 0.0,
                period_spent_usd: 0.0,
                period_key: current_period_key(spend_window, now_ms),
                requests: 0,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                write_tokens: 0,
                reset_at: None,
            };
            let view = key.view(now_ms);
            cfg.client_keys.push(key);
            cfg = protect_credentials(cfg).await?;
            save(&s, Arc::new(cfg)).await?;
            Ok((Code::CREATED, Json(json!({ "key": view, "secret": secret }))).into_response())
        }
        "update" => {
            let idx = cfg
                .client_keys
                .iter()
                .position(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            let new_name = match input.name.as_deref() {
                Some(raw) => Some(validate_name(raw, &cfg.client_keys, Some(&input.id))?),
                None => None,
            };
            let new_note = match input.note.as_deref() {
                Some(raw) => Some(validate_note(raw)?),
                None => None,
            };
            let new_models = match input.allowed_models {
                Some(list) => Some(validate_models(list)?),
                None => None,
            };
            let new_endpoints = match input.allowed_endpoints {
                Some(list) => Some(validate_endpoints(list, &cfg.connections)?),
                None => None,
            };
            let new_spend_limit = match input.spend_limit_usd {
                Patch::Missing => Patch::Missing,
                Patch::Clear => Patch::Clear,
                Patch::Set(v) => Patch::Set(validate_spend_limit(v)?),
            };
            if matches!(input.rpm_limit, Patch::Set(0)) {
                return Err(fail(Code::BAD_REQUEST, "RPM limit must be at least 1."));
            }
            if matches!(input.tpm_limit, Patch::Set(0)) {
                return Err(fail(Code::BAD_REQUEST, "TPM limit must be at least 1."));
            }
            if matches!(input.max_tokens_per_request, Patch::Set(0)) {
                return Err(fail(
                    Code::BAD_REQUEST,
                    "Max tokens per request must be at least 1.",
                ));
            }
            let key = &mut cfg.client_keys[idx];
            if let Some(name) = new_name {
                key.name = name;
            }
            if let Some(note) = new_note {
                key.note = note;
            }
            if let Some(enabled) = input.enabled {
                key.enabled = enabled;
            }
            match input.expires_at {
                Patch::Missing => {}
                Patch::Clear => key.expires_at = None,
                Patch::Set(v) => key.expires_at = Some(v),
            }
            match new_spend_limit {
                Patch::Missing => {}
                Patch::Clear => key.spend_limit_usd = None,
                Patch::Set(v) => key.spend_limit_usd = Some(v),
            }
            if let Some(window) = input.spend_window {
                if window != key.spend_window {
                    key.spend_window = window;
                    match window {
                        SpendWindow::Total => {
                            key.period_key.clear();
                            key.period_spent_usd = key.spent_usd;
                        }
                        SpendWindow::Daily | SpendWindow::Monthly => {
                            key.period_key = current_period_key(window, now_ms);
                            key.period_spent_usd = 0.0;
                        }
                    }
                }
            }
            if let Some(models) = new_models {
                key.allowed_models = models;
            }
            if let Some(endpoints) = new_endpoints {
                key.allowed_endpoints = endpoints;
            }
            match input.rpm_limit {
                Patch::Missing => {}
                Patch::Clear => key.rpm_limit = None,
                Patch::Set(v) => key.rpm_limit = Some(v),
            }
            match input.tpm_limit {
                Patch::Missing => {}
                Patch::Clear => key.tpm_limit = None,
                Patch::Set(v) => key.tpm_limit = Some(v),
            }
            match input.max_tokens_per_request {
                Patch::Missing => {}
                Patch::Clear => key.max_tokens_per_request = None,
                Patch::Set(v) => key.max_tokens_per_request = Some(v),
            }
            key.updated_at = now_ms;
            let view = key.view(now_ms);
            save(&s, Arc::new(cfg)).await?;
            Ok((Code::OK, Json(json!({ "key": view }))).into_response())
        }
        "toggle" => {
            let key = cfg
                .client_keys
                .iter_mut()
                .find(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            key.enabled = input.enabled.unwrap_or(!key.enabled);
            key.updated_at = now_ms;
            let view = key.view(now_ms);
            save(&s, Arc::new(cfg)).await?;
            Ok((Code::OK, Json(json!({ "key": view }))).into_response())
        }
        "rotate" => {
            let key = cfg
                .client_keys
                .iter_mut()
                .find(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            let secret = generate_secret()?;
            key.prefix = secret_prefix(&secret);
            key.hash = hash_secret(&secret);
            key.secret = secret.clone();
            key.updated_at = now_ms;
            let reset = input.reset_usage == Some(true);
            if reset {
                key.reset_usage(now_ms);
            }
            let view = key.view(now_ms);
            cfg = protect_credentials(cfg).await?;
            save(&s, Arc::new(cfg)).await?;
            if reset {
                s.key_rate_limits.lock().unwrap().clear(&input.id);
            }
            Ok((Code::OK, Json(json!({ "key": view, "secret": secret }))).into_response())
        }
        "reveal" => {
            let key = cfg
                .client_keys
                .iter()
                .find(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            if key.secret.is_empty() {
                return Err(fail(
                    Code::NOT_FOUND,
                    "Secret is unavailable for this key. Rotate it to generate a copyable secret.",
                ));
            }
            Ok((Code::OK, Json(json!({ "secret": key.secret }))).into_response())
        }
        "reset-usage" => {
            let key = cfg
                .client_keys
                .iter_mut()
                .find(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            key.reset_usage(now_ms);
            key.updated_at = now_ms;
            let view = key.view(now_ms);
            save(&s, Arc::new(cfg)).await?;
            s.key_rate_limits.lock().unwrap().clear(&input.id);
            Ok((Code::OK, Json(json!({ "key": view }))).into_response())
        }
        "delete" => {
            let idx = cfg
                .client_keys
                .iter()
                .position(|k| k.id == input.id)
                .ok_or_else(|| fail(Code::NOT_FOUND, "API key not found."))?;
            let id = cfg.client_keys.remove(idx).id;
            cfg = protect_credentials(cfg).await?;
            save(&s, Arc::new(cfg)).await?;
            s.key_rate_limits.lock().unwrap().clear(&id);
            Ok((Code::OK, Json(json!({ "deleted": id }))).into_response())
        }
        "settings" => {
            let enforcement = input.enforcement.ok_or_else(|| {
                fail(
                    Code::BAD_REQUEST,
                    "Specify an enforcement mode: auto, required, or optional.",
                )
            })?;
            cfg.api_key_settings.enforcement = enforcement;
            let settings = cfg.api_key_settings.clone();
            save(&s, Arc::new(cfg)).await?;
            Ok((Code::OK, Json(json!({ "settings": settings }))).into_response())
        }
        _ => Err(fail(
            Code::BAD_REQUEST,
            "Unknown API key action. Refresh the page and try again.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_key(id: &str, name: &str) -> ApiKey {
        let secret = generate_secret().unwrap();
        ApiKey {
            id: id.into(),
            name: name.into(),
            note: String::new(),
            prefix: secret_prefix(&secret),
            hash: hash_secret(&secret),
            secret,
            enabled: true,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
            last_used_at: None,
            expires_at: None,
            spend_limit_usd: None,
            spend_window: SpendWindow::Total,
            allowed_models: vec![],
            allowed_endpoints: vec![],
            rpm_limit: None,
            tpm_limit: None,
            max_tokens_per_request: None,
            spent_usd: 0.0,
            period_spent_usd: 0.0,
            period_key: String::new(),
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            write_tokens: 0,
            reset_at: None,
        }
    }

    #[test]
    fn secret_generation_prefix_hash_and_ct_eq() {
        let s1 = generate_secret().unwrap();
        let s2 = generate_secret().unwrap();
        assert_ne!(s1, s2);
        assert!(s1.starts_with("vr_"));
        assert_eq!(s1.len(), 3 + 48);
        assert!(s1[3..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));

        let prefix = secret_prefix(&s1);
        assert_eq!(prefix, format!("{}…{}", &s1[..11], &s1[s1.len() - 4..]));

        let h1 = hash_secret(&s1);
        assert_eq!(h1.len(), 64);
        assert!(h1.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert!(ct_eq(&h1, &hash_secret(&s1)));
        assert!(!ct_eq(&h1, &hash_secret(&s2)));
        assert!(!ct_eq("abc", "abcd"));

        let key = mk_key("key-1", "Test");
        let view_json = serde_json::to_value(key.view(1_700_000_000_000)).unwrap();
        assert!(view_json.get("hash").is_none());
        assert!(view_json.get("secret").is_none());
        assert_eq!(view_json["hasSecret"], true);
        assert_eq!(view_json["status"], "active");
    }

    #[test]
    fn allows_model_supports_exact_normalized_prefix_and_wildcards() {
        assert!(allows_model(&[], "anything/model-1"));

        let exact = vec!["claude-3.5-sonnet".into()];
        assert!(allows_model(&exact, "claude-3.5-sonnet"));
        assert!(allows_model(&exact, "claude-3-5-sonnet"));
        assert!(allows_model(&exact, "anthropic/claude-3-5-sonnet"));
        assert!(!allows_model(&exact, "claude-3-5-haiku"));

        let wildcard = vec!["gpt-4*".into(), "openrouter/deepseek-*".into()];
        assert!(allows_model(&wildcard, "gpt-4o"));
        assert!(allows_model(&wildcard, "openai/gpt-4.1-mini"));
        assert!(allows_model(&wildcard, "openrouter/deepseek-chat"));
        assert!(!allows_model(&wildcard, "deepseek-chat"));
        assert!(!allows_model(&wildcard, "other/deepseek-chat"));
        assert!(!allows_model(&wildcard, "claude-sonnet-4"));
    }

    #[test]
    fn spend_windows_rollover_and_expiration() {
        // 2025-03-15T12:00:00Z
        let day1 = 1_742_040_000_000u64;
        // 2025-03-16T12:00:00Z
        let day2 = day1 + 86_400_000;
        // 2025-04-01T12:00:00Z
        let next_month = day1 + 17 * 86_400_000;

        assert_eq!(current_period_key(SpendWindow::Total, day1), "");
        assert_eq!(current_period_key(SpendWindow::Daily, day1), "2025-03-15");
        assert_eq!(current_period_key(SpendWindow::Daily, day2), "2025-03-16");
        assert_eq!(current_period_key(SpendWindow::Monthly, day1), "2025-03");
        assert_eq!(current_period_key(SpendWindow::Monthly, next_month), "2025-04");

        let mut key = mk_key("key-1", "Daily");
        key.spend_window = SpendWindow::Daily;
        key.spend_limit_usd = Some(1.0);
        key.record(100, 50, 0, 0, 1.25, day1);
        assert!(key.is_spend_exceeded(day1));
        assert_eq!(key.view(day1).status, "limit_reached");
        assert_eq!(key.effective_period_spent_usd(day1), 1.25);

        // Next day rolls over.
        assert!(!key.is_spend_exceeded(day2));
        assert_eq!(key.effective_period_spent_usd(day2), 0.0);
        assert_eq!(key.view(day2).status, "active");

        key.record(10, 5, 0, 0, 0.2, day2);
        assert_eq!(key.period_spent_usd, 0.2);
        assert!((key.spent_usd - 1.45).abs() < 1e-9);
        assert_eq!(key.requests, 2);

        // Monthly rollover.
        key.spend_window = SpendWindow::Monthly;
        key.period_key = current_period_key(SpendWindow::Monthly, day1);
        key.period_spent_usd = 1.0;
        assert!(key.is_spend_exceeded(day1));
        assert!(!key.is_spend_exceeded(next_month));

        // Expiration and disabled precedence.
        key.expires_at = Some(day2);
        assert!(!key.is_expired(day1));
        assert!(key.is_expired(day2));
        assert_eq!(key.view(day2).status, "expired");
        key.enabled = false;
        assert_eq!(key.view(day2).status, "disabled");
    }

    #[test]
    fn check_max_tokens_enforces_all_fields() {
        assert!(check_max_tokens(None, &json!({ "max_tokens": 999999 })).is_ok());
        assert!(check_max_tokens(Some(1000), &json!({ "max_tokens": 1000 })).is_ok());
        assert!(check_max_tokens(Some(1000), &json!({ "max_tokens": 1001 })).is_err());
        assert!(check_max_tokens(Some(1000), &json!({ "max_completion_tokens": 1500 })).is_err());
        assert!(check_max_tokens(Some(1000), &json!({ "max_output_tokens": 2000 })).is_err());
    }

    #[test]
    fn rate_limiter_enforces_rpm_and_tpm_sliding_window() {
        let mut rl = RateLimiter::default();
        let t0 = 1_000_000;
        assert!(rl.check_and_record_request("k1", Some(2), None, t0).is_ok());
        assert!(rl
            .check_and_record_request("k1", Some(2), None, t0 + 10_000)
            .is_ok());
        assert!(rl
            .check_and_record_request("k1", Some(2), None, t0 + 20_000)
            .is_err());
        // After 60s from first request, slot frees up.
        assert!(rl
            .check_and_record_request("k1", Some(2), None, t0 + 60_000)
            .is_ok());

        // TPM checks.
        rl.record_tokens("k2", 400, t0);
        assert!(rl
            .check_and_record_request("k2", None, Some(500), t0 + 1_000)
            .is_ok());
        rl.record_tokens("k2", 100, t0 + 2_000);
        assert!(rl
            .check_and_record_request("k2", None, Some(500), t0 + 3_000)
            .is_err());
        // Clear removes both buckets.
        rl.clear("k2");
        assert!(rl
            .check_and_record_request("k2", None, Some(500), t0 + 3_000)
            .is_ok());
        // After 60s token entry expires.
        rl.record_tokens("k3", 600, t0);
        assert!(rl
            .check_and_record_request("k3", None, Some(500), t0 + 10_000)
            .is_err());
        assert!(rl
            .check_and_record_request("k3", None, Some(500), t0 + 60_000)
            .is_ok());
    }

    #[test]
    fn patch_deserializes_missing_clear_and_set() {
        let missing: ManageInput = serde_json::from_value(json!({ "action": "update" })).unwrap();
        assert_eq!(missing.expires_at, Patch::Missing);
        assert_eq!(missing.spend_limit_usd, Patch::Missing);
        assert_eq!(missing.rpm_limit, Patch::Missing);
        assert_eq!(missing.tpm_limit, Patch::Missing);
        assert_eq!(missing.max_tokens_per_request, Patch::Missing);

        let clear: ManageInput = serde_json::from_value(json!({
            "action": "update",
            "expiresAt": null,
            "spendLimitUsd": null,
            "rpmLimit": null,
            "tpmLimit": null,
            "maxTokensPerRequest": null
        }))
        .unwrap();
        assert_eq!(clear.expires_at, Patch::Clear);
        assert_eq!(clear.spend_limit_usd, Patch::Clear);
        assert_eq!(clear.rpm_limit, Patch::Clear);
        assert_eq!(clear.tpm_limit, Patch::Clear);
        assert_eq!(clear.max_tokens_per_request, Patch::Clear);

        let set: ManageInput = serde_json::from_value(json!({
            "action": "update",
            "expiresAt": 12345,
            "spendLimitUsd": 42.5,
            "rpmLimit": 60,
            "tpmLimit": 100000,
            "maxTokensPerRequest": 4096
        }))
        .unwrap();
        assert_eq!(set.expires_at, Patch::Set(12345));
        assert_eq!(set.spend_limit_usd, Patch::Set(42.5));
        assert_eq!(set.rpm_limit, Patch::Set(60));
        assert_eq!(set.tpm_limit, Patch::Set(100000));
        assert_eq!(set.max_tokens_per_request, Patch::Set(4096));
    }
}
