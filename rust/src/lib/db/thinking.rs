use super::{Result, check, invalid, required};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::Value;
use sqlx::{SqliteConnection, SqlitePool};
use std::{fs, io::Read, path::Path, time::Duration};

const TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const CLEANUP: Duration = Duration::from_secs(60 * 60);
const MAX_ROWS: i64 = 30_000;
const MAX_BYTES: i64 = 128 * 1024 * 1024;
const ENTRY_BYTES: usize = 3 * 1024 * 1024;
const KEY_BYTES: usize = 32;
const IV_BYTES: usize = 12;

fn unavailable() -> sqlx::Error {
    invalid("Thinking cache unavailable")
}

fn initialize_key(root: &Path, auth: &Path, path: &Path) -> Result<()> {
    use std::io::Write;
    super::mkdir(auth)?;
    if !check(auth, true)? { return Err(unavailable()); }
    for dir in [root, auth] {
        let meta = fs::symlink_metadata(dir)?;
        if !meta.is_dir() { return Err(unavailable()); }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.mode() & 0o022 != 0 { return Err(unavailable()); }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 { return Err(unavailable()); }
        }
    }
    let mut pending = tempfile::NamedTempFile::new_in(auth)?;
    let mut bytes = [0; KEY_BYTES];
    SystemRandom::new().fill(&mut bytes).map_err(|_| unavailable())?;
    let written = pending.write_all(&bytes);
    bytes.fill(0);
    written?;
    pending.as_file().sync_all()?;
    match pending.persist_noclobber(path) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.error.into()),
    }
}

fn load_key(root: &Path, create: bool) -> Result<LessSafeKey> {
    let auth = root.join("auth");
    let path = auth.join("thinking-cache.key");
    if !check(root, true)? { return Err(unavailable()); }
    if create && (!check(&auth, true)? || !check(&path, false)?) {
        initialize_key(root, &auth, &path)?;
    }
    if !check(&auth, true)? || !check(&path, false)? {
        return Err(unavailable());
    }
    let mut file = fs::File::open(&path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() != KEY_BYTES as u64 {
        return Err(unavailable());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let dir = fs::symlink_metadata(&auth)?;
        let entry = fs::symlink_metadata(&path)?;
        if !dir.is_dir()
            || dir.mode() & 0o022 != 0
            || meta.mode() & 0o077 != 0
            || meta.nlink() != 1
            || meta.dev() != entry.dev()
            || meta.ino() != entry.ino()
        {
            return Err(unavailable());
        }
    }
    let mut bytes = [0; KEY_BYTES];
    file.read_exact(&mut bytes)?;
    let key = UnboundKey::new(&AES_256_GCM, &bytes);
    bytes.fill(0);
    key.map(LessSafeKey::new).map_err(|_| unavailable())
}

async fn material(pool: &SqlitePool, create: bool) -> Result<LessSafeKey> {
    // Resolve the installation from this pool, never from a global profile.
    let options = pool.connect_options();
    let root = options
        .get_filename()
        .parent()
        .and_then(Path::parent)
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(unavailable)?
        .to_owned();
    tokio::task::spawn_blocking(move || load_key(&root, create))
        .await
        .map_err(|_| unavailable())?
}

fn cache_key(kind: &str, id: &Value) -> Result<String> {
    if kind.is_empty()
        || id.is_null()
        || id.as_str() == Some("")
        || id.as_bool() == Some(false)
        || id.as_f64() == Some(0.0)
    {
        return Err(unavailable());
    }
    let input = serde_json::to_vec(&(kind, id)).map_err(|_| unavailable())?;
    Ok(digest(&SHA256, &input)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn seal(secret: &LessSafeKey, key: &str, expiry: i64, value: &Value) -> Result<String> {
    let mut iv = [0; IV_BYTES];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| unavailable())?;
    let mut data = serde_json::to_vec(value).map_err(|_| unavailable())?;
    if data.len() > ENTRY_BYTES / 4 * 3 - IV_BYTES - AES_256_GCM.tag_len() {
        return Err(unavailable());
    }
    secret
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(format!("{key}:{expiry}").as_bytes()),
            &mut data,
        )
        .map_err(|_| unavailable())?;
    Ok(STANDARD.encode([iv.as_slice(), data.as_slice()].concat()))
}

fn decrypt(secret: &LessSafeKey, key: &str, expiry: i64, payload: &str) -> Result<Value> {
    if payload.len() > ENTRY_BYTES {
        return Err(unavailable());
    }
    let mut data = STANDARD.decode(payload).map_err(|_| unavailable())?;
    if data.len() < IV_BYTES + AES_256_GCM.tag_len() {
        return Err(unavailable());
    }
    let (iv, body) = data.split_at_mut(IV_BYTES);
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| unavailable())?;
    let plain = secret
        .open_in_place(nonce, Aad::from(format!("{key}:{expiry}").as_bytes()), body)
        .map_err(|_| unavailable())?;
    serde_json::from_slice(plain).map_err(|_| unavailable())
}

