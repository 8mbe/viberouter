use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};

use super::strategy::CooldownSettings;

const ALPHA_MS: f64 = 0.35;
const STALE_ALPHA_MS: f64 = 0.60;
const STALE_AFTER_MS: u64 = 10 * 60 * 1000;
const MAX_RETRY_AFTER_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_BACKOFF_EXP: u32 = 4;
const TRANSIENT_COOLDOWN_THRESHOLD: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorClass {
    NonRetryable4xx,
    RateLimited429,
    AuthFailure,
    Transient5xx,
    Network,
    PreFirstByteStream,
}

/// Classifies an HTTP status code for routing/retry decisions.
///
/// `401`/`403` map to `AuthFailure` (retryable) only for pooled accounts so
/// credential rotation works; single/direct targets treat them as non-retryable.
pub fn classify_status(status: u16, is_pooled_account: bool) -> ErrorClass {
    match status {
        429 => ErrorClass::RateLimited429,
        401 | 403 if is_pooled_account => ErrorClass::AuthFailure,
        408 | 500..=599 => ErrorClass::Transient5xx,
        _ => ErrorClass::NonRetryable4xx,
    }
}

pub fn is_retryable(class: ErrorClass) -> bool {
    !matches!(class, ErrorClass::NonRetryable4xx)
}

/// Parses a `Retry-After` header into an absolute epoch timestamp in milliseconds.
///
/// Supports both delta-seconds (RFC 9110) and HTTP-dates (IMF-fixdate, RFC 850,
/// and ANSI C `asctime()`). Returns `None` if missing or malformed.
pub fn parse_retry_after(headers: &HeaderMap, now_ms: u64) -> Option<u64> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let secs = raw.parse::<u64>().ok()?;
        let delta_ms = secs.saturating_mul(1000).min(MAX_RETRY_AFTER_MS);
        return Some(now_ms.saturating_add(delta_ms));
    }
    let parsed_ms = parse_http_date_ms(raw)?;
    if parsed_ms <= now_ms {
        return Some(now_ms);
    }
    let capped = parsed_ms.min(now_ms.saturating_add(MAX_RETRY_AFTER_MS));
    Some(capped)
}

