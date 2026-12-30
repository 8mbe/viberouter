pub mod antigravity;
pub mod claude;

use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fmt,
    future::Future,
    pin::Pin,
    sync::Arc,
};

/// Object-safe heap-allocated future used across in-process provider traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Static metadata describing a registered provider executor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderMeta {
    pub id: String,
    pub display_name: String,
    pub family: String,
    pub supports_streaming: bool,
    pub supports_oauth: bool,
    pub supports_api_key: bool,
}

/// Per-attempt execution context passed to executors, transforms, and observers.
#[derive(Clone, Debug)]
pub struct ExecContext {
    pub request_id: String,
    pub session_id: Option<String>,
    pub provider: String,
    pub account_id: String,
    pub model: String,
    pub attempt: u32,
    pub started_at_ms: u64,
    pub headers: HeaderMap,
}

/// Outcome metadata reported to observers and schedulers after an attempt.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AttemptMeta {
    pub provider: String,
    pub account_id: String,
    pub model: String,
    pub attempt: u32,
    pub latency_ms: f64,
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Normalized inbound request passed across provider boundaries.
#[derive(Clone, Debug)]
pub struct NormalizedRequest {
    pub model: String,
    pub path: String,
    pub method: String,
    pub headers: HeaderMap,
    pub body: Value,
    pub stream: bool,
    pub metadata: HashMap<String, Value>,
}

/// Normalized token accounting extracted from provider responses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
}

impl TokenUsage {
    pub fn total(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
            .saturating_add(self.reasoning_tokens)
    }
}

/// Response returned by a `ProviderExecutor`.
#[derive(Clone, Debug)]
pub struct ExecutorResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
    pub usage: Option<TokenUsage>,
    pub model: Option<String>,
}

/// Structured failure returned by provider operations.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderFailure {
    pub status: u16,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    pub quota_exhausted: bool,
}

impl ProviderFailure {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            retryable: status == 429 || (500..600).contains(&status),
            retry_after_ms: None,
            quota_exhausted: status == 429,
        }
    }

    pub fn with_retry_after(mut self, retry_after_ms: u64) -> Self {
        self.retry_after_ms = Some(retry_after_ms);
        self
    }

    pub fn non_retryable(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            retryable: false,
            retry_after_ms: None,
            quota_exhausted: false,
        }
    }
}

impl fmt::Display for ProviderFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "provider error {}: {}", self.status, self.message)
    }
}

impl std::error::Error for ProviderFailure {}

/// Candidate account/endpoint considered by an `AccountScheduler`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScheduleCandidate {
    pub id: String,
    pub provider: String,
    pub model: String,
    pub weight: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<u64>,
}

/// Serializable inventory of registered in-process plugins/extensions.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginSnapshot {
    pub executors: Vec<ProviderMeta>,
    pub observers: Vec<String>,
    pub transforms: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduler: Option<String>,
}

/// Account/endpoint selection strategy boundary.
pub trait AccountScheduler: Send + Sync {
    fn name(&self) -> &str;

    fn select(
        &self,
        ctx: &ExecContext,
        candidates: &[ScheduleCandidate],
        now_ms: u64,
    ) -> Option<usize>;

    fn on_outcome(&self, _attempt: &AttemptMeta, _now_ms: u64) {}
}

/// Provider execution boundary (models, request dispatch, health check).
pub trait ProviderExecutor: Send + Sync {
    fn provider_id(&self) -> &str;

    fn meta(&self) -> ProviderMeta;

    fn list_models<'a>(
        &'a self,
        ctx: &'a ExecContext,
    ) -> BoxFuture<'a, Result<Vec<String>, ProviderFailure>>;

    fn execute<'a>(
        &'a self,
        ctx: &'a ExecContext,
        req: NormalizedRequest,
    ) -> BoxFuture<'a, Result<ExecutorResponse, ProviderFailure>>;

    fn health_check<'a>(
        &'a self,
        ctx: &'a ExecContext,
    ) -> BoxFuture<'a, Result<bool, ProviderFailure>>;
}

