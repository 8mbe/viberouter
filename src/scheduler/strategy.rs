use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::eligibility::Candidate;

const NOISE_FLOOR_MS: f64 = 25.0;
const TIER_RATIO: f64 = 1.25;
const UNMEASURED_BASELINE_MS: f64 = 500.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    #[default]
    Fastest,
    Manual,
    RoundRobin,
    Weighted,
    FillFirst,
    ExpiringQuotaFirst,
    PriorityTiers,
}

impl Strategy {
    pub fn as_str(self) -> &'static str {
        match self {
            Strategy::Fastest => "fastest",
            Strategy::Manual => "manual",
            Strategy::RoundRobin => "round_robin",
            Strategy::Weighted => "weighted",
            Strategy::FillFirst => "fill_first",
            Strategy::ExpiringQuotaFirst => "expiring_quota_first",
            Strategy::PriorityTiers => "priority_tiers",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountPolicy {
    pub tier: u8,
    pub weight: u32,
}

impl Default for AccountPolicy {
    fn default() -> Self {
        Self { tier: 0, weight: 1 }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AffinitySettings {
    pub enabled: bool,
    pub ttl_secs: u64,
    pub break_on_cooldown: bool,
}

impl Default for AffinitySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            ttl_secs: 3600,
            break_on_cooldown: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShadowSettings {
    pub enabled: bool,
    pub strategy: Strategy,
}

impl Default for ShadowSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            strategy: Strategy::ExpiringQuotaFirst,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CooldownSettings {
    pub rate_limit_secs: u64,
    pub auth_secs: u64,
    pub transient_secs: u64,
}

impl Default for CooldownSettings {
    fn default() -> Self {
        Self {
            rate_limit_secs: 60,
            auth_secs: 300,
            transient_secs: 30,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SchedulerSettings {
    pub strategy: Strategy,
    pub affinity: AffinitySettings,
    pub shadow: ShadowSettings,
    pub cooldown: CooldownSettings,
    pub policies: HashMap<String, AccountPolicy>,
}

impl SchedulerSettings {
    pub fn policy_for(&self, target_id: &str) -> AccountPolicy {
        self.policies.get(target_id).cloned().unwrap_or_default()
    }
}

fn latency_tier(latency_ms: Option<f64>) -> u32 {
    let ms = latency_ms.unwrap_or(UNMEASURED_BASELINE_MS);
    if !ms.is_finite() || ms <= NOISE_FLOOR_MS {
        return 0;
    }
    ((ms / NOISE_FLOOR_MS).ln() / TIER_RATIO.ln()).floor() as u32 + 1
}

fn has_usable_quota(c: &Candidate) -> bool {
    !c.quota.exhausted
        && c.quota.remaining_short.is_none_or(|s| s > 0.0)
        && c.quota.remaining_week.is_none_or(|w| w > 0.0)
}

fn future_reset(reset_ms: Option<u64>, now_ms: u64) -> Option<u64> {
    reset_ms.filter(|&ms| ms > now_ms)
}

/// Orders `candidates` according to `strategy`, returning:
/// - ordered indices into `candidates`
/// - an optional updated round-robin/weighted cursor (for stateful strategies)
/// - a short reason string describing the ordering rule
pub fn order_candidates(
    candidates: &[Candidate],
    strategy: Strategy,
    rr_cursor: Option<usize>,
    now_ms: u64,
) -> (Vec<usize>, Option<usize>, &'static str) {
    let n = candidates.len();
    if n == 0 {
        return (Vec::new(), rr_cursor, "no_candidates");
    }
    let mut indices: Vec<usize> = (0..n).collect();

    match strategy {
        Strategy::Fastest => {
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                (
                    !c.favorite,
                    c.is_cooling(now_ms),
                    c.degraded,
                    latency_tier(c.latency_ms),
                    c.in_flight,
                    c.manual_index,
                )
            });
            (indices, rr_cursor, "fastest")
        }
        Strategy::Manual => {
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                (c.is_cooling(now_ms), !c.favorite, c.manual_index)
            });
            (indices, rr_cursor, "manual")
        }
        Strategy::RoundRobin => {
            let start = rr_cursor.unwrap_or(0) % n;
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                let rot = (i + n - start) % n;
                (c.is_cooling(now_ms), c.degraded, rot)
            });
            let next_cursor = Some((start + 1) % n);
            (indices, next_cursor, "round_robin")
        }
        Strategy::Weighted => {
            // Sort by (cooling, degraded, manual_index) first to make weight
            // intervals stable across calls.
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                (c.is_cooling(now_ms), c.degraded, c.manual_index)
            });
            let healthy_len = indices
                .iter()
                .take_while(|&&i| !candidates[i].is_cooling(now_ms))
                .count();
            if healthy_len > 1 {
                let total_weight: u64 = indices[..healthy_len]
                    .iter()
                    .map(|&i| candidates[i].weight.max(1) as u64)
                    .sum();
                let cursor = rr_cursor.unwrap_or(0) as u64;
                let pick = cursor % total_weight.max(1);
                let mut acc = 0u64;
                let mut chosen_pos = 0usize;
                for (pos, &idx) in indices[..healthy_len].iter().enumerate() {
                    acc += candidates[idx].weight.max(1) as u64;
                    if pick < acc {
                        chosen_pos = pos;
                        break;
                    }
                }
                let chosen = indices.remove(chosen_pos);
                indices.insert(0, chosen);
                let next_cursor = Some(cursor.wrapping_add(1) as usize);
                (indices, next_cursor, "weighted")
            } else {
                (indices, rr_cursor, "weighted")
            }
        }
        Strategy::FillFirst => {
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                (
                    c.is_cooling(now_ms),
                    !has_usable_quota(c),
                    c.tier,
                    !c.favorite,
                    c.manual_index,
                    c.in_flight,
                )
            });
            (indices, rr_cursor, "fill_first")
        }
        Strategy::ExpiringQuotaFirst => {
            indices.sort_by(|&ai, &bi| {
                let a = &candidates[ai];
                let b = &candidates[bi];
                let a_cool = a.is_cooling(now_ms);
                let b_cool = b.is_cooling(now_ms);
                let a_usable = has_usable_quota(a);
                let b_usable = has_usable_quota(b);
                let a_week_reset = future_reset(a.quota.week_reset_ms, now_ms);
                let b_week_reset = future_reset(b.quota.week_reset_ms, now_ms);
                let a_short_reset = future_reset(a.quota.short_reset_ms, now_ms);
                let b_short_reset = future_reset(b.quota.short_reset_ms, now_ms);

                a_cool
                    .cmp(&b_cool)
                    .then_with(|| (!a_usable).cmp(&!b_usable))
                    .then_with(|| a.degraded.cmp(&b.degraded))
                    .then_with(|| {
                        a_week_reset
                            .is_none()
                            .cmp(&b_week_reset.is_none())
                            .then_with(|| a_week_reset.unwrap_or(u64::MAX).cmp(&b_week_reset.unwrap_or(u64::MAX)))
                    })
                    .then_with(|| {
                        a_short_reset
                            .is_none()
                            .cmp(&b_short_reset.is_none())
                            .then_with(|| a_short_reset.unwrap_or(u64::MAX).cmp(&b_short_reset.unwrap_or(u64::MAX)))
                    })
                    .then_with(|| b.quota.effective_score.total_cmp(&a.quota.effective_score))
                    .then_with(|| a.in_flight.cmp(&b.in_flight))
                    .then_with(|| a.manual_index.cmp(&b.manual_index))
            });
            (indices, rr_cursor, "expiring_quota_first")
        }
        Strategy::PriorityTiers => {
            indices.sort_by_key(|&i| {
                let c = &candidates[i];
                (
                    c.is_cooling(now_ms),
                    !has_usable_quota(c),
                    c.tier,
                    !c.favorite,
                    c.degraded,
                    latency_tier(c.latency_ms),
                    c.in_flight,
                    c.manual_index,
                )
            });
            (indices, rr_cursor, "priority_tiers")
        }
    }
}

