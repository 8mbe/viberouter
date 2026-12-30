use serde::{Deserialize, Serialize};

pub const DEFAULT_STALE_AFTER_MS: u64 = 15 * 60 * 1000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QuotaSnapshot {
    pub remaining_short: Option<f64>,
    pub remaining_week: Option<f64>,
    pub short_reset_ms: Option<u64>,
    pub week_reset_ms: Option<u64>,
    pub effective_score: f64,
    pub freshness_ms: Option<u64>,
    pub is_stale: bool,
    pub exhausted: bool,
}

impl QuotaSnapshot {
    pub fn unknown() -> Self {
        Self::default()
    }

    pub fn is_usable(&self) -> bool {
        !self.exhausted
    }
}

/// Computes a unified quota snapshot from subscription readings, reusing the
/// short/weekly burn-rate calculation from `accounts::score`.
pub fn from_readings(readings: &[crate::Reading], now_ms: u64) -> QuotaSnapshot {
    let Some(last) = readings.last() else {
        return QuotaSnapshot {
            is_stale: true,
            ..QuotaSnapshot::default()
        };
    };

    let freshness_ms = Some(now_ms.saturating_sub(last.time));
    let short_reset_passed = now_ms >= last.short_reset;
    let week_reset_passed = now_ms >= last.week_reset;
    let is_stale = freshness_ms.is_some_and(|age| age > DEFAULT_STALE_AFTER_MS)
        || short_reset_passed
        || week_reset_passed;

    let remaining_short = if short_reset_passed {
        Some(100.0)
    } else {
        Some(last.short.clamp(0.0, 100.0))
    };
    let remaining_week = if week_reset_passed {
        Some(100.0)
    } else {
        Some(last.week.clamp(0.0, 100.0))
    };

    let short_exhausted = !short_reset_passed && last.short <= 0.0;
    let week_exhausted = !week_reset_passed && last.week <= 0.0;
    let exhausted = short_exhausted || week_exhausted;

    let effective_score = if exhausted {
        0.0
    } else if !short_reset_passed && !week_reset_passed {
        // Exact burn-rate logic from `accounts::score`.
        let mut short_used = 0.0;
        let mut weekly_used = 0.0;
        for pair in readings.windows(2).rev() {
            let (a, b) = (&pair[0], &pair[1]);
            if a.week_reset <= b.time || b.week > a.week {
                break;
            }
            if a.short_reset <= b.time || b.short > a.short {
                continue;
            }
            short_used += a.short - b.short;
            weekly_used += a.week - b.week;
        }
        if weekly_used > 0.0 && short_used > 0.0 {
            last.short.min(last.week * short_used / weekly_used).max(0.0)
        } else {
            last.short.max(0.0)
        }
    } else {
        remaining_short
            .unwrap_or(100.0)
            .min(remaining_week.unwrap_or(100.0))
    };

    QuotaSnapshot {
        remaining_short,
        remaining_week,
        short_reset_ms: Some(last.short_reset),
        week_reset_ms: Some(last.week_reset),
        effective_score,
        freshness_ms,
        is_stale,
        exhausted,
    }
}

fn parse_rfc3339_ms(raw: &str) -> Option<u64> {
    let dt = chrono::DateTime::parse_from_rfc3339(raw.trim()).ok()?;
    u64::try_from(dt.timestamp_millis()).ok()
}

fn is_session_bucket(window: &str) -> bool {
    let lower = window.trim().to_ascii_lowercase();
    lower == "5h" || lower.contains("hour") || lower.contains("session")
}

fn is_weekly_bucket(window: &str) -> bool {
    let lower = window.trim().to_ascii_lowercase();
    lower == "weekly" || lower.contains("week") || lower.contains("7d")
}

fn group_matches_hint(group: &crate::accounts::Group, hint: &str) -> bool {
    let hint = hint.trim().to_ascii_lowercase();
    if hint.is_empty() {
        return true;
    }
    if group.name.to_ascii_lowercase().contains(&hint) {
        return true;
    }
    if group
        .description
        .as_deref()
        .is_some_and(|d| d.to_ascii_lowercase().contains(&hint))
    {
        return true;
    }
    group.buckets.iter().any(|b| {
        b.id.as_deref()
            .is_some_and(|id| id.to_ascii_lowercase().contains(&hint))
            || b.kind
                .as_deref()
                .is_some_and(|k| k.to_ascii_lowercase().contains(&hint))
    })
}