/// Observer notified during response headers, usage extraction, and completion.
pub trait UsageObserver: Send + Sync {
    fn name(&self) -> &str;

    fn on_response_headers(&self, _ctx: &ExecContext, _status: u16, _headers: &HeaderMap) {}

    fn on_usage(&self, _ctx: &ExecContext, _usage: &TokenUsage) {}

    fn on_complete(&self, _attempt: &AttemptMeta) {}
}

/// Request/response transformation hook applied around executor dispatch.
pub trait RequestTransform: Send + Sync {
    fn name(&self) -> &str;

    fn transform_request(
        &self,
        _ctx: &ExecContext,
        _req: &mut NormalizedRequest,
    ) -> Result<(), ProviderFailure> {
        Ok(())
    }

    fn transform_response(
        &self,
        _ctx: &ExecContext,
        _resp: &mut ExecutorResponse,
    ) -> Result<(), ProviderFailure> {
        Ok(())
    }
}

/// In-process registry holding provider executors, observers, transforms, and scheduler.
#[derive(Default)]
pub struct ProviderRegistry {
    executors: HashMap<String, Arc<dyn ProviderExecutor>>,
    observers: Vec<Arc<dyn UsageObserver>>,
    transforms: Vec<Arc<dyn RequestTransform>>,
    scheduler: Option<Arc<dyn AccountScheduler>>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_executor(&mut self, executor: Arc<dyn ProviderExecutor>) {
        self.executors
            .insert(executor.provider_id().to_owned(), executor);
    }

    pub fn register_observer(&mut self, observer: Arc<dyn UsageObserver>) {
        self.observers.push(observer);
    }

    pub fn register_transform(&mut self, transform: Arc<dyn RequestTransform>) {
        self.transforms.push(transform);
    }

    pub fn set_scheduler(&mut self, scheduler: Arc<dyn AccountScheduler>) {
        self.scheduler = Some(scheduler);
    }

    pub fn get_executor(&self, provider_id: &str) -> Option<Arc<dyn ProviderExecutor>> {
        self.executors.get(provider_id).cloned()
    }

    pub fn executor_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.executors.keys().cloned().collect();
        ids.sort();
        ids
    }

    pub fn list_executors(&self) -> Vec<ProviderMeta> {
        let mut items: Vec<ProviderMeta> = self.executors.values().map(|e| e.meta()).collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        items
    }

    pub fn observer_names(&self) -> Vec<String> {
        self.observers.iter().map(|o| o.name().to_owned()).collect()
    }

    pub fn transform_names(&self) -> Vec<String> {
        self.transforms
            .iter()
            .map(|t| t.name().to_owned())
            .collect()
    }

    pub fn scheduler(&self) -> Option<Arc<dyn AccountScheduler>> {
        self.scheduler.clone()
    }

    pub fn scheduler_name(&self) -> Option<String> {
        self.scheduler.as_ref().map(|s| s.name().to_owned())
    }

    pub fn select_account(
        &self,
        ctx: &ExecContext,
        candidates: &[ScheduleCandidate],
        now_ms: u64,
    ) -> Option<usize> {
        self.scheduler
            .as_ref()
            .and_then(|s| s.select(ctx, candidates, now_ms))
    }

    pub fn record_outcome(&self, attempt: &AttemptMeta, now_ms: u64) {
        if let Some(scheduler) = &self.scheduler {
            scheduler.on_outcome(attempt, now_ms);
        }
    }

    pub fn apply_request_transforms(
        &self,
        ctx: &ExecContext,
        req: &mut NormalizedRequest,
    ) -> Result<(), ProviderFailure> {
        for transform in &self.transforms {
            transform.transform_request(ctx, req)?;
        }
        Ok(())
    }

    pub fn apply_response_transforms(
        &self,
        ctx: &ExecContext,
        resp: &mut ExecutorResponse,
    ) -> Result<(), ProviderFailure> {
        for transform in &self.transforms {
            transform.transform_response(ctx, resp)?;
        }
        Ok(())
    }

    pub fn notify_response_headers(&self, ctx: &ExecContext, status: u16, headers: &HeaderMap) {
        for observer in &self.observers {
            observer.on_response_headers(ctx, status, headers);
        }
    }

    pub fn notify_usage(&self, ctx: &ExecContext, usage: &TokenUsage) {
        for observer in &self.observers {
            observer.on_usage(ctx, usage);
        }
    }

    pub fn notify_complete(&self, attempt: &AttemptMeta) {
        for observer in &self.observers {
            observer.on_complete(attempt);
        }
    }

    pub fn plugin_snapshot(&self) -> PluginSnapshot {
        PluginSnapshot {
            executors: self.list_executors(),
            observers: self.observer_names(),
            transforms: self.transform_names(),
            scheduler: self.scheduler_name(),
        }
    }
}

