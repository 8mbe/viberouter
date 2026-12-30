use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const DEFAULT_TEMPLATE: &str =
    "\n\n---\n*{provider} · {model} · TTFT {ttft} · {tps} · {quota}*";
pub const MAX_TEMPLATE_LEN: usize = 1000;
const MAX_EVENT_BUF: usize = 16 * 1024 * 1024;
const SEP: &str = " · ";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub template: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            template: DEFAULT_TEMPLATE.to_owned(),
        }
    }
}

pub fn validate(settings: &mut Settings) -> Result<(), Failure> {
    if settings.template.chars().count() > MAX_TEMPLATE_LEN {
        return Err(fail(
            Code::BAD_REQUEST,
            format!("Footer template must be {MAX_TEMPLATE_LEN} characters or fewer."),
        ));
    }
    if settings.enabled && settings.template.trim().is_empty() {
        return Err(fail(
            Code::BAD_REQUEST,
            "Enter a footer template before enabling the stream footer.",
        ));
    }
    Ok(())
}

pub fn is_structured_json_output(payload: Option<&Value>) -> bool {
    let Some(body) = payload else {
        return false;
    };
    let is_json_type = |v: Option<&str>| matches!(v, Some("json_object" | "json_schema"));
    is_json_type(body.pointer("/response_format/type").and_then(Value::as_str))
        || is_json_type(body.pointer("/text/format/type").and_then(Value::as_str))
}

pub fn provider_display_name(provider: &str) -> &'static str {
    match provider {
        "claude" => "Claude",
        "codex" => "Codex",
        "agy" => "Antigravity",
        "openai" => "OpenAI",
        "anthropic" => "Anthropic",
        "acp" => "ACP",
        _ => "Unknown",
    }
}

#[derive(Clone, Debug, Default)]
pub struct FooterContext {
    pub provider: String,
    pub account: String,
    pub model: String,
    pub strategy: Option<String>,
    pub ttfb_ms: Option<f64>,
    pub ttft_ms: Option<f64>,
    pub elapsed_ms: f64,
    pub tps: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
    pub quota_5h: Option<f64>,
    pub quota_week: Option<f64>,
    pub quota_summary: Option<String>,
}

fn fmt_pct(pct: f64) -> String {
    format!("{:.0}", pct.clamp(0.0, 100.0))
}

fn fmt_ms(ms: f64) -> String {
    if !ms.is_finite() || ms < 0.0 {
        return String::new();
    }
    if ms >= 1000.0 {
        format!("{:.2}s", ms / 1000.0)
    } else {
        format!("{:.0}ms", ms)
    }
}

fn fmt_cost(cost: f64) -> String {
    if cost >= 0.01 {
        format!("${cost:.3}")
    } else if cost > 0.0 {
        format!("${cost:.5}")
    } else {
        "$0.00".to_owned()
    }
}

fn parse_rfc3339_ms(raw: &str) -> Option<u64> {
    let dt = chrono::DateTime::parse_from_rfc3339(raw.trim()).ok()?;
    u64::try_from(dt.timestamp_millis()).ok()
}

fn lookup_group_quota(
    groups: &[accounts::Group],
    now_ms: u64,
) -> (Option<f64>, Option<f64>, Option<String>) {
    if groups.is_empty() {
        return (None, None, None);
    }
    let snap = scheduler::quota::from_agy_groups(groups, None, now_ms);
    let q5 = snap
        .remaining_short
        .filter(|_| snap.short_reset_ms.is_none_or(|ms| now_ms < ms));
    let qw = snap
        .remaining_week
        .filter(|_| snap.week_reset_ms.is_none_or(|ms| now_ms < ms));
    match (q5, qw) {
        (Some(s), Some(w)) => (
            Some(s),
            Some(w),
            Some(format!("5h {}% · 7d {}%", fmt_pct(s), fmt_pct(w))),
        ),
        (Some(s), None) => (Some(s), None, Some(format!("{}%", fmt_pct(s)))),
        (None, Some(w)) => (None, Some(w), Some(format!("{}%", fmt_pct(w)))),
        (None, None) => {
            // Fall back to the lowest active bucket percentage for Antigravity groups
            // whose window label isn't classified as 5h/weekly.
            let mut min_pct: Option<f64> = None;
            for g in groups {
                for b in &g.buckets {
                    if b.disabled {
                        continue;
                    }
                    let expired = b
                        .reset_time
                        .as_deref()
                        .and_then(parse_rfc3339_ms)
                        .is_some_and(|ms| now_ms >= ms);
                    if expired {
                        continue;
                    }
                    if let Some(frac) = b.remaining_fraction {
                        let pct = (frac * 100.0).clamp(0.0, 100.0);
                        min_pct = Some(min_pct.map_or(pct, |prev| prev.min(pct)));
                    }
                }
            }
            (None, None, min_pct.map(|p| format!("{}%", fmt_pct(p))))
        }
    }
}

