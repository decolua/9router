use super::*;
use crate::cli::CLI_VERSION;
use schema::{TABLES, V2_EXTENSIONS};
use sqlx::Connection;
use std::{collections::HashMap, io::Write, path::PathBuf};
const VERSION: i64 = 3;
const LEGACY: [&str; 4] = [
    "db.json",
    "usage.json",
    "disabledModels.json",
    "request-details.json",
];
const MARKER: &str = ".migrated-from-json";
const KEEP: usize = 3;
async fn meta(c: &mut SqliteConnection, key: &str, value: &str) -> Result<()> {
    sqlx::query("INSERT INTO _meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(key).bind(value).execute(c).await?;
    Ok(())
}
fn release(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        *number = parts.next()?.parse().ok()?;
    }
    parts.next().is_none().then_some(numbers)
}
const COMPLETE: &str = ".backup-complete";
fn backup_path(dir: &Path, label: &str, stamp: &str) -> Result<PathBuf> {
    let path = dir.join("backups").join(format!(
        "{label}-{}-{}",
        CLI_VERSION,
        stamp.replace(':', "-")
    ));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&path)?;
    Ok(path)
}
fn fingerprint(mut reader: impl std::io::Read) -> Result<String> {
    use ring::digest::{Context, SHA256};
    let mut hash = Context::new(&SHA256);
    let mut buf = [0; 16384];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(format!("{:02x?}", hash.finish().as_ref()))
}
fn manifest(path: &Path, files: &std::collections::BTreeMap<&str, String>) -> Result<String> {
    let name = path.file_name().and_then(|n| n.to_str()).ok_or_else(|| invalid("Invalid backup name"))?;
    Ok(json!({"router9-backup-v1": name, "sha256": files}).to_string())
}
async fn intact(file: &Path) -> Result<bool> {
    let options = SqliteConnectOptions::new()
        .filename(file)
        .read_only(true)
        .immutable(true)
        .pragma("trusted_schema", "OFF")
        .pragma("temp_store", "MEMORY");
    let mut db = SqliteConnection::connect_with(&options).await?;
    let health: String = sqlx::query_scalar("PRAGMA integrity_check(1)")
        .fetch_one(&mut db)
        .await?;
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_all(&mut db)
    .await?;
    db.close().await?;
    Ok(health == "ok" && !tables.is_empty() && tables.iter().all(|name| {
        !BACKUP_EXCLUDED.contains(&name.as_str()) && known_table(name)
    }))
}
const BACKUP_EXCLUDED: &[&str] = &["thinkingCache", "requestDetails"];
// Any schema-<from>-to-<to>- prefix stays recognizable, so version bumps do not orphan old backups.
fn schema_suffix(name: &str) -> Option<&str> {
    let (old, rest) = name.strip_prefix("schema-")?.split_once("-to-")?;
    if old.is_empty() || !old.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    rest[digits..].strip_prefix('-')
}
async fn verified(path: &Path) -> Result<Option<Vec<PathBuf>>> {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return Ok(None);
    };
    let schema = name.starts_with("schema-");
    let suffix = if schema {
        schema_suffix(name)
    } else {
        name.strip_prefix("migrate-from-json-")
    };
    let Some((version, stamp)) = suffix.and_then(|s| s.split_once('-')) else {
        return Ok(None);
    };
    if release(version).is_none() || stamp.len() != 24
        || chrono::NaiveDateTime::parse_from_str(stamp, "%Y-%m-%dT%H-%M-%S%.3fZ").is_err()
    {
        return Ok(None);
    }
    let mut files = std::collections::BTreeMap::new();
    let mut marker = None;
    for item in fs::read_dir(path)? {
        let item = item?;
        if !item.file_type()?.is_file() || item.metadata()?.len() == 0 {
            return Ok(None);
        }
        let name = item.file_name();
        if name == COMPLETE {
            if item.metadata()?.len() > 2048 {
                return Ok(None);
            }
            marker = Some(fs::read(item.path())?);
            continue;
        }
        let expected = if schema { &[FILE][..] } else { &LEGACY[..] };
        let Some(&key) = expected.iter().find(|&&k| name == k) else {
            return Ok(None);
        };
        files.insert(key, fingerprint(fs::File::open(item.path())?)?);
    }
    if files.is_empty() || marker.as_deref() != Some(manifest(path, &files)?.as_bytes()) {
        return Ok(None);
    }
    if schema && !intact(&path.join(FILE)).await? {
        return Ok(None);
    }
    Ok(Some(files.keys().map(|k| path.join(k)).collect()))
}
async fn prune(dir: &Path) -> Result<()> {
    let mut backups = Vec::new();
    for entry in fs::read_dir(dir.join("backups"))? {
        let e = entry?;
        if e.file_type()?.is_dir() && verified(&e.path()).await?.is_some() {
            backups.push((e.metadata()?.modified()?, e.path()));
        }
    }
    backups.sort_by_key(|e| std::cmp::Reverse(e.0));
    for (_, path) in backups.into_iter().skip(KEEP) {
        if !check(&path, true)? {
            continue;
        }
        let Some(files) = verified(&path).await? else {
            continue;
        };
        // An interrupted deletion must never leave a counted partial backup.
        fs::remove_file(path.join(COMPLETE))?;
        for f in files {
            fs::remove_file(f)?;
        }
        fs::remove_dir(path)?;
    }
    Ok(())
}
fn definition(table: &str, cols: &[(&str, &str)]) -> String {
    let mut out = cols
        .iter()
        .map(|(k, v)| format!("{k} {v}"))
        .collect::<Vec<_>>();
    if table == "kv" {
        out.push("PRIMARY KEY (scope,key)".into());
    }
    out.join(",")
}
async fn columns(c: &mut SqliteConnection, table: &str) -> Result<Vec<String>> {
    sqlx::query_scalar("SELECT name FROM pragma_table_info(?)")
        .bind(table)
        .fetch_all(c)
        .await
}
// The JS backup copies every table it finds, so extension tables and columns belong too.
fn backup_layout() -> Vec<(&'static str, Vec<(&'static str, &'static str)>)> {
    let mut layout: Vec<(&'static str, Vec<(&'static str, &'static str)>)> = Vec::new();
    for &(table, cols, _) in TABLES.iter().chain(V2_EXTENSIONS) {
        let index = match layout.iter().position(|(name, _)| *name == table) {
            Some(index) => index,
            None => {
                layout.push((table, Vec::new()));
                layout.len() - 1
            }
        };
        for &(key, ty) in cols {
            if !layout[index].1.iter().any(|(existing, _)| *existing == key) {
                layout[index].1.push((key, ty));
            }
        }
    }
    layout
}
fn known_table(name: &str) -> bool {
    TABLES.iter().chain(V2_EXTENSIONS).any(|(t, _, _)| name == *t)
}
async fn backup(c: &mut SqliteConnection, path: &Path) -> Result<()> {
    let file = path.join(FILE);
    create(&file)?;
    sqlx::query("ATTACH DATABASE ? AS bak")
        .bind(
            file.to_str()
                .ok_or_else(|| invalid("Invalid backup path"))?,
        )
        .execute(&mut *c)
        .await?;
    let filled = fill_backup(c).await;
    // A pooled connection must not keep `bak` attached after any failure above.
    let detached = sqlx::query("DETACH DATABASE bak").execute(&mut *c).await;
    match (filled, detached) {
        (Ok(()), Ok(_)) => Ok(()),
        (Err(err), _) => Err(err),
        (Ok(()), Err(err)) => Err(err),
    }
}
// Compare the entire reconstructed definition so constraints cannot be silently dropped.
async fn simple_backup_definition(
    c: &mut SqliteConnection, table: &str, subset: &[(&str, &str)],
) -> Result<String> {
    let sql: String = sqlx::query_scalar("SELECT sql FROM main.sqlite_master WHERE type='table' AND name=?")
        .bind(table).fetch_one(&mut *c).await?;
    let mut fields = Vec::with_capacity(subset.len());
    for &(name, ty) in subset {
        if !ty.is_empty() {
            fields.push(format!("{name} {ty}"));
            continue;
        }
        let (kind, required, default): (String, i64, Option<String>) = sqlx::query_as(
            r#"SELECT type, "notnull", dflt_value FROM pragma_table_xinfo(?, 'main') WHERE name=? AND hidden=0 AND pk=0"#,
        ).bind(table).bind(name).fetch_one(&mut *c).await?;
        if !matches!(kind.as_str(), "TEXT" | "INTEGER" | "REAL" | "BLOB" | "NUMERIC") {
            return Err(invalid("Unsupported backup column type"));
        }
        let mut field = format!("{name} {kind}");
        if required != 0 { field.push_str(" NOT NULL"); }
        if let Some(value) = default {
            if value != "NULL" && value != "''" && value.parse::<i64>().is_err() {
                return Err(invalid("Unsupported backup column default"));
            }
            field.push_str(" DEFAULT ");
            field.push_str(&value);
        }
        fields.push(field);
    }
    if table == "kv" { fields.push("PRIMARY KEY (scope,key)".into()); }
    let layout = fields.join(",");
    if ddl_tokens(&sql) != ddl_tokens(&format!("CREATE TABLE {table} ({layout})")) {
        return Err(invalid("Unsupported backup table definition"));
    }
    Ok(layout)
}
// Copy the live tables into the attached `bak` database; the caller detaches it on every path.
async fn fill_backup(c: &mut SqliteConnection) -> Result<()> {
    // Read main through SQLite (including WAL), but keep the detached copy self-contained.
    let mode: String = sqlx::query_scalar("PRAGMA bak.journal_mode=DELETE")
        .fetch_one(&mut *c)
        .await?;
    if mode != "delete" {
        return Err(invalid("Standalone schema backup unavailable"));
    }
    sqlx::query("PRAGMA bak.synchronous=FULL").execute(&mut *c).await?;
    let mut tx = c.begin().await?;
    let copied: Result<()> = async {
        for (table, cols) in backup_layout() {
            if BACKUP_EXCLUDED.contains(&table) {
                continue;
            }
            let existing = columns(&mut tx, table).await?;
            let hidden: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_xinfo(?, 'main') WHERE hidden != 0)",
            ).bind(table).fetch_one(&mut *tx).await?;
            if hidden { return Err(invalid("Unsupported generated backup column")); }
            if existing.is_empty() {
                continue;
            }
            let mut subset: Vec<(&str, &str)> = Vec::with_capacity(existing.len());
            let mut extension = false;
            for name in &existing {
                if let Some(&column) = cols.iter().find(|(key, _)| *key == name.as_str()) {
                    subset.push(column);
                    continue;
                }
                // Only simple extension fields may enter generated SQL, never arbitrary source DDL.
                if name.is_empty() || !name.as_bytes()[0].is_ascii_alphabetic()
                    || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    return Err(invalid("Unsupported backup column name"));
                }
                extension = true;
                subset.push((name.as_str(), ""));
            }
            let names = subset.iter().map(|(k, _)| *k).collect::<Vec<_>>().join(",");
            let layout = if extension {
                simple_backup_definition(&mut tx, table, &subset).await?
            } else {
                definition(table, &subset)
            };
            sqlx::query(&format!(
                "CREATE TABLE bak.{table} ({layout})"
            ))
            .execute(&mut *tx)
            .await?;
            sqlx::query(&format!(
                "INSERT INTO bak.{table} SELECT {names} FROM main.{table}"
            ))
            .execute(&mut *tx)
            .await?;
        }
        Ok(())
    }
    .await;
    if let Err(err) = copied {
        // Roll back before the caller detaches so no transaction keeps `bak` locked.
        let _ = tx.rollback().await;
        return Err(err);
    }
    tx.commit().await
}
// Compare the known JS DDL without depending on the order of ALTER TABLE additions.
fn ddl_tokens(sql: &str) -> Vec<String> {
    sql.replace('(', " ( ")
        .replace(')', " ) ")
        .replace(',', " , ")
        .split_ascii_whitespace()
        .map(str::to_owned)
        .collect()
}

