use serde::{Deserialize, Serialize};

use super::affinity::SessionSignal;
use super::quota::QuotaSnapshot;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    ApiEndpoint,
    CodexSubscription,
    ClaudeSubscription,
    AntigravitySubscription,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub kind: TargetKind,
    pub upstream_model: String,
    pub proxy_scope: Option<String>,
    pub favorite: bool,
    pub tier: u8,
    pub weight: u32,
    pub quota: QuotaSnapshot,
    pub latency_ms: Option<f64>,
    pub degraded: bool,
    pub cooldown_until: Option<u64>,
    pub in_flight: usize,
    pub manual_index: usize,
}

impl Candidate {
    pub fn is_cooling(&self, now_ms: u64) -> bool {
        self.cooldown_until.is_some_and(|until| until > now_ms)
    }
}

pub struct SelectContext<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub session: Option<&'a SessionSignal>,
    pub allowed_endpoints: Option<&'a [String]>,
    pub allowed_models: Option<&'a [String]>,
    pub excluded_ids: &'a [String],
    pub now_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkippedCandidate {
    pub id: String,
    pub label: String,
    pub reason: String,
}

#[derive(Clone, Debug)]
pub struct EligibilityResult {
    pub eligible: Vec<Candidate>,
    pub skipped: Vec<SkippedCandidate>,
}

fn matches_allowlist(allowlist: &[String], candidate: &str) -> bool {
    let target = candidate.trim().to_ascii_lowercase();
    allowlist
        .iter()
        .any(|entry| entry.trim().eq_ignore_ascii_case(&target))
}

/// Filters candidates against exclusion lists, API-key restrictions, hard
/// cooldowns, and exhausted quotas, recording skip reasons for decision traces.
pub fn filter_candidates(
    candidates: Vec<Candidate>,
    ctx: &SelectContext<'_>,
) -> EligibilityResult {
    let mut eligible = Vec::with_capacity(candidates.len());
    let mut skipped = Vec::new();

    for c in candidates {
        if ctx.excluded_ids.iter().any(|id| id == &c.id) {
            skipped.push(SkippedCandidate {
                id: c.id,
                label: c.label,
                reason: "already_tried".into(),
            });
            continue;
        }
        if let Some(allowed) = ctx.allowed_endpoints {
            if !allowed.is_empty()
                && !matches_allowlist(allowed, &c.id)
                && !matches_allowlist(allowed, &c.label)
            {
                skipped.push(SkippedCandidate {
                    id: c.id,
                    label: c.label,
                    reason: "disallowed_by_key".into(),
                });
                continue;
            }
        }
        if let Some(allowed) = ctx.allowed_models {
            if !allowed.is_empty()
                && !crate::api_keys::allows_model(allowed, ctx.model)
                && !crate::api_keys::allows_model(allowed, &c.upstream_model)
            {
                skipped.push(SkippedCandidate {
                    id: c.id,
                    label: c.label,
                    reason: "model_disallowed_by_key".into(),
                });
                continue;
            }
        }
        if c.is_cooling(ctx.now_ms) {
            skipped.push(SkippedCandidate {
                id: c.id,
                label: c.label,
                reason: "cooling_down".into(),
            });
            continue;
        }
        if c.quota.exhausted {
            skipped.push(SkippedCandidate {
                id: c.id,
                label: c.label,
                reason: "quota_exhausted".into(),
            });
            continue;
        }
        eligible.push(c);
    }

    EligibilityResult { eligible, skipped }
}