/// Looks up the latest non-expired quota reading for `account_id` (or the active
/// subscription account for `provider`). Returns `(None, None, None)` cleanly for
/// API endpoints or when quota data is unavailable/locked.
pub fn lookup_quota(
    s: &App,
    account_id: Option<&str>,
    provider: &str,
) -> (Option<f64>, Option<f64>, Option<String>) {
    let Ok(cfg) = s.config.try_lock() else {
        return (None, None, None);
    };
    let now_ms = now();
    let conn = if let Some(id) = account_id {
        cfg.connections.iter().find(|c| c.id == id)
    } else if CLIS.contains(&provider) {
        cfg.connections
            .iter()
            .find(|c| c.active && c.provider == provider)
            .or_else(|| cfg.connections.iter().find(|c| c.provider == provider))
    } else {
        None
    };

    let Some(conn) = conn else {
        return (None, None, None);
    };

    if matches!(conn.provider.as_str(), "openai" | "anthropic") {
        return (None, None, None);
    }

    if matches!(conn.provider.as_str(), "agy" | "acp") {
        let Ok(groups_map) = s.groups.try_lock() else {
            return (None, None, None);
        };
        let groups = groups_map
            .get(&conn.id)
            .or_else(|| (conn.provider == "agy").then(|| groups_map.get("agy")).flatten());
        return groups
            .map(|g| lookup_group_quota(g, now_ms))
            .unwrap_or((None, None, None));
    }

    let Some(last) = conn.readings.last() else {
        return (None, None, None);
    };
    let q5 = (now_ms < last.short_reset).then(|| last.short.clamp(0.0, 100.0));
    let qw = (now_ms < last.week_reset).then(|| last.week.clamp(0.0, 100.0));
    let summary = match (q5, qw) {
        (Some(sh), Some(wk)) => Some(format!("5h {}% · 7d {}%", fmt_pct(sh), fmt_pct(wk))),
        (Some(sh), None) => Some(format!("5h {}%", fmt_pct(sh))),
        (None, Some(wk)) => Some(format!("7d {}%", fmt_pct(wk))),
        (None, None) => None,
    };
    (q5, qw, summary)
}

fn placeholder_value(name: &str, ctx: &FooterContext) -> Option<String> {
    let val = match name {
        "provider" => ctx.provider.clone(),
        "account" => ctx.account.clone(),
        "model" => ctx.model.clone(),
        "ttft" => ctx.ttft_ms.map(fmt_ms).unwrap_or_default(),
        "ttfb" => ctx.ttfb_ms.map(fmt_ms).unwrap_or_default(),
        "tps" => ctx
            .tps
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| format!("{v:.1} tok/s"))
            .unwrap_or_default(),
        "latency" => fmt_ms(ctx.elapsed_ms),
        "tokens" => match (ctx.input_tokens, ctx.output_tokens) {
            (Some(i), Some(o)) => format!("{} tok", i.saturating_add(o)),
            (Some(i), None) => format!("{i} tok"),
            (None, Some(o)) => format!("{o} tok"),
            (None, None) => String::new(),
        },
        "input_tokens" => ctx.input_tokens.map(|n| n.to_string()).unwrap_or_default(),
        "output_tokens" => ctx.output_tokens.map(|n| n.to_string()).unwrap_or_default(),
        "cached_tokens" => ctx.cached_tokens.map(|n| n.to_string()).unwrap_or_default(),
        "cost" => ctx
            .cost_usd
            .filter(|v| v.is_finite())
            .map(fmt_cost)
            .unwrap_or_default(),
        "quota" => ctx.quota_summary.clone().unwrap_or_default(),
        "quota_5h" => ctx
            .quota_5h
            .map(|p| format!("{}%", fmt_pct(p)))
            .unwrap_or_default(),
        "quota_week" => ctx
            .quota_week
            .map(|p| format!("{}%", fmt_pct(p)))
            .unwrap_or_default(),
        "strategy" => ctx.strategy.clone().unwrap_or_default(),
        _ => return None,
    };
    Some(val)
}

/// Replaces `{placeholder}` tokens in `text`, returning `(rendered, had_placeholder, had_nonempty)`.
fn substitute_segment(text: &str, ctx: &FooterContext) -> (String, bool, bool) {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut had_placeholder = false;
    let mut had_nonempty = false;

    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('}') else {
            out.push_str(&rest[open..]);
            return (out, had_placeholder, had_nonempty);
        };
        let key = &after_open[..close];
        if let Some(val) = placeholder_value(key, ctx) {
            had_placeholder = true;
            if !val.is_empty() {
                had_nonempty = true;
                out.push_str(&val);
            }
            rest = &after_open[close + 1..];
        } else {
            out.push('{');
            out.push_str(key);
            out.push('}');
            rest = &after_open[close + 1..];
        }
    }
    out.push_str(rest);
    (out, had_placeholder, had_nonempty)
}

fn split_emphasis_wrapper(line: &str) -> (&str, &str, &str) {
    let leading_len = line.len() - line.trim_start().len();
    let trailing_start = line.trim_end().len();
    if leading_len >= trailing_start {
        return (line, "", "");
    }
    let core = &line[leading_len..trailing_start];
    for marker in ["**", "__", "*", "_"] {
        if core.len() >= marker.len() * 2 + 1
            && core.starts_with(marker)
            && core.ends_with(marker)
        {
            let m = marker.len();
            return (
                &line[..leading_len + m],
                &core[m..core.len() - m],
                &line[trailing_start - m..],
            );
        }
    }
    (&line[..leading_len], core, &line[trailing_start..])
}