fn snapshot_for_group(group: &crate::accounts::Group, now_ms: u64) -> QuotaSnapshot {
    let mut remaining_short: Option<f64> = None;
    let mut remaining_week: Option<f64> = None;
    let mut short_reset_ms: Option<u64> = None;
    let mut week_reset_ms: Option<u64> = None;
    let mut latest_time: Option<u64> = None;
    let mut exhausted = false;
    let mut reset_passed = false;

    for bucket in &group.buckets {
        if bucket.disabled {
            continue;
        }
        if let Some((t, _)) = bucket.history.back() {
            latest_time = Some(latest_time.map_or(*t, |prev| prev.max(*t)));
        }
        let reset_ms = bucket.reset_time.as_deref().and_then(parse_rfc3339_ms);
        let pct = bucket
            .remaining_fraction
            .map(|f| (f * 100.0).clamp(0.0, 100.0));
        let bucket_reset_passed = reset_ms.is_some_and(|ms| ms <= now_ms);
        if bucket_reset_passed {
            reset_passed = true;
        }

        let effective_pct = if bucket_reset_passed {
            Some(100.0)
        } else {
            pct
        };
        let bucket_exhausted = !bucket_reset_passed && pct.is_some_and(|p| p <= 0.0);

        if is_weekly_bucket(&bucket.window) {
            if bucket_exhausted {
                exhausted = true;
            }
            if let Some(p) = effective_pct {
                remaining_week = Some(remaining_week.map_or(p, |prev| prev.min(p)));
            }
            if let Some(ms) = reset_ms {
                week_reset_ms = Some(week_reset_ms.map_or(ms, |prev| prev.min(ms)));
            }
        } else if is_session_bucket(&bucket.window) {
            if bucket_exhausted {
                exhausted = true;
            }
            if let Some(p) = effective_pct {
                remaining_short = Some(remaining_short.map_or(p, |prev| prev.min(p)));
            }
            if let Some(ms) = reset_ms {
                short_reset_ms = Some(short_reset_ms.map_or(ms, |prev| prev.min(ms)));
            }
        }
    }

    let freshness_ms = latest_time.map(|t| now_ms.saturating_sub(t));
    let is_stale =
        reset_passed || freshness_ms.is_some_and(|age| age > DEFAULT_STALE_AFTER_MS);
    let effective_score = if exhausted {
        0.0
    } else {
        match (remaining_short, remaining_week) {
            (Some(s), Some(w)) => s.min(w),
            (Some(s), None) => s,
            (None, Some(w)) => w,
            (None, None) => 0.0,
        }
    };

    QuotaSnapshot {
        remaining_short,
        remaining_week,
        short_reset_ms,
        week_reset_ms,
        effective_score,
        freshness_ms,
        is_stale,
        exhausted,
    }
}

