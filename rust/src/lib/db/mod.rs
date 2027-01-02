mod migrate;
mod repos;
mod schema;
mod thinking;
mod usage;
pub use repos::*;
pub(crate) const MAX_USD: u64 = 1_000_000;
pub(crate) const MAX_TOKENS: u64 = 1_000_000_000_000;

pub(crate) use thinking::{lookup_thinking, read_thinking, write_thinking};
use serde_json::{Value, json};
use sqlx::{
    Error, Row, SqliteConnection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous},
};
use std::{fs, path::Path, time::Duration};
pub(crate) use usage::{detail_payload, spawn_usage_write};
pub use usage::{drain_usage_writes, get_usage_history, save_request_detail, save_request_usage, start_usage_writes};

type Result<T> = std::result::Result<T, Error>;
const FILE: &str = "data.sqlite";
fn invalid(reason: &'static str) -> Error {
    Error::Protocol(reason.into())
}
fn parse(raw: &str) -> Result<Value> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| invalid("Invalid database JSON object"))
}
fn text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str().filter(|s| !s.is_empty())
}
fn required<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    text(v, k).ok_or_else(|| invalid("Missing required database field"))
}
async fn now(c: &mut SqliteConnection) -> Result<String> {
    sqlx::query_scalar("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')")
        .fetch_one(c)
        .await
}
fn check(path: &Path, dir: bool) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if (dir && m.is_dir()) || (!dir && m.is_file()) => Ok(true),
        Ok(_) => Err(invalid("Unexpected database file type")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn mkdir(path: &Path) -> Result<()> {
    if !check(path, true)? {
        let mut b = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            b.mode(0o700);
        }
        b.recursive(true).create(path)?;
    }
    Ok(())
}
fn create(path: &Path) -> Result<fs::File> {
    let mut b = fs::OpenOptions::new();
    b.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        b.mode(0o600);
    }
    Ok(b.open(path)?)
}

async fn enable_wal(c: &mut SqliteConnection) -> Result<()> {
    const RETRY: Duration = Duration::from_millis(20);
    const WAIT: Duration = Duration::from_secs(5);
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        match sqlx::query_scalar::<_, String>("PRAGMA journal_mode=WAL")
            .fetch_one(&mut *c)
            .await
        {
            Ok(mode) if mode == "wal" => return Ok(()),
            Ok(_) => return Err(invalid("WAL unavailable")),
            Err(Error::Database(db))
                if tokio::time::Instant::now() < deadline
                    && db
                        .code()
                        .and_then(|code| code.parse::<i32>().ok())
                        .is_some_and(|code| matches!(code & 0xff, 5 | 6)) =>
            {
                tokio::time::sleep(RETRY).await;
            }
            Err(err) => return Err(err),
        }
    }
}

pub async fn open(data_dir: &Path) -> Result<SqlitePool> {
    if data_dir.as_os_str().is_empty() {
        return Err(invalid("Missing data directory"));
    }
    mkdir(data_dir)?;
    let dir = data_dir.join("db");
    mkdir(&dir)?;
    mkdir(&dir.join("backups"))?;
    let path = dir.join(FILE);
    for suffix in ["-wal", "-shm", "-journal"] {
        check(&dir.join(format!("{FILE}{suffix}")), false)?;
    }
    if !check(&path, false)? {
        match create(&path) {
            Ok(_) => {}
            Err(Error::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                // A concurrent first start may have created the file after our check.
                check(&path, false)?;
            }
            Err(e) => return Err(e),
        }
    }
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true)
        .synchronous(SqliteSynchronous::Normal)
        .pragma("trusted_schema", "OFF")
        .pragma("temp_store", "MEMORY")
        .pragma("mmap_size", "30000000")
        .pragma("cache_size", "-64000");
    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect_with(options)
        .await?;
    let mut c = pool.acquire().await?;
    // Enter WAL before migration so the first-start journal conversion cannot race a peer's retry.
    enable_wal(&mut c).await?;
    migrate::run(&mut c, data_dir, &dir).await?;
    drop(c);
    thinking::start_cleanup(&pool);
    Ok(pool)
}

pub async fn check_integrity(pool: &SqlitePool) -> Result<()> {
    let mut c = pool.acquire().await?;
    let health: String = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_one(&mut *c)
        .await?;
    if health != "ok" {
        return Err(invalid("SQLite integrity check failed"));
    }
    Ok(())
}

