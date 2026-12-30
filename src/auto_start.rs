use super::*;
use std::{process::Stdio, time::Duration};
use tokio::{process::Command, task::JoinSet, time::timeout};

pub const FIVE_HOURS_MS: u64 = 5 * 60 * 60 * 1000;
pub const RETRY_COOLDOWN_MS: u64 = 10 * 60 * 1000;
pub const MAX_POLL_SECS: u64 = 30;
const SLIDING_RESET_DRIFT_MS: u64 = 30_000;

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: &'static str, // "idle" | "pinging" | "pinged" | "error"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ping: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Tracker {
    pub last_attempt_at: Option<u64>,
    pub last_success_at: Option<u64>,
    pub pinged_for_reset: Option<u64>,
    pub sliding_anchor: Option<(u64, u64)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PingReason {
    WindowReset(u64),
    Unstarted,
}

enum PingOutcome {
    Sent,
    SignedOut,
    Failed(String),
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

fn status_skips_auto_start(provider: &str, codex_status: Option<&str>) -> bool {
    matches!(
        codex_status,
        Some("Signing in" | "Signed out" | "API key · no plan limits" | "Sign-in failed")
    ) || (provider == "codex" && codex_status == Some("Codex unavailable"))
}

fn is_group_weekly_exhausted(group: &accounts::Group, now_ms: u64) -> bool {
    group.buckets.iter().any(|b| {
        !b.disabled
            && is_weekly_bucket(&b.window)
            && b.remaining_fraction.is_some_and(|f| f <= 0.0)
            && b.reset_time
                .as_deref()
                .and_then(parse_rfc3339_ms)
                .is_some_and(|ms| ms > now_ms)
    })
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_owned()
    } else {
        s.chars().take(max).collect()
    }
}

