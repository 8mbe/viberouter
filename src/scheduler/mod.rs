pub mod affinity;
pub mod decision;
pub mod eligibility;
pub mod health;
pub mod quota;
pub mod strategy;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub use affinity::{SessionAssignment, SessionRegistry};
pub use decision::{CandidateTrace, DecisionLog, RoutingDecision};
pub use eligibility::{Candidate, SelectContext};
pub use health::{CooldownView, ErrorClass, InFlightGuard, TargetHealth};
pub use strategy::{CooldownSettings, SchedulerSettings};

pub struct SelectResult {
    pub selected: Option<Candidate>,
    pub ordered: Vec<Candidate>,
    pub decision: RoutingDecision,
}

/// Thread-safe routing scheduler with zero dependency on `App.edit`.
///
/// Tracks per-target health/cooldowns, active in-flight counts, round-robin
/// cursors, session affinity, and a bounded routing decision log. Each mutex is
/// locked independently (never nested) to avoid deadlocks.
pub struct Scheduler {
    health: Mutex<HashMap<String, TargetHealth>>,
    health_dirty: AtomicBool,
    inflight: Mutex<HashMap<String, Arc<AtomicUsize>>>,
    rr_cursors: Mutex<HashMap<String, usize>>,
    affinity: Mutex<SessionRegistry>,
    decisions: Mutex<DecisionLog>,
    settings: Mutex<SchedulerSettings>,
}

impl Default for Scheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl Scheduler {
    pub fn new() -> Self {
        Self::with_limits(
            affinity::DEFAULT_MAX_SESSIONS,
            decision::DEFAULT_MAX_DECISIONS,
        )
    }

    pub fn with_limits(max_sessions: usize, max_decisions: usize) -> Self {
        Self {
            health: Mutex::new(HashMap::new()),
            health_dirty: AtomicBool::new(false),
            inflight: Mutex::new(HashMap::new()),
            rr_cursors: Mutex::new(HashMap::new()),
            affinity: Mutex::new(SessionRegistry::new(max_sessions)),
            decisions: Mutex::new(DecisionLog::new(max_decisions)),
            settings: Mutex::new(SchedulerSettings::default()),
        }
    }

    pub fn update_settings(&self, settings: SchedulerSettings) {
        *self.settings.lock().unwrap() = settings;
    }

    pub fn settings(&self) -> SchedulerSettings {
        self.settings.lock().unwrap().clone()
    }

    pub fn strategy_name(&self) -> String {
        self.settings.lock().unwrap().strategy.as_str().to_owned()
    }

    pub fn shadow_mode(&self) -> bool {
        self.settings.lock().unwrap().shadow.enabled
    }

    pub fn active_sessions_count(&self) -> usize {
        let ttl_ms = self
            .settings
            .lock()
            .unwrap()
            .affinity
            .ttl_secs
            .saturating_mul(1000);
        self.affinity
            .lock()
            .unwrap()
            .active_list(ttl_ms, crate::now())
            .len()
    }

    pub fn cooling_targets_count(&self, now_ms: u64) -> usize {
        self.health
            .lock()
            .unwrap()
            .values()
            .filter(|h| h.is_cooling(now_ms))
            .count()
    }

    pub fn cooldown_until(&self, id: &str, now_ms: u64) -> Option<u64> {
        self.health
            .lock()
            .unwrap()
            .get(id)
            .and_then(|h| h.cooldown_until.filter(|&u| u > now_ms))
    }

    pub fn cooldowns(&self, now_ms: u64) -> Vec<crate::management_v8::CooldownEntry> {
        self.cooldown_views(now_ms)
            .into_iter()
            .map(|view| crate::management_v8::CooldownEntry {
                id: view.target_id,
                provider: None,
                cooldown_until: view.cooldown_until,
                reason: view.reason,
            })
            .collect()
    }

    pub fn sessions(&self, now_ms: u64) -> Vec<crate::management_v8::SessionEntry> {
        let ttl_ms = self
            .settings
            .lock()
            .unwrap()
            .affinity
            .ttl_secs
            .saturating_mul(1000);
        self.active_sessions(ttl_ms, now_ms)
            .into_iter()
            .map(|s| crate::management_v8::SessionEntry {
                session_id: s.session_key,
                account_id: s.account_id,
                provider: Some(s.provider),
                expires_at: s.last_seen_at.saturating_add(ttl_ms),
            })
            .collect()
    }

