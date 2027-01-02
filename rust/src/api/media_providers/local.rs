use super::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, sync::OnceCell};

static INSTALLED: OnceCell<Vec<Value>> = OnceCell::const_new();
const LIMIT: u64 = 1024 * 1024;

pub(super) async fn voices() -> Vec<Value> {
    match INSTALLED.get_or_try_init(discover).await {
        Ok(list) => list.clone(),
        Err(()) => Vec::new(),
    }
}

async fn discover() -> Result<Vec<Value>, ()> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut child = command()
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| ())?;
        let mut bytes = Vec::new();
        child
            .stdout
            .take()
            .ok_or(())?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| ())?;
        if bytes.len() as u64 > LIMIT || !child.wait().await.map_err(|_| ())?.success() {
            return Err(());
        }
        parse(std::str::from_utf8(&bytes).map_err(|_| ())?)
    })
    .await
    .map_err(|_| ())?
}

#[cfg(not(windows))]
fn command() -> Command {
    let mut cmd = Command::new("/usr/bin/say");
    cmd.args(["-v", "?"]);
    cmd
}

#[cfg(not(windows))]
fn parse(text: &str) -> Result<Vec<Value>, ()> {
    let mut voices = Vec::new();
    for line in text
        .lines()
        .filter(|line| !line.starts_with(char::is_whitespace))
    {
        for (i, _) in line.match_indices("  ") {
            let Some(locale) = line[i..].trim_start().get(..5) else {
                continue;
            };
            let b = locale.as_bytes();
            if b[2] != b'_'
                || !b[..2].iter().all(u8::is_ascii_lowercase)
                || !b[3..].iter().all(u8::is_ascii_uppercase)
            {
                continue;
            }
            let name = line[..i].trim();
            voices.push(json!({"id":name,"name":name,"locale":locale.replace("_", "-"),"lang":&locale[..2],"gender":""}));
            break;
        }
    }
    Ok(voices)
}

#[cfg(windows)]
fn command() -> Command {
    let mut cmd = Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", concat!(
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);",
        "Add-Type -AssemblyName System.Speech;",
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;",
        "$s.GetInstalledVoices() | ForEach-Object { $v=$_.VoiceInfo;",
        "[PSCustomObject]@{Name=$v.Name;Culture=$v.Culture.Name;Gender=$v.Gender} } | ConvertTo-Json -Compress"
    )]);
    cmd
}

#[cfg(windows)]
fn parse(text: &str) -> Result<Vec<Value>, ()> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let raw: Value = serde_json::from_str(text).map_err(|_| ())?;
    let mut voices = Vec::new();
    for v in raw
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(&raw))
    {
        let name = v["Name"].as_str().ok_or(())?;
        let lang = v["Culture"]
            .as_str()
            .unwrap_or("en-US")
            .split('-')
            .next()
            .unwrap_or("en");
        let gender = match &v["Gender"] {
            g if g == 1 || g == "Male" => "Male",
            g if g == 2 || g == "Female" => "Female",
            _ => "",
        };
        voices.push(json!({"id":name,"name":name,"locale":v["Culture"].as_str().unwrap_or("en-US"),"lang":lang,"gender":gender}));
    }
    Ok(voices)
}
