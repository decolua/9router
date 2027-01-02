use super::Failure;
#[cfg(target_os = "macos")]
use super::{MAX_AUDIO, invalid, unavailable};
#[cfg(not(target_os = "macos"))]
pub(super) async fn speak(_: &str, _: &str) -> Result<Vec<u8>, Failure> {
    Err(Failure(503, "Local speech requires say and ffmpeg".into()))
}
#[cfg(target_os = "macos")]
pub(super) async fn speak(text: &str, voice: &str) -> Result<Vec<u8>, Failure> {
    use std::time::Duration;
    use std::{os::unix::fs::DirBuilderExt, path::PathBuf, process::Stdio};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        process::Command,
        sync::Semaphore,
    };
    const MAX_TEXT: usize = 16 * 1024;
    const CHECK_INTERVAL: Duration = Duration::from_millis(50);
    static LIMIT: Semaphore = Semaphore::const_new(2);
    let _slot = LIMIT
        .try_acquire()
        .map_err(|_| Failure(503, "Local speech busy".into()))?;
    if text.len() > MAX_TEXT {
        return Err(Failure(413, "Local speech input too large".into()));
    }
    if text.is_empty() || text.contains("[[") || text.contains('\0') {
        return Err(Failure(400, "Invalid local speech input".into()));
    }
    if voice.len() > 256
        || voice.starts_with('-')
        || voice.trim() != voice
        || !voice
            .chars()
            .all(|c| c.is_alphanumeric() || " ._()-'".contains(c))
    {
        return Err(Failure(400, "Invalid voice".into()));
    }
    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            if std::fs::remove_dir_all(&self.0).is_err() {
                tracing::warn!("Local speech cleanup failed")
            }
        }
    }
    let dir = std::env::temp_dir().join(format!("tts-{}", uuid::Uuid::new_v4()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|_| unavailable())?;
    let dir = Temp(dir);
    let file = dir.0.join("out.aiff");
    let mut say = Command::new("/usr/bin/say");
    if !voice.is_empty() {
        say.arg("-v").arg(voice);
    }
    let mut child = say
        .arg("-o")
        .arg(&file)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| Failure(503, "Local speech requires say".into()))?;
    let mut stdin = child.stdin.take().ok_or_else(unavailable)?;
    let write = async move {
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|_| unavailable())?;
        drop(stdin);
        Ok::<(), Failure>(())
    };
    let wait = async {
        loop {
            tokio::select! {
                status = child.wait() => {
                    if !status.map_err(|_| unavailable())?.success() {
                        return Err(unavailable());
                    }
                    return Ok(());
                }
                _ = tokio::time::sleep(CHECK_INTERVAL) => {
                    match tokio::fs::metadata(&file).await {
                        Ok(meta) if meta.len() > MAX_AUDIO as u64 => return Err(invalid()),
                        Ok(_) => (),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                        Err(_) => return Err(unavailable()),
                    }
                }
            }
        }
    };
    tokio::try_join!(write, wait)?;
    let input = std::fs::File::open(&file).map_err(|_| unavailable())?;
    let meta = input.metadata().map_err(|_| unavailable())?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_AUDIO as u64 {
        return Err(invalid());
    }
    let mut ff = super::super::stt::convert(
        Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-protocol_whitelist",
                "pipe",
                "-f",
                "aiff",
                "-i",
                "pipe:0",
                "-codec:a",
                "libmp3lame",
                "-qscale:a",
                "4",
                "-f",
                "mp3",
                "pipe:1",
            ])
            .stdin(Stdio::from(input))
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
        "Local speech busy",
        "Local speech requires ffmpeg",
    )?;
    let mut out = vec![];
    ff.stdout
        .take()
        .ok_or_else(unavailable)?
        .take(MAX_AUDIO as u64 + 1)
        .read_to_end(&mut out)
        .await
        .map_err(|_| unavailable())?;
    if out.is_empty() || out.len() > MAX_AUDIO || !ff.success.await.map_err(|_| unavailable())? {
        return Err(invalid());
    }
    Ok(out)
}