async fn v2_repairs(c: &mut SqliteConnection) -> Result<Vec<String>> {
    let mut repairs = Vec::new();
    let mut expected = HashMap::new();
    let mut indexes = Vec::new();
    for &(table, cols, idx) in TABLES.iter().chain(V2_EXTENSIONS) {
        expected.entry(table).or_insert_with(Vec::new).extend_from_slice(cols);
        for statement in idx {
            indexes.push((ddl_tokens(&statement.replace(" IF NOT EXISTS", "")), *statement));
        }
    }
    let objects: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT type,name,sql FROM main.sqlite_master WHERE name NOT GLOB 'sqlite_*'",
    )
    .fetch_all(&mut *c)
    .await?;
    let mismatch = || invalid("Unrecognized schema v2 structure");
    for (kind, name, sql) in objects {
        match kind.as_str() {
            "table" => {
                let mut cols = expected.remove(name.as_str()).ok_or_else(mismatch)?;
                let (prefix, body) = sql.split_once('(').ok_or_else(mismatch)?;
                let body = body.trim_end().strip_suffix(')').ok_or_else(mismatch)?;
                if ddl_tokens(prefix) != ddl_tokens(&format!("CREATE TABLE {name}")) {
                    return Err(mismatch());
                }
                // kv has a composite key; its comma is not a column separator.
                if name == "kv" {
                    if ddl_tokens(body) != ddl_tokens(&definition(&name, &cols)) {
                        return Err(mismatch());
                    }
                    continue;
                }
                for field in body.split(',') {
                    let tokens = ddl_tokens(field);
                    let pos = cols.iter().position(|(key, ty)| {
                        tokens == ddl_tokens(&format!("{key} {ty}"))
                    }).ok_or_else(mismatch)?;
                    cols.swap_remove(pos);
                }
                if cols.is_empty() {
                    continue;
                }
                // Never invent permissions, usage counters or enabled states for existing rows.
                let populated: bool = sqlx::query_scalar(&format!(
                    "SELECT EXISTS(SELECT 1 FROM main.{name})"
                ))
                .fetch_one(&mut *c)
                .await?;
                for (key, ty) in cols {
                    if ty.contains("PRIMARY KEY") || ty.contains("UNIQUE")
                        || (populated && (ty.contains("NOT NULL") || schema::requires_existing_value(&name, key)))
                    {
                        return Err(mismatch());
                    }
                    repairs.push(format!("ALTER TABLE main.{name} ADD COLUMN {key} {ty}"));
                }
            }
            "index" => {
                let tokens = ddl_tokens(&sql);
                let pos = indexes.iter().position(|(idx, _)| *idx == tokens).ok_or_else(mismatch)?;
                indexes.swap_remove(pos);
            }
            _ => return Err(mismatch()),
        }
    }
    // Lightweight backups omit these tables; recreate them before their indexes.
    for (table, cols) in expected {
        if !BACKUP_EXCLUDED.contains(&table) {
            return Err(mismatch());
        }
        repairs.push(format!("CREATE TABLE main.{table} ({})", definition(table, &cols)));
    }
    repairs.extend(indexes.into_iter().map(|(_, sql)| sql.to_owned()));
    Ok(repairs)
}

