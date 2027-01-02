use super::{Failure, Result, Upload};
use bytes::Bytes;
use std::{collections::HashSet, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{ChildStdin, ChildStdout, Command},
    sync::{Semaphore, oneshot},
};

pub(super) static SLOTS: Semaphore = Semaphore::const_new(2);
static FFMPEG_SLOTS: Semaphore = Semaphore::const_new(2);

pub(in super::super) struct Conversion {
    pub(in super::super) stdin: Option<ChildStdin>,
    pub(in super::super) stdout: Option<ChildStdout>,
    pub(in super::super) success: oneshot::Receiver<bool>,
}

pub(in super::super) fn convert(
    command: &mut Command,
    busy: &str,
    missing: &str,
) -> Result<Conversion> {
    let slot = FFMPEG_SLOTS
        .try_acquire()
        .map_err(|_| Failure(503, busy.into()))?;
    let mut child = command
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| Failure(503, missing.into()))?;
    let (mut done, success) = oneshot::channel();
    let conversion = Conversion {
        stdin: child.stdin.take(),
        stdout: child.stdout.take(),
        success,
    };
    // Dropping the receiver cancels conversion without cancelling the reaper.
    tokio::spawn(async move {
        let status = tokio::select! {
            status = child.wait() => status,
            _ = done.closed() => {
                if child.start_kill().is_err() {
                    tracing::warn!("Audio conversion termination failed");
                }
                child.wait().await
            }
        };
        match status {
            Ok(status) => {
                drop(slot);
                let _ = done.send(status.success());
            }
            Err(_) => {
                const MAX_RECHECK: Duration = Duration::from_secs(5);
                let mut delay = Duration::from_millis(100);
                tracing::warn!("Audio conversion wait failed");
                let _ = done.send(false);
                // Only signal a confirmed running child; keep its permit until reaped.
                let mut kill_sent = false;
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) => break,
                        Ok(None) if !kill_sent => {
                            kill_sent = child.start_kill().is_ok();
                            if !kill_sent && delay < MAX_RECHECK {
                                tracing::warn!("Audio conversion termination failed");
                            }
                        }
                        Ok(None) | Err(_) => {}
                    }
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(MAX_RECHECK);
                }
            }
        }
    });
    Ok(conversion)
}

const MAX_INPUT: usize = 25 * 1024 * 1024;
const RATE: u32 = 24000;
pub(super) const MAX_SECONDS: u64 = 120;

pub(super) fn validate(form: &Upload) -> Result<()> {
    let mut seen = HashSet::new();
    for (key, value) in &form.fields {
        if !seen.insert(key)
            || !matches!(
                key.as_str(),
                "model" | "response_format" | "language" | "prompt" | "temperature"
            )
        {
            return Err(Failure(400, "Unsupported or duplicate form field".into()));
        }
        if matches!(key.as_str(), "language" | "prompt" | "temperature") && !value.is_empty() {
            return Err(Failure(
                400,
                format!("{key} is not supported by Codex transcription"),
            ));
        }
    }
    if !matches!(form.get("response_format"), "" | "json" | "text") {
        return Err(Failure(
            400,
            "Only json and text response formats are supported".into(),
        ));
    }
    if form.file.len() > MAX_INPUT {
        return Err(Failure(413, "Audio exceeds 25 MiB".into()));
    }
    Ok(())
}

fn invalid() -> Failure {
    Failure(400, "Invalid or unsupported audio".into())
}

pub(super) async fn pcm(input: &[u8], rate: u32) -> Result<Vec<u8>> {
    if input.len() > MAX_INPUT {
        return Err(Failure(413, "Audio exceeds 25 MiB".into()));
    }
    let max_pcm = MAX_SECONDS * rate as u64 * 2;
    let mut ff = convert(
        Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-max_alloc",
                "67108864",
                "-filter_threads",
                "1",
                "-threads",
                "1",
                "-protocol_whitelist",
                "pipe",
                "-format_whitelist",
                "wav,mp3,mov,matroska,webm,ogg,flac,aac",
                "-i",
                "pipe:0",
                "-map",
                "0:a:0",
                "-vn",
                "-t",
                "120.01",
                "-threads",
                "1",
                "-ac",
                "1",
                "-ar",
                &rate.to_string(),
                "-c:a",
                "pcm_s16le",
                "-f",
                "s16le",
                "pipe:1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
        "Transcription capacity reached",
        "ffmpeg is required for transcription",
    )?;
    let mut stdin = ff.stdin.take().ok_or_else(invalid)?;
    let mut stdout = ff.stdout.take().ok_or_else(invalid)?.take(max_pcm + 1);
    let mut out = Vec::new();
    tokio::time::timeout(Duration::from_secs(15), async {
        let write = async move {
            let result = stdin.write_all(input).await;
            drop(stdin);
            result
        };
        let read = async {
            let size = stdout.read_to_end(&mut out).await.map_err(|_| invalid())?;
            if size as u64 > max_pcm {
                return Err(Failure(400, "Audio duration exceeds 120 seconds".into()));
            }
            if size == 0 || !ff.success.await.map_err(|_| invalid())? {
                return Err(invalid());
            }
            Ok(())
        };
        tokio::try_join!(async { write.await.map_err(|_| invalid()) }, read)?;
        Ok::<(), Failure>(())
    })
    .await
    .map_err(|_| Failure(504, "Audio conversion timed out".into()))??;
    Ok(out)
}

pub(super) async fn wav(input: &[u8]) -> Result<Bytes> {
    let pcm = pcm(input, RATE).await?;
    let length = pcm.len() as u32;
    let mut out = vec![0u8; 44];
    out.extend_from_slice(&pcm);
    out[..44].copy_from_slice(
        b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\0\0\0\0\0\0\0\0\x02\0\x10\0data\0\0\0\0",
    );
    out[4..8].copy_from_slice(&(length + 36).to_le_bytes());
    out[24..28].copy_from_slice(&RATE.to_le_bytes());
    out[28..32].copy_from_slice(&(RATE * 2).to_le_bytes());
    out[40..44].copy_from_slice(&length.to_le_bytes());
    Ok(out.into())
}
