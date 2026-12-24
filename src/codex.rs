use super::*;
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

fn command(id: &str) -> std::io::Result<Command> {
    let mut cmd = Command::new("codex");
    cmd.kill_on_drop(true)
        .env_remove("VIBEROUTER_TOKEN")
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    if id != "codex" {
        let dir = home().join("profiles").join(id);
        fs::create_dir_all(&dir)?;
        cmd.env("CODEX_HOME", dir);
    }
    Ok(cmd)
}
pub async fn login(s: App, id: String) {
    let result = timeout(Duration::from_secs(300), async {
        command(&id)?.arg("login").status().await
    })
    .await;
    let message = if matches!(result,Ok(Ok(code)) if code.success()) {
        "Checking limits"
    } else {
        "Sign-in failed"
    };
    s.codex.lock().unwrap().insert(id, message);
    s.wake.notify_one();
}
fn reading(v: &Value) -> Option<Reading> {
    let limits = v
        .pointer("/rateLimitsByLimitId/codex")
        .filter(|x| x.is_object())
        .or_else(|| v.get("rateLimits"))?;
    if limits["limitId"].as_str().is_some_and(|id| id != "codex") {
        return None;
    }
    let window = |minutes: u64| {
        let w = [&limits["primary"], &limits["secondary"]]
            .into_iter()
            .find(|x| x["windowDurationMins"].as_u64() == Some(minutes))?;
        let used = w["usedPercent"].as_f64()?;
        let reset = w["resetsAt"].as_u64()?;
        let reset = if reset < 100_000_000_000 {
            reset * 1000
        } else {
            reset
        };
        if reset <= now() || used < 0. {
            return None;
        }
        Some(((100. - used).max(0.), reset))
    };
    let (short, short_reset) = window(300)?;
    let (week, week_reset) = window(10080)?;
    Some(Reading {
        time: now(),
        short,
        week,
        short_reset,
        week_reset,
    })
}
async fn probe(id: &str) -> std::io::Result<(&'static str, Option<Reading>)> {
    let mut child = command(id)?
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    for (i,msg) in [
 json!({"method":"initialize","params":{"clientInfo":{"name":"viberouter","version":"0.1.0"}},"id":1}),
 json!({"method":"account/read","params":{"refreshToken":false},"id":2}),
 json!({"method":"account/rateLimits/read","id":3})
 ].iter().enumerate(){
 input.write_all(format!("{msg}\n").as_bytes()).await?;
 while let Some(line)=lines.next_line().await?{
 let Ok(v)=serde_json::from_str::<Value>(&line) else{continue};
 if v["id"]!=i+1 || v.get("method").is_some(){continue}
 if v.get("error").is_some(){return Ok(("Limits unavailable",None))}
 let result=&v["result"];
 match i{
 0=>input.write_all(b"{\"method\":\"initialized\"}\n").await?,
 1=>match result["account"]["type"].as_str(){
 None=>return Ok(("Signed out",None)),
 Some("apiKey")=>return Ok(("API key · no plan limits",None)),
 _=>{}
 },
 _=>return Ok(match reading(result){Some(r)=>("Monitoring",Some(r)),None=>("5h and weekly limits unavailable",None)})
 }
 break
 }
 }
    Ok(("Codex unavailable", None))
}
pub async fn monitor(s: App) {
    loop {
        let accounts = s.config.lock().unwrap().connections.clone();
        for c in accounts.into_iter().filter(|c| c.provider == "codex") {
            if s.codex.lock().unwrap().get(&c.id) == Some(&"Signing in") {
                continue;
            }
            let (mut status, r) = timeout(Duration::from_secs(15), probe(&c.id))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or(("Codex unavailable", None));
            let _guard = s.edit.lock().await;
            if s.codex.lock().unwrap().get(&c.id) == Some(&"Signing in") {
                continue;
            }
            let mut cfg = s.config.lock().unwrap().clone();
            let Some(account) = cfg.connections.iter_mut().find(|a| a.id == c.id) else {
                continue;
            };
            if let Some(r) = r {
                account.readings.push(r);
                if account.readings.len() > 10080 {
                    account.readings.remove(0);
                }
                if save(&s, cfg).await.is_err() {
                    status = "Could not save limits"
                }
            }
            s.codex.lock().unwrap().insert(c.id, status);
        }
        tokio::select! {_=tokio::time::sleep(Duration::from_secs(60))=>{},_=s.wake.notified()=>{}}
    }
}