// Verified standalone copy of the current schema; its marker is written after the caller commits.
async fn backup_schema(
    c: &mut SqliteConnection,
    dir: &Path,
    stamp: &str,
    old: i64,
) -> Result<(PathBuf, String)> {
    let dest = backup_path(dir, &format!("schema-{old}-to-{VERSION}"), stamp)?;
    backup(c, &dest).await?;
    let path = dest.join(FILE);
    let file = fs::symlink_metadata(&path)?;
    if !file.is_file() || file.len() == 0 || !intact(&path).await? {
        return Err(invalid("Empty or invalid schema backup"));
    }
    let files = std::collections::BTreeMap::from([(FILE, fingerprint(fs::File::open(path)?)?)]);
    Ok((dest.join(COMPLETE), manifest(&dest, &files)?))
}

pub(super) async fn run(c: &mut SqliteConnection, root: &Path, dir: &Path) -> Result<()> {
    while !run_once(c, root, dir).await? {}
    let mut tx = c.begin_with("BEGIN IMMEDIATE").await?;
    super::repos::clean_stored_settings(&mut tx).await?;
    tx.commit().await
}

async fn run_once(c: &mut SqliteConnection, root: &Path, dir: &Path) -> Result<bool> {
    let mut snapshot = c.begin().await?;
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'",
    )
    .fetch_all(&mut *snapshot)
    .await?;
    let values: HashMap<String, String> = if tables.iter().any(|t| t == "_meta") {
        sqlx::query_as::<_, (String, String)>("SELECT key,value FROM _meta")
            .fetch_all(&mut *snapshot)
            .await?
            .into_iter()
            .collect()
    } else {
        HashMap::new()
    };
    // Read the version inside the snapshot so a commit before its first read is not stale.
    let revision: i64 = sqlx::query_scalar("PRAGMA main.data_version")
        .fetch_one(&mut *snapshot)
        .await?;
    let version = |key: &str| {
        values.get(key).map_or(Ok(0i64), |s| {
            s.parse::<i64>()
                .map_err(|_| invalid("Invalid schema version"))
        })
    };
    let old = version("backupSchemaVersion")?;
    let current = version("schemaVersion")?;
    if !(0..=VERSION).contains(&old) || !(0..=2).contains(&current) {
        return Err(invalid("Unsupported schema version"));
    }
    if current == 2 {
        if values.get("schemaVersion").map(String::as_str) != Some("2") {
            return Err(invalid("Invalid schema version"));
        }
        let repairs = v2_repairs(&mut snapshot).await?;
        let upgrade = !repairs.is_empty() || old < VERSION;
        // Roll back before copying so the backup captures the pre-change schema.
        snapshot.rollback().await?;
        let backed_up = upgrade && !tables.is_empty();
        if backed_up {
            let stamp = now(c).await?;
            let (marker_path, content) = backup_schema(c, dir, &stamp, old).await?;
            // A v2 upgrade must keep a verified safety copy even if later steps fail.
            create(&marker_path).and_then(|mut file| {
                file.write_all(content.as_bytes())?;
                file.sync_all()?;
                Ok(())
            })?;
            if prune(dir).await.is_err() {
                tracing::warn!("Schema backup written; verification or cleanup stopped");
            }
        }
        if !repairs.is_empty() {
            let mut tx = c.begin().await?;
            let locked: i64 = sqlx::query_scalar("PRAGMA main.data_version").fetch_one(&mut *tx).await?;
            if locked != revision {
                return Err(invalid("Concurrent database change during migration"));
            }
            for sql in repairs {
                sqlx::query(&sql).execute(&mut *tx).await?;
            }
            if !v2_repairs(&mut tx).await?.is_empty() {
                return Err(invalid("Incomplete schema v2 repair"));
            }
            tx.commit().await?;
        }
        if upgrade {
            meta(c, "backupSchemaVersion", &VERSION.to_string()).await?;
        }
        // Retry stale backup cleanup on every boot, not only when a schema upgrade runs.
        if !backed_up && prune(dir).await.is_err() {
            tracing::warn!("Schema verification or cleanup stopped");
        }
        return Ok(true);
    }
    let extra_tables = tables.iter().any(|n| !TABLES.iter().any(|(t, _, _)| n.as_str() == *t));
    if extra_tables {
        // Only inert extension tables may coexist with a complete Node schema.
        let unsafe_objects: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM main.pragma_table_list WHERE schema='main' AND type IN ('virtual','shadow','view')) OR EXISTS(SELECT 1 FROM main.sqlite_master WHERE type='trigger')",
        ).fetch_one(&mut *snapshot).await?;
        if current != 1 || unsafe_objects { return Err(invalid("Unexpected database schema")); }
        let linked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM main.sqlite_master AS t JOIN pragma_foreign_key_list(t.name) AS f WHERE t.type='table')",
        ).fetch_one(&mut *snapshot).await?;
        if linked { return Err(invalid("Unexpected database relations")); }
    }
    if extra_tables && !TABLES.iter().all(|(table, _, _)| tables.iter().any(|n| n == table)) {
        return Err(invalid("Unexpected database schema"));
    }
    for &(table, extra, _) in V2_EXTENSIONS {
        let names = columns(&mut snapshot, table).await?;
        if extra.iter().any(|(key, _)| names.iter().any(|s| s.eq_ignore_ascii_case(key))) {
            return Err(invalid("Unexpected v2 columns in older schema"));
        }
    }
    snapshot.commit().await?;
    let stamp = now(c).await?;
    let marker = dir.join(MARKER);
    let marked = check(&marker, false)?;
    async fn has_data(c: &mut SqliteConnection, tables: &[String]) -> Result<bool> {
        for &(table, _, _) in TABLES {
            if table == "_meta" || !tables.iter().any(|name| name == table) {
                continue;
            }
            let occupied: bool = sqlx::query_scalar(&format!("SELECT EXISTS(SELECT 1 FROM {table})"))
                .fetch_one(&mut *c)
                .await?;
            if occupied {
                return Ok(true);
            }
        }
        Ok(false)
    }
    fn has_legacy_json(path: &Path) -> Result<bool> {
        if !check(path, false)? {
            return Ok(false);
        }
        use serde::de::{Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

        struct LegacyTruthy;
        impl<'de> Visitor<'de> for LegacyTruthy {
            type Value = bool;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON value")
            }
            fn visit_unit<E>(self) -> std::result::Result<bool, E> {
                Ok(false)
            }
            fn visit_bool<E>(self, value: bool) -> std::result::Result<bool, E> {
                Ok(value)
            }
            fn visit_i64<E>(self, value: i64) -> std::result::Result<bool, E> {
                Ok(value != 0)
            }
            fn visit_u64<E>(self, value: u64) -> std::result::Result<bool, E> {
                Ok(value != 0)
            }
            fn visit_f64<E>(self, value: f64) -> std::result::Result<bool, E> {
                Ok(value != 0.0)
            }
            fn visit_str<E>(self, value: &str) -> std::result::Result<bool, E> {
                Ok(!value.is_empty())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<bool, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(true)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<bool, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(true)
            }
        }

        let reader = std::io::BufReader::new(fs::File::open(path)?);
        let mut json = serde_json::Deserializer::from_reader(reader);
        match json.deserialize_any(LegacyTruthy).and_then(|truthy| {
            json.end()?;
            Ok(truthy)
        }) {
            Ok(truthy) => Ok(truthy),
            Err(e) if e.is_io() => Err(std::io::Error::from(e).into()),
            Err(e) if e.is_eof() => Err(invalid(
                "Incomplete legacy JSON: possible interrupted Node migration. Stopped without importing; verify manually",
            )),
            Err(_) => Err(invalid(
                "Invalid legacy JSON: possible interrupted Node migration. Stopped without importing; verify manually",
            )),
        }
    }
    // Node can stamp appVersion on a later boot without ever importing legacy JSON.
    if !marked
        && !values.contains_key("migratedAt")
        && values.get("schemaVersion").map(String::as_str) == Some("1")
        && (!values.contains_key("backupSchemaVersion") || old >= 1)
        && values.keys().all(|k| {
            matches!(k.as_str(), "schemaVersion" | "backupSchemaVersion" | "appVersion")
        })
        && !has_data(c, &tables).await?
    {
        for name in LEGACY {
            if has_legacy_json(&root.join(name))? {
                return Err(invalid(
                    "Possible interrupted Node JSON migration: empty data tables, legacy JSON present, no migratedAt or .migrated-from-json. Stopped without importing; verify manually",
                ));
            }
        }
    }
    // Open a complete Node database in place, without stamping versions or rebuilding indexes.
    if current == 1 && tables.len() >= TABLES.len() {
        let mut complete = true;
        for &(table, fields, _) in TABLES {
            let names = columns(c, table).await?;
            let no_limits = table == "apiKeys" && !names.iter().any(|name| matches!(name.as_str(), "limitType" | "limitValue" | "limitReset"));
            if !fields.iter().all(|(key, _)| names.iter().any(|name| name == key)
                || table == "apiKeys" && matches!(*key, "note" | "expiresAt")
                || table == "apiKeys" && matches!(*key, "accessRestricted" | "accessAllow")
                    && !names.iter().any(|n| matches!(n.as_str(), "accessRestricted" | "accessAllow"))
                || no_limits && matches!(*key, "limitType" | "limitValue" | "limitReset")) {
                complete = false;
                break;
            }
        }
        if complete {
            let latest: i64 = sqlx::query_scalar("PRAGMA main.data_version").fetch_one(&mut *c).await?;
            if latest != revision { return Ok(false); }
            return Ok(true);
        }
    }
    if extra_tables { return Err(invalid("Cannot migrate database with extension tables")); }
    // A legacy database must never gain a permissive default for a missing policy field.
    if current == 1 {
        for &(table, fields, _) in TABLES {
            if !tables.iter().any(|name| name == table) { continue; }
            let names = columns(c, table).await?;
            for &(key, ty) in fields {
                if names.iter().any(|name| name == key) { continue; }
                if ty.contains("PRIMARY KEY") || ty.contains("UNIQUE") || ty.contains("NOT NULL")
                    || schema::requires_existing_value(table,key)
                { return Err(invalid("Legacy database requires explicit schema synchronization")); }
            }
        }
    }
    let mut legacy = HashMap::new();
    let mut backup_dir = None;
    let mut pending = Vec::new();
    let mut json_files = std::collections::BTreeMap::new();
    if !tables.is_empty() && (old < VERSION || current == 1) {
        let (marker_path, content) = backup_schema(c, dir, &stamp, old).await?;
        pending.push((marker_path, content));
    }
    // A filesystem marker must never outlive the WAL commit it represents.
    let durable = !marked && values.is_empty();
    if durable {
        sqlx::query("PRAGMA main.synchronous=FULL").execute(&mut *c).await?;
    }
    let mut tx = c.begin_with("BEGIN IMMEDIATE").await?;
    // Another connection may have upgraded the schema during backup.
    let locked_revision: i64 = sqlx::query_scalar("PRAGMA main.data_version")
        .fetch_one(&mut *tx)
        .await?;
    if locked_revision != revision {
        if tables.is_empty() && values.is_empty() {
            // Another first start committed the schema while we waited for the writer lock.
            tx.rollback().await?;
            if durable {
                sqlx::query("PRAGMA main.synchronous=NORMAL").execute(&mut *c).await?;
            }
            return Ok(false);
        }
        return Err(invalid("Concurrent database change during migration"));
    }
    let fresh = values.is_empty() && !marked && !has_data(&mut tx, &tables).await?;
    if fresh {
        for name in LEGACY {
            let file = root.join(name);
            if !check(&file, false)? {
                continue;
            }
            let raw = fs::read_to_string(file)?;
            let mut data = parse(&raw)?;
            if name == "db.json" {
                if let Some(rows) = data.get_mut("providerConnections").and_then(Value::as_array_mut) {
                    if rows.iter().any(|row| row["priority"].is_f64()) {
                        repos::normalize_priorities(raw.as_bytes(), rows)
                            .ok_or_else(|| invalid("Invalid legacy provider priority"))?;
                    }
                }
            }
            if name == "usage.json" && data["totalRequestsLifetime"].is_f64() {
                let n = lifetime_count(&raw).ok_or_else(|| invalid("Invalid lifetime request count"))?;
                data["totalRequestsLifetime"] = Value::from(n);
            }
            if backup_dir.is_none() {
                backup_dir = Some(backup_path(dir, "migrate-from-json", &stamp)?);
            }
            if let Some(dest) = &backup_dir {
                let mut copy = create(&dest.join(name))?;
                copy.write_all(raw.as_bytes())?;
                copy.sync_all()?;
                json_files.insert(name, fingerprint(raw.as_bytes())?);
            }
            legacy.insert(name, data);
        }
    }
    if let Some(dest) = backup_dir {
        pending.push((dest.join(COMPLETE), manifest(&dest, &json_files)?));
    }
    for &(table, cols, indexes) in TABLES {
        sqlx::query(&format!(
            "CREATE TABLE IF NOT EXISTS {table} ({})",
            definition(table, cols)
        ))
        .execute(&mut *tx)
        .await?;
        let names = columns(&mut tx, table).await?;
        for &(key, ty) in cols {
            if !names.iter().any(|s| s == key) {
                sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN {key} {ty}"))
                    .execute(&mut *tx)
                    .await?;
            }
        }
        for idx in indexes {
            sqlx::query(idx).execute(&mut *tx).await?;
        }
    }
    let mut migrated = values.get("migratedAt").cloned();
    if !legacy.is_empty() {
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM _meta")
            .fetch_one(&mut *tx)
            .await?;
        if n != 0 {
            return Err(invalid("Concurrent migration"));
        }
        for (name, data) in legacy {
            import(&mut tx, name, &data, &stamp).await?;
        }
        meta(&mut tx, "migratedAt", &stamp).await?;
        migrated = Some(stamp);
    }
    for (key, v) in [
        ("schemaVersion", "1"),
        ("backupSchemaVersion", &VERSION.to_string()),
    ] {
        if values.get(key).map(String::as_str) != Some(v) {
            meta(&mut tx, key, v).await?;
        }
    }
    let stored: Option<String> = sqlx::query_scalar("SELECT value FROM _meta WHERE key='appVersion'")
        .fetch_optional(&mut *tx)
        .await?;
    if stored.as_deref().is_none_or(|v| {
        release(v)
            .zip(release(CLI_VERSION))
            .is_some_and(|(old, current)| old < current)
    }) {
        meta(&mut tx, "appVersion", CLI_VERSION).await?;
    }
    tx.commit().await?;
    if durable {
        sqlx::query("PRAGMA main.synchronous=NORMAL").execute(&mut *c).await?;
    }
    // The committed metadata prevents re-import even if filesystem maintenance fails.
    if !marked && let Some(date) = migrated {
        pending.push((marker, date));
    }
    let mut complete = true;
    for (path, content) in pending {
        let result = create(&path).and_then(|mut file| {
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
            Ok(())
        });
        if result.is_err() {
            complete = false;
            tracing::warn!("Migration committed; marker write failed, preserving all backups");
        }
    }
    if complete && prune(dir).await.is_err() {
        tracing::warn!("Migration committed; backup verification or cleanup stopped");
    }
    Ok(true)
}
// Recover the last top-level token from validated JSON before f64 rounding can change it.
fn lifetime_count(raw: &str) -> Option<i64> {
    let mut rest = raw.trim_start().strip_prefix('{')?.trim_start();
    let mut token = None;
    while !rest.starts_with('}') {
        let mut keys = serde_json::Deserializer::from_str(rest).into_iter::<String>();
        let key = keys.next()?.ok()?;
        rest = rest[keys.byte_offset()..].trim_start().strip_prefix(':')?.trim_start();
        let mut values = serde_json::Deserializer::from_str(rest).into_iter::<serde::de::IgnoredAny>();
        values.next()?.ok()?;
        let (value, tail) = rest.split_at(values.byte_offset());
        if key == "totalRequestsLifetime" {
            token = Some(value);
        }
        rest = tail.trim_start().trim_start_matches(',').trim_start();
    }
    let number = token?;
    let (mantissa, exponent) = number.split_once(['e', 'E']).unwrap_or((number, "0"));
    let digits = mantissa.replace('.', "");
    let significant = digits.trim_start_matches('-').trim_start_matches('0');
    if significant.is_empty() {
        return Some(0);
    }
    if mantissa.starts_with('-') {
        return None;
    }
    let fraction = mantissa.split_once('.').map_or(0, |(_, part)| part.len());
    let core = significant.trim_end_matches('0');
    let zeros = exponent.parse::<i64>().ok()?
        .checked_sub(i64::try_from(fraction).ok()?)?
        .checked_add(i64::try_from(significant.len() - core.len()).ok()?)?;
    core.parse::<i64>().ok()?.checked_mul(10i64.checked_pow(u32::try_from(zeros).ok()?)?)
}
fn list<'a>(data: &'a Value, key: &str) -> Result<&'a [Value]> {
    match &data[key] {
        Value::Null => Ok(&[]),
        v if matches!(key, "combos" | "models" | "history" | "customModels")
            && (v == false || v.as_str() == Some("") || v.as_f64() == Some(0.0)) => Ok(&[]),
        Value::Array(a) => Ok(a),
        _ => Err(invalid("Expected array in legacy data")),
    }
}
async fn kv(c: &mut SqliteConnection, scope: &str, key: &str, v: &Value) -> Result<()> {
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .bind(scope)
        .bind(key)
        .bind(v.to_string())
        .execute(c)
        .await?;
    Ok(())
}
fn keep_header(name: &str) -> bool {
    if name.eq_ignore_ascii_case("x-token-count") {
        return true;
    }
    let normalized: String = name
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .map(|b| b.to_ascii_lowercase() as char)
        .collect();
    !normalized.is_empty()
        && !["authorization", "apikey", "cookie", "token", "secret", "password",
            "credential", "signature", "sessionid", "accesskey", "privatekey", "xauth"]
            .iter()
            .any(|part| normalized.contains(*part))
}

