use super::*;
use std::io::{BufRead, BufReader, Seek, SeekFrom};

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Tokens {
    pub input: u64,
    pub cached: u64,
}
impl Tokens {
    pub fn from_claude(value: &Value) -> Option<Self> {
        let counters = &value["context_window"]["current_usage"];
        let cached = counters["cache_read_input_tokens"].as_u64()?;
        let input = cached
            .saturating_add(counters["input_tokens"].as_u64()?)
            .saturating_add(
                counters["cache_creation_input_tokens"]
                    .as_u64()
                    .unwrap_or(0),
            );
        (input > 0).then_some(Self { input, cached })
    }
}

// Read only recent usage counters. Avoid deserializing prompts and tool responses.
pub fn recent(id: &str, since: u64) -> Option<Tokens> {
    let root = if id == "codex" {
        env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".codex")))?
    } else {
        home().join("profiles").join(id)
    };
    let current = now();
    let mut total = Tokens::default();
    let mut files = Vec::new();
    for stamp in [current, current.saturating_sub(86400000)] {
        let date = chrono::DateTime::from_timestamp_millis(stamp as i64)?;
        let dir = root
            .join("sessions")
            .join(date.format("%Y/%m/%d").to_string());
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_name().to_string_lossy().ends_with(".jsonl") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if let Ok(when) = meta.modified() {
                if when
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
                    > since as u128
                {
                    files.push((when, entry.path()))
                }
            }
        }
    }
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().take(8) {
        let Ok(mut file) = fs::File::open(path) else {
            continue;
        };
        let size = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(512 * 1024)))
            .ok()?;
        let mut previous = None;
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if !line.contains("\"token_count\"") {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if event["payload"]["type"] != "token_count" {
                continue;
            }
            let info = &event["payload"]["info"];
            let Some(sequence) = info["total_token_usage"]["total_tokens"].as_u64() else {
                continue;
            };
            if previous.replace(sequence) == Some(sequence) {
                continue;
            }
            let Some(time) = event["timestamp"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            else {
                continue;
            };
            if time.timestamp_millis() <= since as i64 || time.timestamp_millis() > current as i64 {
                continue;
            }
            let usage = &info["last_token_usage"];
            if let (Some(input), Some(cached)) = (
                usage["input_tokens"].as_u64(),
                usage["cached_input_tokens"].as_u64(),
            ) {
                total.input = total.input.saturating_add(input);
                total.cached = total.cached.saturating_add(cached.min(input));
            }
        }
    }
    (total.input > 0).then_some(total)
}