/// Computes a unified quota snapshot from Antigravity usage groups.
///
/// When `model_hint` matches one or more groups, scoring is restricted to those
/// groups; otherwise all groups are considered. Prefers a usable group with the
/// highest `effective_score` (breaking ties by soonest weekly reset).
pub fn from_agy_groups(
    groups: &[crate::accounts::Group],
    model_hint: Option<&str>,
    now_ms: u64,
) -> QuotaSnapshot {
    if groups.is_empty() {
        return QuotaSnapshot {
            is_stale: true,
            ..QuotaSnapshot::default()
        };
    }
    let matched: Vec<&crate::accounts::Group> = match model_hint {
        Some(hint) if !hint.trim().is_empty() => {
            let filtered: Vec<_> = groups.iter().filter(|g| group_matches_hint(g, hint)).collect();
            if filtered.is_empty() {
                groups.iter().collect()
            } else {
                filtered
            }
        }
        _ => groups.iter().collect(),
    };

    matched
        .into_iter()
        .map(|g| snapshot_for_group(g, now_ms))
        .max_by(|a, b| {
            (!a.exhausted)
                .cmp(&!b.exhausted)
                .then_with(|| a.effective_score.total_cmp(&b.effective_score))
                .then_with(|| {
                    let ar = a.week_reset_ms.unwrap_or(u64::MAX);
                    let br = b.week_reset_ms.unwrap_or(u64::MAX);
                    br.cmp(&ar)
                })
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    fn reading(time: u64, short: f64, week: f64, short_reset: u64, week_reset: u64) -> crate::Reading {
        crate::Reading {
            tokens: None,
            time,
            short,
            week,
            short_reset,
            week_reset,
        }
    }

    #[test]
    fn readings_snapshot_matches_burn_rate_score() {
        let now = 200_000;
        let short_reset = now + 3_600_000;
        let week_reset = now + 86_400_000;
        // Burned 10 short & 5 weekly => ratio 2.0 => remaining week 20 supports 40 short.
        let readings = vec![
            reading(now - 60_000, 90.0, 25.0, short_reset, week_reset),
            reading(now - 10_000, 80.0, 20.0, short_reset, week_reset),
        ];
        let snap = from_readings(&readings, now);
        assert!(!snap.exhausted);
        assert!(!snap.is_stale);
        assert_eq!(snap.remaining_short, Some(80.0));
        assert_eq!(snap.remaining_week, Some(20.0));
        assert!((snap.effective_score - 40.0).abs() < 1e-9);
    }

    #[test]
    fn readings_snapshot_detects_exhaustion_and_reset_rollover() {
        let now = 500_000;
        let exhausted = from_readings(
            &[reading(now - 1_000, 0.0, 50.0, now + 60_000, now + 600_000)],
            now,
        );
        assert!(exhausted.exhausted);
        assert_eq!(exhausted.effective_score, 0.0);

        let week_exhausted = from_readings(
            &[reading(now - 1_000, 80.0, 0.0, now + 60_000, now + 600_000)],
            now,
        );
        assert!(week_exhausted.exhausted);
        assert_eq!(week_exhausted.effective_score, 0.0);

        let rolled = from_readings(
            &[reading(now - 1_000, 0.0, 60.0, now - 500, now + 600_000)],
            now,
        );
        assert!(!rolled.exhausted);
        assert!(rolled.is_stale);
        assert_eq!(rolled.remaining_short, Some(100.0));
        assert_eq!(rolled.remaining_week, Some(60.0));
    }

    #[test]
    fn agy_groups_detects_weekly_exhaustion_and_model_hint() {
        let now_ms = 1_767_225_600_000u64; // 2026-01-01T00:00:00Z
        let future = "2026-01-02T00:00:00Z".to_string();
        let groups = vec![
            crate::accounts::Group {
                name: "Claude".into(),
                description: None,
                buckets: vec![
                    crate::accounts::Bucket {
                        id: Some("claude-5h".into()),
                        kind: None,
                        window: "5h".into(),
                        remaining_fraction: Some(0.9),
                        reset_time: Some(future.clone()),
                        disabled: false,
                        history: VecDeque::from([(now_ms - 10_000, 0.9)]),
                    },
                    crate::accounts::Bucket {
                        id: Some("claude-week".into()),
                        kind: None,
                        window: "weekly".into(),
                        remaining_fraction: Some(0.0),
                        reset_time: Some(future.clone()),
                        disabled: false,
                        history: VecDeque::from([(now_ms - 10_000, 0.0)]),
                    },
                ],
            },
            crate::accounts::Group {
                name: "Gemini".into(),
                description: None,
                buckets: vec![
                    crate::accounts::Bucket {
                        id: Some("gemini-5h".into()),
                        kind: None,
                        window: "5h".into(),
                        remaining_fraction: Some(0.7),
                        reset_time: Some(future.clone()),
                        disabled: false,
                        history: VecDeque::from([(now_ms - 5_000, 0.7)]),
                    },
                    crate::accounts::Bucket {
                        id: Some("gemini-week".into()),
                        kind: None,
                        window: "weekly".into(),
                        remaining_fraction: Some(0.5),
                        reset_time: Some(future),
                        disabled: false,
                        history: VecDeque::from([(now_ms - 5_000, 0.5)]),
                    },
                ],
            },
        ];

        let claude = from_agy_groups(&groups, Some("claude"), now_ms);
        assert!(claude.exhausted);
        assert_eq!(claude.effective_score, 0.0);

        let gemini = from_agy_groups(&groups, Some("gemini"), now_ms);
        assert!(!gemini.exhausted);
        assert_eq!(gemini.remaining_short, Some(70.0));
        assert_eq!(gemini.remaining_week, Some(50.0));
        assert!((gemini.effective_score - 50.0).abs() < 1e-9);

        let best = from_agy_groups(&groups, None, now_ms);
        assert!(!best.exhausted);
        assert!((best.effective_score - 50.0).abs() < 1e-9);
    }
}