fn sanitize_header_value(name: &str, value: &mut Value) {
    let collection = name.eq_ignore_ascii_case("headers");
    match value {
        Value::Object(map) => {
            map.retain(|key, _| keep_header(key));
            for (key, child) in map.iter_mut() {
                sanitize_header_value(key, child);
            }
        }
        Value::Array(entries) if collection || !entries.iter().all(Value::is_string) => {
            entries.retain_mut(|entry| {
                let Some(pair) = entry.as_array_mut() else {
                    return false;
                };
                let [Value::String(key), child] = pair.as_mut_slice() else {
                    return false;
                };
                if !keep_header(key) {
                    return false;
                }
                sanitize_header_value(key, child);
                true
            });
        }
        Value::Null => (),
        _ if collection => *value = json!({}),
        _ => (),
    }
}

fn credential_header(name: &str, http: bool) -> bool {
    let name = name.trim();
    if http && name.eq_ignore_ascii_case("token") {
        return true;
    }
    if !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
        return false;
    }
    let lower = name.to_ascii_lowercase().replace('_', "-");
    matches!(
        lower.as_str(),
        "authorization" | "proxyauthorization" | "cookie" | "setcookie" | "apikey"
            | "xapikey" | "x-auth-key" | "accesstoken" | "refreshtoken" | "authtoken"
    ) || [
        "-authorization", "-cookie", "-token", "-apikey", "-api-key", "-access-key",
        "-private-key", "-secret", "-password", "-credential", "-signature", "-session-id",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
        || matches!(lower.as_str(), "api-key" | "access-key" | "private-key" | "session-id" | "x-auth")
}

