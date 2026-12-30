use crate::{accounts, home, proxy, routing, Config};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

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

fn strip_vendor_prefix(raw: &str) -> &str {
    for prefix in ["google/", "anthropic/", "openai/", "agy/", "antigravity/"] {
        if let Some(rest) = raw.strip_prefix(prefix) {
            return rest;
        }
    }
    raw
}

fn group_matches_hint(group: &accounts::Group, hint: &str) -> bool {
    let needle_full = routing::normalized(hint);
    let needle = strip_vendor_prefix(&needle_full);
    if needle.is_empty() {
        return true;
    }
    let name = routing::normalized(&group.name);
    if name == needle_full
        || name == needle
        || name.contains(needle)
        || needle.contains(name.as_str()) && !name.is_empty()
    {
        return true;
    }
    if let Some(desc) = group.description.as_deref() {
        let desc_norm = routing::normalized(desc);
        if desc_norm.contains(needle) {
            return true;
        }
    }
    false
}

/// Scores an Antigravity account's quota groups.
///
/// - When `model_hint` is provided, only groups whose name or description
///   matches the hint are scored; returns `None` if no group matches.
/// - Groups with weekly exhaustion (`remaining <= 0` and future reset) are
///   skipped.
/// - Higher remaining fraction dominates; healthier reset timing breaks ties
///   (ample quota favors sooner reset so unused quota is not wasted; scarce
///   quota favors later reset; adjustment stays within `[0.0, 0.05]`).
pub fn score_groups(
    groups: &[accounts::Group],
    model_hint: Option<&str>,
    now_ms: u64,
) -> Option<f64> {
    let hint = model_hint.map(str::trim).filter(|s| !s.is_empty());
    let mut best: Option<f64> = None;

    for group in groups {
        if let Some(h) = hint {
            if !group_matches_hint(group, h) {
                continue;
            }
        }
        if is_group_weekly_exhausted(group, now_ms) {
            continue;
        }

        let mut bottleneck: Option<(f64, Option<u64>)> = None;
        for bucket in &group.buckets {
            if bucket.disabled {
                continue;
            }
            let Some(raw_frac) = bucket.remaining_fraction else {
                continue;
            };
            if !raw_frac.is_finite() {
                continue;
            }
            let reset_ms = bucket.reset_time.as_deref().and_then(parse_rfc3339_ms);
            let effective = if is_session_bucket(&bucket.window)
                && reset_ms.is_some_and(|ms| ms <= now_ms)
            {
                // Expired session window has effectively rolled over.
                1.0
            } else {
                raw_frac.clamp(0.0, 1.0)
            };

            if effective <= 0.0 && reset_ms.is_some_and(|ms| ms > now_ms) {
                bottleneck = None;
                break;
            }

            let replace = bottleneck.is_none_or(|(curr, curr_reset)| {
                effective < curr
                    || ((effective - curr).abs() < f64::EPSILON && reset_ms < curr_reset)
            });
            if replace {
                bottleneck = Some((effective, reset_ms));
            }
        }

        let Some((remaining, reset_ms)) = bottleneck else {
            continue;
        };

        // Tie-breaker bounded in [0.0, 0.05] so remaining fraction always dominates.
        let timing_bonus = match reset_ms {
            Some(ms) if ms > now_ms => {
                let hours = ((ms - now_ms) as f64 / 3_600_000.0).clamp(0.0, 168.0);
                let proximity = 1.0 - (hours / 168.0);
                if remaining >= 0.5 {
                    proximity * 0.05
                } else {
                    (1.0 - proximity) * 0.02
                }
            }
            _ => 0.025,
        };

        let score = remaining + timing_bonus;
        if best.is_none_or(|curr| score > curr) {
            best = Some(score);
        }
    }

    best
}