/// Evaluates the configured shadow strategy without mutating live routing or
/// round-robin cursors.
pub fn evaluate_shadow(
    candidates: &[Candidate],
    settings: &SchedulerSettings,
    rr_cursor: Option<usize>,
    now_ms: u64,
) -> (Option<String>, Option<String>) {
    if !settings.shadow.enabled || candidates.is_empty() {
        return (None, None);
    }
    let (ordered, _ignored_cursor, reason) =
        order_candidates(candidates, settings.shadow.strategy, rr_cursor, now_ms);
    let selected_id = ordered.first().map(|&idx| candidates[idx].id.clone());
    (selected_id, Some(reason.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::eligibility::TargetKind;
    use crate::scheduler::quota::QuotaSnapshot;

    fn cand(id: &str, manual_index: usize) -> Candidate {
        Candidate {
            id: id.into(),
            label: id.into(),
            provider: "codex".into(),
            kind: TargetKind::CodexSubscription,
            upstream_model: "gpt-5".into(),
            proxy_scope: None,
            favorite: false,
            tier: 0,
            weight: 1,
            quota: QuotaSnapshot {
                remaining_short: Some(80.0),
                remaining_week: Some(80.0),
                short_reset_ms: Some(10_000),
                week_reset_ms: Some(100_000),
                effective_score: 80.0,
                freshness_ms: Some(1_000),
                is_stale: false,
                exhausted: false,
            },
            latency_ms: Some(100.0),
            degraded: false,
            cooldown_until: None,
            in_flight: 0,
            manual_index,
        }
    }

    #[test]
    fn settings_deserialize_with_defaults_for_legacy_configs() {
        let parsed: SchedulerSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(parsed.strategy, Strategy::Fastest);
        assert!(parsed.affinity.enabled);
        assert_eq!(parsed.affinity.ttl_secs, 3600);
        assert!(parsed.affinity.break_on_cooldown);
        assert!(!parsed.shadow.enabled);
        assert_eq!(parsed.shadow.strategy, Strategy::ExpiringQuotaFirst);
        assert_eq!(parsed.cooldown.rate_limit_secs, 60);
        assert_eq!(parsed.cooldown.auth_secs, 300);
        assert_eq!(parsed.cooldown.transient_secs, 30);
    }

    #[test]
    fn expiring_quota_first_prefers_soonest_weekly_reset_with_usable_quota() {
        let now = 1_000;
        let mut soon = cand("soon", 1);
        soon.quota.week_reset_ms = Some(now + 10_000);
        soon.quota.remaining_short = Some(40.0);
        soon.quota.remaining_week = Some(40.0);

        let mut later = cand("later", 0);
        later.quota.week_reset_ms = Some(now + 500_000);
        later.quota.remaining_short = Some(100.0);
        later.quota.remaining_week = Some(100.0);

        let mut exhausted_soon = cand("exhausted", 2);
        exhausted_soon.quota.week_reset_ms = Some(now + 1_000);
        exhausted_soon.quota.exhausted = true;
        exhausted_soon.quota.remaining_week = Some(0.0);

        let list = vec![later, soon, exhausted_soon];
        let (order, _, reason) = order_candidates(&list, Strategy::ExpiringQuotaFirst, None, now);
        assert_eq!(reason, "expiring_quota_first");
        let ids: Vec<_> = order.iter().map(|&i| list[i].id.as_str()).collect();
        assert_eq!(ids, vec!["soon", "later", "exhausted"]);
    }

    #[test]
    fn round_robin_and_weighted_rotate_deterministically() {
        let mut a = cand("a", 0);
        a.weight = 3;
        let mut b = cand("b", 1);
        b.weight = 1;
        let list = vec![a, b];

        let (o1, c1, _) = order_candidates(&list, Strategy::RoundRobin, None, 1_000);
        let (o2, c2, _) = order_candidates(&list, Strategy::RoundRobin, c1, 1_000);
        assert_eq!(list[o1[0]].id, "a");
        assert_eq!(list[o2[0]].id, "b");
        assert_eq!(c2, Some(0));

        let mut cursor = None;
        let mut counts = HashMap::new();
        for _ in 0..8 {
            let (ord, next, _) = order_candidates(&list, Strategy::Weighted, cursor, 1_000);
            *counts.entry(list[ord[0]].id.clone()).or_insert(0) += 1;
            cursor = next;
        }
        assert_eq!(counts.get("a"), Some(&6));
        assert_eq!(counts.get("b"), Some(&2));
    }

    #[test]
    fn priority_tiers_and_fill_first_and_fastest_and_manual() {
        let mut slow_t0 = cand("slow-t0", 0);
        slow_t0.tier = 0;
        slow_t0.latency_ms = Some(600.0);
        let mut fast_t1 = cand("fast-t1", 1);
        fast_t1.tier = 1;
        fast_t1.latency_ms = Some(50.0);
        let mut cooling_t0 = cand("cooling-t0", 2);
        cooling_t0.tier = 0;
        cooling_t0.cooldown_until = Some(5_000);

        let list = vec![slow_t0, fast_t1, cooling_t0];

        let (pt, _, _) = order_candidates(&list, Strategy::PriorityTiers, None, 1_000);
        assert_eq!(
            pt.iter().map(|&i| list[i].id.as_str()).collect::<Vec<_>>(),
            vec!["slow-t0", "fast-t1", "cooling-t0"]
        );

        let (fastest, _, _) = order_candidates(&list, Strategy::Fastest, None, 1_000);
        assert_eq!(list[fastest[0]].id, "fast-t1");

        let (fill, _, _) = order_candidates(&list, Strategy::FillFirst, None, 1_000);
        assert_eq!(list[fill[0]].id, "slow-t0");

        let (manual, _, _) = order_candidates(&list, Strategy::Manual, None, 1_000);
        assert_eq!(list[manual[0]].id, "slow-t0");
    }

    #[test]
    fn shadow_evaluator_does_not_mutate_live_cursor() {
        let mut slow_soon = cand("soon", 0);
        slow_soon.latency_ms = Some(600.0);
        slow_soon.quota.week_reset_ms = Some(20_000);
        let mut fast_later = cand("fast", 1);
        fast_later.latency_ms = Some(50.0);
        fast_later.quota.week_reset_ms = Some(900_000);

        let list = vec![slow_soon, fast_later];
        let mut settings = SchedulerSettings::default();
        settings.strategy = Strategy::Fastest;
        settings.shadow = ShadowSettings {
            enabled: true,
            strategy: Strategy::ExpiringQuotaFirst,
        };

        let (shadow_id, shadow_reason) = evaluate_shadow(&list, &settings, Some(1), 1_000);
        assert_eq!(shadow_id.as_deref(), Some("soon"));
        assert_eq!(shadow_reason.as_deref(), Some("expiring_quota_first"));

        settings.shadow.enabled = false;
        assert_eq!(evaluate_shadow(&list, &settings, Some(1), 1_000), (None, None));
    }
}