fn credential_line(text: &str, http: bool) -> bool {
    text.lines().any(|line| {
        line.split_once(':').is_some_and(|(name, value)| {
            credential_header(name, http) && !value.trim().is_empty()
        })
    })
}

fn sanitize_detail_headers(value: &mut Value) {
    for field in ["request", "providerRequest", "providerResponse", "response"] {
        let Some(Value::Object(envelope)) = value.get_mut(field) else {
            continue;
        };
        for (key, headers) in envelope.iter_mut() {
            if !key.eq_ignore_ascii_case("headers") {
                continue;
            }
            if ["name", "key"].iter().any(|key| {
                headers.get(*key).and_then(Value::as_str).is_some_and(|name| !keep_header(name))
            }) {
                headers.take();
                continue;
            }
            sanitize_header_value("headers", headers);
        }
    }

    // Nested headers can describe table columns; inspect entries, not their descendants.
    fn filter_entry(entry: &mut Value, http: bool) {
        if let Value::Object(fields) = entry {
            fields.retain(|key, _| !credential_header(key, http));
            if ["name", "key"].iter().any(|key| {
                fields.get(*key).and_then(Value::as_str).is_some_and(|name| credential_header(name, http))
            }) {
                fields.remove("value");
            }
        }
    }

    fn visit(value: &mut Value, parent: &str) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(|item| visit(item, parent)),
            Value::Object(fields) => {
                // Only the immediate envelope identifies HTTP headers, never its body.
                let http = ["http", "request", "response", "providerRequest", "providerResponse",
                    "httpRequest", "httpResponse", "clientRawRequest"]
                    .iter().any(|name| parent.eq_ignore_ascii_case(name))
                    || (!parent.eq_ignore_ascii_case("body") && (
                        fields.get("method").is_some_and(Value::is_string)
                            && ["url", "path"].iter().any(|key| fields.get(*key).is_some_and(Value::is_string))
                        || ["status", "statusCode"].iter().any(|key| {
                            matches!(fields.get(*key).and_then(Value::as_u64), Some(100..=599))
                        })
                    ));
                for (key, child) in fields.iter_mut() {
                    if key.eq_ignore_ascii_case("headers") {
                        match child {
                            Value::Array(items) => items.retain_mut(|item| match item {
                                Value::Array(pair) => !matches!(pair.as_slice(), [Value::String(name), _] if credential_header(name, http)),
                                Value::String(line) => !credential_line(line, http),
                                _ => {
                                    filter_entry(item, http);
                                    true
                                }
                            }),
                            Value::String(text) if credential_line(text, http) => *child = Value::Null,
                            _ => filter_entry(child, http),
                        }
                    }
                    visit(child, key);
                }
            }
            _ => (),
        }
    }
    visit(value, "");
}