/// Selects the best Antigravity profile ID for launch or relay.
///
/// Prefers profiles matching `model_hint` with the highest quota score; falls
/// back to general group scoring across all `agy` profiles, and finally to the
/// active (or first) `agy` profile when no quota snapshots exist yet.
pub fn choose_profile(
    cfg: &Config,
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
    model_hint: Option<&str>,
    now_ms: u64,
) -> Option<String> {
    let agy_accounts: Vec<&crate::Connection> = cfg
        .connections
        .iter()
        .filter(|c| c.provider == "agy")
        .collect();
    if agy_accounts.is_empty() {
        return None;
    }

    let pick_with_hint = |hint: Option<&str>| -> Option<String> {
        agy_accounts
            .iter()
            .filter_map(|conn| {
                let groups = groups_by_id.get(&conn.id)?;
                let score = score_groups(groups, hint, now_ms)?;
                Some((conn, score))
            })
            .max_by(|(a, sa), (b, sb)| sa.total_cmp(sb).then(a.active.cmp(&b.active)))
            .map(|(conn, _)| conn.id.clone())
    };

    if model_hint.is_some_and(|h| !h.trim().is_empty()) {
        if let Some(id) = pick_with_hint(model_hint) {
            return Some(id);
        }
    }
    if let Some(id) = pick_with_hint(None) {
        return Some(id);
    }

    let has_any_groups = agy_accounts.iter().any(|c| {
        groups_by_id
            .get(&c.id)
            .is_some_and(|groups| !groups.is_empty())
    });
    if has_any_groups {
        return None;
    }

    agy_accounts
        .iter()
        .max_by_key(|c| c.active)
        .map(|c| c.id.clone())
}

pub fn profile_dir(id: &str) -> PathBuf {
    if id == "agy" {
        env::var_os("HOME")
            .or_else(|| env::var_os("USERPROFILE"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    } else {
        home().join("profiles").join(id)
    }
}

fn extract_email_from_dir(dir: &Path) -> Option<String> {
    const CANDIDATES: &[&str] = &[
        "account.json",
        "auth.json",
        ".config/antigravity/account.json",
        ".config/agy/account.json",
        ".local/share/agy/account.json",
    ];
    for rel in CANDIDATES {
        let Ok(bytes) = fs::read(dir.join(rel)) else {
            continue;
        };
        let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        for ptr in [
            "/email",
            "/emailAddress",
            "/user/email",
            "/account/email",
            "/account/emailAddress",
        ] {
            if let Some(s) = val.pointer(ptr).and_then(Value::as_str).map(str::trim) {
                if !s.is_empty() && s.contains('@') {
                    return Some(s.to_owned());
                }
            }
        }
    }
    None
}

/// Best-effort non-failing email lookup from an Antigravity profile directory.
pub fn extract_email(id: &str) -> Option<String> {
    extract_email_from_dir(&profile_dir(id))
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_owned()
    } else {
        s.chars().take(max).collect()
    }
}

/// Executes a prompt via the Antigravity CLI (`agy -p`) using isolated profile
/// storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`) and proxy sanitization
/// (stripping `AG_LS_PROXY`).
pub async fn execute_cli_prompt(
    cfg: &Config,
    account_id: &str,
    model: Option<&str>,
    prompt: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let clamped = timeout_secs.clamp(5, 300);
    let mut cmd = Command::new("agy");
    accounts::profile_env(cmd.as_std_mut(), "agy", account_id)
        .map_err(|e| format!("Failed to prepare Antigravity profile: {e}"))?;
    proxy::configure(cmd.as_std_mut(), cfg, account_id);
    // Ensure AG_LS_PROXY is stripped even when no explicit proxy is configured.
    cmd.env_remove("AG_LS_PROXY")
        .env_remove("ag_ls_proxy")
        .env_remove("VIBEROUTER_TOKEN")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args([
            "-p",
            "--disable-slash-commands",
            "--print-timeout",
            &format!("{clamped}s"),
        ]);
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        if !routing::valid_model(m) {
            return Err("Invalid Antigravity model name.".to_owned());
        }
        cmd.args(["--model", m]);
    }
    cmd.arg(prompt);

    let output = timeout(Duration::from_secs(clamped.saturating_add(5)), cmd.output())
        .await
        .map_err(|_| format!("Antigravity CLI timed out after {clamped}s."))?
        .map_err(|e| format!("Failed to launch Antigravity CLI: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(|line| truncate_chars(line, 240))
            .unwrap_or_else(|| match output.status.code() {
                Some(code) => format!("exit code {code}"),
                None => "process terminated".to_owned(),
            });
        return Err(format!("Antigravity CLI failed: {detail}"));
    }

    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Err("Antigravity CLI returned an empty response.".to_owned());
    }
    Ok(text)
}

