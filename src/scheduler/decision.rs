use std::collections::VecDeque;

use serde::{Deserialize, Serialize};

use super::strategy::Strategy;

pub const DEFAULT_MAX_DECISIONS: usize = 500;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateTrace {
    pub id: String,
    pub label: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rank: Option<usize>,
    pub in_flight: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoutingDecision {
    pub time: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    pub provider: String,
    pub model: String,
    pub strategy: Strategy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_label: Option<String>,
    pub reason: String,
    pub affinity_hit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shadow_selected_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shadow_reason: Option<String>,
    pub candidates: Vec<CandidateTrace>,
}

#[derive(Clone, Debug)]
pub struct DecisionLog {
    entries: VecDeque<RoutingDecision>,
    max_entries: usize,
}

impl Default for DecisionLog {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_DECISIONS)
    }
}

impl DecisionLog {
    pub fn new(max_entries: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            max_entries: max_entries.max(1),
        }
    }

    pub fn push(&mut self, decision: RoutingDecision) {
        if self.entries.len() >= self.max_entries {
            self.entries.pop_front();
        }
        self.entries.push_back(decision);
    }

    /// Returns up to `limit` most recent routing decisions, newest first.
    pub fn recent(&self, limit: usize) -> Vec<RoutingDecision> {
        self.entries.iter().rev().take(limit).cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}