fn redact_reasoning(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(redact_reasoning),
        Value::Object(fields) => {
            let private_data = matches!(
                fields.get("type").and_then(Value::as_str),
                Some("redacted_thinking" | "reasoning.encrypted")
            );
            for (key, value) in fields.iter_mut() {
                let private = match key.as_str() {
                    "reasoning_signature" | "reasoning_opaque" | "encrypted_content"
                    | "thought_signature" | "thoughtSignature" | "signature"
                    | "reasoning_encrypted_content" | "redactedContent" | "reasoningOpaque"
                    | "reasoningEncryptedContent" | "redactedData" => true,
                    "data" => private_data,
                    "id" | "tool_call_id" | "call_id" => value
                        .as_str()
                        .is_some_and(|id| id.contains("__thought__")),
                    _ => false,
                };
                if private {
                    *value = json!("[redacted]");
                } else {
                    redact_reasoning(value);
                }
            }
        }
        _ => (),
    }
}

// Node passes numeric text to SQLite, whose affinity keeps integral text and REAL fractions.
fn string_priority(text: &str) -> Value {
    repos::parse_priority_text(text).unwrap_or(Value::Null)
}
pub(super) async fn restore_keys(c: &mut SqliteConnection, rows: &[Value]) -> Result<()> {
    let stamp = now(c).await?;
    let data = json!({"apiKeys":rows});
    import(c, "db.json", &data, &stamp).await
}