struct BuiltinMetaExecutor {
    meta: ProviderMeta,
}

impl ProviderExecutor for BuiltinMetaExecutor {
    fn provider_id(&self) -> &str {
        &self.meta.id
    }

    fn meta(&self) -> ProviderMeta {
        self.meta.clone()
    }

    fn list_models<'a>(
        &'a self,
        _ctx: &'a ExecContext,
    ) -> BoxFuture<'a, Result<Vec<String>, ProviderFailure>> {
        let models = if self.meta.id == "claude" {
            claude::default_models()
        } else {
            Vec::new()
        };
        Box::pin(async move { Ok(models) })
    }

    fn execute<'a>(
        &'a self,
        _ctx: &'a ExecContext,
        _req: NormalizedRequest,
    ) -> BoxFuture<'a, Result<ExecutorResponse, ProviderFailure>> {
        Box::pin(async {
            Err(ProviderFailure::non_retryable(
                501,
                "Handled by main relay pipeline",
            ))
        })
    }

    fn health_check<'a>(
        &'a self,
        _ctx: &'a ExecContext,
    ) -> BoxFuture<'a, Result<bool, ProviderFailure>> {
        Box::pin(async { Ok(true) })
    }
}

/// Builds a `ProviderRegistry` populated with metadata for built-in providers.
pub fn default_registry() -> ProviderRegistry {
    let mut registry = ProviderRegistry::new();
    let builtins = [
        ("claude", "Claude Code", "anthropic", true, true, false),
        ("codex", "Codex", "openai", true, true, false),
        ("agy", "Antigravity", "google", false, true, false),
        ("openai", "OpenAI API", "openai", true, false, true),
        ("anthropic", "Anthropic API", "anthropic", true, false, true),
        ("acp", "ACP", "acp", true, false, false),
    ];
    for (id, display_name, family, supports_streaming, supports_oauth, supports_api_key) in builtins
    {
        registry.register_executor(Arc::new(BuiltinMetaExecutor {
            meta: ProviderMeta {
                id: id.to_owned(),
                display_name: display_name.to_owned(),
                family: family.to_owned(),
                supports_streaming,
                supports_oauth,
                supports_api_key,
            },
        }));
    }
    registry
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use serde_json::json;
    use std::sync::Mutex;

    struct MockExecutor {
        id: &'static str,
        models: Vec<String>,
    }

    impl ProviderExecutor for MockExecutor {
        fn provider_id(&self) -> &str {
            self.id
        }

        fn meta(&self) -> ProviderMeta {
            ProviderMeta {
                id: self.id.to_owned(),
                display_name: format!("Mock {}", self.id),
                family: "mock".to_owned(),
                supports_streaming: true,
                supports_oauth: false,
                supports_api_key: true,
            }
        }

        fn list_models<'a>(
            &'a self,
            _ctx: &'a ExecContext,
        ) -> BoxFuture<'a, Result<Vec<String>, ProviderFailure>> {
            let models = self.models.clone();
            Box::pin(async move { Ok(models) })
        }

        fn execute<'a>(
            &'a self,
            _ctx: &'a ExecContext,
            req: NormalizedRequest,
        ) -> BoxFuture<'a, Result<ExecutorResponse, ProviderFailure>> {
            Box::pin(async move {
                Ok(ExecutorResponse {
                    status: 200,
                    headers: HeaderMap::new(),
                    body: format!("echo:{}", req.model).into_bytes(),
                    usage: Some(TokenUsage {
                        input_tokens: 10,
                        output_tokens: 5,
                        ..TokenUsage::default()
                    }),
                    model: Some(req.model),
                })
            })
        }

        fn health_check<'a>(
            &'a self,
            _ctx: &'a ExecContext,
        ) -> BoxFuture<'a, Result<bool, ProviderFailure>> {
            Box::pin(async { Ok(true) })
        }
    }

    #[derive(Default)]
    struct MockObserver {
        headers_seen: Mutex<Vec<u16>>,
        usage_totals: Mutex<Vec<u64>>,
        completions: Mutex<Vec<u16>>,
    }

    impl UsageObserver for MockObserver {
        fn name(&self) -> &str {
            "mock-observer"
        }

        fn on_response_headers(&self, _ctx: &ExecContext, status: u16, _headers: &HeaderMap) {
            self.headers_seen.lock().unwrap().push(status);
        }

        fn on_usage(&self, _ctx: &ExecContext, usage: &TokenUsage) {
            self.usage_totals.lock().unwrap().push(usage.total());
        }

        fn on_complete(&self, attempt: &AttemptMeta) {
            self.completions.lock().unwrap().push(attempt.status);
        }
    }

    struct MockTransform;

    impl RequestTransform for MockTransform {
        fn name(&self) -> &str {
            "mock-transform"
        }

        fn transform_request(
            &self,
            _ctx: &ExecContext,
            req: &mut NormalizedRequest,
        ) -> Result<(), ProviderFailure> {
            req.headers
                .insert("x-transformed", HeaderValue::from_static("req"));
            req.model = format!("{}-norm", req.model);
            Ok(())
        }

        fn transform_response(
            &self,
            _ctx: &ExecContext,
            resp: &mut ExecutorResponse,
        ) -> Result<(), ProviderFailure> {
            resp.headers
                .insert("x-transformed", HeaderValue::from_static("resp"));
            Ok(())
        }
    }

    #[derive(Default)]
    struct MockScheduler {
        outcomes: Mutex<Vec<String>>,
    }

    impl AccountScheduler for MockScheduler {
        fn name(&self) -> &str {
            "mock-scheduler"
        }

        fn select(
            &self,
            _ctx: &ExecContext,
            candidates: &[ScheduleCandidate],
            now_ms: u64,
        ) -> Option<usize> {
            candidates
                .iter()
                .position(|c| c.cooldown_until.is_none_or(|until| until <= now_ms))
        }

        fn on_outcome(&self, attempt: &AttemptMeta, _now_ms: u64) {
            self.outcomes
                .lock()
                .unwrap()
                .push(attempt.account_id.clone());
        }
    }

    fn sample_ctx() -> ExecContext {
        ExecContext {
            request_id: "req-1".to_owned(),
            session_id: Some("sess-1".to_owned()),
            provider: "mock".to_owned(),
            account_id: "acct-1".to_owned(),
            model: "demo".to_owned(),
            attempt: 1,
            started_at_ms: 1_700_000_000_000,
            headers: HeaderMap::new(),
        }
    }

    #[tokio::test]
    async fn registry_dispatches_executors_transforms_observers_and_scheduler() {
        let observer = Arc::new(MockObserver::default());
        let scheduler = Arc::new(MockScheduler::default());
        let mut registry = ProviderRegistry::new();
        registry.register_executor(Arc::new(MockExecutor {
            id: "alpha",
            models: vec!["m-1".to_owned()],
        }));
        registry.register_executor(Arc::new(MockExecutor {
            id: "beta",
            models: vec!["m-2".to_owned()],
        }));
        registry.register_observer(observer.clone());
        registry.register_transform(Arc::new(MockTransform));
        registry.set_scheduler(scheduler.clone());

        assert_eq!(registry.executor_ids(), vec!["alpha", "beta"]);
        let snapshot = registry.plugin_snapshot();
        assert_eq!(snapshot.executors.len(), 2);
        assert_eq!(snapshot.observers, vec!["mock-observer"]);
        assert_eq!(snapshot.transforms, vec!["mock-transform"]);
        assert_eq!(snapshot.scheduler.as_deref(), Some("mock-scheduler"));

        let ctx = sample_ctx();
        let candidates = vec![
            ScheduleCandidate {
                id: "cool".to_owned(),
                provider: "alpha".to_owned(),
                model: "m-1".to_owned(),
                weight: 1.0,
                cooldown_until: Some(ctx.started_at_ms + 10_000),
            },
            ScheduleCandidate {
                id: "ready".to_owned(),
                provider: "alpha".to_owned(),
                model: "m-1".to_owned(),
                weight: 1.0,
                cooldown_until: None,
            },
        ];
        assert_eq!(
            registry.select_account(&ctx, &candidates, ctx.started_at_ms),
            Some(1)
        );

        let exec = registry.get_executor("alpha").unwrap();
        assert_eq!(exec.list_models(&ctx).await.unwrap(), vec!["m-1"]);
        assert!(exec.health_check(&ctx).await.unwrap());

        let mut req = NormalizedRequest {
            model: "m-1".to_owned(),
            path: "/v1/messages".to_owned(),
            method: "POST".to_owned(),
            headers: HeaderMap::new(),
            body: json!({"messages": []}),
            stream: false,
            metadata: HashMap::new(),
        };
        registry.apply_request_transforms(&ctx, &mut req).unwrap();
        assert_eq!(req.model, "m-1-norm");
        assert_eq!(req.headers.get("x-transformed").unwrap(), "req");

        let mut resp = exec.execute(&ctx, req).await.unwrap();
        registry.apply_response_transforms(&ctx, &mut resp).unwrap();
        assert_eq!(resp.headers.get("x-transformed").unwrap(), "resp");
        assert_eq!(resp.body, b"echo:m-1-norm");

        registry.notify_response_headers(&ctx, resp.status, &resp.headers);
        if let Some(usage) = resp.usage.as_ref() {
            registry.notify_usage(&ctx, usage);
        }
        let attempt = AttemptMeta {
            provider: "alpha".to_owned(),
            account_id: "ready".to_owned(),
            model: "m-1-norm".to_owned(),
            attempt: 1,
            latency_ms: 42.5,
            status: 200,
            error: None,
        };
        registry.notify_complete(&attempt);
        registry.record_outcome(&attempt, ctx.started_at_ms + 43);

        assert_eq!(*observer.headers_seen.lock().unwrap(), vec![200]);
        assert_eq!(*observer.usage_totals.lock().unwrap(), vec![15]);
        assert_eq!(*observer.completions.lock().unwrap(), vec![200]);
        assert_eq!(*scheduler.outcomes.lock().unwrap(), vec!["ready"]);
    }

    #[test]
    fn provider_failure_flags_retryability() {
        let rate_limited = ProviderFailure::new(429, "rate limited").with_retry_after(2_000);
        assert!(rate_limited.retryable);
        assert!(rate_limited.quota_exhausted);
        assert_eq!(rate_limited.retry_after_ms, Some(2_000));
        assert!(rate_limited.to_string().contains("429"));

        let bad_req = ProviderFailure::non_retryable(400, "bad input");
        assert!(!bad_req.retryable);
        assert!(!bad_req.quota_exhausted);
    }
}