fn parse_month(s: &str) -> Option<u32> {
    match s.to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn parse_hms(s: &str) -> Option<(u32, u32, u32)> {
    let mut parts = s.split(':');
    let h: u32 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let sec: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || h > 23 || m > 59 || sec > 60 {
        return None;
    }
    Some((h, m, sec.min(59)))
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Howard Hinnant's civil-date to Unix days algorithm.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month as i64;
    let d = day as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn to_epoch_ms(year: i64, month: u32, day: u32, hour: u32, min: u32, sec: u32) -> Option<u64> {
    if !(1..=12).contains(&month) || day == 0 || day > days_in_month(year, month) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days
        .checked_mul(86_400)?
        .checked_add((hour as i64) * 3600 + (min as i64) * 60 + sec as i64)?;
    if secs < 0 {
        return None;
    }
    u64::try_from(secs).ok()?.checked_mul(1000)
}

fn parse_http_date_ms(raw: &str) -> Option<u64> {
    // Strip optional weekday prefix ("Wed, " or "Wednesday, ").
    let after_comma = raw.split_once(',').map(|(_, rest)| rest.trim());
    if let Some(rest) = after_comma {
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        if tokens.len() == 3 && tokens[2].eq_ignore_ascii_case("GMT") && tokens[0].contains('-') {
            // RFC 850: 06-Nov-94 08:49:37 GMT
            let mut d = tokens[0].split('-');
            let day: u32 = d.next()?.parse().ok()?;
            let month = parse_month(d.next()?)?;
            let yy: i64 = d.next()?.parse().ok()?;
            if d.next().is_some() || !(0..=99).contains(&yy) {
                return None;
            }
            let year = if yy >= 70 { 1900 + yy } else { 2000 + yy };
            let (h, m, s) = parse_hms(tokens[1])?;
            return to_epoch_ms(year, month, day, h, m, s);
        }
        // IMF-fixdate: 21 Oct 2015 07:28:00 GMT
        if tokens.len() == 5 && tokens[4].eq_ignore_ascii_case("GMT") {
            let day: u32 = tokens[0].parse().ok()?;
            let month = parse_month(tokens[1])?;
            let year: i64 = tokens[2].parse().ok()?;
            let (h, m, s) = parse_hms(tokens[3])?;
            return to_epoch_ms(year, month, day, h, m, s);
        }
        return None;
    }

    // ANSI C asctime(): Sun Nov  6 08:49:37 1994
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    if tokens.len() == 5 {
        let month = parse_month(tokens[1])?;
        let day: u32 = tokens[2].parse().ok()?;
        let (h, m, s) = parse_hms(tokens[3])?;
        let year: i64 = tokens[4].parse().ok()?;
        return to_epoch_ms(year, month, day, h, m, s);
    }
    None
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TargetHealth {
    pub cooldown_until: Option<u64>,
    pub last_failure_reason: Option<String>,
    pub last_failure_class: Option<ErrorClass>,
    pub last_failure_at: Option<u64>,
    pub consecutive_failures: u32,
    pub ewma_ms: Option<f64>,
    pub last_ms: Option<f64>,
    pub successes: u64,
    pub failures: u64,
    pub updated_at: u64,
}

impl TargetHealth {
    pub fn is_cooling(&self, now_ms: u64) -> bool {
        self.cooldown_until.is_some_and(|until| until > now_ms)
    }

    pub fn remaining_cooldown_ms(&self, now_ms: u64) -> u64 {
        self.cooldown_until
            .map_or(0, |until| until.saturating_sub(now_ms))
    }

    pub fn is_degraded(&self, now_ms: u64) -> bool {
        if self.is_cooling(now_ms) {
            return true;
        }
        if self.consecutive_failures == 0 {
            return false;
        }
        if self
            .last_failure_at
            .is_some_and(|at| now_ms.saturating_sub(at) >= 60_000)
        {
            return false;
        }
        (self.successes == 0 && self.consecutive_failures >= 1) || self.consecutive_failures >= 3
    }

    pub fn record_success(&mut self, latency_ms: Option<f64>, now_ms: u64) {
        if let Some(ms) = latency_ms {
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
        }
        self.successes = self.successes.saturating_add(1);
        self.consecutive_failures = 0;
        self.cooldown_until = None;
        self.last_failure_reason = None;
        self.last_failure_class = None;
        self.updated_at = now_ms;
    }

    pub fn record_failure(
        &mut self,
        class: ErrorClass,
        reason: impl Into<String>,
        retry_after_ms: Option<u64>,
        cooldown_cfg: &CooldownSettings,
        now_ms: u64,
    ) -> bool {
        if !is_retryable(class) {
            return false;
        }
        self.failures = self.failures.saturating_add(1);
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.last_failure_reason = Some(reason.into());
        self.last_failure_class = Some(class);
        self.last_failure_at = Some(now_ms);
        self.updated_at = now_ms;

        let is_transient = matches!(
            class,
            ErrorClass::Transient5xx | ErrorClass::Network | ErrorClass::PreFirstByteStream
        );
        let explicit_retry_after = retry_after_ms.filter(|&ra| ra > now_ms);
        if is_transient
            && explicit_retry_after.is_none()
            && self.successes > 0
            && self.consecutive_failures < TRANSIENT_COOLDOWN_THRESHOLD
        {
            return true;
        }

        let base_ms = match class {
            ErrorClass::RateLimited429 => cooldown_cfg.rate_limit_secs.saturating_mul(1000),
            ErrorClass::AuthFailure => cooldown_cfg.auth_secs.saturating_mul(1000),
            ErrorClass::Transient5xx | ErrorClass::Network | ErrorClass::PreFirstByteStream => {
                cooldown_cfg.transient_secs.saturating_mul(1000)
            }
            ErrorClass::NonRetryable4xx => return false,
        };
        let threshold = if is_transient && self.successes > 0 {
            TRANSIENT_COOLDOWN_THRESHOLD
        } else {
            1
        };
        let exp = self
            .consecutive_failures
            .saturating_sub(threshold)
            .min(MAX_BACKOFF_EXP);
        let computed_until = now_ms.saturating_add(
            base_ms
                .saturating_mul(1u64 << exp)
                .min(MAX_RETRY_AFTER_MS),
        );
        let until = match explicit_retry_after {
            Some(ra) => ra.min(now_ms.saturating_add(MAX_RETRY_AFTER_MS)),
            None => computed_until,
        };
        self.cooldown_until = Some(self.cooldown_until.map_or(until, |prev| prev.max(until)));
        true
    }

    pub fn clear_cooldown(&mut self) {
        self.cooldown_until = None;
        self.consecutive_failures = 0;
        self.last_failure_reason = None;
        self.last_failure_class = None;
    }

    pub fn prune_expired_cooldown(&mut self, now_ms: u64) {
        if self.cooldown_until.is_some_and(|until| until <= now_ms) {
            self.cooldown_until = None;
        }
    }

    pub fn to_cooldown_view(&self, target_id: &str, now_ms: u64) -> Option<CooldownView> {
        let until = self.cooldown_until?;
        if until <= now_ms {
            return None;
        }
        Some(CooldownView {
            target_id: target_id.to_owned(),
            cooldown_until: until,
            remaining_ms: until.saturating_sub(now_ms),
            reason: self.last_failure_reason.clone(),
            class: self.last_failure_class,
            consecutive_failures: self.consecutive_failures,
        })
    }
}

/// RAII guard tracking an in-flight request against a target.
///
/// Decrements the shared atomic counter on drop (including panics and
/// cancelled async futures).
pub struct InFlightGuard {
    counter: Arc<AtomicUsize>,
}

impl InFlightGuard {
    pub fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self { counter }
    }

    pub fn count(&self) -> usize {
        self.counter.load(Ordering::Acquire)
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let _ = self
            .counter
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                Some(n.saturating_sub(1))
            });
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CooldownView {
    pub target_id: String,
    pub cooldown_until: u64,
    pub remaining_ms: u64,
    pub reason: Option<String>,
    pub class: Option<ErrorClass>,
    pub consecutive_failures: u32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn classifies_statuses_and_retryability() {
        for status in [400, 404, 413, 422] {
            let class = classify_status(status, true);
            assert_eq!(class, ErrorClass::NonRetryable4xx);
            assert!(!is_retryable(class));
        }

        assert_eq!(classify_status(401, false), ErrorClass::NonRetryable4xx);
        assert!(!is_retryable(classify_status(401, false)));
        assert_eq!(classify_status(403, false), ErrorClass::NonRetryable4xx);
        assert!(!is_retryable(classify_status(403, false)));

        assert_eq!(classify_status(401, true), ErrorClass::AuthFailure);
        assert!(is_retryable(classify_status(401, true)));
        assert_eq!(classify_status(403, true), ErrorClass::AuthFailure);
        assert!(is_retryable(classify_status(403, true)));

        assert_eq!(classify_status(429, false), ErrorClass::RateLimited429);
        assert!(is_retryable(ErrorClass::RateLimited429));

        for status in [408, 500, 502, 503, 504] {
            let class = classify_status(status, false);
            assert_eq!(class, ErrorClass::Transient5xx);
            assert!(is_retryable(class));
        }

        assert!(is_retryable(ErrorClass::Network));
        assert!(is_retryable(ErrorClass::PreFirstByteStream));
    }

    #[test]
    fn parses_retry_after_delta_seconds() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", HeaderValue::from_static("120"));
        assert_eq!(parse_retry_after(&headers, 5_000), Some(125_000));

        headers.insert("retry-after", HeaderValue::from_static("0"));
        assert_eq!(parse_retry_after(&headers, 5_000), Some(5_000));

        headers.insert("retry-after", HeaderValue::from_static("9999999999"));
        assert_eq!(
            parse_retry_after(&headers, 1_000),
            Some(1_000 + MAX_RETRY_AFTER_MS)
        );
    }

    #[test]
    fn parses_retry_after_http_dates() {
        let mut headers = HeaderMap::new();
        // 2026-01-01T00:00:00Z = 1767225600s = 1_767_225_600_000ms
        let expected = 1_767_225_600_000u64;
        let now_ms = expected - 60_000;

        // IMF-fixdate
        headers.insert(
            "retry-after",
            HeaderValue::from_static("Thu, 01 Jan 2026 00:00:00 GMT"),
        );
        assert_eq!(parse_retry_after(&headers, now_ms), Some(expected));

        // RFC 850
        headers.insert(
            "retry-after",
            HeaderValue::from_static("Thursday, 01-Jan-26 00:00:00 GMT"),
        );
        assert_eq!(parse_retry_after(&headers, now_ms), Some(expected));

        // ANSI C asctime()
        headers.insert(
            "retry-after",
            HeaderValue::from_static("Thu Jan  1 00:00:00 2026"),
        );
        assert_eq!(parse_retry_after(&headers, now_ms), Some(expected));

        // Past date clamps to now_ms
        assert_eq!(
            parse_retry_after(&headers, expected + 10_000),
            Some(expected + 10_000)
        );

        // Invalid value returns None
        headers.insert("retry-after", HeaderValue::from_static("not-a-date"));
        assert_eq!(parse_retry_after(&headers, now_ms), None);
    }

    #[test]
    fn non_retryable_failure_does_not_cooldown_target() {
        let mut health = TargetHealth::default();
        let cfg = CooldownSettings::default();
        let recorded = health.record_failure(
            ErrorClass::NonRetryable4xx,
            "bad request",
            None,
            &cfg,
            1_000,
        );
        assert!(!recorded);
        assert!(!health.is_cooling(1_000));
        assert_eq!(health.consecutive_failures, 0);
        assert_eq!(health.failures, 0);
    }

    #[test]
    fn retryable_failure_backs_off_and_respects_retry_after() {
        let mut health = TargetHealth::default();
        let cfg = CooldownSettings {
            rate_limit_secs: 60,
            auth_secs: 300,
            transient_secs: 30,
        };

        assert!(health.record_failure(ErrorClass::Transient5xx, "502", None, &cfg, 1_000));
        assert_eq!(health.cooldown_until, Some(31_000));
        assert_eq!(health.consecutive_failures, 1);

        // Second failure doubles backoff (60s from 2_000 = 62_000).
        assert!(health.record_failure(ErrorClass::Transient5xx, "503", None, &cfg, 2_000));
        assert_eq!(health.cooldown_until, Some(62_000));
        assert_eq!(health.consecutive_failures, 2);

        // Explicit Retry-After extends cooldown.
        assert!(health.record_failure(
            ErrorClass::RateLimited429,
            "429",
            Some(120_000),
            &cfg,
            3_000
        ));
        assert_eq!(health.cooldown_until, Some(120_000));

        // Success clears cooldown and consecutive failures.
        health.record_success(Some(150.0), 121_000);
        assert!(!health.is_cooling(121_000));
        assert_eq!(health.consecutive_failures, 0);
        assert_eq!(health.successes, 1);
        assert_eq!(health.ewma_ms, Some(150.0));
    }

    #[test]
    fn healthy_target_requires_consecutive_transient_failures_for_cooldown() {
        let mut health = TargetHealth::default();
        let cfg = CooldownSettings {
            rate_limit_secs: 60,
            auth_secs: 300,
            transient_secs: 30,
        };

        health.record_success(Some(120.0), 1_000);

        // First two transient 5xx/network/stream failures should not cool down a healthy target.
        assert!(health.record_failure(ErrorClass::Transient5xx, "502", None, &cfg, 2_000));
        assert!(!health.is_cooling(2_000));
        assert_eq!(health.cooldown_until, None);
        assert_eq!(health.consecutive_failures, 1);

        assert!(health.record_failure(ErrorClass::Network, "incomplete", None, &cfg, 3_000));
        assert!(!health.is_cooling(3_000));
        assert_eq!(health.cooldown_until, None);
        assert_eq!(health.consecutive_failures, 2);

        // Third consecutive failure enters cooldown at 1x transient_secs.
        assert!(health.record_failure(ErrorClass::PreFirstByteStream, "eof", None, &cfg, 4_000));
        assert!(health.is_cooling(4_000));
        assert_eq!(health.cooldown_until, Some(34_000));
        assert_eq!(health.consecutive_failures, 3);

        // Fourth consecutive failure doubles backoff (2x transient_secs).
        assert!(health.record_failure(ErrorClass::Transient5xx, "502", None, &cfg, 5_000));
        assert_eq!(health.cooldown_until, Some(65_000));
        assert_eq!(health.consecutive_failures, 4);

        // Success resets streak; explicit Retry-After and 429 still cool down immediately.
        health.record_success(Some(100.0), 70_000);
        assert!(health.record_failure(
            ErrorClass::Transient5xx,
            "503",
            Some(90_000),
            &cfg,
            71_000
        ));
        assert_eq!(health.cooldown_until, Some(90_000));

        health.record_success(Some(100.0), 91_000);
        assert!(health.record_failure(ErrorClass::RateLimited429, "429", None, &cfg, 92_000));
        assert_eq!(health.cooldown_until, Some(152_000));
    }

    #[test]
    fn inflight_guard_decrements_on_drop_and_panic() {
        let counter = Arc::new(AtomicUsize::new(0));
        {
            let guard = InFlightGuard::new(counter.clone());
            assert_eq!(guard.count(), 1);
            assert_eq!(counter.load(Ordering::Acquire), 1);
        }
        assert_eq!(counter.load(Ordering::Acquire), 0);

        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = InFlightGuard::new(counter.clone());
            assert_eq!(counter.load(Ordering::Acquire), 1);
            panic!("simulated handler panic");
        }));
        assert!(panicked.is_err());
        assert_eq!(counter.load(Ordering::Acquire), 0);
    }
}