async fn import(c: &mut SqliteConnection, name: &str, data: &Value, stamp: &str) -> Result<()> {
    let scopes: &[(&str, &str)] = match name {
        "db.json" => {
            if !data["settings"].is_null() {
                if !data["settings"].is_object() {
                    return Err(invalid("Invalid settings"));
                }
                let mut settings = data["settings"].clone();
                super::repos::clear_password_inputs(&mut settings);
                sqlx::query("INSERT INTO settings(id,data) VALUES(1,?)")
                    .bind(settings.to_string())
                    .execute(&mut *c)
                    .await?;
            }
            for table in [
                "providerConnections",
                "providerNodes",
                "proxyPools",
                "apiKeys",
                "combos",
            ] {
                let rows = list(data, table)?;
                if rows.is_empty() { continue; }
                let mut insert_key = String::new();
                let mut has_note = false;
                let mut has_expiry = false;
                let mut has_scope = false;
                let mut has_limit = false;
                if table == "apiKeys" {
                    let names = columns(c, table).await?;
                    has_note = names.iter().any(|name| name == "note");
                    has_expiry = names.iter().any(|name| name == "expiresAt");
                    has_scope = names.iter().any(|name| name == "accessRestricted");
                    if has_scope != names.iter().any(|name| name == "accessAllow") {
                        return Err(invalid("Incomplete API key access columns"));
                    }
                    has_limit = match names.iter().filter(|name| matches!(name.as_str(), "limitType" | "limitValue" | "limitReset")).count() {
                        0 => false,
                        3 => true,
                        _ => return Err(invalid("Incomplete API key quota columns")),
                    };
                    let mut fields = vec!["id", "key", "name", "machineId", "isActive", "createdAt"];
                    if has_expiry { fields.push("expiresAt"); }
                    if has_scope { fields.extend(["accessRestricted", "accessAllow"]); }
                    if has_note { fields.push("note"); }
                    if has_limit { fields.extend(["limitType", "limitValue", "limitReset"]); }
                    insert_key = format!("INSERT INTO apiKeys({}) VALUES({})", fields.join(","), vec!["?"; fields.len()].join(","));
                }
                for row in rows {
                    required(row, "id")?;
                    let mut v = row.clone();
                    for key in ["createdAt", "updatedAt"] {
                        if text(&v, key).is_none() {
                            v[key] = json!(stamp);
                        }
                    }
                    if matches!(table, "providerConnections" | "proxyPools" | "apiKeys") {
                        v["isActive"] = json!(v["isActive"] != false);
                    }
                    match table {
                        "providerConnections" => {
                            if text(&v, "authType").is_none() {
                                v["authType"] = json!("oauth");
                            }
                            // Node's `|| null` runs before SQLite converts numeric strings.
                            v["priority"] = match &row["priority"] {
                                Value::Null => Value::Null,
                                Value::String(s) if s.trim().is_empty() => Value::Null,
                                Value::String(s) => string_priority(s),
                                Value::Number(n) if n.as_f64() == Some(0.0) => Value::Null,
                                Value::Number(n) => match n.as_i64() {
                                    Some(priority) => json!(priority),
                                    None => repos::numeric_priority(
                                        n.as_f64()
                                            .filter(|number| number.is_finite())
                                            .ok_or_else(|| invalid("Invalid legacy provider priority"))?,
                                    )
                                    .ok_or_else(|| invalid("Invalid legacy provider priority"))?,
                                },
                                _ => return Err(invalid("Invalid legacy provider priority")),
                            };
                            repos::store(c, &v, false).await?;
                        }
                        "providerNodes" | "proxyPools" => {
                            let node = table == "providerNodes";
                            let extra = repos::remaining(
                                &v,
                                if node {
                                    &["id", "type", "name", "createdAt", "updatedAt"]
                                } else {
                                    &["id", "isActive", "testStatus", "createdAt", "updatedAt"]
                                },
                            )?;
                            let q = if node {
                                sqlx::query("INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?)").bind(text(&v,"id")).bind(text(&v,"type")).bind(text(&v,"name"))
                            } else {
                                sqlx::query("INSERT INTO proxyPools(id,isActive,testStatus,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?)").bind(text(&v,"id")).bind(v["isActive"]==true).bind(text(&v,"testStatus").unwrap_or("unknown"))
                            };
                            q.bind(extra)
                                .bind(text(&v, "createdAt"))
                                .bind(text(&v, "updatedAt"))
                                .execute(&mut *c)
                                .await?;
                        }
                        "apiKeys" => {
                            if ["quota", "tokenLimit", "usedTokens", "allowedModels", "limitType", "limitValue", "limitReset", "accessRestricted", "accessAllow"]
                                .iter().any(|k| !row[*k].is_null())
                            {
                                return Err(invalid("Ambiguous legacy key policy"));
                            }
                            repos::validate_import_access(row)?;
                            let restricted = row["access"]["restricted"] == true;
                            let allow = if restricted {
                                repos::normalized_access(list(&row["access"], "allow")?)
                            } else { Vec::new() };
                            let limit = &row["limit"];
                            if !limit.is_null() {
                                let max = match limit["type"].as_str() {
                                    Some("tokens") => MAX_TOKENS,
                                    Some("usd") => MAX_USD,
                                    _ => return Err(invalid("Invalid legacy limit type")),
                                };
                                if !matches!(limit["reset"].as_str(), Some("never" | "daily" | "weekly" | "monthly"))
                                    || !limit["value"].as_f64().is_some_and(|n| n.is_finite() && n > 0.0
                                        && n <= max as f64 && (limit["type"] != "tokens" || n.fract() == 0.0))
                                { return Err(invalid("Invalid legacy key limit")); }
                            }
                            let active = match row.get("isActive") {
                                None | Some(Value::Bool(true)) => true,
                                Some(Value::Bool(false)) => false,
                                Some(n) if n.as_i64() == Some(0) => false,
                                Some(n) if n.as_i64() == Some(1) => true,
                                _ => return Err(invalid("Invalid legacy key status")),
                            };
                            let expires_at = match &row["expiresAt"] {
                                Value::Null => None,
                                Value::String(s) if s.is_empty() => None,
                                Value::String(s) => Some(
                                    crate::proxy::key_expiry_iso(s)
                                        .ok_or_else(|| invalid("Invalid legacy key expiry"))?,
                                ),
                                _ => return Err(invalid("Invalid legacy key expiry")),
                            };
                            if !has_expiry && expires_at.is_some() || !has_scope && restricted {
                                return Err(invalid("Database cannot preserve API key restrictions"));
                            }
                            if !has_limit && !limit.is_null() {
                                return Err(invalid("Database cannot preserve key quota"));
                            }
                            if !row["note"].is_null() && (!row["note"].is_string() || !has_note && row["note"] != "") {
                                return Err(invalid("Database cannot preserve key note"));
                            }
                            let mut query = sqlx::query(&insert_key)
                                .bind(text(&v, "id"))
                                .bind(required(&v, "key")?)
                                .bind(text(&v, "name"))
                                .bind(text(&v, "machineId"))
                                .bind(active)
                                .bind(text(&v, "createdAt"));
                            if has_expiry { query = query.bind(expires_at); }
                            if has_scope { query = query.bind(restricted).bind(json!(allow).to_string()); }
                            if has_note { query = query.bind(text(&v, "note")); }
                            if has_limit {
                                query = query.bind(limit["type"].as_str())
                                    .bind(limit["value"].as_f64())
                                    .bind(limit["reset"].as_str());
                            }
                            query.execute(&mut *c)
                                .await?;
                        }
                        _ => {
                            sqlx::query("INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) VALUES(?,?,?,?,?,?)").bind(text(&v,"id")).bind(required(&v,"name")?).bind(text(&v,"kind")).bind(json!(list(&v,"models")?).to_string()).bind(text(&v,"createdAt")).bind(text(&v,"updatedAt")).execute(&mut *c).await?;
                        }
                    }
                }
            }
            for m in list(data, "customModels")? {
                let key = format!(
                    "{}|{}|{}",
                    required(m, "providerAlias")?,
                    required(m, "id")?,
                    text(m, "type").unwrap_or("llm")
                );
                kv(c, "customModels", &key, m).await?;
            }
            &[
                ("modelAliases", "modelAliases"),
                ("mitmAlias", "mitmAlias"),
                ("pricing", "pricing"),
            ]
        }
        "usage.json" => {
            for entry in list(data, "history")? {
                let mut normalized;
                let mut e = entry;
                let empty = |v: &Value| {
                    v == false || v.as_str() == Some("") || v.as_f64() == Some(0.0)
                };
                if entry["status"].is_number() || empty(&entry["tokens"])
                    || entry["cost"] == false || entry["cost"].as_str() == Some("")
                {
                    normalized = entry.clone();
                    if let Value::Number(status) = &entry["status"]
                        && status.as_f64() != Some(0.0)
                    {
                        normalized["status"] = Value::String(status.to_string());
                    }
                    if empty(&entry["tokens"]) {
                        normalized["tokens"] = json!({});
                    }
                    if empty(&entry["cost"]) {
                        normalized["cost"] = json!(0);
                    }
                    e = &normalized;
                }
                usage::history(c, e, text(e, "timestamp").unwrap_or(stamp), false).await?;
            }
            let lifetime = &data["totalRequestsLifetime"];
            if lifetime.is_number() {
                let n = lifetime.as_i64().filter(|n| *n >= 0)
                    .ok_or_else(|| invalid("Invalid lifetime request count"))?;
                meta(c, "totalRequestsLifetime", &n.to_string()).await?;
            }
            &[("dailySummary", "usageDaily")]
        }
        "disabledModels.json" => &[("disabled", "disabledModels")],
        "request-details.json" => {
            let Some(records) = data["records"].as_array() else {
                return Ok(());
            };
            for r in records {
                let id = required(r, "id")?;
                let mut record = r.clone();
                if let Some(fields) = record.as_object_mut() {
                    fields.retain(|key, _| !credential_header(key, true));
                    for (key, value) in fields.iter_mut() {
                        if key.eq_ignore_ascii_case("headers") {
                            sanitize_header_value("headers", value);
                        }
                    }
                }
                sanitize_detail_headers(&mut record);
                redact_reasoning(&mut record);
                if record["id"] != r["id"] {
                    return Err(invalid("Invalid legacy request identifier"));
                }
                sqlx::query("INSERT OR REPLACE INTO requestDetails(id,timestamp,provider,model,connectionId,status,data) VALUES(?,?,?,?,?,?,?)")
                    .bind(id)
                    .bind(text(r, "timestamp").unwrap_or(stamp))
                    .bind(text(r, "provider"))
                    .bind(text(r, "model"))
                    .bind(text(r, "connectionId"))
                    .bind(match &r["status"] {
                        Value::Number(n) if n.as_f64() != Some(0.0) => Some(n.to_string()),
                        _ => text(r, "status").map(str::to_owned),
                    })
                    .bind(record.to_string())
                    .execute(&mut *c)
                    .await?;
            }
            &[]
        }
        _ => return Err(invalid("Unknown legacy file")),
    };
    for &(field, scope) in scopes {
        if data[field].is_null() {
            continue;
        }
        for (k, v) in data[field]
            .as_object()
            .ok_or_else(|| invalid("Expected legacy map"))?
        {
            if scope == "usageDaily" {
                sqlx::query("INSERT INTO usageDaily(dateKey,data) VALUES(?,?)")
                    .bind(k)
                    .bind(v.to_string())
                    .execute(&mut *c)
                    .await?;
            } else {
                match (scope, v) {
                    ("disabledModels", Value::Null) => kv(c, scope, k, &json!([])).await?,
                    ("mitmAlias" | "pricing", Value::Null) => kv(c, scope, k, &json!({})).await?,
                    _ => kv(c, scope, k, v).await?,
                }
            }
        }
    }
    Ok(())
}