pub fn render(template: &str, ctx: &FooterContext) -> String {
    if template.is_empty() {
        return String::new();
    }
    let mut out_lines: Vec<String> = Vec::new();
    let mut any_placeholder = false;
    let mut any_nonempty_placeholder = false;

    for raw_line in template.split('\n') {
        let (prefix, inner, suffix) = split_emphasis_wrapper(raw_line);
        if inner.is_empty() {
            out_lines.push(raw_line.to_owned());
            continue;
        }
        let segments: Vec<&str> = inner.split(SEP).collect();
        let has_sep = segments.len() > 1;
        let mut kept: Vec<String> = Vec::new();
        let mut line_had_placeholder = false;
        let mut line_had_nonempty = false;

        for seg in segments {
            let (rendered, had_ph, had_nonempty) = substitute_segment(seg, ctx);
            if had_ph {
                line_had_placeholder = true;
                any_placeholder = true;
            }
            if had_nonempty {
                line_had_nonempty = true;
                any_nonempty_placeholder = true;
            }
            if had_ph && !had_nonempty {
                // Drop segment whose placeholders all evaluated to empty (e.g. "TTFT {ttft}" or "{quota}").
                continue;
            }
            let trimmed = if has_sep { rendered.trim() } else { rendered.as_str() };
            if !trimmed.is_empty() {
                kept.push(trimmed.to_owned());
            }
        }

        if line_had_placeholder && !line_had_nonempty && kept.is_empty() {
            out_lines.push(String::new());
            continue;
        }
        if kept.is_empty() {
            out_lines.push(if line_had_placeholder {
                String::new()
            } else {
                raw_line.to_owned()
            });
            continue;
        }
        let joined = kept.join(SEP);
        out_lines.push(format!("{prefix}{joined}{suffix}"));
    }

    if any_placeholder && !any_nonempty_placeholder {
        let only_rule_or_ws = out_lines
            .iter()
            .all(|l| l.trim().chars().all(|c| c == '-' || c == '_' || c == '*'));
        if only_rule_or_ws {
            return String::new();
        }
    }

    let rendered = out_lines.join("\n");
    if rendered.trim().is_empty() {
        String::new()
    } else {
        rendered
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Protocol {
    Unknown,
    Anthropic,
    OpenAiChat,
    OpenAiResponses,
}

#[derive(Clone, Debug)]
struct HeldEvent {
    event_name: Option<String>,
    raw: Vec<u8>,
    data_text: String,
}

/// Chunk-boundary-safe, protocol-aware SSE end-of-stream footer injector.
///
/// Passes normal streaming tokens through immediately without buffering the body.
/// Only holds the tiny terminal tail (`finish_reason: "stop"` / trailing usage chunk
/// on OpenAI Chat, or `output_text.done`..`output_item.done` on OpenAI Responses).
pub struct SseFooterTransformer {
    protocol: Protocol,
    line_buf: Vec<u8>,
    event_buf: Vec<u8>,
    event_name: Option<String>,
    data_lines: Vec<String>,
    passthrough_event: bool,
    injected: bool,
    saw_error: bool,

    // Anthropic state
    max_block_index: i64,
    anth_saw_text: bool,
    anth_saw_tool_stop: bool,

    // OpenAI Chat state
    chat_saw_text: bool,
    chat_saw_tool_calls: bool,
    chat_last_id: Option<String>,
    chat_last_model: Option<String>,
    chat_last_created: Option<u64>,

    // OpenAI Responses state
    resp_saw_text: bool,
    resp_has_tool_call: bool,
    resp_last_item_id: Option<String>,
    resp_last_output_index: u64,
    resp_last_content_index: u64,

    // Tiny terminal tail buffer (Chat / Responses)
    holding_tail: bool,
    tail: Vec<HeldEvent>,
}

impl Default for SseFooterTransformer {
    fn default() -> Self {
        Self::new()
    }
}

impl SseFooterTransformer {
    pub fn new() -> Self {
        Self {
            protocol: Protocol::Unknown,
            line_buf: Vec::new(),
            event_buf: Vec::new(),
            event_name: None,
            data_lines: Vec::new(),
            passthrough_event: false,
            injected: false,
            saw_error: false,
            max_block_index: -1,
            anth_saw_text: false,
            anth_saw_tool_stop: false,
            chat_saw_text: false,
            chat_saw_tool_calls: false,
            chat_last_id: None,
            chat_last_model: None,
            chat_last_created: None,
            resp_saw_text: false,
            resp_has_tool_call: false,
            resp_last_item_id: None,
            resp_last_output_index: 0,
            resp_last_content_index: 0,
            holding_tail: false,
            tail: Vec::new(),
        }
    }

    pub fn push<F>(&mut self, chunk: &[u8], mut build_footer: F) -> Vec<u8>
    where
        F: FnMut() -> String,
    {
        let mut out = Vec::with_capacity(chunk.len());
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            if self.passthrough_event {
                out.extend_from_slice(part);
                if part.ends_with(b"\n") {
                    let is_blank = is_blank_sse_line(part);
                    if is_blank {
                        self.passthrough_event = false;
                        self.event_name = None;
                        self.data_lines.clear();
                    }
                }
                continue;
            }

            if part.ends_with(b"\n") {
                self.line_buf.extend_from_slice(part);
                let line = std::mem::take(&mut self.line_buf);
                self.handle_line(&line, &mut out, &mut build_footer);
            } else {
                if self.line_buf.len() + self.event_buf.len() + part.len() > MAX_EVENT_BUF {
                    self.flush_tail_raw(&mut out);
                    out.extend_from_slice(&self.event_buf);
                    out.extend_from_slice(&self.line_buf);
                    out.extend_from_slice(part);
                    self.event_buf.clear();
                    self.line_buf.clear();
                    self.event_name = None;
                    self.data_lines.clear();
                    self.passthrough_event = true;
                    continue;
                }
                self.line_buf.extend_from_slice(part);
            }
        }
        out
    }

    pub fn finish<F>(&mut self, mut build_footer: F) -> Vec<u8>
    where
        F: FnMut() -> String,
    {
        let mut out = Vec::new();
        if !self.line_buf.is_empty() {
            let line = std::mem::take(&mut self.line_buf);
            if self.passthrough_event {
                out.extend_from_slice(&line);
            } else {
                self.event_buf.extend_from_slice(&line);
                self.parse_sse_field(&line);
            }
        }
        if !self.event_buf.is_empty() || !self.data_lines.is_empty() {
            let raw = std::mem::take(&mut self.event_buf);
            let event_name = self.event_name.take();
            let data_lines = std::mem::take(&mut self.data_lines);
            let data_text = data_lines.join("\n");
            self.handle_event(event_name, raw, data_text, &mut out, &mut build_footer);
        }
        if self.holding_tail {
            if self.protocol == Protocol::OpenAiChat
                && !self.injected
                && !self.saw_error
                && self.chat_saw_text
                && !self.chat_saw_tool_calls
            {
                let footer = build_footer();
                if !footer.is_empty() {
                    out.extend_from_slice(&self.build_chat_footer_event(&footer));
                    self.injected = true;
                }
            }
            self.flush_tail_raw(&mut out);
        }
        out
    }

    fn handle_line<F>(&mut self, line: &[u8], out: &mut Vec<u8>, build_footer: &mut F)
    where
        F: FnMut() -> String,
    {
        if self.event_buf.len() + line.len() > MAX_EVENT_BUF {
            self.flush_tail_raw(out);
            out.extend_from_slice(&self.event_buf);
            out.extend_from_slice(line);
            self.event_buf.clear();
            self.event_name = None;
            self.data_lines.clear();
            self.passthrough_event = !is_blank_sse_line(line);
            return;
        }
        self.event_buf.extend_from_slice(line);
        if is_blank_sse_line(line) {
            let raw = std::mem::take(&mut self.event_buf);
            let event_name = self.event_name.take();
            let data_lines = std::mem::take(&mut self.data_lines);
            if data_lines.is_empty() && event_name.is_none() {
                // Keep-alive / comment / extra blank line.
                if self.holding_tail {
                    self.tail.push(HeldEvent {
                        event_name: None,
                        raw,
                        data_text: String::new(),
                    });
                } else {
                    out.extend_from_slice(&raw);
                }
                return;
            }
            let data_text = data_lines.join("\n");
            self.handle_event(event_name, raw, data_text, out, build_footer);
        } else {
            self.parse_sse_field(line);
        }
    }

    fn parse_sse_field(&mut self, line: &[u8]) {
        let trimmed = strip_line_ending(line);
        if trimmed.starts_with(b":") {
            return;
        }
        if let Some(rest) = trimmed.strip_prefix(b"event:") {
            let val = rest.strip_prefix(b" ").unwrap_or(rest);
            if let Ok(s) = std::str::from_utf8(val) {
                self.event_name = Some(s.trim_end().to_owned());
            }
        } else if let Some(rest) = trimmed.strip_prefix(b"data:") {
            let val = rest.strip_prefix(b" ").unwrap_or(rest);
            if let Ok(s) = std::str::from_utf8(val) {
                self.data_lines.push(s.to_owned());
            }
        }
    }

    fn flush_tail_raw(&mut self, out: &mut Vec<u8>) {
        self.holding_tail = false;
        for ev in self.tail.drain(..) {
            out.extend_from_slice(&ev.raw);
        }
    }

    fn handle_event<F>(
        &mut self,
        event_name: Option<String>,
        raw: Vec<u8>,
        data_text: String,
        out: &mut Vec<u8>,
        build_footer: &mut F,
    ) where
        F: FnMut() -> String,
    {
        let data_trimmed = data_text.trim();
        if data_trimmed == "[DONE]" {
            if self.protocol == Protocol::Unknown {
                self.protocol = Protocol::OpenAiChat;
            }
            self.handle_chat_done(raw, out, build_footer);
            return;
        }

        if event_name.as_deref() == Some("error") {
            self.saw_error = true;
            self.flush_tail_raw(out);
            out.extend_from_slice(&raw);
            return;
        }

        let Ok(value) = serde_json::from_str::<Value>(data_trimmed) else {
            if self.holding_tail {
                self.tail.push(HeldEvent {
                    event_name,
                    raw,
                    data_text,
                });
            } else {
                out.extend_from_slice(&raw);
            }
            return;
        };

        let ev_type = value["type"]
            .as_str()
            .or_else(|| event_name.as_deref())
            .map(str::to_owned);
        let ev_type_ref = ev_type.as_deref();

        if ev_type_ref == Some("error")
            || (value.get("type").is_none()
                && value.get("error").is_some_and(|e| !e.is_null())
                && value.get("choices").is_none())
        {
            self.saw_error = true;
            self.flush_tail_raw(out);
            out.extend_from_slice(&raw);
            return;
        }

        // Detect protocol from first identifiable event.
        if self.protocol == Protocol::Unknown {
            if let Some(t) = ev_type_ref {
                if t.starts_with("response.") {
                    self.protocol = Protocol::OpenAiResponses;
                } else if matches!(
                    t,
                    "message_start"
                        | "content_block_start"
                        | "content_block_delta"
                        | "content_block_stop"
                        | "message_delta"
                        | "message_stop"
                ) {
                    self.protocol = Protocol::Anthropic;
                }
            }
            if self.protocol == Protocol::Unknown
                && value.get("type").is_none()
                && value.get("choices").is_some_and(Value::is_array)
            {
                self.protocol = Protocol::OpenAiChat;
            }
        }

        match self.protocol {
            Protocol::Anthropic => {
                self.handle_anthropic_event(ev_type_ref, &value, raw, out, build_footer);
            }
            Protocol::OpenAiChat => {
                self.handle_chat_event(&value, event_name, raw, data_text, out);
            }
            Protocol::OpenAiResponses => {
                self.handle_responses_event(ev_type_ref, &value, event_name, raw, data_text, out, build_footer);
            }
            Protocol::Unknown => {
                out.extend_from_slice(&raw);
            }
        }
    }

    fn handle_anthropic_event<F>(
        &mut self,
        ev_type: Option<&str>,
        value: &Value,
        raw: Vec<u8>,
        out: &mut Vec<u8>,
        build_footer: &mut F,
    ) where
        F: FnMut() -> String,
    {
        match ev_type {
            Some("content_block_start") => {
                if let Some(idx) = value["index"].as_i64() {
                    self.max_block_index = self.max_block_index.max(idx);
                }
                if value.pointer("/content_block/type").and_then(Value::as_str) == Some("text")
                    && value
                        .pointer("/content_block/text")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    self.anth_saw_text = true;
                }
                out.extend_from_slice(&raw);
            }
            Some("content_block_delta") => {
                if let Some(idx) = value["index"].as_i64() {
                    self.max_block_index = self.max_block_index.max(idx);
                }
                if value.pointer("/delta/type").and_then(Value::as_str) == Some("text_delta")
                    && value
                        .pointer("/delta/text")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    self.anth_saw_text = true;
                }
                out.extend_from_slice(&raw);
            }
            Some("message_delta") => {
                if value.pointer("/delta/stop_reason").and_then(Value::as_str) == Some("tool_use") {
                    self.anth_saw_tool_stop = true;
                }
                out.extend_from_slice(&raw);
            }
            Some("message_stop") => {
                if !self.injected && !self.saw_error && self.anth_saw_text && !self.anth_saw_tool_stop {
                    let footer = build_footer();
                    if !footer.is_empty() {
                        let idx = self.max_block_index + 1;
                        let start_ev = json!({
                            "type": "content_block_start",
                            "index": idx,
                            "content_block": { "type": "text", "text": "" }
                        });
                        let delta_ev = json!({
                            "type": "content_block_delta",
                            "index": idx,
                            "delta": { "type": "text_delta", "text": footer }
                        });
                        let stop_ev = json!({
                            "type": "content_block_stop",
                            "index": idx
                        });
                        write_sse_event(out, Some("content_block_start"), &start_ev);
                        write_sse_event(out, Some("content_block_delta"), &delta_ev);
                        write_sse_event(out, Some("content_block_stop"), &stop_ev);
                        self.injected = true;
                    }
                }
                out.extend_from_slice(&raw);
            }
            _ => {
                out.extend_from_slice(&raw);
            }
        }
    }

    fn handle_chat_event(
        &mut self,
        value: &Value,
        event_name: Option<String>,
        raw: Vec<u8>,
        data_text: String,
        out: &mut Vec<u8>,
    ) {
        if let Some(id) = value["id"].as_str() {
            self.chat_last_id = Some(id.to_owned());
        }
        if let Some(model) = value["model"].as_str() {
            self.chat_last_model = Some(model.to_owned());
        }
        if let Some(created) = value["created"].as_u64() {
            self.chat_last_created = Some(created);
        }

        let mut is_stop_finish = false;
        if let Some(choices) = value["choices"].as_array() {
            for choice in choices {
                if choice
                    .pointer("/delta/content")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    self.chat_saw_text = true;
                }
                if choice
                    .pointer("/delta/tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                {
                    self.chat_saw_tool_calls = true;
                }
                match choice["finish_reason"].as_str() {
                    Some("tool_calls" | "function_call") => {
                        self.chat_saw_tool_calls = true;
                    }
                    Some("stop") => {
                        is_stop_finish = true;
                    }
                    _ => {}
                }
            }
        }

        if is_stop_finish && !self.chat_saw_tool_calls {
            self.holding_tail = true;
        }

        if self.holding_tail {
            if self.chat_saw_tool_calls {
                self.flush_tail_raw(out);
                out.extend_from_slice(&raw);
            } else {
                self.tail.push(HeldEvent {
                    event_name,
                    raw,
                    data_text,
                });
            }
        } else {
            out.extend_from_slice(&raw);
        }
    }

    fn build_chat_footer_event(&self, footer: &str) -> Vec<u8> {
        let payload = json!({
            "id": self.chat_last_id.as_deref().unwrap_or(""),
            "object": "chat.completion.chunk",
            "created": self.chat_last_created.unwrap_or(0),
            "model": self.chat_last_model.as_deref().unwrap_or(""),
            "choices": [{
                "index": 0,
                "delta": { "content": footer },
                "finish_reason": null
            }]
        });
        let mut buf = Vec::new();
        write_sse_event(&mut buf, None, &payload);
        buf
    }

    fn handle_chat_done<F>(&mut self, raw: Vec<u8>, out: &mut Vec<u8>, build_footer: &mut F)
    where
        F: FnMut() -> String,
    {
        if !self.injected && !self.saw_error && self.chat_saw_text && !self.chat_saw_tool_calls {
            let footer = build_footer();
            if !footer.is_empty() {
                out.extend_from_slice(&self.build_chat_footer_event(&footer));
                self.injected = true;
            }
        }
        self.flush_tail_raw(out);
        out.extend_from_slice(&raw);
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_responses_event<F>(
        &mut self,
        ev_type: Option<&str>,
        value: &Value,
        event_name: Option<String>,
        raw: Vec<u8>,
        data_text: String,
        out: &mut Vec<u8>,
        build_footer: &mut F,
    ) where
        F: FnMut() -> String,
    {
        match ev_type {
            Some("response.output_text.delta") => {
                if self.holding_tail {
                    self.flush_tail_raw(out);
                }
                if value["delta"].as_str().is_some_and(|s| !s.is_empty()) {
                    self.resp_saw_text = true;
                }
                if let Some(id) = value["item_id"].as_str() {
                    self.resp_last_item_id = Some(id.to_owned());
                }
                if let Some(idx) = value["output_index"].as_u64() {
                    self.resp_last_output_index = idx;
                }
                if let Some(idx) = value["content_index"].as_u64() {
                    self.resp_last_content_index = idx;
                }
                out.extend_from_slice(&raw);
            }
            Some("response.output_item.added") => {
                if self.holding_tail {
                    self.flush_tail_raw(out);
                }
                if matches!(
                    value.pointer("/item/type").and_then(Value::as_str),
                    Some("function_call" | "custom_tool_call")
                ) {
                    self.resp_has_tool_call = true;
                }
                out.extend_from_slice(&raw);
            }
            Some("response.output_text.done") => {
                if value["text"].as_str().is_some_and(|s| !s.is_empty()) {
                    self.resp_saw_text = true;
                }
                if let Some(id) = value["item_id"].as_str() {
                    self.resp_last_item_id = Some(id.to_owned());
                }
                if let Some(idx) = value["output_index"].as_u64() {
                    self.resp_last_output_index = idx;
                }
                if let Some(idx) = value["content_index"].as_u64() {
                    self.resp_last_content_index = idx;
                }
                if !self.resp_has_tool_call {
                    self.holding_tail = true;
                }
                if self.holding_tail {
                    self.tail.push(HeldEvent {
                        event_name,
                        raw,
                        data_text,
                    });
                } else {
                    out.extend_from_slice(&raw);
                }
            }
            Some("response.content_part.done" | "response.output_item.done") => {
                if ev_type == Some("response.output_item.done")
                    && matches!(
                        value.pointer("/item/type").and_then(Value::as_str),
                        Some("function_call" | "custom_tool_call")
                    )
                {
                    self.resp_has_tool_call = true;
                    self.flush_tail_raw(out);
                    out.extend_from_slice(&raw);
                    return;
                }
                if self.holding_tail {
                    self.tail.push(HeldEvent {
                        event_name,
                        raw,
                        data_text,
                    });
                } else {
                    out.extend_from_slice(&raw);
                }
            }
            Some("response.completed") => {
                if value
                    .pointer("/response/output")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            matches!(
                                item["type"].as_str(),
                                Some("function_call" | "custom_tool_call")
                            )
                        })
                    })
                {
                    self.resp_has_tool_call = true;
                }
                if !self.injected
                    && !self.saw_error
                    && self.resp_saw_text
                    && !self.resp_has_tool_call
                {
                    let footer = build_footer();
                    if !footer.is_empty() {
                        let mut delta = json!({
                            "type": "response.output_text.delta",
                            "output_index": self.resp_last_output_index,
                            "content_index": self.resp_last_content_index,
                            "delta": footer
                        });
                        if let Some(ref id) = self.resp_last_item_id {
                            delta["item_id"] = json!(id);
                        }
                        write_sse_event(out, Some("response.output_text.delta"), &delta);

                        let held: Vec<HeldEvent> = self.tail.drain(..).collect();
                        self.holding_tail = false;
                        for ev in held {
                            if let Ok(mut v) = serde_json::from_str::<Value>(ev.data_text.trim()) {
                                if self.patch_responses_tail_event(&mut v, &footer) {
                                    write_sse_event(out, ev.event_name.as_deref(), &v);
                                    continue;
                                }
                            }
                            out.extend_from_slice(&ev.raw);
                        }

                        let mut completed = value.clone();
                        if self.patch_responses_completed(&mut completed, &footer) {
                            write_sse_event(out, event_name.as_deref(), &completed);
                        } else {
                            out.extend_from_slice(&raw);
                        }
                        self.injected = true;
                        return;
                    }
                }
                self.flush_tail_raw(out);
                out.extend_from_slice(&raw);
            }
            Some("response.failed" | "response.incomplete") => {
                self.saw_error = true;
                self.flush_tail_raw(out);
                out.extend_from_slice(&raw);
            }
            _ => {
                if self.holding_tail {
                    self.tail.push(HeldEvent {
                        event_name,
                        raw,
                        data_text,
                    });
                } else {
                    out.extend_from_slice(&raw);
                }
            }
        }
    }

    fn matches_last_item(&self, value: &Value) -> bool {
        let id_ok = match (self.resp_last_item_id.as_deref(), value["item_id"].as_str()) {
            (Some(want), Some(got)) => want == got,
            (Some(want), None) => value
                .pointer("/item/id")
                .and_then(Value::as_str)
                .is_none_or(|got| got == want),
            (None, _) => true,
        };
        let out_idx_ok = value["output_index"]
            .as_u64()
            .is_none_or(|idx| idx == self.resp_last_output_index);
        id_ok && out_idx_ok
    }

    fn patch_responses_tail_event(&self, v: &mut Value, footer: &str) -> bool {
        match v["type"].as_str() {
            Some("response.output_text.done") => {
                if !self.matches_last_item(v) {
                    return false;
                }
                if v["content_index"]
                    .as_u64()
                    .is_some_and(|idx| idx != self.resp_last_content_index)
                {
                    return false;
                }
                append_json_text(&mut v["text"], footer)
            }
            Some("response.content_part.done") => {
                if !self.matches_last_item(v) {
                    return false;
                }
                if v["content_index"]
                    .as_u64()
                    .is_some_and(|idx| idx != self.resp_last_content_index)
                {
                    return false;
                }
                if v.pointer("/part/type").and_then(Value::as_str) != Some("output_text") {
                    return false;
                }
                append_json_text(&mut v["part"]["text"], footer)
            }
            Some("response.output_item.done") => {
                if !self.matches_last_item(v) {
                    return false;
                }
                let Some(content) = v
                    .pointer_mut("/item/content")
                    .and_then(Value::as_array_mut)
                else {
                    return false;
                };
                let Some(part) = content.get_mut(self.resp_last_content_index as usize) else {
                    return false;
                };
                if part["type"].as_str() != Some("output_text") {
                    return false;
                }
                append_json_text(&mut part["text"], footer)
            }
            _ => false,
        }
    }

    fn patch_responses_completed(&self, v: &mut Value, footer: &str) -> bool {
        let Some(output) = v
            .pointer_mut("/response/output")
            .and_then(Value::as_array_mut)
        else {
            return false;
        };
        let target_idx = self
            .resp_last_item_id
            .as_deref()
            .and_then(|want_id| {
                output
                    .iter()
                    .position(|item| item["id"].as_str() == Some(want_id))
            })
            .or_else(|| {
                let idx = self.resp_last_output_index as usize;
                (idx < output.len()).then_some(idx)
            })
            .or_else(|| {
                output
                    .iter()
                    .rposition(|item| item["type"].as_str() == Some("message"))
            });
        let Some(item) = target_idx.and_then(|idx| output.get_mut(idx)) else {
            return false;
        };
        let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) else {
            return false;
        };
        let Some(part) = content.get_mut(self.resp_last_content_index as usize) else {
            return false;
        };
        if part["type"].as_str() != Some("output_text") {
            return false;
        }
        append_json_text(&mut part["text"], footer)
    }
}