async fn live_entry(
    conn: &mut SqliteConnection,
    kind: &str,
    key: &str,
    now: i64,
) -> Result<Option<(String, i64)>> {
    // Keep invalid rows distinguishable from misses without fetching oversized payloads.
    let row: Option<(Option<String>, i64)> = sqlx::query_as(
        "SELECT CASE WHEN kind = ? AND sizeBytes <= ?
            AND length(CAST(payload AS BLOB)) = sizeBytes THEN payload END, expiresAt
         FROM thinkingCache WHERE key = ?",
    )
    .bind(kind)
    .bind(ENTRY_BYTES as i64)
    .bind(key)
    .fetch_optional(conn)
    .await?;
    match row {
        None => Ok(None),
        Some((_, expiry)) if expiry <= now => Ok(None),
        Some((Some(payload), expiry)) => Ok(Some((payload, expiry))),
        Some((None, _)) => Err(unavailable()),
    }
}

async fn read_checked(pool: &SqlitePool, kind: &str, id: &Value) -> Result<Option<Value>> {
    let key = cache_key(kind, id)?;
    let row = live_entry(
        &mut *pool.acquire().await?,
        kind,
        &key,
        chrono::Utc::now().timestamp_millis(),
    )
    .await?;
    let Some((payload, expiry)) = row else {
        return Ok(None);
    };
    let secret = material(pool, false).await?;
    let value = decrypt(&secret, &key, expiry, &payload)?;
    Ok((expiry > chrono::Utc::now().timestamp_millis()).then_some(value))
}

pub(crate) async fn lookup_thinking(pool: &SqlitePool, kind: &str, id: &Value) -> Option<Value> {
    read_checked(pool, kind, id).await.unwrap_or(Some(Value::Null))
}

pub(crate) async fn read_thinking(pool: &SqlitePool, kind: &str, id: &Value) -> Option<Value> {
    read_checked(pool, kind, id).await.ok().flatten()
}

async fn prune(c: &mut SqliteConnection, now: i64) -> Result<()> {
    sqlx::query("DELETE FROM thinkingCache WHERE expiresAt <= ?")
        .bind(now)
        .execute(&mut *c)
        .await?;
    let (count, bytes): (i64, i64) =
        sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(sizeBytes), 0) FROM thinkingCache")
            .fetch_one(&mut *c)
            .await?;
    if count > MAX_ROWS || bytes > MAX_BYTES {
        sqlx::query(
            "DELETE FROM thinkingCache WHERE rowid IN (
               SELECT id FROM (
                 SELECT rowid AS id, ROW_NUMBER() OVER recent AS position, SUM(sizeBytes) OVER recent AS bytes
                 FROM thinkingCache WINDOW recent AS (ORDER BY expiresAt DESC, rowid DESC)
               ) WHERE position > ? OR bytes > ?
             )",
        ).bind(MAX_ROWS).bind(MAX_BYTES).execute(c).await?;
    }
    Ok(())
}

async fn write_batch(pool: &SqlitePool, changes: &[Value]) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let now = chrono::Utc::now().timestamp_millis();
    let expiry = now + TTL_MS;
    // Authenticate an existing live entry before replacing data with a different installation key.
    let sample: Option<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT key, expiresAt, CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN payload END
         FROM thinkingCache WHERE expiresAt > ? ORDER BY expiresAt DESC LIMIT 1",
    )
    .bind(ENTRY_BYTES as i64)
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?;
    let secret = material(pool, sample.is_none()).await?;
    if let Some((key, expires, payload)) = sample {
        decrypt(&secret, &key, expires, &payload.ok_or_else(unavailable)?)?;
    }
    for change in changes {
        let kind = required(change, "kind")?;
        let key = cache_key(kind, &change["id"])?;
        let value = change.get("value").ok_or_else(unavailable)?;
        // Recheck the actual target under the write lock, not just the installation sample.
        if let Some((payload, expires)) = live_entry(&mut tx, kind, &key, now).await? {
            if decrypt(&secret, &key, expires, &payload)?.is_null() {
                return Err(unavailable());
            }
        }
        if value.is_null() {
            sqlx::query("DELETE FROM thinkingCache WHERE key = ?")
                .bind(key)
                .execute(&mut *tx)
                .await?;
            continue;
        }
        let payload = seal(&secret, &key, expiry, value)?;
        sqlx::query(
            "INSERT OR REPLACE INTO thinkingCache(key, kind, expiresAt, sizeBytes, payload)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(key)
        .bind(kind)
        .bind(expiry)
        .bind(payload.len() as i64)
        .bind(payload)
        .execute(&mut *tx)
        .await?;
    }
    prune(&mut tx, now).await?;
    tx.commit().await
}

pub(crate) async fn write_thinking(pool: &SqlitePool, changes: &[Value]) -> bool {
    !changes.is_empty() && write_batch(pool, changes).await.is_ok()
}

async fn cleanup(pool: &SqlitePool) -> Result<()> {
    let now = chrono::Utc::now().timestamp_millis();
    if sqlx::query("SELECT 1 FROM thinkingCache WHERE expiresAt <= ? LIMIT 1")
        .bind(now)
        .fetch_optional(pool)
        .await?
        .is_none()
    {
        return Ok(());
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    prune(&mut tx, now).await?;
    tx.commit().await
}

pub(super) fn start_cleanup(pool: &SqlitePool) {
    let pool = pool.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = pool.close_event() => break,
                _ = tokio::time::sleep(CLEANUP) => {
                    if cleanup(&pool).await.is_err() && !pool.is_closed() {
                        tracing::warn!("Thinking cache cleanup unavailable");
                    }
                }
            }
        }
    });
}