    pub fn decisions(&self, limit: usize) -> Vec<crate::management_v8::DecisionEntry> {
        self.recent_decisions(limit)
            .into_iter()
            .map(|d| crate::management_v8::DecisionEntry {
                time_ms: d.time,
                model: d.model,
                selected_id: d.selected_id.unwrap_or_default(),
                shadow_id: d.shadow_selected_id,
                strategy: d.strategy.as_str().to_owned(),
                reason: Some(d.reason),
            })
            .collect()
    }

    pub fn load_health(&self, saved: HashMap<String, TargetHealth>) {
        *self.health.lock().unwrap() = saved;
        self.health_dirty.store(false, Ordering::Release);
    }

    pub fn snapshot_health(&self) -> HashMap<String, TargetHealth> {
        self.health.lock().unwrap().clone()
    }

    /// Returns `true` if health state has changed since the last clean/take call
    /// and atomically clears the dirty flag for debounced persistence.
    pub fn take_health_dirty(&self) -> bool {
        self.health_dirty.swap(false, Ordering::AcqRel)
    }

    pub fn get_health(&self, target_id: &str) -> Option<TargetHealth> {
        self.health.lock().unwrap().get(target_id).cloned()
    }

    pub fn inflight_count(&self, target_id: &str) -> usize {
        self.inflight
            .lock()
            .unwrap()
            .get(target_id)
            .map_or(0, |c| c.load(Ordering::Acquire))
    }

    pub fn acquire_inflight(&self, target_id: &str) -> InFlightGuard {
        let counter = self
            .inflight
            .lock()
            .unwrap()
            .entry(target_id.to_owned())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone();
        InFlightGuard::new(counter)
    }

