//! Append-only journal for Codex readings. Rewriting config.json for each
//! reading costs megabytes per minute once a week of history has built up.
//! Every full save folds the journal into config.json and removes it.
use super::*;
use std::io::{self, ErrorKind, Write};

const FOLD_AT: u64 = 1024 * 1024;
const LIMIT: usize = 10080;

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

/// Adds journaled readings to `cfg`. Returns whether a journal existed.
pub fn replay(cfg: &mut Config) -> bool {
    let bytes = match fs::read(path()) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return false,
        Err(e) => panic!("Read quota journal: {e}"),
    };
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
