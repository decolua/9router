use crate::cli::connect::OmpYaml;
use super::string;
use super::{Change, FAILED, INVALID, MAX_CONFIG_BYTES, Path, Value, formats, json, store};
use formats::Result;
#[cfg(unix)]
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use crate::cli::show::parse_omp;
#[cfg(unix)]
use std::{fs, os::unix::fs::MetadataExt};

const _: () = assert!(MAX_CONFIG_BYTES == OmpYaml::LIMIT);
const YAML: &str = ".omp/agent/models.yml";
const PROVIDER: &str = "9router";
#[cfg(unix)]
const DB: &str = ".omp/agent/agent.db";
#[cfg(unix)]
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[cfg(unix)]
fn validate_database(bytes: &[u8]) -> Result<()> {
    if !bytes.starts_with(b"SQLite format 3\0") || bytes.get(18..20) != Some(&[1, 1][..]) {
        return Err(INVALID);
    }
    Ok(())
}

#[cfg(unix)]
unsafe extern "C" {
    fn geteuid() -> u32;
}

#[cfg(unix)]
fn check_owner(home: &Path, relative: &str) -> Result<()> {
    // SAFETY: geteuid takes no arguments and cannot fail.
    let uid = unsafe { geteuid() };
    let path = home.join(relative);
    let root = home.join(".omp");
    for entry in [home, &root, path.parent().ok_or(INVALID)?, &path] {
        let meta = match fs::symlink_metadata(entry) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && entry != home => break,
            Err(_) => return Err(FAILED),
        };
        if meta.uid() != uid || meta.mode() & 0o022 != 0 {
            return Err(INVALID);
        }
        if entry == path.as_path() {
            if !meta.is_file() || meta.nlink() != 1 {
                return Err(INVALID);
            }
        } else if !meta.is_dir() {
            return Err(INVALID);
        }
    }
    Ok(())
}

#[cfg(unix)]
impl OmpYaml {
    pub(crate) const PATH: &'static str = YAML;

    pub(crate) fn lock(home: &Path, create: bool) -> Result<Option<fs::File>> {
        check_owner(home, YAML)?;
        let guard = store::lock_parent(home, YAML, create).map_err(|_| FAILED)?;
        check_owner(home, YAML)?;
        Ok(guard)
    }
}