pub fn should_ping(
    provider: &str,
    last: Option<&Reading>,
    agy_groups: Option<&[accounts::Group]>,
    codex_status: Option<&str>,
    codex_unstarted: bool,
    tracker: &Tracker,
    now_ms: u64,
) -> Option<PingReason> {
    if !CLIS.contains(&provider) || status_skips_auto_start(provider, codex_status) {
        return None;
    }
    if tracker
        .last_attempt_at
        .is_some_and(|t| now_ms.saturating_sub(t) < RETRY_COOLDOWN_MS)
    {
        return None;
    }

    match provider {
        "codex" | "claude" => {
            if let Some(last) = last {
                if last.week <= 0.0 && last.week_reset > now_ms {
                    return None;
                }
                if last.short_reset <= now_ms {
                    return if tracker.pinged_for_reset == Some(last.short_reset) {
                        tracker
                            .last_success_at
                            .is_some_and(|t| now_ms.saturating_sub(t) >= FIVE_HOURS_MS)
                            .then_some(PingReason::WindowReset(last.short_reset))
                    } else {
                        Some(PingReason::WindowReset(last.short_reset))
                    };
                }
            }
            if provider == "codex" {
                if codex_unstarted
                    && tracker
                        .last_success_at
                        .is_none_or(|t| now_ms.saturating_sub(t) >= RETRY_COOLDOWN_MS)
                {
                    return Some(PingReason::Unstarted);
                }
                if let (Some(last), Some((prev_time, prev_reset))) = (last, tracker.sliding_anchor)
                {
                    if last.short >= 100.0
                        && last.short_reset > now_ms
                        && last.time > prev_time
                        && last.short_reset > prev_reset.saturating_add(SLIDING_RESET_DRIFT_MS)
                        && tracker
                            .last_success_at
                            .is_none_or(|t| now_ms.saturating_sub(t) >= FIVE_HOURS_MS)
                    {
                        return Some(PingReason::Unstarted);
                    }
                }
            }
            None
        }
        "agy" => {
            let groups = agy_groups?;
            for group in groups {
                if is_group_weekly_exhausted(group, now_ms) {
                    continue;
                }
                for bucket in &group.buckets {
                    if bucket.disabled || !is_session_bucket(&bucket.window) {
                        continue;
                    }
                    if let Some(raw_reset) = bucket.reset_time.as_deref() {
                        if let Some(reset_ms) = parse_rfc3339_ms(raw_reset) {
                            if reset_ms <= now_ms {
                                let already_pinged = tracker.pinged_for_reset == Some(reset_ms);
                                if !already_pinged
                                    || tracker
                                        .last_success_at
                                        .is_some_and(|t| now_ms.saturating_sub(t) >= FIVE_HOURS_MS)
                                {
                                    return Some(PingReason::WindowReset(reset_ms));
                                }
                            }
                        }
                    } else if bucket.remaining_fraction.is_some_and(|f| f >= 0.999)
                        && codex_status == Some("Monitoring")
                        && tracker
                            .last_success_at
                            .is_none_or(|t| now_ms.saturating_sub(t) >= FIVE_HOURS_MS)
                    {
                        return Some(PingReason::Unstarted);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

pub fn next_wakeup_delay(
    cfg: &Config,
    codex: &HashMap<String, &'static str>,
    groups: &HashMap<String, Vec<accounts::Group>>,
    trackers: &HashMap<String, Tracker>,
    now_ms: u64,
) -> Duration {
    let mut earliest: Option<u64> = None;
    let consider = |earliest: &mut Option<u64>, ts: u64| {
        *earliest = Some(earliest.map_or(ts, |current| current.min(ts)));
    };

    for conn in &cfg.connections {
        if cfg.auto_start_limits.get(&conn.id) != Some(&true)
            || !CLIS.contains(&conn.provider.as_str())
        {
            continue;
        }
        let status = codex.get(&conn.id).copied();
        if status_skips_auto_start(&conn.provider, status) {
            continue;
        }
        let tracker = trackers.get(&conn.id);
        if let Some(t) = tracker.and_then(|tr| tr.last_attempt_at) {
            if now_ms.saturating_sub(t) < RETRY_COOLDOWN_MS {
                consider(&mut earliest, t.saturating_add(RETRY_COOLDOWN_MS));
                continue;
            }
        }

        match conn.provider.as_str() {
            "codex" | "claude" => {
                if let Some(last) = conn.readings.last() {
                    if last.week <= 0.0 && last.week_reset > now_ms {
                        continue;
                    }
                    if tracker.is_some_and(|tr| tr.pinged_for_reset == Some(last.short_reset))
                        && last.short_reset <= now_ms
                    {
                        if let Some(ts) = tracker.and_then(|tr| tr.last_success_at) {
                            consider(&mut earliest, ts.saturating_add(FIVE_HOURS_MS));
                        }
                    } else {
                        consider(&mut earliest, last.short_reset);
                    }
                    if conn.provider == "codex"
                        && last.short >= 100.0
                        && last.short_reset > now_ms
                        && tracker.and_then(|tr| tr.sliding_anchor).is_some_and(
                            |(prev_time, prev_reset)| {
                                last.time > prev_time
                                    && last.short_reset
                                        > prev_reset.saturating_add(SLIDING_RESET_DRIFT_MS)
                            },
                        )
                    {
                        if let Some(ts) = tracker.and_then(|tr| tr.last_success_at) {
                            consider(&mut earliest, ts.saturating_add(FIVE_HOURS_MS));
                        }
                    }
                }
            }
            "agy" => {
                let Some(account_groups) = groups.get(&conn.id) else {
                    continue;
                };
                for group in account_groups {
                    if is_group_weekly_exhausted(group, now_ms) {
                        continue;
                    }
                    for bucket in &group.buckets {
                        if bucket.disabled || !is_session_bucket(&bucket.window) {
                            continue;
                        }
                        if let Some(raw_reset) = bucket.reset_time.as_deref() {
                            if let Some(reset_ms) = parse_rfc3339_ms(raw_reset) {
                                if tracker.is_some_and(|tr| tr.pinged_for_reset == Some(reset_ms))
                                    && reset_ms <= now_ms
                                {
                                    if let Some(ts) = tracker.and_then(|tr| tr.last_success_at) {
                                        consider(&mut earliest, ts.saturating_add(FIVE_HOURS_MS));
                                    }
                                } else {
                                    consider(&mut earliest, reset_ms);
                                }
                            }
                        } else if bucket.remaining_fraction.is_some_and(|f| f >= 0.999)
                            && status == Some("Monitoring")
                        {
                            if let Some(ts) = tracker.and_then(|tr| tr.last_success_at) {
                                consider(&mut earliest, ts.saturating_add(FIVE_HOURS_MS));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let max = Duration::from_secs(MAX_POLL_SECS);
    let min = Duration::from_secs(1);
    match earliest {
        None => max,
        Some(ts) if ts <= now_ms => min,
        Some(ts) => Duration::from_millis(ts - now_ms).clamp(min, max),
    }
}

async fn send_ping(s: &App, cfg: &Config, conn: &Connection) -> PingOutcome {
    if matches!(conn.provider.as_str(), "claude" | "agy") && codex::signed_out(s, conn).await {
        return PingOutcome::SignedOut;
    }
    let mut cmd = Command::new(&conn.provider);
    if let Err(err) = accounts::profile_env(cmd.as_std_mut(), &conn.provider, &conn.id) {
        return PingOutcome::Failed(truncate_chars(&err.to_string(), 160));
    }
    proxy::configure(cmd.as_std_mut(), cfg, &conn.id);
    cmd.kill_on_drop(true)
        .env_remove("VIBEROUTER_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .current_dir(std::env::temp_dir());
    match conn.provider.as_str() {
        "codex" => {
            cmd.env_remove("OPENAI_API_KEY").args([
                "exec",
                "--ephemeral",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-c",
                "model_provider=\"openai\"",
                "ping",
            ]);
        }
        "claude" => {
            cmd.env("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
                .env_remove("ANTHROPIC_AUTH_TOKEN")
                .env_remove("ANTHROPIC_API_KEY")
                .env_remove("ANTHROPIC_CUSTOM_HEADERS")
                .args(["-p", "--no-session-persistence", "--tools", "", "ping"]);
        }
        "agy" => {
            cmd.args([
                "-p",
                "--disable-slash-commands",
                "--print-timeout",
                "30s",
                "ping",
            ]);
        }
        _ => return PingOutcome::Failed("Unsupported provider".into()),
    }
    match timeout(Duration::from_secs(45), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => PingOutcome::Sent,
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let msg = stderr
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(|line| truncate_chars(line, 160))
                .unwrap_or_else(|| match out.status.code() {
                    Some(code) => format!("Exit code {code}"),
                    None => "Process terminated".into(),
                });
            PingOutcome::Failed(msg)
        }
        Ok(Err(err)) => PingOutcome::Failed(truncate_chars(&err.to_string(), 160)),
        Err(_) => PingOutcome::Failed("Ping timed out".into()),
    }
}

pub async fn monitor(s: App) {
    let mut trackers: HashMap<String, Tracker> = HashMap::new();
    loop {
        let now_ms = now();
        let cfg = s.config.lock().unwrap().clone();
        let codex_map = s.codex.lock().unwrap().clone();
        let groups_map = s.groups.lock().unwrap().clone();
        let unstarted_set = s.codex_unstarted.lock().unwrap().clone();

        trackers.retain(|id, _| {
            cfg.auto_start_limits.get(id) == Some(&true)
                && cfg
                    .connections
                    .iter()
                    .any(|c| c.id == *id && CLIS.contains(&c.provider.as_str()))
        });

        let mut set = JoinSet::new();
        let mut status_touched = false;

        for conn in &cfg.connections {
            if cfg.auto_start_limits.get(&conn.id) != Some(&true)
                || !CLIS.contains(&conn.provider.as_str())
            {
                continue;
            }
            let last = conn.readings.last();
            let tracker = trackers.entry(conn.id.clone()).or_default();
            let reason = should_ping(
                &conn.provider,
                last,
                groups_map.get(&conn.id).map(Vec::as_slice),
                codex_map.get(&conn.id).copied(),
                unstarted_set.contains(&conn.id),
                tracker,
                now_ms,
            );

            if conn.provider == "codex" {
                match last {
                    Some(r) if r.short >= 100.0 && r.short_reset > r.time => {
                        if tracker.sliding_anchor.is_none() || reason.is_some() {
                            tracker.sliding_anchor = Some((r.time, r.short_reset));
                        }
                    }
                    _ => {
                        tracker.sliding_anchor = None;
                    }
                }
            }

            let Some(reason) = reason else {
                continue;
            };

            tracker.last_attempt_at = Some(now_ms);
            let prev_last_ping = {
                let mut statuses = s.auto_start_status.lock().unwrap();
                let entry = statuses.entry(conn.id.clone()).or_default();
                let prev = entry.last_ping;
                entry.state = "pinging";
                entry.error = None;
                prev
            };
            status_touched = true;

            let s = s.clone();
            let cfg = cfg.clone();
            let conn = conn.clone();
            set.spawn(async move {
                let outcome = send_ping(&s, &cfg, &conn).await;
                (conn.id, conn.provider, reason, prev_last_ping, outcome)
            });
        }

        if status_touched {
            s.touch();
        }

        while let Some(joined) = set.join_next().await {
            let Ok((id, provider, reason, prev_last_ping, outcome)) = joined else {
                continue;
            };
            let _guard = s.edit.lock().await;
            let cfg = s.config.lock().unwrap().clone();
            let still_enabled = cfg.auto_start_limits.get(&id) == Some(&true)
                && cfg
                    .connections
                    .iter()
                    .any(|c| c.id == id && CLIS.contains(&c.provider.as_str()));
            if !still_enabled || s.codex.lock().unwrap().get(&id) == Some(&"Signing in") {
                continue;
            }
            match outcome {
                PingOutcome::Sent => {
                    let done_ms = now();
                    if let Some(tracker) = trackers.get_mut(&id) {
                        tracker.last_success_at = Some(done_ms);
                        if let PingReason::WindowReset(ts) = reason {
                            tracker.pinged_for_reset = Some(ts);
                        }
                    }
                    s.auto_start_status.lock().unwrap().insert(
                        id.clone(),
                        Status {
                            state: "pinged",
                            last_ping: Some(done_ms),
                            error: None,
                        },
                    );
                    s.codex_unstarted.lock().unwrap().remove(&id);
                    match provider.as_str() {
                        "codex" => s.wake.notify_one(),
                        "agy" => s.agy_wake.notify_one(),
                        _ => {}
                    }
                    s.touch();
                }
                PingOutcome::SignedOut => {
                    s.set_codex(id.clone(), "Signed out");
                    s.auto_start_status.lock().unwrap().remove(&id);
                    s.touch();
                }
                PingOutcome::Failed(err) => {
                    s.auto_start_status.lock().unwrap().insert(
                        id,
                        Status {
                            state: "error",
                            last_ping: prev_last_ping,
                            error: Some(err),
                        },
                    );
                    s.touch();
                }
            }
        }

        let delay = {
            let cfg = s.config.lock().unwrap().clone();
            let codex_map = s.codex.lock().unwrap().clone();
            let groups_map = s.groups.lock().unwrap().clone();
            next_wakeup_delay(&cfg, &codex_map, &groups_map, &trackers, now())
        };
        tokio::select! {
            _ = tokio::time::sleep(delay) => {},
            _ = s.auto_start_wake.notified() => {},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_reading(time: u64, short: f64, week: f64, short_reset: u64, week_reset: u64) -> Reading {
        Reading {
            tokens: None,
            time,
            short,
            week,
            short_reset,
            week_reset,
        }
    }

    fn mk_conn(id: &str, provider: &str, readings: Vec<Reading>) -> Connection {
        Connection {
            id: id.into(),
            provider: provider.into(),
            label: "Test".into(),
            url: String::new(),
            favicon: String::new(),
            active: true,
            favorite: false,
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: Default::default(),
            readings,
        }
    }

    fn mk_config(connections: Vec<Connection>, enabled: &[&str]) -> Config {
        Config {
            login: Default::default(),
            proxies: Default::default(),
            saved_proxies: vec![],
            priorities: Default::default(),
            auto_rank: true,
            scheduler: Default::default(),
            rules: vec![],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
            stream_footer: Default::default(),
            disabled_models: Default::default(),
            auto_start_limits: enabled.iter().map(|id| ((*id).to_owned(), true)).collect(),
            connections,
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    fn iso_from_ms(ms: u64) -> String {
        chrono::DateTime::from_timestamp_millis(ms as i64)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
    }

    #[test]
    fn expired_short_reset_triggers_for_codex_and_claude() {
        let now_ms = 1_700_000_000_000;
        let r = mk_reading(
            now_ms - 10_000,
            40.0,
            60.0,
            now_ms - 1_000,
            now_ms + 86_400_000,
        );
        let tracker = Tracker::default();

        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            Some(PingReason::WindowReset(now_ms - 1_000))
        );
        assert_eq!(
            should_ping(
                "claude",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            Some(PingReason::WindowReset(now_ms - 1_000))
        );
    }

    #[test]
    fn prevents_duplicate_ping_for_same_reset_until_five_hours_pass() {
        let now_ms = 1_700_000_000_000;
        let reset = now_ms - 1_000;
        let r = mk_reading(now_ms - 10_000, 40.0, 60.0, reset, now_ms + 86_400_000);

        let recent = Tracker {
            last_attempt_at: Some(now_ms - RETRY_COOLDOWN_MS - 1),
            last_success_at: Some(now_ms - FIVE_HOURS_MS + 1_000),
            pinged_for_reset: Some(reset),
            sliding_anchor: None,
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &recent,
                now_ms
            ),
            None
        );

        let idle_five_hours = Tracker {
            last_success_at: Some(now_ms - FIVE_HOURS_MS),
            ..recent
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &idle_five_hours,
                now_ms
            ),
            Some(PingReason::WindowReset(reset))
        );
    }

    #[test]
    fn skips_when_weekly_limit_exhausted() {
        let now_ms = 1_700_000_000_000;
        let r = mk_reading(
            now_ms - 10_000,
            0.0,
            0.0,
            now_ms - 1_000,
            now_ms + 86_400_000,
        );
        let tracker = Tracker::default();

        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            None
        );
        assert_eq!(
            should_ping(
                "claude",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            None
        );
        // Also skips codex unstarted when weekly is exhausted.
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                true,
                &tracker,
                now_ms
            ),
            None
        );
    }

    #[test]
    fn skips_disallowed_statuses_and_respects_retry_cooldown() {
        let now_ms = 1_700_000_000_000;
        let r = mk_reading(
            now_ms - 10_000,
            50.0,
            50.0,
            now_ms - 1_000,
            now_ms + 86_400_000,
        );
        let tracker = Tracker::default();

        for status in [
            "Signing in",
            "Signed out",
            "API key · no plan limits",
            "Sign-in failed",
        ] {
            assert_eq!(
                should_ping(
                    "codex",
                    Some(&r),
                    None,
                    Some(status),
                    false,
                    &tracker,
                    now_ms
                ),
                None
            );
            assert_eq!(
                should_ping(
                    "claude",
                    Some(&r),
                    None,
                    Some(status),
                    false,
                    &tracker,
                    now_ms
                ),
                None
            );
        }
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Codex unavailable"),
                false,
                &tracker,
                now_ms
            ),
            None
        );
        // Non-codex ignores "Codex unavailable".
        assert_eq!(
            should_ping(
                "claude",
                Some(&r),
                None,
                Some("Codex unavailable"),
                false,
                &tracker,
                now_ms
            ),
            Some(PingReason::WindowReset(now_ms - 1_000))
        );

        let cooling = Tracker {
            last_attempt_at: Some(now_ms - RETRY_COOLDOWN_MS + 1),
            ..Tracker::default()
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &cooling,
                now_ms
            ),
            None
        );
    }

    #[test]
    fn codex_unstarted_and_sliding_window_trigger() {
        let now_ms = 1_700_000_000_000;
        let tracker = Tracker::default();
        assert_eq!(
            should_ping(
                "codex",
                None,
                None,
                Some("5h and weekly limits unavailable"),
                true,
                &tracker,
                now_ms
            ),
            Some(PingReason::Unstarted)
        );
        // Cooldown applies after a recent success on unstarted.
        let recent_success = Tracker {
            last_success_at: Some(now_ms - RETRY_COOLDOWN_MS + 100),
            ..Tracker::default()
        };
        assert_eq!(
            should_ping(
                "codex",
                None,
                None,
                Some("5h and weekly limits unavailable"),
                true,
                &recent_success,
                now_ms
            ),
            None
        );

        // Sliding 100% window triggers when reset drifts > 30s forward.
        let r = mk_reading(
            now_ms - 60_000,
            100.0,
            80.0,
            now_ms + FIVE_HOURS_MS + 60_000,
            now_ms + 86_400_000,
        );
        let sliding = Tracker {
            sliding_anchor: Some((now_ms - 120_000, now_ms + FIVE_HOURS_MS)),
            ..Tracker::default()
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &sliding,
                now_ms
            ),
            Some(PingReason::Unstarted)
        );

        // Small drift (<= 30s) does not trigger.
        let small_drift = Tracker {
            sliding_anchor: Some((now_ms - 120_000, now_ms + FIVE_HOURS_MS + 35_000)),
            ..Tracker::default()
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &small_drift,
                now_ms
            ),
            None
        );

        // Recent success within 5h prevents sliding re-ping.
        let sliding_recent = Tracker {
            last_success_at: Some(now_ms - FIVE_HOURS_MS + 1_000),
            ..sliding
        };
        assert_eq!(
            should_ping(
                "codex",
                Some(&r),
                None,
                Some("Monitoring"),
                false,
                &sliding_recent,
                now_ms
            ),
            None
        );
    }

    #[test]
    fn agy_handles_expired_bucket_unstarted_and_weekly_exhausted() {
        let now_ms = 1_700_000_000_000;
        let expired_ms = now_ms - 5_000;
        let expired_iso = iso_from_ms(expired_ms);
        let future_iso = iso_from_ms(now_ms + 86_400_000);
        let tracker = Tracker::default();

        let expired_group = vec![accounts::Group {
            name: "Gemini".into(),
            description: None,
            buckets: vec![
                accounts::Bucket {
                    id: None,
                    kind: None,
                    window: "5h".into(),
                    remaining_fraction: Some(0.5),
                    reset_time: Some(expired_iso.clone()),
                    disabled: false,
                    history: VecDeque::new(),
                },
                accounts::Bucket {
                    id: None,
                    kind: None,
                    window: "weekly".into(),
                    remaining_fraction: Some(0.4),
                    reset_time: Some(future_iso.clone()),
                    disabled: false,
                    history: VecDeque::new(),
                },
            ],
        }];
        assert_eq!(
            should_ping(
                "agy",
                None,
                Some(&expired_group),
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            Some(PingReason::WindowReset(expired_ms))
        );

        // Weekly exhausted skips that group.
        let exhausted_group = vec![accounts::Group {
            name: "Gemini".into(),
            description: None,
            buckets: vec![
                accounts::Bucket {
                    id: None,
                    kind: None,
                    window: "5h".into(),
                    remaining_fraction: Some(0.0),
                    reset_time: Some(expired_iso),
                    disabled: false,
                    history: VecDeque::new(),
                },
                accounts::Bucket {
                    id: None,
                    kind: None,
                    window: "7d".into(),
                    remaining_fraction: Some(0.0),
                    reset_time: Some(future_iso),
                    disabled: false,
                    history: VecDeque::new(),
                },
            ],
        }];
        assert_eq!(
            should_ping(
                "agy",
                None,
                Some(&exhausted_group),
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            None
        );

        // Unstarted agy bucket (no reset_time, full quota, Monitoring).
        let unstarted_group = vec![accounts::Group {
            name: "Claude".into(),
            description: None,
            buckets: vec![accounts::Bucket {
                id: None,
                kind: None,
                window: "Session".into(),
                remaining_fraction: Some(1.0),
                reset_time: None,
                disabled: false,
                history: VecDeque::new(),
            }],
        }];
        assert_eq!(
            should_ping(
                "agy",
                None,
                Some(&unstarted_group),
                Some("Monitoring"),
                false,
                &tracker,
                now_ms
            ),
            Some(PingReason::Unstarted)
        );
        assert_eq!(
            should_ping(
                "agy",
                None,
                Some(&unstarted_group),
                Some("Usage unavailable"),
                false,
                &tracker,
                now_ms
            ),
            None
        );
    }

    #[test]
    fn next_wakeup_delay_clamps_and_responds_to_upcoming_resets() {
        let now_ms = 1_700_000_000_000;
        let trackers = HashMap::new();
        let groups = HashMap::new();
        let codex = HashMap::new();

        // No enabled accounts -> MAX_POLL_SECS.
        let empty = mk_config(vec![], &[]);
        assert_eq!(
            next_wakeup_delay(&empty, &codex, &groups, &trackers, now_ms),
            Duration::from_secs(MAX_POLL_SECS)
        );

        // Reset in 12 seconds -> 12s.
        let soon = mk_config(
            vec![mk_conn(
                "codex-1",
                "codex",
                vec![mk_reading(
                    now_ms,
                    50.0,
                    50.0,
                    now_ms + 12_000,
                    now_ms + 86_400_000,
                )],
            )],
            &["codex-1"],
        );
        assert_eq!(
            next_wakeup_delay(&soon, &codex, &groups, &trackers, now_ms),
            Duration::from_secs(12)
        );

        // Already due -> 1s.
        let due = mk_config(
            vec![mk_conn(
                "codex-1",
                "codex",
                vec![mk_reading(
                    now_ms - 5_000,
                    50.0,
                    50.0,
                    now_ms - 1_000,
                    now_ms + 86_400_000,
                )],
            )],
            &["codex-1"],
        );
        assert_eq!(
            next_wakeup_delay(&due, &codex, &groups, &trackers, now_ms),
            Duration::from_secs(1)
        );

        // Far future reset -> clamped to MAX_POLL_SECS.
        let far = mk_config(
            vec![mk_conn(
                "codex-1",
                "codex",
                vec![mk_reading(
                    now_ms,
                    50.0,
                    50.0,
                    now_ms + 3_600_000,
                    now_ms + 86_400_000,
                )],
            )],
            &["codex-1"],
        );
        assert_eq!(
            next_wakeup_delay(&far, &codex, &groups, &trackers, now_ms),
            Duration::from_secs(MAX_POLL_SECS)
        );

        // In retry cooldown -> does not busy-poll at 1s.
        let mut cooling_trackers = HashMap::new();
        cooling_trackers.insert(
            "codex-1".to_owned(),
            Tracker {
                last_attempt_at: Some(now_ms - 60_000),
                ..Tracker::default()
            },
        );
        assert_eq!(
            next_wakeup_delay(&due, &codex, &groups, &cooling_trackers, now_ms),
            Duration::from_secs(MAX_POLL_SECS)
        );
    }
}