fn looks_like_model_id(token: &str) -> bool {
    let t = token.trim();
    t.len() >= 3
        && t.len() <= 128
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/'))
        && t.bytes().any(|b| b.is_ascii_alphabetic())
        && (t.contains('-') || t.contains('/'))
}

/// Extracts unique, normalized model identifiers advertised by Antigravity quota groups.
pub fn catalog_models(groups_by_id: &HashMap<String, Vec<accounts::Group>>) -> Vec<String> {
    let mut models = BTreeSet::new();
    for groups in groups_by_id.values() {
        for group in groups {
            if group
                .buckets
                .iter()
                .all(|b| b.disabled)
                && !group.buckets.is_empty()
            {
                continue;
            }
            let name = group.name.trim();
            if !name.is_empty() {
                models.insert(routing::normalized(name).replace(' ', "-"));
            }
            if let Some(desc) = group.description.as_deref() {
                for token in desc.split(|c: char| matches!(c, ',' | ';' | '\n' | '|' | ' ')) {
                    let clean = token.trim_matches(|c: char| {
                        matches!(c, '(' | ')' | '[' | ']' | ':' | '"' | '\'' | '.')
                    });
                    if looks_like_model_id(clean) {
                        models.insert(routing::normalized(clean));
                    }
                }
            }
        }
    }
    models.into_iter().collect()
}