fn append_json_text(slot: &mut Value, footer: &str) -> bool {
    let Some(s) = slot.as_str() else {
        return false;
    };
    *slot = Value::String(format!("{s}{footer}"));
    true
}

fn strip_line_ending(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn is_blank_sse_line(line: &[u8]) -> bool {
    strip_line_ending(line).is_empty()
}

fn write_sse_event(out: &mut Vec<u8>, event_name: Option<&str>, payload: &Value) {
    if let Some(name) = event_name {
        out.extend_from_slice(b"event: ");
        out.extend_from_slice(name.as_bytes());
        out.push(b'\n');
    }
    out.extend_from_slice(b"data: ");
    if let Ok(bytes) = serde_json::to_vec(payload) {
        out.extend_from_slice(&bytes);
    }
    out.extend_from_slice(b"\n\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ctx() -> FooterContext {
        FooterContext {
            provider: "Codex".into(),
            account: "Work".into(),
            model: "gpt-5".into(),
            strategy: Some("smart".into()),
            ttfb_ms: Some(120.0),
            ttft_ms: Some(420.0),
            elapsed_ms: 1500.0,
            tps: Some(45.24),
            input_tokens: Some(100),
            output_tokens: Some(50),
            cached_tokens: Some(25),
            cost_usd: Some(0.0123),
            quota_5h: Some(88.0),
            quota_week: Some(92.0),
            quota_summary: Some("5h 88% · 7d 92%".into()),
        }
    }

    fn parse_sse_events(raw: &[u8]) -> Vec<(Option<String>, String)> {
        let s = std::str::from_utf8(raw).expect("valid utf-8 SSE");
        let mut events = Vec::new();
        for block in s.split("\n\n") {
            if block.trim().is_empty() {
                continue;
            }
            let mut ev_name = None;
            let mut data = Vec::new();
            for line in block.lines() {
                if let Some(r) = line.strip_prefix("event:") {
                    ev_name = Some(r.trim().to_owned());
                } else if let Some(r) = line.strip_prefix("data:") {
                    data.push(r.strip_prefix(' ').unwrap_or(r).to_owned());
                }
            }
            events.push((ev_name, data.join("\n")));
        }
        events
    }

    #[test]
    fn validate_checks_length_and_empty_enabled() {
        let mut s = Settings::default();
        assert!(!s.enabled);
        assert!(validate(&mut s).is_ok());

        s.enabled = true;
        s.template = "   \n ".into();
        assert!(validate(&mut s).is_err());

        s.template = "x".repeat(MAX_TEMPLATE_LEN + 1);
        assert!(validate(&mut s).is_err());

        s.template = "x".repeat(MAX_TEMPLATE_LEN);
        assert!(validate(&mut s).is_ok());
    }

    #[test]
    fn render_replaces_placeholders_and_cleans_separators() {
        let ctx = sample_ctx();
        assert_eq!(
            render(DEFAULT_TEMPLATE, &ctx),
            "\n\n---\n*Codex · gpt-5 · TTFT 420ms · 45.2 tok/s · 5h 88% · 7d 92%*"
        );

        let full_tpl = "{provider} · {account} · {model} · {ttfb} · {ttft} · {tps} · {latency} · {tokens} · {input_tokens}/{output_tokens}/{cached_tokens} · {cost} · {quota_5h} · {quota_week} · {strategy}";
        assert_eq!(
            render(full_tpl, &ctx),
            "Codex · Work · gpt-5 · 120ms · 420ms · 45.2 tok/s · 1.50s · 150 tok · 100/50/25 · $0.012 · 88% · 92% · smart"
        );

        // Missing quota and TPS collapse cleanly without dangling separators.
        let mut api_ctx = sample_ctx();
        api_ctx.provider = "OpenAI".into();
        api_ctx.tps = None;
        api_ctx.quota_5h = None;
        api_ctx.quota_week = None;
        api_ctx.quota_summary = None;
        assert_eq!(
            render(DEFAULT_TEMPLATE, &api_ctx),
            "\n\n---\n*OpenAI · gpt-5 · TTFT 420ms*"
        );

        // Missing TTFT drops the whole "TTFT {ttft}" segment.
        api_ctx.ttft_ms = None;
        assert_eq!(
            render(DEFAULT_TEMPLATE, &api_ctx),
            "\n\n---\n*OpenAI · gpt-5*"
        );

        // All placeholders empty returns empty string.
        let empty = FooterContext::default();
        assert_eq!(render("*{provider} · {quota}*", &empty), "");
        assert_eq!(render("\n\n---\n*{provider} · {quota}*", &empty), "");
    }

    #[test]
    fn anthropic_injects_text_block_and_skips_tool_use() {
        let stream = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(stream.as_bytes(), || "\n\n---\n*footer*".into());
        out.extend(tf.finish(|| "\n\n---\n*footer*".into()));

        let events = parse_sse_events(&out);
        let names: Vec<_> = events.iter().map(|(n, _)| n.as_deref()).collect();
        assert_eq!(
            names,
            vec![
                Some("message_start"),
                Some("content_block_start"),
                Some("content_block_delta"),
                Some("content_block_stop"),
                Some("message_delta"),
                Some("content_block_start"),
                Some("content_block_delta"),
                Some("content_block_stop"),
                Some("message_stop"),
            ]
        );
        let injected_delta: Value = serde_json::from_str(&events[6].1).unwrap();
        assert_eq!(injected_delta["index"], 1);
        assert_eq!(injected_delta["delta"]["text"], "\n\n---\n*footer*");

        // Tool-use turn must NOT inject footer.
        let tool_stream = concat!(
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Calling tool\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(tool_stream.as_bytes(), || "\n\n---\n*footer*".into());
        out.extend(tf.finish(|| "\n\n---\n*footer*".into()));
        assert_eq!(std::str::from_utf8(&out).unwrap(), tool_stream);
    }

    #[test]
    fn openai_chat_injects_before_stop_and_usage_and_skips_tool_calls() {
        let stream = concat!(
            "data: {\"id\":\"chat_1\",\"object\":\"chat.completion.chunk\",\"created\":123,\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hi\"},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"chat_1\",\"object\":\"chat.completion.chunk\",\"created\":123,\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"id\":\"chat_1\",\"object\":\"chat.completion.chunk\",\"created\":123,\"model\":\"gpt-4o\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n",
            "data: [DONE]\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(stream.as_bytes(), || "\n\n*sig*".into());
        out.extend(tf.finish(|| "\n\n*sig*".into()));

        let events = parse_sse_events(&out);
        assert_eq!(events.len(), 5);
        let injected: Value = serde_json::from_str(&events[1].1).unwrap();
        assert_eq!(injected["id"], "chat_1");
        assert_eq!(injected["model"], "gpt-4o");
        assert_eq!(injected["choices"][0]["delta"]["content"], "\n\n*sig*");
        assert!(injected["choices"][0]["finish_reason"].is_null());
        let stop_ev: Value = serde_json::from_str(&events[2].1).unwrap();
        assert_eq!(stop_ev["choices"][0]["finish_reason"], "stop");
        let usage_ev: Value = serde_json::from_str(&events[3].1).unwrap();
        assert_eq!(usage_ev["usage"]["completion_tokens"], 5);
        assert_eq!(events[4].1, "[DONE]");

        // Tool-call turn must NOT inject footer.
        let tool_stream = concat!(
            "data: {\"id\":\"chat_2\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\"}]},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"chat_2\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(tool_stream.as_bytes(), || "\n\n*sig*".into());
        out.extend(tf.finish(|| "\n\n*sig*".into()));
        assert_eq!(std::str::from_utf8(&out).unwrap(), tool_stream);
    }

    #[test]
    fn openai_responses_injects_delta_and_patches_done_and_completed() {
        let stream = concat!(
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"Hello\"}\n\n",
            "event: response.output_text.done\ndata: {\"type\":\"response.output_text.done\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"text\":\"Hello\"}\n\n",
            "event: response.content_part.done\ndata: {\"type\":\"response.content_part.done\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"part\":{\"type\":\"output_text\",\"text\":\"Hello\"}}\n\n",
            "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"msg_1\",\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hello\"}]}}\n\n",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[{\"id\":\"msg_1\",\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hello\"}]}]}}\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(stream.as_bytes(), || "\n\n*foot*".into());
        out.extend(tf.finish(|| "\n\n*foot*".into()));

        let events = parse_sse_events(&out);
        assert_eq!(events.len(), 6);
        assert_eq!(events[1].0.as_deref(), Some("response.output_text.delta"));
        let injected: Value = serde_json::from_str(&events[1].1).unwrap();
        assert_eq!(injected["item_id"], "msg_1");
        assert_eq!(injected["delta"], "\n\n*foot*");

        let text_done: Value = serde_json::from_str(&events[2].1).unwrap();
        assert_eq!(text_done["text"], "Hello\n\n*foot*");
        let part_done: Value = serde_json::from_str(&events[3].1).unwrap();
        assert_eq!(part_done["part"]["text"], "Hello\n\n*foot*");
        let item_done: Value = serde_json::from_str(&events[4].1).unwrap();
        assert_eq!(item_done["item"]["content"][0]["text"], "Hello\n\n*foot*");
        let completed: Value = serde_json::from_str(&events[5].1).unwrap();
        assert_eq!(
            completed["response"]["output"][0]["content"][0]["text"],
            "Hello\n\n*foot*"
        );

        // Function-call turn must NOT inject footer.
        let fn_stream = concat!(
            "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\"}}\n\n",
            "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"fc_1\",\"type\":\"function_call\"}}\n\n",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\",\"output\":[{\"id\":\"fc_1\",\"type\":\"function_call\"}]}}\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = tf.push(fn_stream.as_bytes(), || "\n\n*foot*".into());
        out.extend(tf.finish(|| "\n\n*foot*".into()));
        assert_eq!(std::str::from_utf8(&out).unwrap(), fn_stream);
    }

    #[test]
    fn byte_by_byte_chunk_boundaries_preserve_injection() {
        let stream = concat!(
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"A\"}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        );
        let mut tf = SseFooterTransformer::new();
        let mut out = Vec::new();
        for b in stream.as_bytes() {
            out.extend(tf.push(std::slice::from_ref(b), || " [end]".into()));
        }
        out.extend(tf.finish(|| " [end]".into()));

        let events = parse_sse_events(&out);
        assert_eq!(events.len(), 6);
        let injected: Value = serde_json::from_str(&events[3].1).unwrap();
        assert_eq!(injected["delta"]["text"], " [end]");
        assert_eq!(events[5].0.as_deref(), Some("message_stop"));
    }

    #[test]
    fn structured_json_output_detected() {
        assert!(is_structured_json_output(Some(&json!({
            "response_format": { "type": "json_object" }
        }))));
        assert!(is_structured_json_output(Some(&json!({
            "text": { "format": { "type": "json_schema" } }
        }))));
        assert!(!is_structured_json_output(Some(&json!({
            "response_format": { "type": "text" }
        }))));
        assert!(!is_structured_json_output(None));
    }
}
