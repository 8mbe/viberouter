use super::*;
use std::io::{self, Write};
use std::process::{Command, Stdio};

fn transform(action: &str, input: &[u8]) -> io::Result<Vec<u8>> {
    let mut child = Command::new("/usr/bin/systemd-creds")
        .args(["--user", action, "--name=viberouter", "-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let bytes = input.to_vec();
    let writer = std::thread::spawn(move || stdin.write_all(&bytes));
    let output = child.wait_with_output()?;
    writer
        .join()
        .map_err(|_| io::Error::other("Credential input failed"))??;
    if !output.status.success() {
        return Err(io::Error::other("Credential operation failed"));
    }
    Ok(output.stdout)
}
pub fn unlock(config: &mut Config) -> io::Result<()> {
    if !config.encrypted_keys.is_empty() {
        config.api_keys =
            serde_json::from_slice(&transform("decrypt", config.encrypted_keys.as_bytes())?)?;
    }
    Ok(())
}
pub fn protect(config: &mut Config) -> io::Result<()> {
    if config.api_keys.is_empty() {
        config.encrypted_keys.clear();
        return Ok(());
    }
    let bytes = serde_json::to_vec(&config.api_keys)?;
    let encrypted = transform("encrypt", &bytes)?;
    if transform("decrypt", &encrypted)? != bytes {
        return Err(io::Error::other("Credential verification failed"));
    }
    config.encrypted_keys = String::from_utf8(encrypted).map_err(io::Error::other)?;
    Ok(())
}
