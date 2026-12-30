use super::*;
use std::io::Write;

const ALPHA_MS: f64 = 0.35;
const STALE_ALPHA_MS: f64 = 0.60;
const STALE_AFTER_MS: u64 = 10 * 60 * 1000;
const ALPHA_RATE: f64 = 0.25;
const NOISE_FLOOR_MS: f64 = 25.0;
const TIER_RATIO: f64 = 1.25;
const UNMEASURED_BASELINE_MS: f64 = 500.0;
const COOLDOWN_MS: u64 = 60_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointMetrics {
    pub ewma_ms: Option<f64>,
    pub last_ms: Option<f64>,
    pub successes: u64,
    pub failures: u64,
    pub consecutive_failures: u32,
    pub success_rate: Option<f64>,
    pub updated_at: u64,
    #[serde(default)]
    pub last_failure_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointRankView {
    pub rank: usize,
    pub ewma_ms: Option<f64>,
    pub last_ms: Option<f64>,
    pub successes: u64,
    pub failures: u64,
    pub consecutive_failures: u32,
    pub success_rate: Option<f64>,
    pub degraded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure_reason: Option<String>,
}

impl EndpointMetrics {
    pub fn record_success(&mut self, ms: f64, now_ms: u64) {
        let ms = ms.clamp(0.1, 120_000.0);
        self.ewma_ms = Some(match self.ewma_ms {
            None => ms,
            Some(prev) => {
                let alpha = if now_ms.saturating_sub(self.updated_at) > STALE_AFTER_MS {
                    STALE_ALPHA_MS
                } else {
                    ALPHA_MS
                };
                alpha * ms + (1.0 - alpha) * prev
            }
        });
        self.last_ms = Some(ms);
        self.successes += 1;
        self.consecutive_failures = 0;
        self.success_rate = Some(match self.success_rate {
            None => 1.0,
            Some(prev) => ALPHA_RATE * 1.0 + (1.0 - ALPHA_RATE) * prev,
        });
        self.updated_at = now_ms;
    }

    pub fn record_failure(&mut self, now_ms: u64) {
        self.failures += 1;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.success_rate = Some(match self.success_rate {
            None => 0.0,
            Some(prev) => (1.0 - ALPHA_RATE) * prev,
        });
        self.updated_at = now_ms;
        self.last_failure_at = now_ms;
    }

    pub fn is_degraded(&self, now_ms: u64) -> bool {
        if self.consecutive_failures == 0 {
            return false;
        }
        if now_ms.saturating_sub(self.last_failure_at) >= COOLDOWN_MS {
            return false;
        }
        if self.successes == 0 && self.consecutive_failures >= 1 {
            return true;
        }
        self.consecutive_failures >= 3
    }

    pub fn effective_ms(&self) -> f64 {
        let base = self.ewma_ms.unwrap_or(UNMEASURED_BASELINE_MS);
        if self.successes + self.failures >= 4 {
            if let Some(rate) = self.success_rate {
                if rate < 0.85 {
                    return base * (1.0 + (1.0 - rate) * 2.0);
                }
            }
        }
        base
    }
}

pub fn latency_tier(effective_ms: f64) -> u32 {
    if !effective_ms.is_finite() || effective_ms <= NOISE_FLOOR_MS {
        return 0;
    }
    ((effective_ms / NOISE_FLOOR_MS).ln() / TIER_RATIO.ln()).floor() as u32 + 1
}

pub fn rank_key(
    endpoint: &Connection,
    index: usize,
    metrics: Option<&EndpointMetrics>,
    auto_rank: bool,
    now_ms: u64,
) -> (bool, bool, u32, usize) {
    if auto_rank {
        (
            !endpoint.favorite,
            metrics.is_some_and(|m| m.is_degraded(now_ms)),
            latency_tier(metrics.map_or(UNMEASURED_BASELINE_MS, EndpointMetrics::effective_ms)),
            index,
        )
    } else {
        (!endpoint.favorite, false, 0, index)
    }
}

pub fn ranked_endpoints<'a>(
    cfg: &'a Config,
    metrics: &HashMap<String, EndpointMetrics>,
    now_ms: u64,
) -> Vec<&'a Connection> {
    let mut ranked: Vec<(usize, &'a Connection)> = cfg
        .connections
        .iter()
        .enumerate()
        .filter(|(_, c)| is_endpoint(&c.provider))
        .collect();
    ranked.sort_by_key(|(index, c)| rank_key(c, *index, metrics.get(&c.id), cfg.auto_rank, now_ms));
    ranked.into_iter().map(|(_, c)| c).collect()
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

pub fn snapshot_views(
    cfg: &Config,
    metrics: &HashMap<String, EndpointMetrics>,
    now_ms: u64,
) -> (Vec<String>, HashMap<String, EndpointRankView>) {
    let ordered = ranked_endpoints(cfg, metrics, now_ms);
    let mut api_order = Vec::with_capacity(ordered.len());
    let mut api_metrics = HashMap::with_capacity(ordered.len());
    for (i, endpoint) in ordered.into_iter().enumerate() {
        api_order.push(endpoint.id.clone());
        let view = match metrics.get(&endpoint.id) {
            Some(m) => {
                let degraded = m.is_degraded(now_ms);
                let cooldown_until = degraded
                    .then(|| m.last_failure_at.saturating_add(COOLDOWN_MS))
                    .filter(|&u| u > now_ms);
                EndpointRankView {
                    rank: i + 1,
                    ewma_ms: m.ewma_ms.map(round1),
                    last_ms: m.last_ms.map(round1),
                    successes: m.successes,
                    failures: m.failures,
                    consecutive_failures: m.consecutive_failures,
                    success_rate: m.success_rate,
                    degraded,
                    cooldown_until,
                    last_failure_reason: None,
                }
            }
            None => EndpointRankView {
                rank: i + 1,
                ewma_ms: None,
                last_ms: None,
                successes: 0,
                failures: 0,
                consecutive_failures: 0,
                success_rate: None,
                degraded: false,
                cooldown_until: None,
                last_failure_reason: None,
            },
        };
        api_metrics.insert(endpoint.id.clone(), view);
    }
    (api_order, api_metrics)
}

fn metrics_path() -> PathBuf {
    home().join("api-metrics.json")
}

pub fn load(connections: &[Connection]) -> HashMap<String, EndpointMetrics> {
    let Ok(bytes) = fs::read(metrics_path()) else {
        return HashMap::new();
    };
    let Ok(mut saved) = serde_json::from_slice::<HashMap<String, EndpointMetrics>>(&bytes) else {
        return HashMap::new();
    };
    saved.retain(|id, _| {
        connections
            .iter()
            .any(|c| c.id == *id && is_endpoint(&c.provider))
    });
    saved
}

pub fn save(metrics: &HashMap<String, EndpointMetrics>) {
    let Ok(bytes) = serde_json::to_vec(metrics) else {
        return;
    };
    let dir = home();
    if let Ok(mut temp) = tempfile::NamedTempFile::new_in(&dir) {
        if temp.write_all(&bytes).is_ok() {
            let _ = temp.persist(metrics_path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn api_conn(id: &str, provider: &str, favorite: bool) -> Connection {
        Connection {
            id: id.into(),
            provider: provider.into(),
            label: id.into(),
            url: format!("https://{id}.example.com/v1"),
            favicon: String::new(),
            active: false,
            favorite,
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: Default::default(),
            readings: vec![],
        }
    }

    fn cfg_with(connections: Vec<Connection>, auto_rank: bool) -> Config {
        Config {
            login: Default::default(),
            proxies: Default::default(),
            saved_proxies: vec![],
            priorities: Default::default(),
            auto_start_limits: Default::default(),
            auto_rank,
            scheduler: Default::default(),
            rules: vec![],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
            stream_footer: Default::default(),
            connections,
            disabled_models: Default::default(),
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    fn ids(list: Vec<&Connection>) -> Vec<&str> {
        list.into_iter().map(|c| c.id.as_str()).collect()
    }

    #[test]
    fn favorites_always_rank_ahead_of_faster_non_favorites() {
        let cfg = cfg_with(
            vec![
                api_conn("fast", "openai", false),
                api_conn("fav", "openai", true),
            ],
            true,
        );
        let mut metrics = HashMap::new();
        let mut fast = EndpointMetrics::default();
        fast.record_success(40.0, 1_000);
        let mut fav = EndpointMetrics::default();
        fav.record_success(900.0, 1_000);
        metrics.insert("fast".into(), fast);
        metrics.insert("fav".into(), fav);

        assert_eq!(
            ids(ranked_endpoints(&cfg, &metrics, 1_000)),
            vec!["fav", "fast"]
        );
    }

    #[test]
    fn faster_api_ranks_ahead_of_slower_api() {
        let cfg = cfg_with(
            vec![
                api_conn("slow", "openai", false),
                api_conn("fast", "anthropic", false),
            ],
            true,
        );
        let mut metrics = HashMap::new();
        let mut slow = EndpointMetrics::default();
        slow.record_success(600.0, 1_000);
        let mut fast = EndpointMetrics::default();
        fast.record_success(120.0, 1_000);
        metrics.insert("slow".into(), slow);
        metrics.insert("fast".into(), fast);

        assert_eq!(
            ids(ranked_endpoints(&cfg, &metrics, 1_000)),
            vec!["fast", "slow"]
        );
    }

    #[test]
    fn multiple_favorites_rank_by_speed_among_themselves() {
        let cfg = cfg_with(
            vec![
                api_conn("fav-slow", "openai", true),
                api_conn("regular", "openai", false),
                api_conn("fav-fast", "openai", true),
            ],
            true,
        );
        let mut metrics = HashMap::new();
        let mut fav_slow = EndpointMetrics::default();
        fav_slow.record_success(450.0, 1_000);
        let mut fav_fast = EndpointMetrics::default();
        fav_fast.record_success(80.0, 1_000);
        let mut regular = EndpointMetrics::default();
        regular.record_success(30.0, 1_000);
        metrics.insert("fav-slow".into(), fav_slow);
        metrics.insert("fav-fast".into(), fav_fast);
        metrics.insert("regular".into(), regular);

        assert_eq!(
            ids(ranked_endpoints(&cfg, &metrics, 1_000)),
            vec!["fav-fast", "fav-slow", "regular"]
        );
    }

    #[test]
    fn sub_25ms_noise_floor_preserves_manual_order() {
        let cfg = cfg_with(
            vec![
                api_conn("first", "openai", false),
                api_conn("second", "openai", false),
            ],
            true,
        );
        let mut metrics = HashMap::new();
        let mut first = EndpointMetrics::default();
        first.record_success(24.0, 1_000);
        let mut second = EndpointMetrics::default();
        second.record_success(5.0, 1_000);
        metrics.insert("first".into(), first);
        metrics.insert("second".into(), second);

        assert_eq!(latency_tier(24.0), 0);
        assert_eq!(latency_tier(5.0), 0);
        assert_eq!(
            ids(ranked_endpoints(&cfg, &metrics, 1_000)),
            vec!["first", "second"]
        );
    }

    #[test]
    fn proven_endpoint_tolerates_two_failures_demotes_on_third() {
        let mut m = EndpointMetrics::default();
        m.record_success(100.0, 1_000);
        m.record_failure(2_000);
        assert!(!m.is_degraded(2_000));
        m.record_failure(3_000);
        assert!(!m.is_degraded(3_000));
        m.record_failure(4_000);
        assert!(m.is_degraded(4_000));
    }

    #[test]
    fn unproven_endpoint_demotes_on_first_failure() {
        let mut m = EndpointMetrics::default();
        m.record_failure(1_000);
        assert!(m.is_degraded(1_000));
    }

    #[test]
    fn cooldown_recovers_after_60s() {
        let mut m = EndpointMetrics::default();
        m.record_failure(10_000);
        assert!(m.is_degraded(69_999));
        assert!(!m.is_degraded(70_000));
    }

    #[test]
    fn reliability_penalty_applies_below_85_percent_after_four_requests() {
        let mut m = EndpointMetrics::default();
        m.record_success(100.0, 1_000);
        m.record_success(100.0, 2_000);
        m.record_failure(3_000);
        assert_eq!(m.effective_ms(), 100.0);

        m.record_failure(4_000);
        assert!(m.success_rate.unwrap() < 0.85);
        assert!(m.effective_ms() > 100.0);
        let expected = 100.0 * (1.0 + (1.0 - m.success_rate.unwrap()) * 2.0);
        assert!((m.effective_ms() - expected).abs() < 1e-9);
    }

    #[test]
    fn auto_rank_false_uses_favorite_and_manual_order_only() {
        let cfg = cfg_with(
            vec![
                api_conn("slow-first", "openai", false),
                api_conn("fast-second", "openai", false),
                api_conn("fav-third", "openai", true),
            ],
            false,
        );
        let mut metrics = HashMap::new();
        let mut slow = EndpointMetrics::default();
        slow.record_success(1_200.0, 1_000);
        let mut fast = EndpointMetrics::default();
        fast.record_success(40.0, 1_000);
        let mut fav = EndpointMetrics::default();
        fav.record_failure(1_000);
        metrics.insert("slow-first".into(), slow);
        metrics.insert("fast-second".into(), fast);
        metrics.insert("fav-third".into(), fav);

        assert_eq!(
            ids(ranked_endpoints(&cfg, &metrics, 1_000)),
            vec!["fav-third", "slow-first", "fast-second"]
        );
    }

    #[test]
    fn ewma_smoothing_and_stale_alpha_boost() {
        let mut m = EndpointMetrics::default();
        m.record_success(100.0, 1_000);
        assert!((m.ewma_ms.unwrap() - 100.0).abs() < 1e-9);

        m.record_success(200.0, 2_000);
        let expected_fresh = ALPHA_MS * 200.0 + (1.0 - ALPHA_MS) * 100.0;
        assert!((m.ewma_ms.unwrap() - expected_fresh).abs() < 1e-9);

        let before_stale = m.ewma_ms.unwrap();
        m.record_success(400.0, 2_000 + STALE_AFTER_MS + 1);
        let expected_stale = STALE_ALPHA_MS * 400.0 + (1.0 - STALE_ALPHA_MS) * before_stale;
        assert!((m.ewma_ms.unwrap() - expected_stale).abs() < 1e-9);
    }
}