    /// Selects and orders eligible candidates for a request, applying session
    /// affinity, the configured strategy, shadow evaluation, and decision tracing.
    pub fn select(
        &self,
        mut candidates: Vec<Candidate>,
        ctx: &SelectContext<'_>,
        settings: &SchedulerSettings,
    ) -> SelectResult {
        let cooldown_snapshot: HashMap<String, (Option<u64>, Option<f64>, bool)> = {
            let health = self.health.lock().unwrap();
            health
                .iter()
                .map(|(id, h)| {
                    (
                        id.clone(),
                        (h.cooldown_until, h.ewma_ms, h.is_degraded(ctx.now_ms)),
                    )
                })
                .collect()
        };
        let inflight_snapshot: HashMap<String, usize> = {
            let inflight = self.inflight.lock().unwrap();
            inflight
                .iter()
                .map(|(id, c)| (id.clone(), c.load(Ordering::Acquire)))
                .collect()
        };

        for c in &mut candidates {
            if let Some(policy) = settings.policies.get(&c.id) {
                c.tier = policy.tier;
                c.weight = policy.weight;
            }
            if let Some(&(cooldown_until, ewma_ms, degraded)) = cooldown_snapshot.get(&c.id) {
                if let Some(until) = cooldown_until.filter(|&u| u > ctx.now_ms) {
                    c.cooldown_until = Some(c.cooldown_until.map_or(until, |prev| prev.max(until)));
                }
                if c.latency_ms.is_none() {
                    c.latency_ms = ewma_ms;
                }
                c.degraded |= degraded;
            }
            if let Some(&count) = inflight_snapshot.get(&c.id) {
                c.in_flight = count;
            }
        }

        let filtered = eligibility::filter_candidates(candidates, ctx);
        let fallback_from = ctx.excluded_ids.last().cloned();
        let ttl_ms = settings.affinity.ttl_secs.saturating_mul(1000);
        let cursor_key = format!("{}:{}", ctx.provider, ctx.model);
        let current_cursor = self.rr_cursors.lock().unwrap().get(&cursor_key).copied();

        let (shadow_selected_id, shadow_reason) =
            strategy::evaluate_shadow(&filtered.eligible, settings, current_cursor, ctx.now_ms);

        let affinity_match: Option<(SessionAssignment, bool)> =
            if settings.affinity.enabled {
                ctx.session.and_then(|signal| {
                    let mut reg = self.affinity.lock().unwrap();
                    reg.lookup(signal, ttl_ms, ctx.now_ms)
                        .map(|assignment| (assignment, signal.strict_continuation))
                })
            } else {
                None
            };

        let (order, next_cursor, mut reason) = strategy::order_candidates(
            &filtered.eligible,
            settings.strategy,
            current_cursor,
            ctx.now_ms,
        );
        let mut ordered: Vec<Candidate> = order
            .into_iter()
            .map(|idx| filtered.eligible[idx].clone())
            .collect();

        let affinity_pinned_id = affinity_match.as_ref().map(|(a, _)| a.account_id.clone());
        let mut affinity_hit = false;
        let mut strict_blocked = false;
        if let Some((assignment, signal_strict)) = affinity_match {
            let strict = signal_strict || assignment.strict_continuation;
            if let Some(pos) = ordered.iter().position(|c| c.id == assignment.account_id) {
                let pinned = ordered.remove(pos);
                ordered.insert(0, pinned);
                affinity_hit = true;
                reason = if strict {
                    "strict_continuation"
                } else {
                    "session_affinity"
                };
            } else if strict && !settings.affinity.break_on_cooldown {
                let skipped_for_cooldown = filtered
                    .skipped
                    .iter()
                    .any(|s| s.id == assignment.account_id && s.reason == "cooling_down");
                if skipped_for_cooldown {
                    strict_blocked = true;
                    reason = "strict_continuation_cooling";
                }
            }
        }

        if !affinity_hit {
            if let Some(next) = next_cursor {
                self.rr_cursors.lock().unwrap().insert(cursor_key, next);
            }
        }

        let selected = if strict_blocked {
            None
        } else {
            ordered.first().cloned()
        };

        let preserve_existing_affinity = affinity_pinned_id.as_deref().is_some_and(|pinned_id| {
            filtered
                .skipped
                .iter()
                .any(|s| s.id == pinned_id && s.reason == "already_tried")
                && cooldown_snapshot
                    .get(pinned_id)
                    .is_none_or(|(until, _, _)| until.is_none_or(|u| u <= ctx.now_ms))
        });

        if let (Some(sel), Some(signal)) = (&selected, ctx.session) {
            if settings.affinity.enabled && !preserve_existing_affinity {
                self.affinity.lock().unwrap().bind(
                    signal,
                    ctx.provider,
                    &sel.id,
                    &sel.label,
                    ctx.model,
                    ctx.now_ms,
                );
            }
        }

        let mut traces = Vec::with_capacity(ordered.len() + filtered.skipped.len());
        for (idx, c) in ordered.iter().enumerate() {
            let is_selected = selected.as_ref().is_some_and(|s| s.id == c.id);
            let status = if is_selected && affinity_hit {
                "affinity"
            } else if is_selected {
                "selected"
            } else {
                "eligible"
            };
            traces.push(CandidateTrace {
                id: c.id.clone(),
                label: c.label.clone(),
                status: status.into(),
                reason: is_selected.then(|| reason.into()),
                rank: Some(idx + 1),
                in_flight: c.in_flight,
                cooldown_until: c.cooldown_until,
            });
        }
        for s in filtered.skipped {
            let in_flight = inflight_snapshot.get(&s.id).copied().unwrap_or(0);
            let cooldown_until = cooldown_snapshot
                .get(&s.id)
                .and_then(|(until, _, _)| *until);
            traces.push(CandidateTrace {
                id: s.id,
                label: s.label,
                status: "skipped".into(),
                reason: Some(s.reason),
                rank: None,
                in_flight,
                cooldown_until,
            });
        }

        let decision = RoutingDecision {
            time: ctx.now_ms,
            session_key: ctx.session.map(|s| s.key.clone()),
            provider: ctx.provider.to_owned(),
            model: ctx.model.to_owned(),
            strategy: settings.strategy,
            selected_id: selected.as_ref().map(|s| s.id.clone()),
            selected_label: selected.as_ref().map(|s| s.label.clone()),
            reason: reason.to_owned(),
            affinity_hit,
            fallback_from,
            shadow_selected_id,
            shadow_reason,
            candidates: traces,
        };
        self.decisions.lock().unwrap().push(decision.clone());

        SelectResult {
            selected,
            ordered,
            decision,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_outcome(
        &self,
        target_id: &str,
        ok: bool,
        latency_ms: Option<f64>,
        status: Option<u16>,
        error_class: Option<ErrorClass>,
        reason: Option<&str>,
        retry_after_ms: Option<u64>,
        is_pooled_account: bool,
        cooldown_cfg: &CooldownSettings,
        now_ms: u64,
    ) -> Option<ErrorClass> {
        let mut health = self.health.lock().unwrap();
        let entry = health.entry(target_id.to_owned()).or_default();
        if ok {
            entry.record_success(latency_ms, now_ms);
            self.health_dirty.store(true, Ordering::Release);
            return None;
        }
        let class = error_class
            .or_else(|| status.map(|s| health::classify_status(s, is_pooled_account)))
            .unwrap_or(ErrorClass::Network);
        let msg = reason
            .map(str::to_owned)
            .or_else(|| status.map(|s| format!("HTTP {s}")))
            .unwrap_or_else(|| format!("{class:?}"));
        if entry.record_failure(class, msg, retry_after_ms, cooldown_cfg, now_ms) {
            self.health_dirty.store(true, Ordering::Release);
        }
        Some(class)
    }

    pub fn clear_cooldown(&self, target_id: &str) -> bool {
        let mut health = self.health.lock().unwrap();
        if let Some(entry) = health.get_mut(target_id) {
            let had_state = entry.cooldown_until.is_some()
                || entry.consecutive_failures > 0
                || entry.last_failure_reason.is_some();
            entry.clear_cooldown();
            if had_state {
                self.health_dirty.store(true, Ordering::Release);
            }
            had_state
        } else {
            false
        }
    }

    pub fn active_sessions(&self, ttl_ms: u64, now_ms: u64) -> Vec<SessionAssignment> {
        self.affinity.lock().unwrap().active_list(ttl_ms, now_ms)
    }

    pub fn recent_decisions(&self, limit: usize) -> Vec<RoutingDecision> {
        self.decisions.lock().unwrap().recent(limit)
    }

    pub fn cooldown_views(&self, now_ms: u64) -> Vec<CooldownView> {
        let mut views: Vec<CooldownView> = self
            .health
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(id, h)| h.to_cooldown_view(id, now_ms))
            .collect();
        views.sort_by(|a, b| b.remaining_ms.cmp(&a.remaining_ms));
        views
    }

    pub fn prune(&self, ttl_ms: u64, now_ms: u64) {
        self.affinity.lock().unwrap().prune(ttl_ms, now_ms);
        {
            let mut health = self.health.lock().unwrap();
            for entry in health.values_mut() {
                entry.prune_expired_cooldown(now_ms);
            }
        }
        {
            let mut inflight = self.inflight.lock().unwrap();
            inflight.retain(|_, counter| {
                Arc::strong_count(counter) > 1 || counter.load(Ordering::Acquire) > 0
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::affinity::SessionSignal;
    use crate::scheduler::eligibility::TargetKind;
    use crate::scheduler::quota::QuotaSnapshot;
    use crate::scheduler::strategy::Strategy;

    fn make_candidate(id: &str, manual_index: usize) -> Candidate {
        Candidate {
            id: id.into(),
            label: id.to_uppercase(),
            provider: "codex".into(),
            kind: TargetKind::CodexSubscription,
            upstream_model: "gpt-5".into(),
            proxy_scope: None,
            favorite: false,
            tier: 0,
            weight: 1,
            quota: QuotaSnapshot {
                remaining_short: Some(90.0),
                remaining_week: Some(80.0),
                short_reset_ms: Some(100_000),
                week_reset_ms: Some(500_000),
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
    fn session_affinity_pins_and_breaks_on_cooldown() {
        let sched = Scheduler::new();
        let mut settings = SchedulerSettings::default();
        settings.strategy = Strategy::RoundRobin;
        settings.affinity.break_on_cooldown = true;

        let signal = SessionSignal {
            key: "sess-1".into(),
            parent_key: None,
            strict_continuation: false,
            source: "session-id",
        };
        let ctx = SelectContext {
            provider: "codex",
            model: "gpt-5",
            session: Some(&signal),
            allowed_endpoints: None,
            allowed_models: None,
            excluded_ids: &[],
            now_ms: 1_000,
        };

        let first = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx,
            &settings,
        );
        assert_eq!(first.selected.as_ref().unwrap().id, "a");
        assert!(!first.decision.affinity_hit);

        // Second request with same session sticks to "a" despite RoundRobin.
        let second = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx,
            &settings,
        );
        assert_eq!(second.selected.as_ref().unwrap().id, "a");
        assert!(second.decision.affinity_hit);
        assert_eq!(second.decision.reason, "session_affinity");

        // Cooling down "a" breaks affinity and falls back to "b".
        sched.record_outcome(
            "a",
            false,
            None,
            Some(429),
            None,
            Some("rate limited"),
            Some(60_000),
            true,
            &settings.cooldown,
            2_000,
        );
        assert_eq!(sched.cooldown_views(2_000).len(), 1);

        let ctx3 = SelectContext {
            now_ms: 3_000,
            ..ctx
        };
        let third = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx3,
            &settings,
        );
        assert_eq!(third.selected.as_ref().unwrap().id, "b");
        assert!(!third.decision.affinity_hit);
        assert!(third
            .decision
            .candidates
            .iter()
            .any(|t| t.id == "a" && t.status == "skipped" && t.reason.as_deref() == Some("cooling_down")));
    }

    #[test]
    fn strict_continuation_respects_break_on_cooldown_false() {
        let sched = Scheduler::new();
        let mut settings = SchedulerSettings::default();
        settings.affinity.break_on_cooldown = false;

        let signal = SessionSignal {
            key: "resp-1".into(),
            parent_key: None,
            strict_continuation: true,
            source: "body.previous_response_id",
        };
        let ctx = SelectContext {
            provider: "codex",
            model: "gpt-5",
            session: Some(&signal),
            allowed_endpoints: None,
            allowed_models: None,
            excluded_ids: &[],
            now_ms: 1_000,
        };

        let first = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx,
            &settings,
        );
        assert_eq!(first.selected.as_ref().unwrap().id, "a");

        sched.record_outcome(
            "a",
            false,
            None,
            Some(429),
            None,
            None,
            Some(30_000),
            true,
            &settings.cooldown,
            2_000,
        );
        let ctx2 = SelectContext {
            now_ms: 3_000,
            ..ctx
        };
        let second = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx2,
            &settings,
        );
        assert!(second.selected.is_none());
        assert_eq!(second.decision.reason, "strict_continuation_cooling");
    }

    #[test]
    fn inflight_dirty_flag_and_prune_and_recent_decisions() {
        let sched = Scheduler::new();
        assert!(!sched.take_health_dirty());

        let guard = sched.acquire_inflight("a");
        assert_eq!(sched.inflight_count("a"), 1);
        drop(guard);
        assert_eq!(sched.inflight_count("a"), 0);

        sched.record_outcome(
            "a",
            true,
            Some(120.0),
            None,
            None,
            None,
            None,
            false,
            &CooldownSettings::default(),
            1_000,
        );
        assert!(sched.take_health_dirty());
        assert!(!sched.take_health_dirty());

        let settings = SchedulerSettings::default();
        let ctx = SelectContext {
            provider: "codex",
            model: "gpt-5",
            session: None,
            allowed_endpoints: None,
            allowed_models: None,
            excluded_ids: &[],
            now_ms: 2_000,
        };
        let _ = sched.select(vec![make_candidate("a", 0)], &ctx, &settings);
        let recent = sched.recent_decisions(10);
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].selected_id.as_deref(), Some("a"));

        sched.prune(1_000, 10_000);
        assert_eq!(sched.inflight_count("a"), 0);
    }

    #[test]
    fn eligibility_filters_api_key_restrictions_and_exclusions() {
        let sched = Scheduler::new();
        let settings = SchedulerSettings::default();
        let allowed_endpoints = vec!["b".to_string()];
        let excluded = vec!["c".to_string()];
        let ctx = SelectContext {
            provider: "codex",
            model: "gpt-5",
            session: None,
            allowed_endpoints: Some(&allowed_endpoints),
            allowed_models: None,
            excluded_ids: &excluded,
            now_ms: 1_000,
        };
        let res = sched.select(
            vec![
                make_candidate("a", 0),
                make_candidate("b", 1),
                make_candidate("c", 2),
            ],
            &ctx,
            &settings,
        );
        assert_eq!(res.selected.as_ref().unwrap().id, "b");
        assert!(res
            .decision
            .candidates
            .iter()
            .any(|t| t.id == "a" && t.reason.as_deref() == Some("disallowed_by_key")));
        assert!(res
            .decision
            .candidates
            .iter()
            .any(|t| t.id == "c" && t.reason.as_deref() == Some("already_tried")));
    }

    #[test]
    fn transient_5xx_failover_preserves_pin_until_cooldown() {
        let sched = Scheduler::new();
        let mut settings = SchedulerSettings::default();
        settings.strategy = Strategy::Fastest;
        settings.cooldown.transient_secs = 30;

        let signal = SessionSignal {
            key: "sess-pin".into(),
            parent_key: None,
            strict_continuation: false,
            source: "session-id",
        };
        let ctx = SelectContext {
            provider: "openai",
            model: "gpt-6.3-astra",
            session: Some(&signal),
            allowed_endpoints: None,
            allowed_models: None,
            excluded_ids: &[],
            now_ms: 1_000,
        };

        // Initial request pins session to "a" and records a healthy success.
        let first = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &ctx,
            &settings,
        );
        assert_eq!(first.selected.as_ref().unwrap().id, "a");
        sched.record_outcome(
            "a",
            true,
            Some(120.0),
            Some(200),
            None,
            None,
            None,
            false,
            &settings.cooldown,
            1_100,
        );

        // Single 502 on "a" does not cool it down.
        sched.record_outcome(
            "a",
            false,
            Some(250.0),
            Some(502),
            None,
            Some("Incomplete upstream response"),
            None,
            false,
            &settings.cooldown,
            2_000,
        );
        assert!(sched.cooldown_views(2_000).is_empty());

        // Same-request retry excludes "a", fails over to "b", but preserves pin on "a".
        let excluded_a = vec!["a".to_string()];
        let retry_ctx = SelectContext {
            excluded_ids: &excluded_a,
            now_ms: 2_050,
            ..ctx
        };
        let retry = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &retry_ctx,
            &settings,
        );
        assert_eq!(retry.selected.as_ref().unwrap().id, "b");

