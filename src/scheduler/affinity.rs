use std::collections::HashMap;

use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_MAX_SESSIONS: usize = 2048;
const MAX_KEY_LEN: usize = 256;

const SESSION_HEADERS: [&str; 7] = [
    "session-id",
    "session_id",
    "x-session-id",
    "thread-id",
    "thread_id",
    "x-claude-code-session-id",
    "x-codex-turn-state",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionSignal {
    pub key: String,
    pub parent_key: Option<String>,
    pub strict_continuation: bool,
    pub source: &'static str,
}

fn normalize_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_KEY_LEN {
        return None;
    }
    Some(trimmed.to_owned())
}

fn header_key(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(normalize_key)
}

/// Extracts the trace id from a W3C `traceparent` header
/// (`version-trace_id-parent_id-flags`).
fn parse_traceparent(raw: &str) -> Option<String> {
    let mut parts = raw.trim().split('-');
    let _version = parts.next()?;
    let trace_id = parts.next()?;
    let _parent_id = parts.next()?;
    let _flags = parts.next()?;
    if parts.next().is_some()
        || trace_id.len() != 32
        || !trace_id.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    Some(format!("trace:{trace_id}"))
}

fn extract_parent_key(headers: &HeaderMap) -> Option<String> {
    if let Some(k) = header_key(headers, "x-codex-parent-thread-id") {
        return Some(k);
    }
    if let Some(k) = header_key(headers, "x-viberouter-parent-session") {
        return Some(k);
    }
    headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_traceparent)
}

fn extract_body_signal(body: &Value) -> Option<(String, bool, &'static str)> {
    let obj = body.as_object()?;
    if let Some(prev) = obj.get("previous_response_id").and_then(Value::as_str) {
        if let Some(k) = normalize_key(prev) {
            return Some((k, true, "body.previous_response_id"));
        }
    }
    if let Some(conv) = obj.get("conversation") {
        let raw = conv
            .as_str()
            .or_else(|| conv.get("id").and_then(Value::as_str));
        if let Some(k) = raw.and_then(normalize_key) {
            return Some((k, false, "body.conversation"));
        }
    }
    if let Some(cache_key) = obj.get("prompt_cache_key").and_then(Value::as_str) {
        if let Some(k) = normalize_key(cache_key) {
            return Some((k, false, "body.prompt_cache_key"));
        }
    }
    if let Some(uid) = obj
        .get("metadata")
        .and_then(|m| m.get("user_id"))
        .and_then(Value::as_str)
    {
        if let Some(k) = normalize_key(uid) {
            return Some((k, false, "body.metadata.user_id"));
        }
    }
    None
}