// Only edit plain block paths; preserve unrelated subtrees byte for byte.
fn rewrite(raw: &str, block: Option<&str>) -> Result<Option<Vec<u8>>> {
    if raw.len() as u64 > OmpYaml::LIMIT {
        return Err(INVALID);
    }
    let nl = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut stack: Vec<&str> = Vec::new();
    let mut original = parse_omp(raw).map_err(|_| INVALID)?;
    let mut header = None;
    let mut other = false;
    let mut target = false;
    let mut out = String::new();
    for line in raw.split_inclusive('\n') {
        let body = line.strip_suffix(nl).unwrap_or(line);
        if body.contains(['\u{85}', '\u{2028}', '\u{2029}', '\u{feff}'])
            || body.chars().any(char::is_control)
        {
            return Err(INVALID);
        }
        let text = body.trim_start_matches(' ');
        if text.is_empty() || text.starts_with('#') {
            out.push_str(line);
            continue;
        }
        let indent = body.len() - text.len();
        if (indent > 0 && stack.first().is_some_and(|k| *k != "providers"))
            || (indent > 2 && stack.get(1).is_some_and(|k| *k != PROVIDER))
        {
            out.push_str(line);
            continue;
        }
        let depth = indent / 2;
        let (key, value) = text.split_once(':').ok_or(INVALID)?;
        if indent % 2 != 0
            || depth > stack.len()
            || depth > OmpYaml::MAX_DEPTH
            || key.len() > OmpYaml::MAX_FIELD_BYTES
            || key.is_empty()
            || matches!(key, "-" | "---" | "...")
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
            || !(value.is_empty() || value.starts_with(' '))
        {
            return Err(INVALID);
        }
        stack.truncate(depth);
        stack.push(key);
        let value = value.trim_matches(' ');
        let mapping = value.is_empty() || value.starts_with('#');
        let owned = stack.starts_with(&["providers", PROVIDER]);
        if owned && !mapping {
            if value.starts_with('"') {
                serde_json::from_str::<String>(value).map_err(|_| INVALID)?;
            } else if value.starts_with('\'') {
                if value.len() < 2
                    || !value.ends_with('\'')
                    || value[1..value.len() - 1].contains('\'')
                {
                    return Err(INVALID);
                }
            } else if value
                .starts_with(['&', '*', '!', '|', '>', '[', '{', '%', '@', '`', '?', '-'])
                || value.contains(": ")
                || value.ends_with(':')
            {
                return Err(INVALID);
            }
        }
        if stack == ["providers"] {
            if !mapping {
                return Err(INVALID);
            }
            header = Some((out.len(), out.len() + line.len()));
        } else if depth == 1 && stack[0] == "providers" {
            if owned && !mapping {
                return Err(INVALID);
            }
            target |= owned;
            other |= !owned;
        }
        if owned {
            // Refuse to discard custom fields or comments embedded in the provider.
            let scalar = !mapping && (value.starts_with(['"', '\'']) || !value.contains(" #"));
            match &stack[2..] {
                [] | ["discovery"] if mapping && value.is_empty() => {}
                ["baseUrl" | "apiKey" | "api" | "authHeader" | "disableStrictTools"]
                | ["discovery", "type"]
                    if value.is_empty() || scalar => {}
                _ => return Err(INVALID),
            }
        } else {
            out.push_str(line);
        }
        if owned && !mapping {
            stack.pop();
        }
    }
    if let Some(block) = block {
        let at = match header {
            Some((_, end)) => end,
            None => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push_str(nl);
                }
                out.push_str("providers:");
                out.len()
            }
        };
        let prefix = if out[..at].ends_with('\n') { "" } else { nl };
        out.insert_str(at, &format!("{prefix}{}{nl}", block.replace('\n', nl)));
    } else if target && !other {
        let (start, end) = header.ok_or(INVALID)?;
        if let Some(comment) = out[start..end].find('#') {
            out.replace_range(start..start + comment, "");
        } else {
            out.replace_range(start..end, "");
        }
    }
    let mut updated = parse_omp(&out).map_err(|_| INVALID)?;
    fn take_provider(cfg: &mut Value) -> Option<Value> {
        if cfg.get("providers").is_some_and(Value::is_null) {
            cfg.as_object_mut()?.remove("providers");
            return None;
        }
        let providers = cfg.get_mut("providers")?.as_object_mut()?;
        let entry = providers.remove(PROVIDER);
        if providers.is_empty() {
            cfg.as_object_mut()?.remove("providers");
        }
        entry
    }
    if take_provider(&mut original).is_some() != target
        || take_provider(&mut updated).is_some() != block.is_some()
        || original != updated
    {
        return Err(INVALID);
    }
    if block.is_none() && target && !other && out.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(out.into_bytes()))
}

fn provider_yaml(raw: &str, base: &str, key: &str) -> Result<Option<Vec<u8>>> {
    let block = format!(
        "  {PROVIDER}:\n    baseUrl: {}\n    apiKey: {}\n    api: openai-completions\n    authHeader: true\n    disableStrictTools: true\n    discovery:\n      type: proxy",
        json!(formats::versioned(base.trim_end_matches('/'))),
        json!(key)
    );
    rewrite(raw, Some(&block))
}

// CLI operations use only the caller's YAML snapshot, never the dashboard database.
impl OmpYaml {
    pub(crate) fn update(bytes: &[u8], apply: Option<(&str, &str)>) -> Result<Vec<u8>> {
        let raw = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
        let output = match apply {
            Some((base, key)) => provider_yaml(raw, base, key)?,
            None => rewrite(raw, None)?,
        };
        Ok(output.unwrap_or_default())
    }
}

#[cfg(unix)]
mod posix {
use super::*;

pub(super) fn commit(home: &Path, change: Change) -> Result<()> {
    if change.before == change.after {
        return Ok(());
    }
    check_owner(home, YAML)?;
    store::commit(home, vec![change]).map_err(|_| FAILED)
}

// Do not replace a live SQLite file or replay an unrelated journal.
fn database(home: &Path) -> Result<Option<(u64, u64)>> {
    check_owner(home, DB)?;
    let Some(bytes) = store::load(home, DB).map_err(|_| FAILED)? else {
        return Ok(None);
    };
    validate_database(&bytes)?;
    identity(home).map(Some)
}

// Closing another descriptor for the same inode can release SQLite's POSIX locks.
fn identity(home: &Path) -> Result<(u64, u64)> {
    check_owner(home, DB)?;
    let path = home.join(DB);
    let meta = fs::symlink_metadata(&path).map_err(|_| FAILED)?;
    let dir = fs::symlink_metadata(path.parent().ok_or(INVALID)?).map_err(|_| FAILED)?;
    if !dir.is_dir() || dir.mode() & 0o022 != 0 || !meta.is_file() || meta.nlink() != 1 {
        return Err(INVALID);
    }
    for suffix in SIDECARS {
        match fs::symlink_metadata(home.join(format!("{DB}{suffix}"))) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err(INVALID),
        }
    }
    Ok((meta.dev(), meta.ino()))
}