/// Returns `true` when `requested` matches any non-disabled Antigravity group or
/// catalog model across signed-in accounts.
pub fn matches_model(
    groups_by_id: &HashMap<String, Vec<accounts::Group>>,
    requested: &str,
) -> bool {
    let needle_full = routing::normalized(requested);
    let needle = strip_vendor_prefix(&needle_full);
    if needle.is_empty() {
        return false;
    }
    for groups in groups_by_id.values() {
        for group in groups {
            if group.buckets.iter().all(|b| b.disabled) && !group.buckets.is_empty() {
                continue;
            }
            if group_matches_hint(group, requested) {
                return true;
            }
        }
    }
    catalog_models(groups_by_id).iter().any(|m| {
        let stripped = strip_vendor_prefix(m);
        m == &needle_full || stripped == needle
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{accounts::Bucket, Connection};
    use std::collections::VecDeque;

    fn mk_conn(id: &str, provider: &str, active: bool) -> Connection {
        Connection {
            id: id.into(),
            provider: provider.into(),
            label: id.into(),
            url: String::new(),
            favicon: String::new(),
            active,
            favorite: false,
            billing: Default::default(),
            keys: vec![],
            acp_args: vec![],
            acp_env: Default::default(),
            readings: vec![],
        }
    }

    fn mk_config(connections: Vec<Connection>) -> Config {
        Config {
            login: Default::default(),
            proxies: Default::default(),
            saved_proxies: vec![],
            priorities: Default::default(),
            auto_start_limits: Default::default(),
            auto_rank: true,
            scheduler: Default::default(),
            rules: vec![],
            log_settings: Default::default(),
            model_test_settings: Default::default(),
            stream_footer: Default::default(),
            disabled_models: Default::default(),
            connections,
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    fn iso(ms: u64) -> String {
        chrono::DateTime::from_timestamp_millis(ms as i64)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
    }

    fn bucket(window: &str, frac: f64, reset_ms: u64) -> Bucket {
        Bucket {
            id: None,
            kind: None,
            window: window.into(),
            remaining_fraction: Some(frac),
            reset_time: Some(iso(reset_ms)),
            disabled: false,
            history: VecDeque::new(),
        }
    }

    #[test]
    fn score_groups_matches_hint_and_skips_weekly_exhausted() {
        let now_ms = 1_700_000_000_000;
        let groups = vec![
            accounts::Group {
                name: "Gemini Pro".into(),
                description: Some("gemini-2.5-pro, gemini-2.5-flash".into()),
                buckets: vec![
                    bucket("5h", 0.9, now_ms + 3_600_000),
                    bucket("weekly", 0.0, now_ms + 86_400_000),
                ],
            },
            accounts::Group {
                name: "Claude".into(),
                description: Some("claude-sonnet-4-6".into()),
                buckets: vec![
                    bucket("5h", 0.7, now_ms + 3_600_000),
                    bucket("weekly", 0.8, now_ms + 86_400_000),
                ],
            },
        ];

        assert_eq!(score_groups(&groups, Some("gemini-2.5-pro"), now_ms), None);
        let claude_score = score_groups(&groups, Some("anthropic/claude-sonnet-4-6"), now_ms);
        assert!(claude_score.is_some());
        assert!(claude_score.unwrap() > 0.7 && claude_score.unwrap() < 0.8);
    }

    #[test]
    fn score_groups_prefers_higher_remaining_and_sooner_reset_tiebreak() {
        let now_ms = 1_700_000_000_000;
        let higher = vec![accounts::Group {
            name: "Gemini".into(),
            description: None,
            buckets: vec![bucket("5h", 0.85, now_ms + 7_200_000)],
        }];
        let lower_sooner = vec![accounts::Group {
            name: "Gemini".into(),
            description: None,
            buckets: vec![bucket("5h", 0.65, now_ms + 1_800_000)],
        }];
        let same_later = vec![accounts::Group {
            name: "Gemini".into(),
            description: None,
            buckets: vec![bucket("5h", 0.85, now_ms + 48 * 3_600_000)],
        }];

        let s_high = score_groups(&higher, None, now_ms).unwrap();
        let s_low = score_groups(&lower_sooner, None, now_ms).unwrap();
        let s_later = score_groups(&same_later, None, now_ms).unwrap();
        assert!(s_high > s_low);
        assert!(s_high > s_later);
    }

    #[test]
    fn choose_profile_selects_best_account_and_respects_exhaustion() {
        let now_ms = 1_700_000_000_000;
        let cfg = mk_config(vec![
            mk_conn("agy-1", "agy", true),
            mk_conn("agy-2", "agy", false),
            mk_conn("codex-1", "codex", true),
        ]);
        let mut groups = HashMap::new();
        groups.insert(
            "agy-1".to_owned(),
            vec![accounts::Group {
                name: "Gemini".into(),
                description: Some("gemini-2.5-pro".into()),
                buckets: vec![
                    bucket("5h", 0.2, now_ms + 3_600_000),
                    bucket("weekly", 0.0, now_ms + 86_400_000),
                ],
            }],
        );
        groups.insert(
            "agy-2".to_owned(),
            vec![accounts::Group {
                name: "Gemini".into(),
                description: Some("gemini-2.5-pro".into()),
                buckets: vec![
                    bucket("5h", 0.75, now_ms + 3_600_000),
                    bucket("weekly", 0.9, now_ms + 86_400_000),
                ],
            }],
        );

        assert_eq!(
            choose_profile(&cfg, &groups, Some("gemini-2.5-pro"), now_ms).as_deref(),
            Some("agy-2")
        );

        // With no group data at all, falls back to the active agy profile.
        assert_eq!(
            choose_profile(&cfg, &HashMap::new(), None, now_ms).as_deref(),
            Some("agy-1")
        );
    }

    #[test]
    fn catalog_models_and_matches_model_extract_and_dedup() {
        let now_ms = 1_700_000_000_000;
        let mut groups = HashMap::new();
        groups.insert(
            "agy-1".to_owned(),
            vec![accounts::Group {
                name: "Gemini Pro".into(),
                description: Some("Includes gemini-2.5-pro, gemini-2.5-flash.".into()),
                buckets: vec![bucket("5h", 0.5, now_ms + 3_600_000)],
            }],
        );

        let models = catalog_models(&groups);
        assert!(models.iter().any(|m| m == "gemini-2-5-pro"));
        assert!(models.iter().any(|m| m == "gemini-2-5-flash"));
        assert!(matches_model(&groups, "google/gemini-2.5-pro"));
        assert!(matches_model(&groups, "gemini-2.5-flash"));
        assert!(!matches_model(&groups, "gpt-5-codex"));
    }

    #[test]
    fn extract_email_from_dir_handles_missing_and_present_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(extract_email_from_dir(tmp.path()), None);
        fs::write(
            tmp.path().join("account.json"),
            br#"{"email":"agy-user@example.com"}"#,
        )
        .unwrap();
        assert_eq!(
            extract_email_from_dir(tmp.path()).as_deref(),
            Some("agy-user@example.com")
        );
    }
}
