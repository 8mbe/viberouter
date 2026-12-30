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
fn environments(
    config: &Config,
) -> impl Iterator<Item = (&str, &std::collections::BTreeMap<String, String>)> {
    config
        .connections
        .iter()
        .filter(|c| !c.acp_env.is_empty())
        .map(|c| (c.id.as_str(), &c.acp_env))
}

fn client_key_secrets(config: &Config) -> impl Iterator<Item = (&str, &str)> {
    config
        .client_keys
        .iter()
        .filter(|k| !k.secret.is_empty())
        .map(|k| (k.id.as_str(), k.secret.as_str()))
}

pub fn changed(current: &Config, next: &Config) -> bool {
    current.api_keys != next.api_keys
        || environments(current).ne(environments(next))
        || client_key_secrets(current).ne(client_key_secrets(next))
}

pub fn unlock(config: &mut Config) -> io::Result<()> {
    if !config.encrypted_keys.is_empty() {
        config.api_keys =
            serde_json::from_slice(&transform("decrypt", config.encrypted_keys.as_bytes())?)?;
        for connection in &mut config.connections {
            if let Some(encoded) = config
                .api_keys
                .remove(&format!("acp-env:{}", connection.id))
            {
                connection.acp_env = serde_json::from_str(&encoded)?;
            }
        }
        for key in &mut config.client_keys {
            if let Some(secret) = config.api_keys.remove(&format!("client-key:{}", key.id)) {
                key.secret = secret;
            }
        }
    }
    Ok(())
}
pub fn protect(config: &mut Config) -> io::Result<()> {
    // Keep the existing credential format so API keys and proxies still load.
    let mut keys = config.api_keys.clone();
    for (id, env) in environments(config) {
        keys.insert(format!("acp-env:{id}"), serde_json::to_string(env)?);
    }
    for (id, secret) in client_key_secrets(config) {
        keys.insert(format!("client-key:{id}"), secret.to_owned());
    }
    if keys.is_empty() {
        config.encrypted_keys.clear();
        return Ok(());
    }
    let bytes = serde_json::to_vec(&keys)?;
    let encrypted = transform("encrypt", &bytes)?;
    if transform("decrypt", &encrypted)? != bytes {
        return Err(io::Error::other("Credential verification failed"));
    }
    config.encrypted_keys = String::from_utf8(encrypted).map_err(io::Error::other)?;
    Ok(())
}