        // Next request still prefers pinned "a".
        let next_ctx = SelectContext {
            now_ms: 3_000,
            ..ctx
        };
        let next = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &next_ctx,
            &settings,
        );
        assert_eq!(next.selected.as_ref().unwrap().id, "a");
        assert!(next.decision.affinity_hit);

        // Two more consecutive 502s (total 3) cool "a" down and allow re-pinning to "b".
        for t in [3_100, 3_200] {
            sched.record_outcome(
                "a",
                false,
                Some(250.0),
                Some(502),
                None,
                Some("HTTP 502"),
                None,
                false,
                &settings.cooldown,
                t,
            );
        }
        assert_eq!(sched.cooldown_views(3_200).len(), 1);

        let failover_ctx = SelectContext {
            excluded_ids: &excluded_a,
            now_ms: 3_250,
            ..ctx
        };
        let failover = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &failover_ctx,
            &settings,
        );
        assert_eq!(failover.selected.as_ref().unwrap().id, "b");

        let after_ctx = SelectContext {
            now_ms: 4_000,
            ..ctx
        };
        let after = sched.select(
            vec![make_candidate("a", 0), make_candidate("b", 1)],
            &after_ctx,
            &settings,
        );
        assert_eq!(after.selected.as_ref().unwrap().id, "b");
        assert!(after.decision.affinity_hit);
    }

    #[test]
    fn non_retryable_400_does_not_mark_dirty_or_cooldown() {
        let sched = Scheduler::new();
        let class = sched.record_outcome(
            "api-1",
            false,
            None,
            Some(400),
            None,
            Some("invalid prompt"),
            None,
            false,
            &CooldownSettings::default(),
            1_000,
        );
        assert_eq!(class, Some(ErrorClass::NonRetryable4xx));
        assert!(!sched.take_health_dirty());
        assert!(sched.cooldown_views(1_000).is_empty());
    }
}
