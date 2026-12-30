//! Append-only journal for Codex readings. Rewriting config.json for each
//! reading costs megabytes per minute once a week of history has built up.
//! Every full save folds the journal into config.json and removes it.
use super::*;
use std::io::{self, ErrorKind, Write};

const FOLD_AT: u64 = 1024 * 1024;
pub const LIMIT: usize = 10080;

#[derive(Serialize, Deserialize)]
struct Entry {
    id: String,
    reading: Reading,
}

fn path() -> PathBuf {
    home().join("readings.jsonl")
}

fn push(readings: &mut Vec<Reading>, reading: Reading) {
    readings.push(reading);
    if readings.len() > LIMIT {
        readings.remove(0);
    }
}

pub fn clear() -> io::Result<()> {
    match fs::remove_file(path()) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

pub fn replay_bytes(cfg: &mut Config, bytes: &[u8]) {
    // An interrupted write can leave a partial line, which fails to parse.
    for entry in bytes
        .split(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice::<Entry>(line).ok())
    {
        let Some(c) = cfg.connections.iter_mut().find(|c| c.id == entry.id) else {
            continue;
        };
        // A crash between saving config.json and clearing the journal leaves duplicates.
        let time = entry.reading.time;
        if c.readings.last().is_some_and(|r| r.time >= time)
            && c.readings.iter().any(|r| r.time == time)
        {
            continue;
        }
        push(&mut c.readings, entry.reading);
    }
}

/// Adds journaled readings to `cfg`. Returns whether a journal existed.
pub fn replay(cfg: &mut Config) -> bool {
    let bytes = match fs::read(path()) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return false,
        Err(e) => panic!("Read quota journal: {e}"),
    };
    replay_bytes(cfg, &bytes);
    true
}

fn append(entry: &Entry) -> io::Result<u64> {
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path())?;
    // The leading newline separates this entry from any partial line before it.
    file.write_all(format!("\n{}", serde_json::to_string(entry)?).as_bytes())?;
    Ok(file.metadata()?.len())
}

/// Stores one reading. The caller holds the edit lock.
pub async fn record(s: &App, id: &str, reading: Reading) -> Result<(), Failure> {
    let entry = Entry {
        id: id.into(),
        reading: reading.clone(),
    };
    let size = tokio::task::spawn_blocking(move || append(&entry))
        .await
        .map_err(|_| fail(Code::INTERNAL_SERVER_ERROR, "Could not save limits"))?
        .map_err(|_| fail(Code::INTERNAL_SERVER_ERROR, "Could not save limits"))?;
    {
        let mut cfg = s.config.lock().unwrap();
        // Updates in place unless a dashboard response still holds the old snapshot.
        if let Some(c) = Arc::make_mut(&mut cfg)
            .connections
            .iter_mut()
            .find(|c| c.id == id)
        {
            push(&mut c.readings, reading);
        }
    }
    s.touch();
    if size > FOLD_AT {
        let cfg = s.config.lock().unwrap().clone();
        save(s, cfg).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_reading(time: u64, short: f64) -> Reading {
        Reading {
            tokens: None,
            time,
            short,
            week: 80.0,
            short_reset: time + 3_600_000,
            week_reset: time + 86_400_000,
        }
    }

    fn mk_cfg(readings: Vec<Reading>) -> Config {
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
            connections: vec![Connection {
                id: "codex".into(),
                provider: "codex".into(),
                label: "Default".into(),
                url: String::new(),
                favicon: String::new(),
                active: true,
                favorite: false,
                billing: Default::default(),
                keys: vec![],
                acp_args: vec![],
                acp_env: Default::default(),
                readings,
            }],
            disabled_models: Default::default(),
            encrypted_keys: String::new(),
            api_keys: Default::default(),
            client_keys: vec![],
            api_key_settings: Default::default(),
        }
    }

    #[test]
    fn push_enforces_limit_of_10080() {
        assert_eq!(LIMIT, 10080);
        let mut readings = Vec::new();
        for t in 0..(LIMIT as u64 + 5) {
            push(&mut readings, mk_reading(t, 90.0));
        }
        assert_eq!(readings.len(), LIMIT);
        assert_eq!(readings.first().unwrap().time, 5);
        assert_eq!(readings.last().unwrap().time, LIMIT as u64 + 4);
    }

    #[test]
    fn replay_deduplicates_timestamps_and_skips_torn_lines() {
        let mut cfg = mk_cfg(vec![mk_reading(1_000, 90.0), mk_reading(2_000, 80.0)]);
        let dup = serde_json::to_string(&Entry {
            id: "codex".into(),
            reading: mk_reading(2_000, 50.0),
        })
        .unwrap();
        let older_dup = serde_json::to_string(&Entry {
            id: "codex".into(),
            reading: mk_reading(1_000, 10.0),
        })
        .unwrap();
        let fresh = serde_json::to_string(&Entry {
            id: "codex".into(),
            reading: mk_reading(3_000, 70.0),
        })
        .unwrap();
        let unknown = serde_json::to_string(&Entry {
            id: "removed-account".into(),
            reading: mk_reading(4_000, 60.0),
        })
        .unwrap();
        let journal = format!(
            "\n{{\"id\":\"codex\",\"reading\":{{\"time\":1\n{dup}\n{older_dup}\nnot-json\n{fresh}\n{unknown}\n"
        );
        replay_bytes(&mut cfg, journal.as_bytes());
        let times: Vec<u64> = cfg.connections[0].readings.iter().map(|r| r.time).collect();
        assert_eq!(times, vec![1_000, 2_000, 3_000]);
        assert_eq!(cfg.connections[0].readings[0].short, 90.0);
        assert_eq!(cfg.connections[0].readings[1].short, 80.0);
        assert_eq!(cfg.connections[0].readings[2].short, 70.0);
    }
}