pub(super) async fn apply(home: &Path, change: Change, base: &str, key: &str) -> Result<()> {
    let Some(original) = database(home)? else {
        return commit(home, change);
    };
    let options = SqliteConnectOptions::new()
        .filename(home.join(DB))
        .create_if_missing(false)
        .pragma("trusted_schema", "OFF");
    let mut db = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| FAILED)?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await.map_err(|_| FAILED)?;
    let undo = Change {
        path: YAML.into(),
        before: change.after.clone(),
        after: change.before.clone(),
    };
    let staged = async {
        if identity(home)? != original {
            return Err(INVALID);
        }
        let safe: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema='main' AND name='auth_credentials' AND type='table')
         AND NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger' OR name LIKE 'pragma_%')
         AND NOT EXISTS(SELECT 1 FROM main.sqlite_schema AS s, pragma_foreign_key_list(s.name) AS f
                        WHERE s.type='table' AND f.\"table\"='auth_credentials' COLLATE NOCASE)",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| FAILED)?;
        if !safe {
            return Err(INVALID);
        }
        sqlx::query("DELETE FROM main.auth_credentials WHERE provider COLLATE BINARY = ?")
            .bind(PROVIDER)
            .execute(&mut *tx)
            .await
            .map_err(|_| FAILED)?;
        let now = chrono::Utc::now().timestamp();
        let result = sqlx::query(
            "INSERT OR ABORT INTO main.auth_credentials
         (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at)
         VALUES (?, 'api_key', ?, NULL, NULL, ?, ?)",
        )
        .bind(PROVIDER)
        .bind(json!({"apiKey":key,"baseUrl":base}).to_string())
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|_| FAILED)?;
        if result.rows_affected() != 1 {
            return Err(FAILED);
        }
        commit(home, change)
    }
    .await;
    if let Err(error) = staged {
        tx.rollback().await.map_err(|_| FAILED)?;
        return Err(error);
    }
    if tx.commit().await.is_err() {
        // Drain SQLx's queued rollback before returning control to the caller.
        let closed = db.close().await;
        commit(home, undo).map_err(|_| FAILED)?;
        closed.map_err(|_| FAILED)?;
        return Err(FAILED);
    }
    Ok(())
}

}

pub(super) fn save(home: &Path, b: &Value, reset: bool, fallback: &str) -> Result<Value> {
    let settings = if reset {
        None
    } else {
        let base = formats::endpoint(&b["baseUrl"])?;
        let key = string(&b["apiKey"])
            .map(str::trim)
            .filter(|s| *s != "sk_9router")
            .unwrap_or(fallback);
        if key.is_empty()
            || key.chars().any(char::is_control)
            || key == "sk_9router"
            || key.contains(['\u{2028}', '\u{2029}', '\u{feff}'])
            || base.contains(['\u{2028}', '\u{2029}', '\u{feff}'])
        {
            return Err(INVALID);
        }
        Some((base, key))
    };
    #[cfg(unix)]
    let _guard = match OmpYaml::lock(home, !reset)? {
        Some(guard) => guard,
        None if reset => return Ok(json!({"success":true,"message":"9Router removed from Oh My Pi"})),
        None => return Err(FAILED),
    };
    let before = store::load(home, YAML).map_err(|_| FAILED)?;
    let raw = std::str::from_utf8(before.as_deref().unwrap_or_default()).map_err(|_| INVALID)?;
    let Some((base, key)) = settings else {
        let after = if before.is_some() { rewrite(raw, None)? } else { None };
        if before != after {
            let change = Change { path: YAML.into(), before, after };
            #[cfg(unix)]
            posix::commit(home, change)?;
            #[cfg(windows)]
            store::commit(home, vec![change]).map_err(|_| FAILED)?;
        }
        return Ok(json!({"success":true,"message":"9Router removed from Oh My Pi"}));
    };
    let after = provider_yaml(raw, base, key)?;
    let change = Change {
        path: YAML.into(),
        before,
        after,
    };
    // models.yml is primary; SQLite journals bypass the Windows ACL guard.
    #[cfg(windows)]
    if change.before != change.after {
        store::commit(home, vec![change]).map_err(|_| FAILED)?;
    }
    #[cfg(unix)]
    tokio::runtime::Handle::try_current()
        .map_err(|_| FAILED)?
        .block_on(posix::apply(home, change, base, key))?;
    Ok(json!({
        "success":true,
        "message":"Oh My Pi proxy discovery configured. Check /model for available models.",
        "configPath":super::native(home, YAML)
    }))
}