/// Normalizes session identity and parent linkage from HTTP headers and optional
/// JSON request body.
pub fn extract_session_signal(headers: &HeaderMap, body: Option<&Value>) -> Option<SessionSignal> {
    let parent_key = extract_parent_key(headers);
    let body_has_strict = body
        .and_then(|b| b.get("previous_response_id"))
        .and_then(Value::as_str)
        .and_then(normalize_key)
        .is_some();

    for name in SESSION_HEADERS {
        if let Some(key) = header_key(headers, name) {
            return Some(SessionSignal {
                key,
                parent_key,
                strict_continuation: body_has_strict,
                source: name,
            });
        }
    }

    if let Some((key, strict_continuation, source)) = body.and_then(extract_body_signal) {
        return Some(SessionSignal {
            key,
            parent_key,
            strict_continuation,
            source,
        });
    }

    parent_key.map(|pk| SessionSignal {
        key: pk.clone(),
        parent_key: Some(pk),
        strict_continuation: body_has_strict,
        source: "parent",
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAssignment {
    pub session_key: String,
    pub provider: String,
    pub account_id: String,
    pub account_label: String,
    pub model: String,
    pub assigned_at: u64,
    pub last_seen_at: u64,
    pub parent_session: Option<String>,
    pub strict_continuation: bool,
    pub hits: u64,
}

#[derive(Clone, Debug)]
pub struct SessionRegistry {
    entries: HashMap<String, SessionAssignment>,
    max_entries: usize,
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_SESSIONS)
    }
}

impl SessionRegistry {
    pub fn new(max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
        }
    }

    fn is_expired(entry: &SessionAssignment, ttl_ms: u64, now_ms: u64) -> bool {
        ttl_ms == 0 || now_ms.saturating_sub(entry.last_seen_at) >= ttl_ms
    }

    /// Looks up a session assignment by exact key, falling back to `parent_key`
    /// inheritance when the child session has not yet been bound.
    pub fn lookup(
        &mut self,
        signal: &SessionSignal,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Option<SessionAssignment> {
        if let Some(entry) = self.entries.get_mut(&signal.key) {
            if !Self::is_expired(entry, ttl_ms, now_ms) {
                entry.last_seen_at = now_ms;
                entry.hits = entry.hits.saturating_add(1);
                entry.strict_continuation |= signal.strict_continuation;
                return Some(entry.clone());
            }
            self.entries.remove(&signal.key);
        }

        if let Some(parent_key) = signal.parent_key.as_deref() {
            if let Some(parent) = self.entries.get(parent_key) {
                if !Self::is_expired(parent, ttl_ms, now_ms) {
                    return Some(parent.clone());
                }
            }
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    pub fn bind(
        &mut self,
        signal: &SessionSignal,
        provider: &str,
        account_id: &str,
        account_label: &str,
        model: &str,
        now_ms: u64,
    ) {
        if let Some(existing) = self.entries.get_mut(&signal.key) {
            if existing.account_id == account_id && existing.model == model {
                existing.last_seen_at = now_ms;
                existing.strict_continuation |= signal.strict_continuation;
                if existing.parent_session.is_none() {
                    existing.parent_session = signal.parent_key.clone();
                }
                existing.hits = existing.hits.saturating_add(1);
                return;
            }
        } else if self.entries.len() >= self.max_entries {
            self.evict_lru();
        }

        self.entries.insert(
            signal.key.clone(),
            SessionAssignment {
                session_key: signal.key.clone(),
                provider: provider.to_owned(),
                account_id: account_id.to_owned(),
                account_label: account_label.to_owned(),
                model: model.to_owned(),
                assigned_at: now_ms,
                last_seen_at: now_ms,
                parent_session: signal.parent_key.clone(),
                strict_continuation: signal.strict_continuation,
                hits: 1,
            },
        );
    }

    fn evict_lru(&mut self) {
        if let Some(oldest_key) = self
            .entries
            .iter()
            .min_by_key(|(_, entry)| (entry.last_seen_at, entry.assigned_at))
            .map(|(k, _)| k.clone())
        {
            self.entries.remove(&oldest_key);
        }
    }

    pub fn remove(&mut self, session_key: &str) {
        self.entries.remove(session_key);
    }

    pub fn prune(&mut self, ttl_ms: u64, now_ms: u64) {
        self.entries
            .retain(|_, entry| !Self::is_expired(entry, ttl_ms, now_ms));
    }

    pub fn active_list(&self, ttl_ms: u64, now_ms: u64) -> Vec<SessionAssignment> {
        let mut active: Vec<SessionAssignment> = self
            .entries
            .values()
            .filter(|entry| !Self::is_expired(entry, ttl_ms, now_ms))
            .cloned()
            .collect();
        active.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
        active
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use serde_json::json;

    #[test]
    fn extracts_session_signals_from_headers_and_body() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-claude-code-session-id",
            HeaderValue::from_static("claude-abc"),
        );
        let sig = extract_session_signal(&headers, None).unwrap();
        assert_eq!(sig.key, "claude-abc");
        assert!(!sig.strict_continuation);

        let body = json!({
            "previous_response_id": "resp_123",
            "conversation": "conv_999"
        });
        let sig2 = extract_session_signal(&HeaderMap::new(), Some(&body)).unwrap();
        assert_eq!(sig2.key, "resp_123");
        assert!(sig2.strict_continuation);

        // Header key combined with previous_response_id keeps header key and marks strict.
        let sig3 = extract_session_signal(&headers, Some(&body)).unwrap();
        assert_eq!(sig3.key, "claude-abc");
        assert!(sig3.strict_continuation);

        let mut tp = HeaderMap::new();
        tp.insert(
            "traceparent",
            HeaderValue::from_static("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
        );
        let sig4 = extract_session_signal(&tp, None).unwrap();
        assert_eq!(
            sig4.parent_key.as_deref(),
            Some("trace:4bf92f3577b34da6a3ce929d0e0e4736")
        );

        let meta_body = json!({ "metadata": { "user_id": "user-42" } });
        let sig5 = extract_session_signal(&HeaderMap::new(), Some(&meta_body)).unwrap();
        assert_eq!(sig5.key, "user-42");
        assert_eq!(sig5.source, "body.metadata.user_id");
    }

    #[test]
    fn inherits_parent_session_assignment() {
        let mut reg = SessionRegistry::new(16);
        let parent = SessionSignal {
            key: "parent-1".into(),
            parent_key: None,
            strict_continuation: false,
            source: "thread-id",
        };
        reg.bind(&parent, "codex", "acc-a", "Account A", "gpt-5", 1_000);

        let child = SessionSignal {
            key: "child-1".into(),
            parent_key: Some("parent-1".into()),
            strict_continuation: false,
            source: "thread-id",
        };
        let inherited = reg.lookup(&child, 60_000, 2_000).unwrap();
        assert_eq!(inherited.account_id, "acc-a");
        assert_eq!(inherited.session_key, "parent-1");
    }

    #[test]
    fn enforces_ttl_and_lru_eviction() {
        let mut reg = SessionRegistry::new(2);
        let s1 = SessionSignal {
            key: "s1".into(),
            parent_key: None,
            strict_continuation: false,
            source: "session-id",
        };
        let s2 = SessionSignal {
            key: "s2".into(),
            parent_key: None,
            strict_continuation: false,
            source: "session-id",
        };
        let s3 = SessionSignal {
            key: "s3".into(),
            parent_key: None,
            strict_continuation: false,
            source: "session-id",
        };

        reg.bind(&s1, "codex", "acc-1", "A1", "gpt-5", 1_000);
        reg.bind(&s2, "codex", "acc-2", "A2", "gpt-5", 2_000);
        // Touch s1 so s2 becomes oldest.
        assert!(reg.lookup(&s1, 60_000, 3_000).is_some());

        // Inserting s3 evicts s2.
        reg.bind(&s3, "codex", "acc-3", "A3", "gpt-5", 4_000);
        assert_eq!(reg.len(), 2);
        assert!(reg.lookup(&s2, 60_000, 5_000).is_none());
        assert!(reg.lookup(&s1, 60_000, 5_000).is_some());
        assert!(reg.lookup(&s3, 60_000, 5_000).is_some());

        // TTL expires entries after 60s.
        assert!(reg.active_list(60_000, 70_000).is_empty());
        reg.prune(60_000, 70_000);
        assert!(reg.is_empty());
    }
}