pub async fn close(pool: &SqlitePool) {
    // A busy checkpoint must not delay closing the pool or discard the WAL.
    if let Some(mut conn) = pool.try_acquire() {
        let checkpoint = async {
            sqlx::query("PRAGMA busy_timeout=0").execute(&mut *conn).await?;
            sqlx::query_scalar::<_, i64>("PRAGMA wal_checkpoint(TRUNCATE)")
                .fetch_one(&mut *conn)
                .await
        };
        use std::io::Write;
        let warn = |message: &str| {
            let _ = writeln!(std::io::stderr(), "{message}");
        };
        match checkpoint.await {
            Ok(0) => (),
            Ok(_) => warn("SQLite checkpoint busy during shutdown"),
            Err(_) => warn("SQLite checkpoint failed during shutdown"),
        }
        if conn.close().await.is_err() {
            warn("SQLite connection close failed during shutdown");
        }
    }
    pool.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn migrate_once_and_rollback_usage() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for (file, data) in [
            (
                "db.json",
                json!({"settings":{"requireLogin":true},"providerConnections":[{"id":"a","provider":"example"}]}),
            ),
            (
                "usage.json",
                json!({"history":[{"model":"test"}],"totalRequestsLifetime":1}),
            ),
            (
                "disabledModels.json",
                json!({"disabled":{"example":["test"]}}),
            ),
            (
                "request-details.json",
                json!({"records":[{"id":"request"}]}),
            ),
        ] {
            fs::write(root.join(file), data.to_string())?;
        }
        open(root).await?.close().await;
        let pool = open(root).await?;
        for table in [
            "settings",
            "providerConnections",
            "kv",
            "requestDetails",
            "usageHistory",
        ] {
            let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
                .fetch_one(&pool)
                .await?;
            assert_eq!(count, 1);
        }
        let entry = json!({"timestamp":"2024-01-01T06:00:00.000Z","model":"example","tokens":{"input_tokens":3}});
        sqlx::query("CREATE TRIGGER abort_count BEFORE UPDATE ON _meta BEGIN SELECT RAISE(ABORT,'stop'); END").execute(&pool).await?;
        assert!(save_request_usage(&pool, &entry).await.is_err());
        let state:(i64,i64,String)=sqlx::query_as("SELECT (SELECT COUNT(*) FROM usageHistory),(SELECT COUNT(*) FROM usageDaily),value FROM _meta WHERE key='totalRequestsLifetime'").fetch_one(&pool).await?;
        assert_eq!(state, (1, 0, "1".to_owned()));
        sqlx::query("DROP TRIGGER abort_count")
            .execute(&pool)
            .await?;
        assert!(save_request_usage(&pool, &entry).await?);
        assert!(!save_request_usage(&pool, &entry).await?);
        pool.close().await;
        Ok(())
    }
    #[tokio::test]
    async fn reject_corrupt_file_and_retry_failed_import() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::create_dir(root.join("db"))?;
        let db = root.join("db/data.sqlite");
        fs::write(&db, b"invalid database contents")?;
        assert!(open(root).await.is_err());
        assert_eq!(fs::read(&db)?, b"invalid database contents");
        let other = tempfile::tempdir()?;
        let root = other.path();
        let legacy = root.join("db.json");
        fs::write(&legacy, r#"{"providerConnections":[{}]}"#)?;
        assert!(open(root).await.is_err());
        assert!(!root.join("db/.migrated-from-json").exists());
        fs::write(legacy, "{}")?;
        let pool = open(root).await?;
        let marker = root.join("db/.migrated-from-json");
        assert!(marker.exists());
        let saved = json!({"requireLogin":false});
        update_settings(&pool, &saved).await?;
        sqlx::query("DROP TABLE _meta").execute(&pool).await?;
        pool.close().await;
        fs::remove_file(marker)?;
        fs::write(root.join("db.json"), r#"{"settings":{"requireLogin":true},"modelAliases":{"old":"model"}}"#)?;
        let pool = open(root).await?;
        let settings = get_settings(&pool).await?;
        assert_eq!(settings["requireLogin"], false);
        assert_eq!(settings["requireApiKey"], true);
        let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_one(&pool)
            .await?;
        assert_eq!(parse(&raw)?, saved);
        let aliases: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM kv WHERE scope='modelAliases'")
            .fetch_one(&pool)
            .await?;
        assert_eq!(aliases, 0);
        pool.close().await;
        Ok(())
    }
}
