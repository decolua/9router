use super::*;
use sqlx::{
    TypeInfo, ValueRef,
    sqlite::{Sqlite, SqliteArgumentValue, SqliteRow, SqliteTypeInfo},
};
fn merge(v: &mut Value, patch: &Value) -> Result<()> {
    let fields = patch
        .as_object()
        .ok_or_else(|| invalid("Expected object patch"))?;
    v.as_object_mut()
        .ok_or_else(|| invalid("Expected stored object"))?
        .extend(fields.clone());
    Ok(())
}
fn legacy_prompt(system: &Value) -> Value {
    match system.as_str().filter(|s| !s.is_empty()) {
        Some(s) => json!({"active":"Default","presets":[{"name":"Default","system":s,"pairs":[]}]}),
        None => json!({"active":"","presets":[]}),
    }
}
fn defaults(raw: &Value) -> Result<Value> {
    let mut v = parse(include_str!("defaults.json"))?;
    if let Ok(url) = std::env::var("HEADROOM_URL") {
        if !url.is_empty() {
            v["headroomUrl"] = json!(url);
        }
    }
    merge(&mut v, raw)?;
    clear_password_inputs(&mut v);
    if v["authMode"] == "oidc" && v["ssoType"] == "saml" { v["authMode"] = json!("sso"); }
    if let Some(caps) = v["capacityAdapter"].as_object_mut() {
        for cap in caps.values_mut() {
            if let Some(models) = cap.get_mut("models").and_then(Value::as_array_mut) {
                for m in models {
                    if *m == "oc/mimo-v2.5-free" {
                        *m = json!("oc/mimo-v2.6-flash-free");
                    }
                }
            }
        }
    }
    let config = &v["customPromptConfig"];
    if let Some(presets) = config["presets"].as_array() {
        let system = presets
            .iter()
            .find(|p| p["name"] == config["active"])
            .and_then(|p| p["system"].as_str())
            .unwrap_or("")
            .to_owned();
        v["customPrompt"] = json!(system);
    } else {
        v["customPromptConfig"] = legacy_prompt(&v["customPrompt"]);
    }
    Ok(v)
}
const PASSWORD_VERSION: &str = "dashboardPasswordVersion";

pub(crate) async fn password_version(c: &mut SqliteConnection) -> Result<Option<String>> {
    sqlx::query_scalar("SELECT value FROM _meta WHERE key=?").bind(PASSWORD_VERSION).fetch_optional(c).await
}

async fn rotate_password_version(c: &mut SqliteConnection) -> Result<()> {
    sqlx::query("INSERT INTO _meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(PASSWORD_VERSION).bind(uuid::Uuid::new_v4().to_string()).execute(c).await?;
    Ok(())
}

pub(super) fn clear_password_inputs(settings: &mut Value) -> bool {
    let Some(fields) = settings.as_object_mut() else { return false; };
    let current = fields.remove("currentPassword");
    fields.remove("newPassword").is_some() || current.is_some()
}

pub(super) async fn clean_stored_settings(c: &mut SqliteConnection) -> Result<()> {
    let mut settings = raw(c).await?;
    if clear_password_inputs(&mut settings) { save_settings(c, &settings).await?; }
    Ok(())
}

async fn raw(c: &mut SqliteConnection) -> Result<Value> {
    let s: Option<String> = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
        .fetch_optional(c)
        .await?;
    parse(s.as_deref().unwrap_or("{}"))
}
pub async fn get_settings(pool: &SqlitePool) -> Result<Value> {
    defaults(&raw(&mut *pool.acquire().await?).await?)
}
pub(crate) const PING_PROVIDERS: [(&str, &str); 2] = [("claude", "claudeAutoPing"), ("codex", "codexAutoPing")];
const PING_SELECTIONS: &str = "autoPingSelections";

pub(crate) fn ping_selection<'a>(settings: &'a Value, key: &str, id: &str) -> Option<&'a str> {
    settings[PING_SELECTIONS][key][id].as_str().filter(|s| uuid::Uuid::parse_str(s).is_ok())
}

async fn forget_ping(c: &mut SqliteConnection, id: &str) -> Result<()> {
    let mut settings = raw(c).await?;
    let mut changed = false;
    let deleted = lookup(c, id).await?.is_none();
    for (_, key) in PING_PROVIDERS {
        for field in ["connections", "schedules"] {
            if let Some(map) = settings.get_mut(key).and_then(|v| v.get_mut(field)).and_then(Value::as_object_mut) {
                // Node can run exported preferences without a selection, so retain only inert values on deletion.
                let inactive = deleted && map.get(id).is_some_and(|entry| match field {
                    "connections" => entry == false,
                    "schedules" => entry["enabled"] == false,
                    _ => false,
                });
                if !inactive {
                    changed |= map.remove(id).is_some();
                }
            }
        }
        if let Some(map) = settings.get_mut(PING_SELECTIONS).and_then(|v| v.get_mut(key)).and_then(Value::as_object_mut) {
            changed |= map.remove(id).is_some();
        }
    }
    if changed { save_settings(c, &settings).await?; }
    Ok(())
}

// Only merge the selection whose displayed connection version was checked under the writer lock.
pub(crate) async fn save_ping(pool: &SqlitePool, key: &str, id: &str, version: &str, config: &Value) -> Result<Option<Value>> {
    let Some((provider, _)) = PING_PROVIDERS.into_iter().find(|(_, k)| *k == key) else { return Ok(None) };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(row) = lookup(&mut tx, id).await? else { return Ok(None) };
    if row["provider"] != provider || row["authType"] != "oauth" || version.trim().is_empty()
        || row["updatedAt"] != version { return Ok(None); }
    let mut settings = raw(&mut tx).await?;
    let confirmed = ping_selection(&settings, key, id).is_some();
    for field in ["connections", "schedules"] {
        if !settings[key].is_null() && !settings[key].is_object()
            || !settings[key][field].is_null() && !settings[key][field].is_object() {
            return Err(invalid("Invalid stored auto-ping settings"));
        }
        if let Some(entry) = config[field].get(id) {
            settings[key][field][id] = entry.clone();
        } else if !confirmed && let Some(entries) = settings[key][field].as_object_mut() {
            // A partial save must not activate an unconfirmed trigger from an old database.
            entries.remove(id);
        }
    }
    if !settings[PING_SELECTIONS].is_null() && !settings[PING_SELECTIONS].is_object()
        || !settings[PING_SELECTIONS][key].is_null() && !settings[PING_SELECTIONS][key].is_object() {
        return Err(invalid("Invalid stored auto-ping selections"));
    }
    settings[PING_SELECTIONS][key][id] = json!(uuid::Uuid::new_v4().to_string());
    save_settings(&mut tx, &settings).await?;
    let saved = defaults(&settings)?;
    tx.commit().await?;
    Ok(Some(saved))
}

pub async fn update_settings(pool: &SqlitePool, patch: &Value) -> Result<Value> {
    update_preferences(pool, patch, false).await
}

const MAX_HEADROOM_URL_BYTES: usize = 2048;

pub(crate) fn headroom_url(raw: &str) -> Option<url::Url> {
    let text = raw.trim();
    if text.len() > MAX_HEADROOM_URL_BYTES || text.contains(['\\', '?', '#', '@'])
        || text.chars().any(|c| c.is_whitespace() || c.is_control())
        || text.split_once("://").is_none_or(|(_, host)| host.is_empty() || host.starts_with('/'))
    {
        return None;
    }
    let mut url = url::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() || url.port() == Some(0)
        || !url.username().is_empty() || url.password().is_some() || url.as_str().len() > MAX_HEADROOM_URL_BYTES
    {
        return None;
    }
    let path = url.path().trim_end_matches('/').to_owned();
    let lower = path.to_ascii_lowercase();
    if ["%2f", "%5c", "%00", "%0a", "%0d"].iter().any(|part| lower.contains(part)) {
        return None;
    }
    url.set_path(&path);
    Some(url)
}

async fn save_headroom_approval(c: &mut SqliteConnection, value: &str) -> Result<()> {
    sqlx::query("INSERT INTO _meta(key,value) VALUES('approvedHeadroomUrl',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(value).execute(c).await?;
    Ok(())
}

pub(crate) async fn approve_headroom(pool: &SqlitePool, expected: &str) -> Result<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let settings = defaults(&raw(&mut tx).await?)?;
    let Some(url) = settings["headroomUrl"].as_str().and_then(headroom_url) else { return Ok(false) };
    if url.as_str().trim_end_matches('/') != expected { return Ok(false); }
    save_headroom_approval(&mut tx, expected).await?;
    tx.commit().await?;
    Ok(true)
}

pub(crate) async fn update_preferences(pool: &SqlitePool, patch: &Value, local: bool) -> Result<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut v = raw(&mut tx).await?;
    merge(&mut v, patch)?;
    clear_password_inputs(&mut v);
    if local && let Some(value) = patch["headroomUrl"].as_str() {
        save_headroom_approval(&mut tx, value).await?;
    }
    if patch.get("password").is_some() { rotate_password_version(&mut tx).await?; }
    if patch["customPrompt"].is_string() && patch["customPromptConfig"].is_null() {
        let active = v["customPromptConfig"]["active"].clone();
        if let Some(p) = v
            .pointer_mut("/customPromptConfig/presets")
            .and_then(Value::as_array_mut)
            .and_then(|ps| ps.iter_mut().find(|p| p.is_object() && p["name"] == active))
        {
            p["system"] = patch["customPrompt"].clone();
        } else {
            v["customPromptConfig"] = legacy_prompt(&patch["customPrompt"]);
        }
    }
    if !v["customPromptConfig"].is_null() {
        if let Some(obj) = v.as_object_mut() {
            obj.remove("customPrompt");
        }
    }
    save_settings(&mut tx, &v).await?;
    let result = defaults(&v)?;
    tx.commit().await?;
    Ok(result)
}
async fn save_settings(c: &mut SqliteConnection, v: &Value) -> Result<()> {
    sqlx::query("INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
        .bind(v.to_string())
        .execute(c)
        .await?;
    Ok(())
}
pub async fn compare_and_set_password(
    pool: &SqlitePool,
    expected_hash: &str,
    new_hash: &str,
) -> Result<bool> {
    if new_hash.is_empty() {
        return Err(invalid("Empty password hash"));
    }
    // Reserve the SQLite writer before reading, including when settings do not exist yet.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut v = raw(&mut tx).await?;
    let fields = v
        .as_object_mut()
        .ok_or_else(|| invalid("Expected stored object"))?;
    let current = match fields.get("password") {
        None | Some(Value::Null) => "",
        Some(Value::String(hash)) => hash.as_str(),
        _ => return Err(invalid("Invalid stored password type")),
    };
    if current != expected_hash {
        tx.rollback().await?;
        return Ok(false);
    }
    fields.insert("password".into(), json!(new_hash));
    rotate_password_version(&mut tx).await?;
    save_settings(&mut tx, &v).await?;
    tx.commit().await?;
    Ok(true)
}
#[cfg(test)]
mod password_races {
    use super::*;

    #[tokio::test]
    async fn only_one_writer_can_replace_the_same_password() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = crate::db::open(dir.path()).await?;
        let second = crate::db::open(dir.path()).await?;
        update_settings(&first, &json!({"password":"old","requireLogin":true})).await?;
        let patch = json!({"requireApiKey":true});
        let (left, right, _) = tokio::try_join!(
            compare_and_set_password(&first, "old", "left"),
            compare_and_set_password(&second, "old", "right"),
            update_settings(&first, &patch),
        )?;
        assert_ne!(left, right);
        let saved = raw(&mut *second.acquire().await?).await?;
        assert!(saved["password"] == if left { "left" } else { "right" });
        assert_eq!(saved["requireLogin"], true);
        assert_eq!(saved["requireApiKey"], true);
        first.close().await;
        second.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn reset_invalidates_pending_change_and_allows_one_initial_set() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = crate::db::open(dir.path()).await?;
        let second = crate::db::open(dir.path()).await?;
        update_settings(&first, &json!({"password":"old","requireLogin":true})).await?;
        update_settings(&second, &json!({"password":null})).await?;
        assert!(!compare_and_set_password(&first, "old", "stale").await?);
        let (left, right) = tokio::try_join!(
            compare_and_set_password(&first, "", "left"),
            compare_and_set_password(&second, "", "right"),
        )?;
        assert_ne!(left, right);
        let saved = raw(&mut *first.acquire().await?).await?;
        assert!(saved["password"] == if left { "left" } else { "right" });
        assert_eq!(saved["requireLogin"], true);
        first.close().await;
        second.close().await;
        Ok(())
    }
}

pub(super) fn remaining(v: &Value, keys: &[&str]) -> Result<String> {
    let mut obj = v
        .as_object()
        .ok_or_else(|| invalid("Expected database record"))?
        .clone();
    for k in keys {
        obj.remove(*k);
    }
    Ok(Value::Object(obj).to_string())
}
const FIELDS: &[&str] = &[
    "id",
    "provider",
    "authType",
    "name",
    "email",
    "priority",
    "isActive",
    "createdAt",
    "updatedAt",
];
fn decode(row: SqliteRow) -> Result<Value> {
    decode_fields(&row, FIELDS)
}

fn priority_value(row: &SqliteRow, column: &str) -> Result<Value> {
    let raw = row.try_get_raw(column)?;
    if raw.is_null() {
        return Ok(Value::Null);
    }
    let real = raw.type_info().name() == "REAL";
    if real {
        Ok(json!(row.try_get::<Option<f64>, _>(column)?))
    } else {
        Ok(json!(row.try_get::<Option<i64>, _>(column)?))
    }
}

#[derive(Clone, Copy)]
enum PriorityArg {
    Integer(i64),
    Real(f64),
    Null,
}

impl PriorityArg {
    fn from_value(value: &Value) -> Self {
        if let Some(priority) = value.as_i64() {
            Self::Integer(priority)
        } else if let Some(priority) = value.as_f64() {
            Self::Real(priority)
        } else {
            Self::Null
        }
    }
}

fn import_priority(value: &Value) -> Value {
    match value {
        Value::String(text) => parse_priority_text(text).unwrap_or(Value::Null),
        _ => value.clone(),
    }
}

fn imported_priority(value: &Value) -> PriorityArg {
    // JS `priority || null` stores a numeric zero as SQL NULL.
    if value.as_f64() == Some(0.0) {
        PriorityArg::Null
    } else {
        PriorityArg::from_value(&import_priority(value))
    }
}

impl sqlx::Type<Sqlite> for PriorityArg {
    fn type_info() -> SqliteTypeInfo {
        <i64 as sqlx::Type<Sqlite>>::type_info()
    }

    fn compatible(_: &SqliteTypeInfo) -> bool {
        true
    }
}

impl<'q> sqlx::Encode<'q, Sqlite> for PriorityArg {
    fn encode_by_ref(
        &self,
        args: &mut <Sqlite as sqlx::Database>::ArgumentBuffer<'q>,
    ) -> std::result::Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
        match self {
            Self::Integer(priority) => {
                args.push(SqliteArgumentValue::Int64(*priority));
                Ok(sqlx::encode::IsNull::No)
            }
            Self::Real(priority) => {
                args.push(SqliteArgumentValue::Double(*priority));
                Ok(sqlx::encode::IsNull::No)
            }
            Self::Null => Ok(sqlx::encode::IsNull::Yes),
        }
    }
}

fn decode_fields(row: &SqliteRow, fields: &[&str]) -> Result<Value> {
    let mut v = parse(row.try_get("data")?)?;
    for &k in fields {
        v[k] = match k {
            "priority" => priority_value(row, k)?,
            "isActive" => json!(row.try_get::<Option<i64>, _>(k)? == Some(1)),
            _ => json!(row.try_get::<Option<String>, _>(k)?),
        };
    }
    Ok(v)
}

fn trim_access(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub(super) fn normalized_access(entries: &[Value]) -> Vec<&str> {
    let mut seen = std::collections::HashSet::new();
    entries
        .iter()
        .filter_map(Value::as_str)
        .map(trim_access)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .collect()
}

pub(crate) async fn has_v2_keys(c: &mut SqliteConnection) -> Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('apiKeys') WHERE name='usedTokens')")
        .fetch_one(c).await
}

// Opaque JSON must round-trip even when the original producer used a different shape.
fn json_column(row: &SqliteRow, field: &str) -> Result<Value> {
    let Some(raw) = row.try_get::<Option<String>, _>(field)? else {
        return Ok(Value::Null);
    };
    Ok(match serde_json::from_str::<Value>(&raw) {
        Ok(value @ (Value::Array(_) | Value::Object(_))) => value,
        _ => Value::String(raw),
    })
}

const V2_KEY_FIELDS: &[&str] = &[
    "kind", "tokenLimit", "usedTokens", "allowedModels", "updatedAt",
    "limitType", "limitValue", "limitReset", "expiresAt",
];

// JS's own schema default is `accessRestricted INTEGER DEFAULT 0` (unrestricted) — a legacy
// database that predates this column must get the same default, not a reversed one.
pub(crate) fn key_scope(row: &SqliteRow) -> Result<(i64, Option<String>)> {
    match (row.try_get::<Option<i64>, _>("accessRestricted"), row.try_get::<Option<String>, _>("accessAllow")) {
        (Ok(flag), Ok(allow)) => Ok((flag.unwrap_or(0), allow)),
        (Err(Error::ColumnNotFound(_)), Err(Error::ColumnNotFound(_))) => Ok((0, None)),
        _ => Err(invalid("Incomplete API key access policy")),
    }
}

pub(crate) async fn probe_keys(pool: &SqlitePool) -> Result<Vec<(String, i64, Option<String>, Option<String>)>> {
    let rows = sqlx::query("SELECT * FROM apiKeys WHERE isActive=1 AND key<>'' ORDER BY createdAt,id")
        .fetch_all(pool).await?;
    let mut keys = Vec::with_capacity(rows.len());
    for row in rows {
        let (scope, allow) = key_scope(&row)?;
        let expiry = key_text(&row, "expiresAt")?;
        keys.push((row.try_get("key")?, scope, allow, expiry));
    }
    keys.sort_by_key(|key| key.1);
    Ok(keys)
}

pub(crate) fn key_text(row: &SqliteRow, name: &str) -> Result<Option<String>> {
    match row.try_get(name) {
        Err(Error::ColumnNotFound(_)) if matches!(name, "note" | "limitType" | "limitReset" | "expiresAt") => Ok(None),
        other => other,
    }
}

pub(crate) fn key_amount(row: &SqliteRow) -> Result<Option<f64>> {
    use sqlx::Column;
    let columns = ["limitType", "limitValue", "limitReset"].iter()
        .filter(|&&name| row.columns().iter().any(|c| c.name() == name)).count();
    if columns != 0 && columns != 3 { return Err(invalid("Incomplete API key limit policy")); }
    match row.try_get("limitValue") {
        Err(Error::ColumnNotFound(_)) => Ok(None),
        other => other,
    }
}

fn export_key(row: SqliteRow, v2: bool) -> Result<Value> {
    let mut key = key_snapshot(row, v2)?;
    // V1 backups omit local policy, but import must still compare older snapshots against it.
    if !v2 {
        if let Some(fields) = key.as_object_mut() {
            fields.remove("limit");
            fields.remove("expiresAt");
        }
    }
    Ok(key)
}

fn key_snapshot(row: SqliteRow, v2: bool) -> Result<Value> {
    let text = |name: &str| key_text(&row, name);
    let (flag, entries) = key_scope(&row)?;
    let restricted = flag != 0;
    let entries = entries
        .filter(|_| restricted)
        .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
        .unwrap_or_default();
    let allow = normalized_access(&entries);
    let mut record = json!({
        "id": text("id")?, "name": text("name")?,
        "note": text("note")?.filter(|s| !s.is_empty()), "machineId": text("machineId")?,
        "isActive": row.try_get::<Option<i64>, _>("isActive")? == Some(1),
        "createdAt": text("createdAt")?, "access": {"restricted": restricted, "allow": allow}
    });
    if !v2 {
        if let (Some(kind), Some(value)) = (text("limitType")?, key_amount(&row)?) {
            if !kind.is_empty() && value > 0.0 {
                record["limit"] = json!({"type":kind, "value":value,
                    "reset":text("limitReset")?.filter(|v| !v.is_empty()).as_deref().unwrap_or("never")});
            }
        }
        if let Some(expiry) = text("expiresAt")?.filter(|v| !v.is_empty()) {
            record["expiresAt"] = json!(expiry);
        }
    } else {
        for &field in V2_KEY_FIELDS {
            record[field] = match field {
                "tokenLimit" | "usedTokens" => json!(row.try_get::<Option<i64>, _>(field)?),
                "limitValue" => json!(row.try_get::<Option<f64>, _>(field)?),
                "allowedModels" => json_column(&row, field)?,
                _ => json!(text(field)?),
            };
        }
    }
    Ok(record)
}

// Keep server credentials local; dashboard snapshots must not replace executable configuration.
const MCP_FIELDS: &[&str] = &["id", "name", "type", "isActive", "testStatus", "createdAt", "updatedAt"];

pub async fn get_mcp_servers(pool: &SqlitePool) -> Result<Vec<Value>> {
    let mut conn = pool.acquire().await?;
    if !has_v2_keys(&mut conn).await? {
        return Ok(Vec::new());
    }
    sqlx::query("SELECT * FROM mcpServers ORDER BY rowid").fetch_all(&mut *conn).await?
        .iter().map(|row| decode_fields(row, MCP_FIELDS)).collect()
}

pub async fn update_mcp_server(pool: &SqlitePool, id: &str, patch: &Value) -> Result<Option<Value>> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if !has_v2_keys(&mut tx).await? {
        return Ok(None);
    }
    let Some(row) = sqlx::query("SELECT * FROM mcpServers WHERE id=?").bind(id)
        .fetch_optional(&mut *tx).await? else {
        return Ok(None);
    };
    let mut record = decode_fields(&row, MCP_FIELDS)?;
    let raw_data: &str = row.try_get("data")?;
    let mut data = parse(raw_data)?;
    let mut changed_data = false;
    for (field, value) in patch.as_object().ok_or_else(|| invalid("Invalid server patch"))? {
        match field.as_str() {
            "id" | "createdAt" | "updatedAt" => return Err(invalid("Immutable server field")),
            "isActive" if !value.is_boolean() => return Err(invalid("Invalid server state")),
            "testStatus" if !value.is_null() && !value.is_string() => return Err(invalid("Invalid server status")),
            "name" | "type" if value.as_str().is_none_or(|s| s.trim().is_empty()) => return Err(invalid("Invalid server field")),
            k if !MCP_FIELDS.contains(&k) => {
                data[k] = value.clone();
                changed_data = true;
            }
            _ => (),
        }
    }
    merge(&mut record, patch)?;
    record["updatedAt"] = json!(now(&mut tx).await?);
    sqlx::query("UPDATE mcpServers SET name=?,type=?,isActive=?,testStatus=?,data=?,updatedAt=? WHERE id=?")
        .bind(required(&record, "name")?).bind(required(&record, "type")?)
        .bind(record["isActive"].as_bool()).bind(record["testStatus"].as_str())
        .bind(if changed_data { data.to_string() } else { raw_data.to_owned() })
        .bind(required(&record, "updatedAt")?).bind(id)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Some(record))
}

fn project_connection(row: &mut Value) -> Result<()> {
    let Some(fields) = row.as_object_mut() else {
        return Err(invalid("Invalid stored connection"));
    };
    // Only portable account metadata may leave the credential store.
    fields.retain(|key, value| match key.as_str() {
        "id" | "provider" | "authType" | "name" | "email" | "displayName"
        | "createdAt" | "updatedAt" | "defaultModel" | "projectId" => {
            value.is_null() || value.is_string()
        }
        "priority" => valid_priority(value),
        "globalPriority" | "extra" => value.is_null() || value.is_number(),
        "isActive" => value.is_boolean(),
        "providerSpecificData" => {
            let Some(data) = value.as_object_mut() else {
                return value.is_null();
            };
            data.retain(|name, item| match name.as_str() {
                "region" | "profile" | "profileArn" | "accountId" | "authMethod"
                | "authType" | "credentialSource" | "userId" | "uid" | "mimoUserId"
                | "prefix" | "nodeName" | "apiType" | "apiVersion" | "deployment"
                | "deploymentMode" | "organization" | "proxyPoolId" | "plan"
                | "chatgptPlanType" | "planType" => item.is_string() || item.is_number(),
                "enabledModels" | "deploymentNames" => item
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
                _ => false,
            });
            true
        }
        _ => false,
    });
    Ok(())
}

// URLs, headers and provider-specific routing data stay on this machine.
fn public_target(row: &SqliteRow, fields: &[&str]) -> Result<Value> {
    let mut value = decode_fields(row, fields)?;
    value.as_object_mut().ok_or_else(|| invalid("Invalid target"))?
        .retain(|key, _| fields.contains(&key.as_str()));
    Ok(value)
}

pub(crate) async fn export_db(pool: &SqlitePool, verified: &Value) -> Result<Option<Value>> {
    let mut tx = pool.begin().await?;
    let settings = raw(&mut tx).await?;
    if settings["password"].as_str().unwrap_or_default() != verified.as_str().unwrap_or_default()
        || !(settings["password"].is_string() || settings["password"].is_null())
    {
        return Ok(None);
    }
    let mut out = json!({"modelAliases":{}, "mitmAlias":{}, "pricing":{}});
    out["settings"] = settings;
    clear_password_inputs(&mut out["settings"]);
    if let Some(fields) = out["settings"].as_object_mut() {
        fields.remove(PING_SELECTIONS);
    }
    for (name, query, fields) in [
        (
            "providerConnections",
            "SELECT * FROM providerConnections ORDER BY rowid",
            FIELDS,
        ),
        ("providerNodes", "SELECT * FROM providerNodes", NODE_FIELDS),
        ("proxyPools", "SELECT * FROM proxyPools", POOL_FIELDS),
    ] {
        let rows = sqlx::query(query).fetch_all(&mut *tx).await?;
        out[name] = Value::Array(
            rows.iter()
                .map(|row| {
                    if name != "providerConnections" {
                        return public_target(row, fields);
                    }
                    let mut record = decode_fields(row, fields)?;
                    project_connection(&mut record)?;
                    Ok(record)
                })
                .collect::<Result<_>>()?,
        );
    }
    let v2 = has_v2_keys(&mut *tx).await?;
    let keys = sqlx::query("SELECT * FROM apiKeys")
        .fetch_all(&mut *tx).await?;
    out["apiKeys"] = Value::Array(keys.into_iter().map(|row| export_key(row, v2)).collect::<Result<_>>()?);
    let mut combos = Vec::new();
    for row in sqlx::query("SELECT * FROM combos")
        .fetch_all(&mut *tx)
        .await?
    {
        let mut combo = json!({});
        for key in ["id", "name", "kind", "createdAt", "updatedAt"] {
            combo[key] = json!(row.try_get::<Option<String>, _>(key)?);
        }
        combo["models"] = serde_json::from_str(row.try_get("models")?)
            .map_err(|_| invalid("Invalid combo JSON"))?;
        if v2 {
            // Tool bindings can include private server configuration and remain local.
            combo["maxTools"] = json!(row.try_get::<Option<i64>, _>("maxTools")?);
            combo["isActive"] = json!(row.try_get::<Option<bool>, _>("isActive")?);
        }
        combos.push(combo);
    }
    out["combos"] = Value::Array(combos);
    let mut custom = Vec::new();
    for scope in ["modelAliases", "customModels", "mitmAlias", "pricing"] {
        for row in sqlx::query("SELECT key,value FROM kv WHERE scope=?")
            .bind(scope)
            .fetch_all(&mut *tx)
            .await?
        {
            let value = serde_json::from_str(row.try_get("value")?)
                .map_err(|_| invalid("Invalid configuration JSON"))?;
            if scope == "customModels" {
                custom.push(value);
            } else {
                out[scope][row.try_get::<&str, _>("key")?] = value;
            }
        }
    }
    out["customModels"] = Value::Array(custom);
    tx.commit().await?;
    Ok(Some(out))
}

const IMPORT_MAPS: [&str; 3] = ["modelAliases", "mitmAlias", "pricing"];
const NODE_FIELDS: &[&str] = &["id", "type", "name", "createdAt", "updatedAt"];
const POOL_FIELDS: &[&str] = &["id", "isActive", "testStatus", "createdAt", "updatedAt"];

pub(super) fn validate_import_access(key: &Value) -> Result<()> {
    const MAX_ALLOW: usize = 200;
    const MAX_ENTRY: usize = 256;
    let Some(access) = key.get("access") else {
        // Pre-access exports leave the live policy untouched.
        return Ok(());
    };
    let fields = access
        .as_object()
        .ok_or_else(|| invalid("Invalid key access"))?;
    if fields.keys().any(|k| k != "restricted" && k != "allow") {
        return Err(invalid("Unexpected key access field"));
    }
    access["restricted"]
        .as_bool()
        .ok_or_else(|| invalid("access.restricted must be a boolean"))?;
    let entries = match access.get("allow") {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        _ => return Err(invalid("access.allow must be an array of strings")),
    };
    if entries.len() > MAX_ALLOW
        || entries.iter().any(|v| {
            v.as_str()
                .is_none_or(|s| trim_access(s).encode_utf16().count() > MAX_ENTRY)
        })
    {
        return Err(invalid("Invalid access.allow entries"));
    }
    Ok(())
}

pub(crate) fn normalize_priorities(body: &[u8], rows: &mut [Value]) -> Option<()> {
    #[derive(serde::Deserialize)]
    struct Snapshot<'a> {
        #[serde(borrow, rename = "providerConnections")]
        connections: Vec<Connection<'a>>,
    }
    #[derive(serde::Deserialize)]
    struct Connection<'a> {
        #[serde(borrow)]
        priority: Option<&'a serde_json::value::RawValue>,
    }

    let raw: Snapshot<'_> = serde_json::from_slice(body).ok()?;
    if raw.connections.len() != rows.len() {
        return None;
    }
    for (row, original) in rows.iter_mut().zip(raw.connections) {
        // JS persists a non-integral priority as REAL; keep it so ordering and export match.
        if row["priority"].is_f64() {
            let token = original.priority?.get();
            let fallback = numeric_priority(row["priority"].as_f64().unwrap_or(f64::NAN))
                .unwrap_or(Value::Null);
            row["priority"] = exact_priority(token).map_or(fallback, |priority| Value::from(priority));
        }
    }
    Some(())
}

// SQLite numeric affinity stores integral values as INTEGER and fractions as REAL.
pub(crate) fn numeric_priority(number: f64) -> Option<Value> {
    if !number.is_finite() {
        return None;
    }
    if number.fract() == 0.0 && (i64::MIN as f64..i64::MAX as f64).contains(&number) {
        Some(Value::from(number as i64))
    } else {
        Some(Value::from(number))
    }
}

// SQLite INTEGER affinity converts numeric text; non-numeric text is not a valid priority.
pub(crate) fn parse_priority_text(text: &str) -> Option<Value> {
    let text = text.trim();
    if text.is_empty() {
        return Some(Value::Null);
    }
    if let Ok(priority) = text.parse::<i64>() {
        return Some(Value::from(priority));
    }
    text.parse::<f64>().ok().and_then(numeric_priority)
}

fn valid_priority(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => parse_priority_text(text).is_some(),
        _ => value.as_f64().is_some_and(f64::is_finite),
    }
}

// Serde has validated the number; shift the decimal point without rounding.
fn exact_priority(token: &str) -> Option<i64> {
    let (mantissa, exponent) = token.split_once(['e', 'E']).unwrap_or((token, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{}{fraction}", whole.trim_start_matches('-'));
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Some(0);
    }
    let significant = digits.trim_end_matches('0');
    let shift = exponent.parse::<i64>().ok()?
        .checked_add((digits.len() - significant.len()) as i64)?
        .checked_sub(fraction.len() as i64)?;
    let factor = 10_i64.checked_pow(u32::try_from(shift).ok()?)?;
    let signed = if whole.starts_with('-') {
        format!("-{significant}")
    } else {
        significant.to_owned()
    };
    signed.parse::<i64>().ok()?.checked_mul(factor)
}

fn validate_import(data: &Value) -> Result<bool> {
    let bad = || invalid("Invalid database payload");
    // A partial snapshot must never clear the omitted tables.
    if data.get("mcpServers").is_some() || !data["settings"].is_object()
        || data["settings"]
            .get("password")
            .is_some_and(|v| !v.is_null() && !v.is_string())
    {
        return Err(bad());
    }
    for scope in IMPORT_MAPS {
        let Some(entries) = data.get(scope) else { continue };
        for (key, value) in entries.as_object().ok_or_else(bad)? {
            let valid = match scope {
                "modelAliases" => match value {
                    Value::String(alias) => !alias.trim().is_empty(),
                    Value::Object(target) => ["provider", "model"].iter().all(|key| {
                        target
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                    }),
                    _ => false,
                },
                _ => value.is_object(),
            };
            if key.trim().is_empty() || !valid {
                return Err(bad());
            }
        }
    }
    let mut populated = IMPORT_MAPS.iter().any(|&scope| {
        data[scope]
            .as_object()
            .is_some_and(|values| !values.is_empty())
    });
    for (group, optional) in [
        ("providerConnections", &["authType", "name", "email"][..]),
        ("providerNodes", &["type", "name"][..]),
        ("proxyPools", &["testStatus"][..]),
        ("apiKeys", &["name", "note", "machineId"][..]),
        ("combos", &["kind"][..]),
        ("customModels", &["type"][..]),
    ] {
        if group == "customModels" && data.get(group).is_none() {
            continue;
        }
        let mut ids = std::collections::HashSet::new();
        let mut unique = std::collections::HashSet::new();
        for row in data[group].as_array().ok_or_else(bad)? {
            populated |= group != "apiKeys";
            let id = required(row, "id")?;
            if id.trim().is_empty()
                || optional
                    .iter()
                    .chain(["createdAt", "updatedAt"].iter())
                    .any(|&k| !row[k].is_null() && !row[k].is_string())
                || row.get("isActive").is_some_and(|v| !v.is_boolean() && !(group == "combos" && v.is_null()))
            {
                return Err(bad());
            }
            let identity = match group {
                "customModels" => {
                    if required(row, "providerAlias")?.trim().is_empty() {
                        return Err(bad());
                    }
                    custom_model_key(row)?
                }
                "providerNodes" | "proxyPools" => {
                    let allowed = if group == "providerNodes" { NODE_FIELDS } else { POOL_FIELDS };
                    if row.as_object().ok_or_else(bad)?.keys().any(|field| !allowed.contains(&field.as_str())) {
                        return Err(bad());
                    }
                    id.to_owned()
                }
                "providerConnections" => {
                    let mut public = row.clone();
                    project_connection(&mut public)?;
                    if &public != row {
                        return Err(bad());
                    }
                    let extra = &row["providerSpecificData"];
                    if required(row, "provider")?.trim().is_empty()
                        || (!extra.is_null() && !extra.is_object())
                        || !row["quota"].is_null()
                        || !valid_priority(&row["priority"])
                    {
                        return Err(bad());
                    }
                    id.to_owned()
                }
                "apiKeys" => {
                    if row.get("key").is_some_and(|v| !v.as_str().is_some_and(|value| !value.is_empty()))
                        || [
                            "accessRestricted",
                            "accessAllow",
                        ]
                        .iter()
                        .any(|&k| row.get(k).is_some())
                    {
                        return Err(bad());
                    }
                    validate_import_access(row)?;
                    id.to_owned()
                }
                "combos" => {
                    let name = required(row, "name")?;
                    if name.trim().is_empty() || !unique.insert(name) || !row["models"].is_array() {
                        return Err(bad());
                    }
                    id.to_owned()
                }
                _ => id.to_owned(),
            };
            if !ids.insert(identity) {
                return Err(bad());
            }
        }
    }
    Ok(populated)
}

fn custom_model_key(row: &Value) -> Result<String> {
    Ok(format!(
        "{}|{}|{}",
        required(row, "providerAlias")?,
        required(row, "id")?,
        text(row, "type").unwrap_or("llm")
    ))
}

// Keep local access, network and host integration settings outside the import boundary.
const PORTABLE_SETTINGS: &[&str] = &[
    "theme",
    "quotaVisibility",
    "fallbackStrategy",
    "stickyRoundRobinLimit",
    "providerStrategies",
    "providerThinking",
    "comboStrategy",
    "comboStickyRoundRobinLimit",
    "comboStrategies",
    "capacityAdapter",
];

fn portable_settings(
    settings: &Value,
    prepare_setting: fn(&str, &mut Value) -> bool,
) -> Result<Value> {
    let mut patch = json!({});
    // Older snapshots must not reset omitted local flags.
    const OPTIONAL_SETTINGS: &[&str] = &[
        "ccFilterNaming", "rtkEnabled", "cavemanEnabled", "cavemanLevel",
        "ponytailEnabled", "ponytailLevel",
    ];
    for key in PORTABLE_SETTINGS.iter().chain(OPTIONAL_SETTINGS).copied()
        .chain(PING_PROVIDERS.into_iter().map(|(_, key)| key))
    {
        if let Some(mut value) = settings.get(key).cloned() {
            let valid = match key {
                "theme" => matches!(value.as_str(), Some("dark" | "light" | "system")),
                _ => prepare_setting(key, &mut value),
            };
            if !valid {
                return Err(Error::InvalidArgument("Invalid database settings".into()));
            }
            patch[key] = value;
        }
    }
    Ok(patch)
}

pub(crate) async fn restore_node_keys(
    pool: &SqlitePool,
    mut data: Value,
    verified: &Value,
    prepare_setting: fn(&str, &mut Value) -> bool,
    include_credentials: bool,
) -> Result<bool> {
    let bad = || Error::InvalidArgument("Invalid private restore".into());
    let mut credentials = Vec::new();
    for row in data["providerConnections"].as_array_mut().ok_or_else(bad)? {
        let mut public = row.clone();
        project_connection(&mut public)?;
        if public == *row { continue; }
        if !include_credentials { return Err(bad()); }
        let provider = row["provider"].as_str().ok_or_else(bad)?;
        if !crate::open_sse::providers::ALL.iter().any(|p| p.id == provider)
            || !matches!(row["authType"].as_str(), Some("apikey" | "api_key" | "oauth" | "access_token"))
            || !row["providerSpecificData"].is_null() && row["providerSpecificData"] != public["providerSpecificData"]
            || !row["providerSpecificData"]["proxyPoolId"].is_null()
            || !row["providerSpecificData"]["credentialSource"].is_null()
            || !row["providerSpecificData"]["profile"].is_null()
            || !row["providerSpecificData"]["profileArn"].is_null()
            || matches!(row["providerSpecificData"]["authMethod"].as_str(), Some("web-login" | "mcode-lease"))
        { return Err(bad()); }
        let mut private = json!({});
        for (field, value) in row.as_object().ok_or_else(bad)? {
            if public.get(field) == Some(value) || value.is_null() { continue; }
            match field.as_str() {
                "apiKey" | "accessToken" | "refreshToken" | "idToken" => {
                    let token = value.as_str().ok_or_else(bad)?;
                    if token.is_empty() { continue; }
                    if token.len() > 65536 || !token.bytes().all(|c| c.is_ascii_graphic())
                        || token.starts_with("router9-local-import:") { return Err(bad()); }
                    private[field.as_str()] = value.clone();
                }
                "expiresAt" | "tokenExpiresAt" | "expiresIn" | "tokenType" | "scope" => {
                    if !value.is_number() && !value.as_str().is_some_and(|v| v.len() <= 4096 && !v.chars().any(char::is_control)) { return Err(bad()); }
                    private[field.as_str()] = value.clone();
                }
                name if matches!(name, "lastRefreshAt" | "rateLimitedUntil") || name.starts_with("modelLock_") => {
                    if name.len() > 1024 || name.chars().any(char::is_control)
                        || !value.is_i64() && !value.as_str().is_some_and(|stamp| {
                            stamp.len() <= 64 && !stamp.chars().any(char::is_control)
                        }) { return Err(bad()); }
                    private[name] = value.clone();
                }
                "testStatus" | "lastError" | "lastErrorAt" | "lastUsedAt" | "consecutiveUseCount" | "backoffLevel" | "errorCode" => (),
                _ => return Err(bad()),
            }
        }
        if !private.as_object().ok_or_else(bad)?.is_empty() {
            credentials.push((required(row, "id")?.to_owned(), private));
        }
        public["isActive"] = json!(false);
        *row = public;
    }
    let keys = data["apiKeys"].as_array_mut().ok_or_else(bad)?;
    if keys.is_empty() && credentials.is_empty() { return Err(bad()); }
    let mut ids = std::collections::HashSet::new();
    for key in keys {
        if !key["id"].as_str().is_some_and(|id| !id.trim().is_empty() && !id.chars().any(char::is_control) && ids.insert(id.to_owned()))
            || !key["key"].as_str().is_some_and(|s| (16..=512).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
            || !key["isActive"].is_boolean() || !key["access"].is_object()
            || !key.as_object().is_some_and(|obj| obj.keys().all(|k| matches!(k.as_str(),
                "id" | "name" | "note" | "machineId" | "key" | "access" | "limit" | "expiresAt" | "createdAt" | "isActive")))
        { return Err(bad()); }
        validate_import_access(key).map_err(|_| bad())?;
        // Node JSON omits expiry, quota and usage; require explicit reactivation after review.
        key["isActive"] = Value::Bool(false);
    }
    let keys = data.as_object_mut().ok_or_else(bad)?.insert("apiKeys".into(), json!([])).ok_or_else(bad)?;
    let replace = validate_import(&data).map_err(|_| bad())?;
    let patch = portable_settings(&data["settings"], prepare_setting)?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let occupied: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM apiKeys) OR EXISTS(SELECT 1 FROM usageHistory) OR EXISTS(SELECT 1 FROM kv WHERE scope IN ('videoJobs','modelAliases','customModels','mitmAlias','pricing','providerModels')) OR EXISTS(SELECT 1 FROM providerConnections) OR EXISTS(SELECT 1 FROM providerNodes) OR EXISTS(SELECT 1 FROM proxyPools) OR EXISTS(SELECT 1 FROM combos)")
        .fetch_one(&mut *tx).await?;
    if occupied || has_v2_keys(&mut tx).await? { return Err(bad()); }
    if !apply_import(&mut tx, &data, verified, patch, replace, prepare_setting).await? {
        tx.rollback().await?;
        return Ok(false);
    }
    // Add only the approved private fields after the ordinary import validated every target.
    for (id, private) in credentials {
        let mut row = lookup(&mut tx, &id).await?.ok_or_else(bad)?;
        if row["isActive"] != false { return Err(bad()); }
        merge(&mut row, &private)?;
        store(&mut tx, &row, true).await?;
    }
    super::migrate::restore_keys(&mut tx, keys.as_array().ok_or_else(bad)?).await.map_err(|_| bad())?;
    tx.commit().await?;
    Ok(true)
}

pub(crate) async fn import_db(
    pool: &SqlitePool,
    data: &Value,
    verified: &Value,
    prepare_setting: fn(&str, &mut Value) -> bool,
) -> Result<bool> {
    let replace_groups = validate_import(data)
        .map_err(|_| Error::InvalidArgument("Invalid database payload".into()))?;
    let patch = portable_settings(&data["settings"], prepare_setting)?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    match apply_import(&mut tx, data, verified, patch, replace_groups, prepare_setting).await {
        Ok(true) => {
            tx.commit().await?;
            Ok(true)
        }
        result => {
            tx.rollback().await?;
            result
        }
    }
}

async fn apply_import(
    tx: &mut SqliteConnection,
    data: &Value,
    verified: &Value,
    mut patch: Value,
    replace_groups: bool,
    prepare_setting: fn(&str, &mut Value) -> bool,
) -> Result<bool> {
    clear_password_inputs(&mut patch);
    let mut current = raw(tx).await?;
    if current["password"] != *verified || !(verified.is_null() || verified.is_string()) {
        return Ok(false);
    }
    // Restore only local proxy fields after public settings validation, under the writer lock.
    const STRATEGIES: &str = "providerStrategies";
    let full_snapshot = IMPORT_MAPS.iter().all(|&scope| data.get(scope).is_some())
        && data.get("customModels").is_some();
    if (replace_groups && full_snapshot) || patch.get(STRATEGIES).is_some() {
        if let Some(local) = current[STRATEGIES].as_object() {
            for (provider, strategy) in local {
                for field in ["proxyPoolId", "rotateStrategy"] {
                    if let Some(value) = strategy.get(field) {
                        patch[STRATEGIES][provider.as_str()][field] = value.clone();
                    }
                }
            }
        }
    }
    // Keys are not portable: require an unchanged snapshot and leave live rows intact.
    let imported: std::collections::HashMap<_, _> = data["apiKeys"]
        .as_array()
        .ok_or_else(|| invalid("Invalid database payload"))?
        .iter()
        .map(|row| Ok((required(row, "id")?, row)))
        .collect::<Result<_>>()?;
    let v2 = has_v2_keys(&mut *tx).await?;
    let keys = sqlx::query("SELECT * FROM apiKeys")
        .fetch_all(&mut *tx).await?;
    if keys.len() != imported.len() {
        return Err(Error::InvalidArgument("Key changes are not allowed".into()));
    }
    // A key with an active limit, expiry, or access restriction is security-sensitive:
    // a replacement that wipes the provider connections backing it is refused below.
    let mut has_constrained_key = false;
    for row in keys {
        let id: &str = row.try_get("id")?;
        let snapshot = imported.get(id).copied();
        // Node backups include the key; compare under the writer lock without importing it.
        let mut comparable = snapshot.cloned();
        if let Some(value) = comparable.as_mut().and_then(Value::as_object_mut).and_then(|m| m.remove("key"))
            && value.as_str() != Some(row.try_get::<&str, _>("key")?)
        {
            return Err(Error::InvalidArgument("Key changes are not allowed".into()));
        }
        let mut key = key_snapshot(row, v2)?;
        let limited = if v2 { !key["limitType"].is_null() } else { !key["limit"].is_null() };
        if limited || !key["expiresAt"].is_null() || key["access"]["restricted"] == json!(true) {
            has_constrained_key = true;
        }
        let snapshot = comparable.as_ref();
        if let Some(entry) = snapshot {
            // Counters can advance between export and import; never write them back.
            if v2 && entry.get("usedTokens").is_some() && (entry["usedTokens"].is_null() || entry["usedTokens"].is_u64()) {
                key["usedTokens"] = entry["usedTokens"].clone();
            }
            for field in ["access", "note", "limit"].into_iter().chain(V2_KEY_FIELDS.iter().copied()) {
                if entry.get(field).is_none() {
                    key.as_object_mut().ok_or_else(|| invalid("Invalid key"))?.remove(field);
                }
            }
            // Browser JSON serialization drops the decimal point on integral limits.
            if entry["limitValue"].is_number() && entry["limitValue"].as_f64() == key["limitValue"].as_f64() {
                key["limitValue"] = entry["limitValue"].clone();
            }
            if entry["limit"]["value"].is_number() && entry["limit"]["value"].as_f64() == key["limit"]["value"].as_f64() {
                key["limit"]["value"] = entry["limit"]["value"].clone();
            }
            if !v2 && key.get("expiresAt").is_none() && entry.get("expiresAt").is_some_and(|v| v.is_null() || v == "") {
                key["expiresAt"] = entry["expiresAt"].clone();
            }
        }
        if snapshot != Some(&key) {
            return Err(Error::InvalidArgument("Key changes are not allowed".into()));
        }
    }
    if !replace_groups {
        // Check under the writer lock; an empty snapshot must never wipe existing groups.
        let would_clear: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM providerConnections)
                 OR EXISTS(SELECT 1 FROM providerNodes)
                 OR EXISTS(SELECT 1 FROM proxyPools)
                 OR EXISTS(SELECT 1 FROM combos)
                 OR EXISTS(SELECT 1 FROM kv WHERE scope IN ('modelAliases','customModels','mitmAlias','pricing','providerModels'))",
        )
        .fetch_one(&mut *tx)
        .await?;
        if would_clear {
            return Err(Error::InvalidArgument("Invalid database payload".into()));
        }
        // No group replacement: preserve local selections, omitted settings and key limits.
        merge(&mut current, &patch)?;
        save_settings(tx, &current).await?;
        return Ok(true);
    }
    // Dashboard exports have no trusted marker; compare actual values under the writer lock.
    let unsafe_restore = || Error::InvalidArgument(
        "Dashboard import cannot safely replace private connection data".into(),
    );
    fn indexed_rows<'a>(data: &'a Value, group: &str) -> Result<std::collections::HashMap<&'a str, &'a Value>> {
        data[group]
            .as_array()
            .ok_or_else(|| invalid("Invalid database payload"))?
            .iter()
            .map(|row| Ok((required(row, "id")?, row)))
            .collect()
    }
    let same_import_target = |old: &Value, new: &Value, ignored: &[&str]| {
        let (Some(before), Some(after)) = (old.as_object(), new.as_object()) else {
            return false;
        };
        before.keys().chain(after.keys()).all(|key| {
            ignored.contains(&key.as_str()) || before.get(key) == after.get(key)
        })
    };
    let connections = indexed_rows(data, "providerConnections")?;
    if has_constrained_key && connections.is_empty() {
        let local_connections: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&mut *tx)
            .await?;
        if local_connections > 0 {
            return Err(Error::InvalidArgument("Invalid database payload".into()));
        }
    }
    let pools = indexed_rows(data, "proxyPools")?;
    let mut versions = std::collections::HashMap::new();
    // Keep protected rows in place: no snapshot can supply or move credentials or reset quota.
    let mut protected = std::collections::HashSet::new();
    let mut replaceable = Vec::new();
    for row in sqlx::query("SELECT * FROM providerConnections").fetch_all(&mut *tx).await? {
        let original = decode(row)?;
        let id = required(&original, "id")?;
        let mut public = original.clone();
        project_connection(&mut public)?;
        if public != original {
            let incoming = connections.get(id).copied().ok_or_else(unsafe_restore)?;
            if !same_import_target(&public, incoming, &["updatedAt", "priority", "isActive"]) {
                return Err(unsafe_restore());
            }
            protected.insert(id.to_owned());
        } else {
            replaceable.push(id.to_owned());
        }
        if let Some(version) = text(&original, "updatedAt") {
            versions.insert(id.to_owned(), version.to_owned());
        }
    }
    let mut local_pools = std::collections::HashSet::new();
    for row in sqlx::query("SELECT * FROM proxyPools").fetch_all(&mut *tx).await? {
        let public = public_target(&row, POOL_FIELDS)?;
        let id = required(&public, "id")?;
        let incoming = pools.get(id).copied().ok_or_else(unsafe_restore)?;
        if public != decode_fields(&row, POOL_FIELDS)? || !protected.is_empty() {
            if !same_import_target(&public, incoming, &["updatedAt", "testStatus"]) {
                return Err(unsafe_restore());
            }
        }
        local_pools.insert(id.to_owned());
    }
    if !protected.is_empty() && pools.len() != local_pools.len() {
        return Err(unsafe_restore());
    }
    let nodes = indexed_rows(data, "providerNodes")?;
    let mut previous_nodes = std::collections::HashMap::new();
    let mut local_nodes = std::collections::HashSet::new();
    for row in sqlx::query("SELECT * FROM providerNodes").fetch_all(&mut *tx).await? {
        let public = public_target(&row, NODE_FIELDS)?;
        let id = required(&public, "id")?;
        if public != decode_fields(&row, NODE_FIELDS)? || !protected.is_empty() {
            let incoming = nodes.get(id).copied().ok_or_else(unsafe_restore)?;
            if !same_import_target(&public, incoming, &["updatedAt"]) {
                return Err(unsafe_restore());
            }
            local_nodes.insert(id.to_owned());
        } else {
            previous_nodes.insert(id.to_owned(), public);
        }
    }
    if !protected.is_empty() && nodes.len() != local_nodes.len() {
        return Err(unsafe_restore());
    }
    // Retain opaque tool bindings verbatim; older snapshots do not know about them.
    let mut bindings = std::collections::HashMap::new();
    let incoming = indexed_rows(data, "combos")?;
    let binding_error = || Error::InvalidArgument("Cannot replace combo tool bindings".into());
    if v2 {
        for row in sqlx::query("SELECT id,name,kind,createdAt,tools,maxTools,isActive FROM combos").fetch_all(&mut *tx).await? {
            let id: String = row.try_get("id")?;
            let tools = row.try_get::<Option<String>, _>("tools")?;
            let max = row.try_get::<Option<i64>, _>("maxTools")?;
            let active = row.try_get::<Option<i64>, _>("isActive")?;
            if let Some(entry) = incoming.get(id.as_str()) {
                if tools.is_some() {
                    for key in ["name", "kind", "createdAt"] {
                        if entry[key] != json!(row.try_get::<Option<String>, _>(key)?) {
                            return Err(binding_error());
                        }
                    }
                }
                let original = json!({"maxTools":max,
                                      "isActive":active.map(|n| n != 0)});
                if ["tools", "maxTools", "isActive"].iter().any(|&k| entry.get(k).is_some_and(|v| v != &original[k])) {
                    return Err(binding_error());
                }
                bindings.insert(id, (tools, max, active));
            } else if tools.is_some() || max.is_some() || active != Some(0) {
                return Err(binding_error());
            }
        }
    }
    for (id, entry) in incoming {
        if !bindings.contains_key(id) && (!entry["tools"].is_null() || !entry["maxTools"].is_null()
            || entry.get("isActive").is_some_and(|v| v.as_bool() != Some(false))) {
            return Err(binding_error());
        }
    }
    // Snapshots store raw settings: absent portable keys must inherit defaults on read.
    let fields = current
        .as_object_mut()
        .ok_or_else(|| invalid("Expected stored object"))?;
    if full_snapshot {
        for &key in PORTABLE_SETTINGS {
            fields.remove(key);
        }
    }
    fields.remove(PING_SELECTIONS);
    // Replaced accounts must not inherit active triggers, even from omitted local preferences.
    for (_, key) in PING_PROVIDERS {
        if patch.get(key).is_none() {
            if let Some(mut local) = fields.remove(key) {
                if prepare_setting(key, &mut local) {
                    patch[key] = local;
                }
            }
        }
    }
    merge(&mut current, &patch)?;
    save_settings(tx, &current).await?;
    let stamp = now(tx).await?;
    let imported_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    for id in replaceable {
        sqlx::query("DELETE FROM providerConnections WHERE id=?").bind(id).execute(&mut *tx).await?;
    }
    for id in previous_nodes.keys() {
        sqlx::query("DELETE FROM providerNodes WHERE id=?").bind(id).execute(&mut *tx).await?;
    }
    for query in [
        "DELETE FROM combos",
        "DELETE FROM kv WHERE scope='providerModels'",
    ] {
        sqlx::query(query).execute(&mut *tx).await?;
    }
    // Missing legacy scopes stay local; explicit empty collections clear the scope.
    for scope in IMPORT_MAPS.into_iter().chain(["customModels"]) {
        if data.get(scope).is_some() {
            sqlx::query("DELETE FROM kv WHERE scope=?")
                .bind(scope)
                .execute(&mut *tx)
                .await?;
        }
    }
    for group in [
        "providerConnections",
        "providerNodes",
        "proxyPools",
        "combos",
        "customModels",
    ] {
        let Some(entries) = data.get(group) else { continue };
        let rows = entries
            .as_array()
            .ok_or_else(|| invalid("Invalid database payload"))?;
        for row in rows {
            let created = text(row, "createdAt").unwrap_or(&stamp);
            let updated = text(row, "updatedAt").unwrap_or(&stamp);
            let id = required(row, "id")?;
            match group {
                "proxyPools" if local_pools.contains(id) => continue,
                "providerNodes" if local_nodes.contains(id) => continue,
                "providerConnections" if protected.contains(id) => {
                    // Imports may disable an account but cannot reactivate a local credential.
                    let version = next_version(versions.get(id).map(String::as_str).unwrap_or(""), &imported_at)?;
                    let priority = imported_priority(&row["priority"]);
                    sqlx::query("UPDATE providerConnections SET priority=?,isActive=CASE WHEN ? THEN 0 ELSE isActive END,updatedAt=? WHERE id=? AND (priority IS NOT ? OR (? AND isActive=1))")
                        .bind(priority).bind(row["isActive"] == false).bind(version.as_str())
                        .bind(id).bind(priority).bind(row["isActive"] == false)
                        .execute(&mut *tx).await?;
                }
                "providerConnections" => {
                    let mut v = row.clone();
                    v["isActive"] = json!(false);
                    v["authType"] = json!(text(row, "authType").unwrap_or("oauth"));
                    v["createdAt"] = json!(created);
                    // Never let an imported timestamp authorize an outstanding edit.
                    v["updatedAt"] = if PING_PROVIDERS.iter().any(|(provider, _)| v["provider"] == *provider) {
                        next_version(versions.get(id).map(String::as_str).unwrap_or(""), &imported_at)?
                    } else {
                        json!(updated)
                    };
                    if row["priority"].as_f64() == Some(0.0) {
                        v["priority"] = Value::Null;
                    } else {
                        v["priority"] = import_priority(&row["priority"]);
                    }
                    store(tx, &v, false).await?;
                }
                "providerNodes" => {
                    // A restored destination must not accept edits based on the previous target.
                    let old = previous_nodes.get(id);
                    let version = match old {
                        // No locally-known row to protect — a plain import trusts the row's own timestamp.
                        None => json!(updated),
                        Some(node) if ["type", "prefix", "baseUrl", "apiType"]
                            .iter().all(|&key| node[key] == row[key]) => {
                            json!(text(node, "updatedAt").unwrap_or(&imported_at))
                        }
                        // A different target for a known id: never restore its version or trust a future clock.
                        Some(node) => next_version(text(node, "updatedAt").unwrap_or(""), &imported_at)?,
                    };
                    let updated = version.as_str().ok_or_else(|| invalid("Invalid database clock"))?;
                    sqlx::query("INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?)")
                        .bind(id).bind(text(row,"type")).bind(text(row,"name"))
                        .bind(remaining(row,NODE_FIELDS)?).bind(created).bind(updated).execute(&mut *tx).await?;
                }
                "proxyPools" => {
                    sqlx::query("INSERT INTO proxyPools(id,isActive,testStatus,data,createdAt,updatedAt) VALUES(?,?,?,?,?,?)")
                        .bind(id).bind(false).bind(text(row,"testStatus").unwrap_or("unknown"))
                        .bind(remaining(row,POOL_FIELDS)?).bind(created).bind(updated).execute(&mut *tx).await?;
                }
                "combos" => {
                    sqlx::query("INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) VALUES(?,?,?,?,?,?)")
                        .bind(id).bind(required(row,"name")?).bind(text(row,"kind")).bind(row["models"].to_string())
                        .bind(created).bind(updated).execute(&mut *tx).await?;
                    if let Some((tools, max, active)) = bindings.remove(id) {
                        sqlx::query("UPDATE combos SET tools=?, maxTools=?, isActive=? WHERE id=?")
                            .bind(tools).bind(max).bind(active).bind(id).execute(&mut *tx).await?;
                    }
                }
                "customModels" => {
                    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('customModels',?,?)")
                        .bind(custom_model_key(row)?)
                        .bind(row.to_string())
                        .execute(&mut *tx)
                        .await?;
                }
                _ => return Err(invalid("Unknown database group")),
            }
        }
    }
    for scope in IMPORT_MAPS {
        let Some(entries) = data.get(scope) else { continue };
        for (key, value) in entries
            .as_object()
            .ok_or_else(|| invalid("Invalid database payload"))?
        {
            sqlx::query("INSERT INTO kv(scope,key,value) VALUES(?,?,?)")
                .bind(scope)
                .bind(key)
                .bind(value.to_string())
                .execute(&mut *tx)
                .await?;
        }
    }
    Ok(true)
}

fn has_codex_lock_evidence(v: &Value) -> bool {
    v["lastError"].as_str()
        .and_then(|s| s.strip_prefix("[429]: Codex "))
        .and_then(|s| s.split_once(" until "))
        .is_some_and(|(model, deadline)| {
            !model.is_empty() && chrono::DateTime::parse_from_rfc3339(deadline).is_ok()
        })
}

const GENERIC_429: &str = "[429]: Upstream request failed";

pub(super) async fn store(c: &mut SqliteConnection, v: &Value, update: bool) -> Result<()> {
    // Both snapshot import and legacy migration insert untrusted connection records.
    let mut sanitized;
    let v = if !update && has_codex_lock_evidence(v) {
        sanitized = v.clone();
        sanitized["lastError"] = json!(GENERIC_429);
        &sanitized
    } else {
        v
    };
    let q = if update {
        "UPDATE providerConnections SET provider=?,authType=?,name=?,email=?,priority=?,isActive=?,data=?,createdAt=?,updatedAt=? WHERE id=?"
    } else {
        "INSERT INTO providerConnections(provider,authType,name,email,priority,isActive,data,createdAt,updatedAt,id) VALUES(?,?,?,?,?,?,?,?,?,?)"
    };
    sqlx::query(q)
        .bind(required(v, "provider")?)
        .bind(required(v, "authType")?)
        .bind(text(v, "name"))
        .bind(text(v, "email"))
        .bind(PriorityArg::from_value(&v["priority"]))
        .bind(v["isActive"] != false)
        .bind(remaining(v, FIELDS)?)
        .bind(required(v, "createdAt")?)
        .bind(required(v, "updatedAt")?)
        .bind(required(v, "id")?)
        .execute(c)
        .await?;
    Ok(())
}
pub async fn get_provider_connections(
    pool: &SqlitePool,
    provider: Option<&str>,
    active: Option<bool>,
) -> Result<Vec<Value>> {
    sqlx::query("SELECT * FROM providerConnections WHERE (?1 IS NULL OR provider=?1) AND (?2 IS NULL OR isActive=?2) ORDER BY COALESCE(NULLIF(priority,0),999),rowid").bind(provider).bind(active).fetch_all(pool).await?.into_iter().map(decode).collect()
}
async fn lookup(c: &mut SqliteConnection, id: &str) -> Result<Option<Value>> {
    sqlx::query("SELECT * FROM providerConnections WHERE id=?")
        .bind(id)
        .fetch_optional(c)
        .await?
        .map(decode)
        .transpose()
}
pub async fn get_provider_connection_by_id(pool: &SqlitePool, id: &str) -> Result<Option<Value>> {
    lookup(&mut *pool.acquire().await?, id).await
}
pub(crate) fn zed_identity_matches(old: &Value, fresh: &Value) -> bool {
    let before = &old["providerSpecificData"];
    let after = &fresh["providerSpecificData"];
    let org = |value: &Value| value.is_null() || value == "";
    let left = &before["organizationId"];
    let right = &after["organizationId"];
    before["userId"].as_str().is_some_and(|id| !id.trim().is_empty() && after["userId"] == id)
        && ((org(left) && org(right))
            || left.as_str().is_some_and(|id| !id.trim().is_empty() && right == id))
}

fn device_identity_matches(old: &Value, fresh: &Value) -> bool {
    let before = &old["providerSpecificData"];
    let after = &fresh["providerSpecificData"];
    let matched = |key: &str| {
        before[key].as_str().is_some_and(|id| !id.trim().is_empty() && after[key] == id)
    };
    let email_matches = || {
        text(old, "email").zip(text(fresh, "email"))
            .is_some_and(|(a, b)| !a.trim().is_empty() && a.trim().eq_ignore_ascii_case(b.trim()))
    };
    match old["provider"].as_str() {
        Some("kimchi") => {
            matched("userId") || ((before["userId"].is_null() || before["userId"] == "")
                && email_matches() && matched("username"))
        }
        Some("zed") => zed_identity_matches(old, fresh),
        Some("qoder" | "qoder-cn") => {
            let organization = &before["organizationId"];
            let incoming = &after["organizationId"];
            (organization.is_null() || organization == "" || incoming.is_null()
                || incoming == "" || organization == incoming)
                && (matched("userId") || ((before["userId"].is_null() || before["userId"] == "")
                    && email_matches()))
        }
        Some("opendesign-go") => {
            // A shared workspace alone does not identify its member.
            email_matches() && (before["opendesignWorkspaceId"].is_null()
                || matched("opendesignWorkspaceId"))
        }
        // The device grant carries no account identity; never reuse another grant's refresh token.
        Some("codebuddy-cn" | "codebuddy-intl") => {
            old["provider"] == fresh["provider"] && old["authType"] == "oauth" && fresh["authType"] == "oauth"
                && ["refreshToken", "accessToken"].iter().any(|&field| {
                    old[field].as_str().is_some_and(|value| !value.trim().is_empty() && fresh[field] == value)
                })
        },
        _ => true,
    }
}
fn same(a: &Value, b: &Value) -> bool {
    if a["authType"] != b["authType"] {
        return false;
    }
    if b["authType"] == "apikey" {
        return text(b, "name").is_some() && a["name"] == b["name"];
    }
    if b["authType"] == "oauth" && matches!(b["provider"].as_str(), Some("kimchi" | "zed")) {
        return a["provider"] == b["provider"] && device_identity_matches(a, b);
    }
    if b["authType"] != "oauth" || text(b, "email").is_none() || a["email"] != b["email"] {
        return false;
    }
    if !device_identity_matches(a, b) {
        return false;
    }
    let x = &a["providerSpecificData"];
    let y = &b["providerSpecificData"];
    let left = text(x, "chatgptAccountId");
    let right = text(y, "chatgptAccountId");
    if b["provider"] == "codex" || left.is_some() || right.is_some() {
        return left.is_some() && left == right;
    }
    text(x, "username") == text(y, "username")
}
async fn clear_catalog(c: &mut SqliteConnection, provider: &str, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM kv WHERE scope='providerModels' AND key=?1 AND NOT EXISTS(SELECT 1 FROM providerConnections WHERE provider=?1 AND id!=?2)").bind(provider).bind(id).execute(c).await?;
    Ok(())
}
fn account_patch<'a>(old: &Value, patch: &'a Value) -> Result<std::borrow::Cow<'a, Value>> {
    // Reconnect against the locked row; a login response is not an account settings edit.
    if old["authType"] == "oauth"
        && patch["authType"] == "oauth"
        && (patch["testStatus"] == "active" || old["provider"] == "chatgpt")
        && text(patch, "accessToken").is_some()
    {
        if patch.get("provider").is_some() && patch["provider"] != old["provider"] {
            return Err(invalid("OAuth provider mismatch"));
        }
        // SIWC also persists denied plan access, so check the binding before filtering by status.
        if old["provider"] == "chatgpt" {
            let before = &old["providerSpecificData"];
            let after = &patch["providerSpecificData"];
            if !["issuer", "subject", "clientId"].iter().all(|&key| {
                text(before, key).is_some_and(|id| !id.trim().is_empty() && after[key] == id)
            }) {
                return Err(invalid("OAuth account mismatch"));
            }
        }
        if patch["testStatus"] != "active" {
            return Ok(std::borrow::Cow::Borrowed(patch));
        }
        if !device_identity_matches(old, patch) {
            return Err(invalid("OAuth account mismatch"));
        }
        let mut fresh = patch.clone();
        if old["provider"] == "kimchi" {
            if let Some(user) = text(&fresh["providerSpecificData"], "userId")
                && fresh["email"] == format!("kimchi-user-{user}")
                && text(old, "email").is_some_and(|email| email.contains('@'))
            {
                fresh["email"] = old["email"].clone();
            }
            if let Some(meta) = fresh["providerSpecificData"].as_object_mut() {
                meta.retain(|key, value| {
                    !matches!(key.as_str(), "userId" | "username")
                        || value.as_str().is_some_and(|s| !s.trim().is_empty())
                });
            }
        }
        if matches!(old["provider"].as_str(), Some("qoder" | "qoder-cn")) {
            // A failed optional profile lookup returns a synthetic email and an empty organization.
            if let Some(user) = text(&fresh["providerSpecificData"], "userId")
                && fresh["email"] == format!("qoder-user-{user}")
                && text(old, "email").is_some_and(|email| email.contains('@'))
            {
                fresh["email"] = old["email"].clone();
            }
            if let Some(meta) = fresh["providerSpecificData"].as_object_mut() {
                meta.retain(|key, value| {
                    key != "organizationId" || value.as_str().is_some_and(|s| !s.trim().is_empty())
                });
            }
        }
        if let Some(fields) = fresh.as_object_mut() {
            fields.retain(|key, value| {
                !matches!(key.as_str(), "name" | "priority" | "isActive")
                    && (!value.is_null() || key == "expiresAt")
            });
        }
        return Ok(std::borrow::Cow::Owned(fresh));
    }
    Ok(std::borrow::Cow::Borrowed(patch))
}
const AWS_SOURCES: [&str; 5] = ["profile", "awsProfile", "ssoSession", "ssoStartUrl", "sso"];
const AWS_MODES: [&str; 3] = ["authMethod", "authType", "credentialSource"];

fn aws_mode(value: &Value) -> Option<&'static str> {
    let mode = value.as_str()?.trim();
    ["profile", "sso"].into_iter().find(|s| mode.eq_ignore_ascii_case(s))
}

fn aws_profile_or_sso(data: &Value) -> bool {
    AWS_SOURCES.iter().any(|&key| !data[key].is_null() && data[key] != "")
        || AWS_MODES.iter().any(|&key| aws_mode(&data[key]).is_some())
}

fn clears_aws_source(before: &Value, incoming: &Value) -> bool {
    AWS_SOURCES.iter().any(|&key| {
        !before[key].is_null() && before[key] != "" && incoming.get(key).is_some()
    }) || AWS_MODES.iter().any(|&key| {
        aws_mode(&before[key]).is_some() && incoming.get(key).is_some()
    })
}

fn aws_auth_changed(old: &Value, new: &Value) -> bool {
    let before = &old["providerSpecificData"];
    let after = &new["providerSpecificData"];
    let region = |value: &Value| match value {
        Value::Null => Value::String(String::new()),
        Value::String(raw) if !raw.trim().is_empty() => json!(raw.trim()),
        other => other.clone(),
    };
    if region(&before["region"]) != region(&after["region"]) {
        return true;
    }
    for key in ["awsProfile", "ssoSession", "ssoStartUrl", "sso"] {
        let present = |v: &Value| !v[key].is_null() && v[key] != "";
        if (present(before) || present(after)) && before[key] != after[key] {
            return true;
        }
    }
    for key in AWS_MODES {
        if aws_mode(&before[key]) != aws_mode(&after[key]) {
            return true;
        }
    }
    // A named profile takes precedence over any saved static credentials.
    if text(before, "profile").is_some() || text(after, "profile").is_some() {
        return before["profile"] != after["profile"];
    }
    old["apiKey"] != new["apiKey"]
        || before["accessKeyId"] != after["accessKeyId"]
        || text(before, "sessionToken") != text(after, "sessionToken")
        || before["expiration"] != after["expiration"]
}
const AWS_TOKEN_REQUIRED: &str = "Session token is required for temporary AWS credentials";
const AWS_INVALID_TOKEN: &str = "Invalid AWS session token";
const AWS_INVALID_EXPIRATION: &str = "Invalid AWS credential expiration";
const AWS_KEYS_REQUIRED: &str = "To switch to AWS keys, clear the profile or SSO source and submit both the access key ID and secret access key";
pub(crate) const AWS_INPUT_ERRORS: &[&str] = &[
    AWS_TOKEN_REQUIRED, AWS_INVALID_TOKEN, AWS_INVALID_EXPIRATION, AWS_KEYS_REQUIRED,
];

fn aws_field(data: &Value, key: &str) -> bool {
    text(data, key).is_some_and(|s| !s.trim().is_empty())
}

fn validate_aws_credentials(specific: &Value) -> Result<()> {
    if aws_field(specific, "profile") {
        return Ok(());
    }
    let Some(id) = text(specific, "accessKeyId").map(str::trim) else {
        return Ok(());
    };
    let token = specific["sessionToken"].as_str().unwrap_or_default();
    if id.starts_with("ASIA") && token.trim().is_empty() {
        return Err(invalid(AWS_TOKEN_REQUIRED));
    }
    if !token.trim().is_empty() && !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid(AWS_INVALID_TOKEN));
    }
    if !specific["expiration"].is_null()
        && !specific["expiration"].as_str().is_some_and(|s| {
            chrono::DateTime::parse_from_rfc3339(s).is_ok()
        })
    {
        return Err(invalid(AWS_INVALID_EXPIRATION));
    }
    Ok(())
}

fn validate_aws_change(old: &Value, patch: &Value, merged: &Value) -> Result<()> {
    let before = &old["providerSpecificData"];
    let after = &merged["providerSpecificData"];
    let incoming = &patch["providerSpecificData"];
    let external = aws_profile_or_sso(before);
    let switching = external && !aws_profile_or_sso(after);
    if switching && !replaces_aws_keys(old, patch) {
        return Err(invalid(AWS_KEYS_REQUIRED));
    }
    if external && !switching
        && ((aws_field(patch, "apiKey") && old["apiKey"] != patch["apiKey"])
            || (aws_field(incoming, "accessKeyId") && before["accessKeyId"] != incoming["accessKeyId"]))
    {
        return Err(invalid(AWS_KEYS_REQUIRED));
    }
    if switching || old["apiKey"] != merged["apiKey"]
        || incoming.get("sessionToken").is_some_and(Value::is_null)
        || ["profile", "accessKeyId", "sessionToken", "expiration"]
            .iter().any(|&key| before[key] != after[key])
    {
        validate_aws_credentials(after)?;
    }
    Ok(())
}

fn replaces_aws_keys(old: &Value, patch: &Value) -> bool {
    let before = &old["providerSpecificData"];
    let incoming = &patch["providerSpecificData"];
    if !aws_field(patch, "apiKey") || !aws_field(incoming, "accessKeyId") || aws_profile_or_sso(incoming) {
        return false;
    }
    let secret_changed = text(old, "apiKey").map(str::trim) != text(patch, "apiKey").map(str::trim);
    let id_changed = text(before, "accessKeyId").map(str::trim)
        != text(incoming, "accessKeyId").map(str::trim);
    if aws_profile_or_sso(before) {
        // Echoed fields on metadata edits are not an implicit source switch.
        return (secret_changed && id_changed) || clears_aws_source(before, incoming);
    }
    secret_changed || id_changed || (aws_field(incoming, "sessionToken")
        && before["sessionToken"] != incoming["sessionToken"])
}

fn next_version(previous: &str, stamp: &str) -> Result<Value> {
    // SQLite's clock can return the same millisecond for consecutive writes.
    Ok(match chrono::DateTime::parse_from_rfc3339(previous) {
        Ok(previous) if previous >= chrono::DateTime::parse_from_rfc3339(stamp)
            .map_err(|_| invalid("Invalid database clock"))? => {
            let next = previous.checked_add_signed(chrono::Duration::milliseconds(1))
                .ok_or_else(|| invalid("Timestamp overflow"))?;
            json!(next.to_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        }
        _ => json!(stamp),
    })
}

async fn change(
    c: &mut SqliteConnection, old: Value, patch: &Value, overwrite: bool, rotation: bool, manual: bool,
) -> Result<(Value, bool)> {
    let mut v = old.clone();
    merge(&mut v, patch)?;
    v["id"] = old["id"].clone();
    v["createdAt"] = old["createdAt"].clone();
    let aws = matches!(old["provider"].as_str(), Some("bedrock" | "bedrock-xai"));
    // Public views omit credentials and private provider fields.
    for key in ["apiKey", "accessToken", "refreshToken", "idToken"] {
        if old.get(key).is_some() && text(&v, key).is_none_or(|s| s.trim().is_empty()) {
            v[key] = old[key].clone();
        }
    }
    if let Some(incoming) = patch.get("providerSpecificData") {
        let mut data = old["providerSpecificData"].clone();
        if !incoming.is_null() {
            if data.is_null() {
                data = json!({});
            }
            let fields = data.as_object_mut().ok_or_else(|| invalid("Expected stored object"))?;
            if overwrite && aws && aws_field(incoming, "profile")
                && incoming["profile"] != old["providerSpecificData"]["profile"]
            {
                v["apiKey"] = json!(text(patch, "apiKey").unwrap_or_default());
                for key in ["accessKeyId", "sessionToken", "expiration"] {
                    fields.remove(key);
                }
            } else if aws && replaces_aws_keys(&old, patch) {
                // A replacement key pair must not inherit the previous session.
                for key in AWS_SOURCES.into_iter().chain(["sessionToken", "expiration"]) {
                    fields.remove(key);
                }
                for key in AWS_MODES {
                    if fields.get(key).and_then(aws_mode).is_some() {
                        fields.remove(key);
                    }
                }
            }
            for (key, value) in incoming.as_object().ok_or_else(|| invalid("Expected object patch"))? {
                // A missing region inherits the locked row; clearing it must not select a default host.
                if key == "region" && fields.get(key).is_some_and(|v| !v.is_null())
                    && value.as_str().is_none_or(|s| s.trim().is_empty())
                {
                    return Err(invalid("Invalid provider region"));
                }
                let session = aws && key == "sessionToken";
                if session && value.as_str().is_some_and(|s| s.trim().is_empty()) {
                    continue;
                }
                if value.is_null() && (key == "proxyPoolId" || session) {
                    fields.remove(key);
                } else {
                    fields.insert(key.clone(), value.clone());
                }
            }
        }
        v["providerSpecificData"] = data;
    }
    if aws {
        let before = &old["providerSpecificData"];
        let incoming = &patch["providerSpecificData"];
        let id_changed = aws_field(incoming, "accessKeyId")
            && text(before, "accessKeyId").map(str::trim) != text(incoming, "accessKeyId").map(str::trim);
        if id_changed && (!aws_field(patch, "apiKey")
            || text(&old, "apiKey").map(str::trim) == text(patch, "apiKey").map(str::trim))
        {
            return Err(invalid(AWS_KEYS_REQUIRED));
        }
        // Discard echoed session fields after merging, before validating temporary keys.
        let token_changed = aws_field(incoming, "sessionToken")
            && incoming["sessionToken"] != before["sessionToken"];
        if let Some(fields) = v["providerSpecificData"].as_object_mut() {
            if (id_changed && !token_changed) || incoming.get("sessionToken").is_some_and(Value::is_null) {
                fields.remove("sessionToken");
                fields.remove("expiration");
            } else if token_changed && incoming.get("expiration").is_none() {
                fields.remove("expiration");
            }
        }
        validate_aws_change(&old, patch, &v)?;
    }
    let config_changed = manual && (old["apiKey"] != v["apiKey"]
        || patch["providerSpecificData"].as_object().is_some_and(|fields| {
            fields.keys().any(|key| {
                !matches!(key.as_str(), "enabledModels" | "customModels")
                    && old["providerSpecificData"][key] != v["providerSpecificData"][key]
            })
        }));
    if (aws && aws_auth_changed(&old, &v)) || (config_changed && !patch["testStatus"].is_string()) {
        v["testStatus"] = json!("unknown");
    } else if patch["testStatus"] == "active" {
        for k in ["lastError", "lastErrorAt"] {
            v[k] = patch[k].clone();
        }
        v["errorCode"] = Value::Null;
        v["rateLimitedUntil"] = Value::Null;
        v["backoffLevel"] = json!(0);
        if let Some(obj) = old.as_object() {
            for k in obj.keys().filter(|k| k.starts_with("modelLock_")) {
                v[k] = Value::Null;
            }
        }
        let binding = "antigravityAccountBinding";
        if old["provider"] == "antigravity"
            && patch["authType"] == "oauth"
            && text(&patch["providerSpecificData"], binding).is_some()
        {
            let matched = match text(&old["providerSpecificData"], binding) {
                Some(a) => Some(a) == text(&patch["providerSpecificData"], binding),
                None => text(&old, "email")
                    .zip(text(patch, "email"))
                    .is_some_and(|(a, b)| a.trim().eq_ignore_ascii_case(b.trim())),
            };
            if !matched {
                return Err(invalid("Account binding mismatch"));
            }
        }
    }
    // Match the account header selected by Codex balance probes.
    let mimo = old["provider"] == "xiaomi-mimo"
        && matches!(text(&old, "authType"), Some("api_key" | "oauth"));
    let mimo_credentials_changed = mimo && (old["accessToken"] != v["accessToken"]
        || ["mimoPassToken", "mimoUserId", "mimoCUserId"].iter().any(|&field| {
            old["providerSpecificData"][field] != v["providerSpecificData"][field]
        }));
    if mimo && (mimo_credentials_changed || old["email"] != v["email"]
        || ["uid", "region", "modelCount"].iter().any(|&field| {
            patch["providerSpecificData"].get(field).is_some()
        }))
    {
        check_mimo_identity(c, &v, Some(&old)).await?;
    }
    fn account_source(row: &Value) -> &Value {
        let extra = &row["providerSpecificData"];
        if row["provider"] != "codex" {
            return &extra["chatgptAccountId"];
        }
        for key in ["workspaceId", "accountId", "chatgptAccountId"] {
            if !extra[key].is_null() && extra[key] != "" {
                return &extra[key];
            }
        }
        &Value::Null
    }
    let source_changed = ["provider", "apiKey", "email", "authType", "projectId"]
        .iter()
        .any(|&k| old[k] != v[k])
        || (old["authType"] == "access_token" && old["accessToken"] != v["accessToken"])
        || mimo_credentials_changed
        || account_source(&old) != account_source(&v)
        || [
            "baseUrl",
            "region",
            "kimchiEndpoint",
            "projectId",
            "antigravityAccountBinding",
        ]
        .iter()
        .any(|&k| old["providerSpecificData"][k] != v["providerSpecificData"][k]);
    if source_changed {
        if has_codex_lock_evidence(&v) {
            v["lastError"] = json!(GENERIC_429);
        }
        clear_catalog(c, required(&old, "provider")?, required(&old, "id")?).await?;
    }
    if PING_PROVIDERS.iter().any(|(provider, _)| old["provider"] == *provider || v["provider"] == *provider)
        && (source_changed || (!rotation && ["accessToken", "refreshToken", "idToken"].iter().any(|&k| old[k] != v[k]))) {
        forget_ping(c, required(&old, "id")?).await?;
    }
    v["updatedAt"] = next_version(required(&old, "updatedAt")?, &now(c).await?)?;
    store(c, &v, true).await?;
    let resync = source_changed || (old["isActive"] != true && v["isActive"] == true);
    Ok((v, resync))
}
async fn reorder(c: &mut SqliteConnection, provider: &str) -> Result<()> {
    // Compare instants across legacy offsets; keep insertion order for ties at JS millisecond precision.
    sqlx::query(
        "WITH ranked AS MATERIALIZED (
            SELECT id, row_number() OVER (
                ORDER BY COALESCE(priority,0),
                    COALESCE(julianday(CASE WHEN substr(updatedAt,20,5) GLOB '.[0-9][0-9][0-9][0-9]' THEN
                        substr(updatedAt,1,23) || ltrim(substr(updatedAt,24),'0123456789')
                    ELSE updatedAt END),julianday(0,'unixepoch')) DESC, rowid
            ) AS n FROM providerConnections WHERE provider=?1
        ) UPDATE providerConnections SET priority=ranked.n FROM ranked
          WHERE providerConnections.id=ranked.id AND priority IS NOT ranked.n",
    ).bind(provider).execute(c).await?;
    Ok(())
}
type CatalogHook = std::sync::Arc<dyn Fn(&Value) + Send + Sync>;
static CATALOG_HOOKS: std::sync::Mutex<Vec<(SqlitePool, CatalogHook)>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) struct CatalogSubscription(CatalogHook);

impl Drop for CatalogSubscription {
    fn drop(&mut self) {
        CATALOG_HOOKS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, hook)| !std::sync::Arc::ptr_eq(hook, &self.0));
    }
}

pub(crate) fn subscribe_catalog(pool: &SqlitePool, hook: CatalogHook) -> CatalogSubscription {
    CATALOG_HOOKS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push((pool.clone(), hook.clone()));
    CatalogSubscription(hook)
}

fn notify_catalog(pool: &SqlitePool, saved: &Value) {
    if saved["isActive"] != true {
        return;
    }
    // Pool clones share options; separate databases must never wake one another.
    let hooks = CATALOG_HOOKS.lock().unwrap_or_else(|e| e.into_inner());
    for (owner, hook) in hooks.iter() {
        if std::ptr::eq(owner.options(), pool.options()) {
            hook(saved);
        }
    }
}

pub(crate) async fn save_kiro_social(
    pool: &SqlitePool,
    data: &Value,
    reconnect: Option<&str>,
) -> Result<Option<Value>> {
    let extra = &data["providerSpecificData"];
    let binding = required(extra, "kiroAccountBinding")?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let rows = sqlx::query("SELECT * FROM providerConnections WHERE provider=? AND authType=?")
        .bind("kiro")
        .bind("oauth")
        .fetch_all(&mut *tx)
        .await?;
    let mut matched = None;
    let mut unbound = false;
    for row in rows {
        let old = decode(row)?;
        let specific = &old["providerSpecificData"];
        if specific["authMethod"] != extra["authMethod"] {
            continue;
        }
        let Some(previous) = text(specific, "kiroAccountBinding") else {
            unbound = true;
            continue;
        };
        if previous != binding {
            continue;
        }
        if matched.is_some() || specific["provider"] != extra["provider"] {
            return Ok(None);
        }
        matched = Some(old);
    }
    let saved = if let Some(old) = matched {
        if reconnect.is_some_and(|id| old["id"] != id) {
            return Ok(None);
        }
        let patch = account_patch(&old, data)?;
        change(&mut tx, old, &patch, false, false, false).await?.0
    } else {
        if reconnect.is_some() || unbound {
            return Ok(None);
        }
        insert_connection(&mut tx, data, "kiro", "oauth").await?
    };
    tx.commit().await?;
    notify_catalog(pool, &saved);
    Ok(Some(saved))
}

pub(crate) async fn import_codex_connection(pool: &SqlitePool, data: &Value) -> Result<Value> {
    let auth = required(data, "authType")?;
    let token = required(data, "accessToken")?;
    if data["provider"] != "codex" || !matches!(auth, "oauth" | "access_token") || token.is_empty() {
        return Err(invalid("Invalid Codex import"));
    }
    // Reserve the writer before lookup so concurrent imports see the first committed ID.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing = sqlx::query(
        "SELECT * FROM providerConnections WHERE provider='codex'
         AND authType IN ('oauth','access_token') AND json_extract(data,'$.accessToken')=?
         ORDER BY COALESCE(NULLIF(priority,0),999),rowid LIMIT 1",
    )
    .bind(token)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = existing {
        let saved = decode(row)?;
        tx.commit().await?;
        return Ok(saved);
    }
    let saved = insert_connection(&mut tx, data, "codex", auth).await?;
    tx.commit().await?;
    notify_catalog(pool, &saved);
    Ok(saved)
}

pub(crate) const NODE_CHANGED: &str = "NODE_CHANGED";
pub(crate) const NODE_MISSING: &str = "NODE_NOT_FOUND";

#[derive(PartialEq)]
pub(crate) struct NodeSnapshot {
    id: String,
    kind: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) data: String,
    created_at: String,
    pub(crate) updated_at: String,
}

pub(crate) async fn node_snapshot(c: &mut SqliteConnection, id: &str) -> Result<NodeSnapshot> {
    let row = sqlx::query("SELECT id,type,name,data,createdAt,updatedAt FROM providerNodes WHERE id=?")
        .bind(id)
        .fetch_optional(c)
        .await?
        .ok_or_else(|| invalid(NODE_MISSING))?;
    Ok(NodeSnapshot {
        id: row.try_get("id")?,
        kind: row.try_get("type")?,
        name: row.try_get("name")?,
        data: row.try_get("data")?,
        created_at: row.try_get("createdAt")?,
        updated_at: row.try_get("updatedAt")?,
    })
}

pub async fn create_provider_connection(pool: &SqlitePool, data: &Value) -> Result<Value> {
    create_connection(pool, data, None, None, false).await
}

pub(crate) const PROVIDER_NAME_CONFLICT: &str = "PROVIDER_NAME_CONFLICT";
pub(crate) const CONNECTION_CHANGED: &str = "PROVIDER_CONNECTION_CHANGED";

pub(crate) async fn create_provider_connection_if_current(
    pool: &SqlitePool,
    data: &Value,
    expected: Option<&NodeSnapshot>,
    target: Option<&str>,
) -> Result<Value> {
    if matches!(data["provider"].as_str(), Some("bedrock" | "bedrock-xai")) {
        let mut input = data.clone();
        if let Some(fields) = input.as_object_mut() {
            for key in ["testStatus", "lastError", "lastErrorAt"] {
                fields.remove(key);
            }
        }
        return create_connection(pool, &input, expected, target, true).await;
    }
    create_connection(pool, data, expected, target, true).await
}

fn mimo_region(specific: &Value) -> &str {
    text(specific, "region").filter(|s| !s.is_empty()).unwrap_or("cn")
}

fn mimo_id(specific: &Value, field: &str) -> Option<String> {
    let uid = &specific[field];
    uid.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
        .or_else(|| uid.as_u64().map(|n| n.to_string()))
}

// Compare the merged account under the SQLite writer lock, including session-only imports.
async fn check_mimo_identity(
    c: &mut SqliteConnection,
    account: &Value,
    previous: Option<&Value>,
) -> Result<()> {
    let specific = &account["providerSpecificData"];
    let key = text(account, "accessToken").filter(|s| !s.trim().is_empty());
    let region = mimo_region(specific);
    let session = mimo_id(specific, "mimoUserId");
    if !matches!(region, "cn" | "sgp" | "ams" | "ru" | "in")
        || (key.is_none() && (session.is_none() || text(specific, "mimoPassToken").is_none_or(|s| s.trim().is_empty())))
    {
        return Err(invalid("Invalid Xiaomi MiMo account"));
    }
    if let Some(old) = previous {
        let before = &old["providerSpecificData"];
        if mimo_region(before) != region || ["uid", "mimoUserId"].iter().any(|field| {
            let id = mimo_id(before, field);
            id.is_some() && id != mimo_id(specific, field)
        }) {
            return Err(invalid(CONNECTION_CHANGED));
        }
    }
    let uid = mimo_id(specific, "uid").or_else(|| {
        text(account, "email")?.strip_suffix("@xiaomi").map(str::to_owned)
    });
    let address = uid.as_ref().map(|id| format!("{id}@xiaomi"));
    let rows = sqlx::query("SELECT * FROM providerConnections WHERE provider=?")
        .bind("xiaomi-mimo")
        .fetch_all(c)
        .await?;
    for row in rows {
        let other = decode(row)?;
        if previous.is_some_and(|old| other["id"] == old["id"]) {
            continue;
        }
        let details = &other["providerSpecificData"];
        if mimo_region(details) != region {
            continue;
        }
        if key.is_some_and(|k| other["accessToken"] == k || other["apiKey"] == k)
            || (session.is_some() && mimo_id(details, "mimoUserId") == session)
            || address.as_deref().is_some_and(|email| other["email"] == email)
            || (uid.is_some() && mimo_id(details, "uid") == uid)
        {
            return Err(invalid(PROVIDER_NAME_CONFLICT));
        }
    }
    Ok(())
}

async fn create_connection(
    pool: &SqlitePool,
    data: &Value,
    expected: Option<&NodeSnapshot>,
    target: Option<&str>,
    manual: bool,
) -> Result<Value> {
    let provider = required(data, "provider")?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(expected) = expected
        && &node_snapshot(&mut tx, provider).await? != expected
    {
        return Err(invalid(NODE_CHANGED));
    }
    let auth = text(data, "authType").unwrap_or("oauth");
    let mimo = provider == "xiaomi-mimo" && matches!(auth, "api_key" | "oauth");
    if mimo && target.is_none() {
        check_mimo_identity(&mut tx, data, None).await?;
    }
    if provider == "kiro"
        && auth == "oauth"
        && matches!(
            text(&data["providerSpecificData"], "authMethod"),
            Some("google" | "github")
        )
    {
        return Err(invalid("Kiro social login requires verified identity"));
    }
    if let Some(id) = target {
        let old = lookup(&mut tx, id).await?
            .filter(|row| row["provider"] == provider && row["authType"] == auth && row["id"] == id)
            .ok_or_else(|| invalid(CONNECTION_CHANGED))?;
        let mut patch = data.clone();
        if patch["name"].is_null() {
            patch["name"] = old["name"].clone();
        } else if patch["name"] != old["name"] {
            let occupied: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM providerConnections WHERE provider=? AND authType=? AND name=? AND id<>?)",
            )
            .bind(provider)
            .bind(auth)
            .bind(required(&patch, "name")?)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
            if occupied {
                return Err(invalid(CONNECTION_CHANGED));
            }
        }
        let (saved, _) = change(&mut tx, old, &patch, true, false, true).await?;
        tx.commit().await?;
        notify_catalog(pool, &saved);
        return Ok(saved);
    }
    if auth == "apikey" || (auth == "oauth" && provider != "kiro" && !mimo) {
        let rows = if auth == "oauth" && matches!(provider, "kimchi" | "zed") {
            // Email can be missing or synthetic. Prefer verified IDs over legacy profiles.
            sqlx::query("SELECT * FROM providerConnections WHERE provider=? AND authType=?
                         ORDER BY NULLIF(json_extract(data, '$.providerSpecificData.userId'), '') IS NULL,
                                  NULLIF(json_extract(data, '$.providerSpecificData.organizationId'), '') IS NULL, rowid")
                .bind(provider)
                .bind(auth)
                .fetch_all(&mut *tx)
                .await?
        } else {
            sqlx::query("SELECT * FROM providerConnections WHERE provider=? AND authType=?
                         AND ((authType='oauth' AND email=?) OR (authType='apikey' AND name=?))")
                .bind(provider)
                .bind(auth)
                .bind(text(data, "email"))
                .bind(text(data, "name"))
                .fetch_all(&mut *tx)
                .await?
        };
        for row in rows {
            let old = decode(row)?;
            if same(&old, data) {
                if data["allowOverwrite"] == false {
                    return Err(invalid(PROVIDER_NAME_CONFLICT));
                }
                let patch = account_patch(&old, data)?;
                let (v, _) = change(&mut tx, old, &patch, auth == "apikey", false, manual).await?;
                tx.commit().await?;
                notify_catalog(pool, &v);
                return Ok(v);
            }
        }
    }
    if matches!(provider, "bedrock" | "bedrock-xai") {
        validate_aws_credentials(&data["providerSpecificData"])?;
    }
    let mut initial;
    let data = if manual && data.get("testStatus").is_none() {
        initial = data.clone();
        initial["testStatus"] = json!("unknown");
        &initial
    } else {
        data
    };
    let saved = insert_connection(&mut tx, data, provider, auth).await?;
    tx.commit().await?;
    notify_catalog(pool, &saved);
    Ok(saved)
}

fn requested_priority(value: &Value) -> Option<Value> {
    if let Some(priority) = value.as_i64() {
        return (priority != 0).then(|| Value::from(priority));
    }
    let number = value.as_f64().filter(|number| *number != 0.0)?;
    numeric_priority(number)
}

fn next_priority(max: &Value) -> Result<Value> {
    if let Some(priority) = max.as_i64() {
        return priority
            .checked_add(1)
            .map(|priority| Value::from(priority))
            .ok_or_else(|| invalid("Priority overflow"));
    }
    let number = max
        .as_f64()
        .filter(|number| number.is_finite())
        .ok_or_else(|| invalid("Invalid provider priority"))?;
    let next = number + 1.0;
    if !next.is_finite() {
        return Err(invalid("Priority overflow"));
    }
    numeric_priority(next).ok_or_else(|| invalid("Invalid provider priority"))
}

async fn insert_connection(
    c: &mut SqliteConnection,
    data: &Value,
    provider: &str,
    auth: &str,
) -> Result<Value> {
    let row = sqlx::query(
        "SELECT COUNT(*),COALESCE(MAX(priority),0) AS max_priority FROM providerConnections WHERE provider=?",
    )
    .bind(provider)
    .fetch_one(&mut *c)
    .await?;
    let count: i64 = row.try_get(0)?;
    let max = priority_value(&row, "max_priority")?;
    let stamp = now(&mut *c).await?;
    let specific = &data["providerSpecificData"];
    let mut name = text(data, "name").map(str::to_owned);
    if name.is_none() && matches!(auth, "oauth" | "access_token") {
        let email = text(data, "email");
        let fallback = if provider == "github" {
            text(specific, "githubLogin")
                .or(text(specific, "githubEmail"))
                .or(email)
                .or(text(specific, "githubName"))
        } else {
            email
        };
        name = Some(
            fallback
                .map(str::to_owned)
                .unwrap_or_else(|| format!("Account {}", count + 1)),
        );
    }
    let priority = match requested_priority(&data["priority"]) {
        Some(priority) => priority,
        None => next_priority(&max)?,
    };
    let mut v = json!({"id":uuid::Uuid::new_v4().to_string(),"provider":provider,"authType":auth,"name":name,"priority":priority,"isActive":data["isActive"]!=false,"createdAt":stamp,"updatedAt":stamp});
    for k in [
        "displayName",
        "email",
        "globalPriority",
        "defaultModel",
        "accessToken",
        "refreshToken",
        "expiresAt",
        "tokenType",
        "scope",
        "projectId",
        "apiKey",
        "testStatus",
        "lastTested",
        "lastError",
        "lastErrorAt",
        "rateLimitedUntil",
        "expiresIn",
        "errorCode",
        "consecutiveUseCount",
        "idToken",
        "lastRefreshAt",
        "providerSpecificData",
    ] {
        if !data[k].is_null() {
            v[k] = data[k].clone();
        }
    }
    if matches!(provider, "bedrock" | "bedrock-xai") && v.get("testStatus").is_none() {
        v["testStatus"] = json!("unknown");
    }
    store(&mut *c, &v, false).await?;
    Ok(v)
}
pub async fn update_provider_connection(
    pool: &SqlitePool,
    id: &str,
    patch: &Value,
) -> Result<Option<Value>> {
    update_provider_connection_if_current(pool, id, patch, None).await
}

fn refresh_after_usage(snapshot: &Value, current: &Value, patch: &Value) -> bool {
    if current["authType"] != "oauth"
        || current["isActive"] != true
        || text(current, "refreshToken").is_none_or(|s| s.trim().is_empty())
        || text(patch, "accessToken").is_none_or(|s| s.trim().is_empty())
        || text(patch, "lastRefreshAt").is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
        || !patch.as_object().is_some_and(|fields| {
            fields.keys().all(|key| matches!(key.as_str(),
                "accessToken" | "refreshToken" | "idToken" | "expiresIn" | "expiresAt"
                | "tokenExpiresAt" | "lastRefreshAt" | "providerSpecificData"
            ))
        })
    {
        return false;
    }
    if let Some(extra) = patch.get("providerSpecificData") {
        if !extra.as_object().is_some_and(|fields| {
            fields.keys().all(|key| key == "refreshExpiresAt")
        }) {
            return false;
        }
    }
    same_except_usage(snapshot, current)
}

fn same_except_usage(snapshot: &Value, current: &Value) -> bool {
    // Round-robin writes only these two fields, without advancing updatedAt.
    let stable = |row: &Value| {
        let mut copy = row.clone();
        if let Some(fields) = copy.as_object_mut() {
            fields.remove("lastUsedAt");
            fields.remove("consecutiveUseCount");
        }
        copy
    };
    stable(snapshot) == stable(current)
}

pub(crate) async fn record_aws_identity_if_current(
    pool: &SqlitePool,
    snapshot: &Value,
) -> Result<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(mut row) = lookup(&mut tx, required(snapshot, "id")?).await? else {
        return Ok(false);
    };
    if !same_except_usage(snapshot, &row) || row["isActive"] != true || row["authType"] != "apikey"
        || !matches!(row["provider"].as_str(), Some("bedrock" | "bedrock-xai"))
    {
        return Ok(false);
    }
    // Identity alone does not justify the quota and model lock reset in change().
    row["testStatus"] = json!("active");
    row["lastError"] = Value::Null;
    row["lastErrorAt"] = Value::Null;
    row["updatedAt"] = next_version(required(&row, "updatedAt")?, &now(&mut tx).await?)?;
    store(&mut tx, &row, true).await?;
    tx.commit().await?;
    Ok(true)
}

pub async fn update_provider_connection_if_current(
    pool: &SqlitePool,
    id: &str,
    patch: &Value,
    expected: Option<&Value>,
) -> Result<Option<Value>> {
    update_connection(pool, id, patch, expected, UpdateKind::Normal).await
}

pub(crate) async fn edit_provider_connection(
    pool: &SqlitePool, id: &str, patch: &Value, existing: &Value,
) -> Result<Option<Value>> {
    update_connection(pool, id, patch, Some(existing), UpdateKind::Manual).await
}

pub(crate) async fn record_compatible_probe_if_current(
    pool: &SqlitePool,
    snapshot: &Value,
    patch: &Value,
) -> Result<Option<Value>> {
    let id = required(snapshot, "id")?;
    update_connection(pool, id, patch, Some(snapshot), UpdateKind::CompatibleProbe).await
}

enum UpdateKind {
    Normal,
    Manual,
    CompatibleProbe,
}

async fn update_connection(
    pool: &SqlitePool,
    id: &str,
    patch: &Value,
    expected: Option<&Value>,
    kind: UpdateKind,
) -> Result<Option<Value>> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(old) = lookup(&mut tx, id).await? else {
        return Ok(None);
    };
    if expected.is_some_and(|snapshot| {
        if matches!(kind, UpdateKind::Manual | UpdateKind::CompatibleProbe) {
            return !same_except_usage(snapshot, &old);
        }
        snapshot != &old && !refresh_after_usage(snapshot, &old, patch)
    }) || patch.get("updatedAt").is_some_and(|stamp| stamp != &old["updatedAt"])
    {
        return Ok(None);
    }
    if patch.get("isActive").is_some_and(|active| !active.is_boolean()) {
        return Err(invalid("Invalid connection state"));
    }
    let patch = account_patch(&old, patch)?;
    let rotation = expected.is_some_and(|snapshot| refresh_after_usage(snapshot, &old, &patch));
    let manual = matches!(kind, UpdateKind::Manual);
    if manual && old["authType"] == "apikey" && patch["name"] != old["name"]
        && let Some(name) = patch["name"].as_str().filter(|name| !name.is_empty())
    {
        let occupied: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM providerConnections WHERE provider=? AND authType='apikey' AND name=? AND id<>?)",
        )
        .bind(required(&old, "provider")?)
        .bind(name)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if occupied {
            return Err(invalid(PROVIDER_NAME_CONFLICT));
        }
    }
    let (v, resync) = change(&mut tx, old, &patch, false, rotation, manual).await?;
    if patch.get("priority").is_some() {
        // Return the requested priority while persisting normalized ranks.
        reorder(&mut tx, required(&v, "provider")?).await?;
    }
    tx.commit().await?;
    if resync {
        notify_catalog(pool, &v);
    }
    Ok(Some(v))
}
pub async fn delete_provider_connection(pool: &SqlitePool, id: &str) -> Result<bool> {
    delete_provider_connection_if_current(pool, id, None).await
}

pub async fn delete_provider_connection_if_current(
    pool: &SqlitePool,
    id: &str,
    expected: Option<&Value>,
) -> Result<bool> {
    Ok(delete_provider_connection_returning_provider(pool, id, expected)
        .await?
        .is_some())
}

pub(crate) async fn delete_provider_connection_returning_provider(
    pool: &SqlitePool,
    id: &str,
    expected: Option<&Value>,
) -> Result<Option<String>> {
    // Lock before lookup because a sibling delete can renumber this row across pools.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(old) = lookup(&mut tx, id).await? else {
        return Ok(None);
    };
    if expected.is_some_and(|snapshot| snapshot != &old) {
        return Ok(None);
    }
    let provider = required(&old, "provider")?;
    let deleted = sqlx::query("DELETE FROM providerConnections WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if deleted.rows_affected() != 1 {
        return Err(invalid("Connection not deleted"));
    }
    forget_ping(&mut tx, id).await?;
    clear_catalog(&mut tx, provider, id).await?;
    reorder(&mut tx, provider).await?;
    tx.commit().await?;
    Ok(Some(provider.to_owned()))
}

#[cfg(test)]
mod reconnect_tests {
    use super::*;

    #[tokio::test]
    async fn concurrent_codex_imports_share_one_connection_without_overwrite() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = crate::db::open(dir.path()).await?;
        let second = crate::db::open(dir.path()).await?;
        let single = json!({
            "provider":"codex", "authType":"access_token", "name":"single",
            "accessToken":"synthetic-duplicate", "allowOverwrite":false
        });
        let bulk = json!({
            "provider":"codex", "authType":"oauth", "name":"bulk",
            "accessToken":"synthetic-duplicate", "refreshToken":"synthetic-refresh",
            "allowOverwrite":false
        });
        let (left, right) = tokio::try_join!(
            import_codex_connection(&first, &single),
            import_codex_connection(&second, &bulk),
        )?;
        let id = required(&left, "id")?;
        assert_eq!(id, required(&right, "id")?);
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM providerConnections WHERE provider='codex'",
        )
        .fetch_all(&second)
        .await?;
        assert_eq!(ids, vec![id.to_owned()]);
        let saved = get_provider_connection_by_id(&first, id).await?.unwrap();
        let winner = if left["authType"] == "oauth" { &bulk } else { &single };
        for field in ["authType", "name", "accessToken", "refreshToken"] {
            assert!(left[field] == winner[field]);
            assert!(right[field] == winner[field]);
            assert!(saved[field] == winner[field]);
        }
        first.close().await;
        second.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn failed_codex_insert_rolls_back_and_releases_writer() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let first = crate::db::open(dir.path()).await?;
        let second = crate::db::open(dir.path()).await?;
        // FAIL leaves the inserted row pending until the transaction rolls back.
        sqlx::query(
            "CREATE TRIGGER reject_import AFTER INSERT ON providerConnections
             WHEN NEW.provider='codex' AND NEW.name='rejected'
             BEGIN SELECT RAISE(FAIL, 'import rejected'); END",
        )
        .execute(&first)
        .await?;
        let mut data = json!({
            "provider":"codex", "authType":"oauth", "name":"rejected",
            "accessToken":"synthetic-retry", "allowOverwrite":false
        });
        assert!(import_codex_connection(&first, &data).await.is_err());
        data["name"] = json!("retry");
        let saved = import_codex_connection(&second, &data).await?;
        assert_eq!(saved["name"], "retry");
        assert_eq!(saved["priority"], 1);
        first.close().await;
        second.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn partial_edit_keeps_private_fields_and_rejects_stale_writers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::open(dir.path()).await?;
        let other = crate::db::open(dir.path()).await?;
        let created = create_provider_connection(&pool, &json!({
            "provider":"example", "authType":"apikey", "name":"first", "apiKey":"keep",
            "providerSpecificData":{"sessionToken":"private", "region":"east"}
        })).await?;
        let id = required(&created, "id")?;
        let before = get_provider_connection_by_id(&pool, id).await?.unwrap();
        let patch = json!({"isActive":false, "apiKey":"", "providerSpecificData":{"region":"west"}});
        let saved = update_provider_connection_if_current(&pool, id, &patch, Some(&before)).await?.unwrap();
        assert_eq!(saved["isActive"], false);
        assert_eq!(saved["apiKey"], "keep");
        assert_eq!(saved["providerSpecificData"], json!({"sessionToken":"private","region":"west"}));
        assert_ne!(before["updatedAt"], saved["updatedAt"]);
        assert!(update_provider_connection(&other, id, &before).await?.is_none());
        assert!(update_provider_connection_if_current(&other, id, &patch, Some(&before)).await?.is_none());
        assert!(!delete_provider_connection_if_current(&other, id, Some(&before)).await?);
        assert_eq!(get_provider_connection_by_id(&other, id).await?.as_ref(), Some(&saved));
        assert!(delete_provider_connection_if_current(&other, id, Some(&saved)).await?);
        assert!(update_provider_connection(&pool, id, &patch).await?.is_none());
        assert!(!delete_provider_connection(&pool, id).await?);
        other.close().await;
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn explicit_clear_removes_only_pool_and_aws_session() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::open(dir.path()).await?;
        for provider in ["bedrock", "bedrock-xai", "example"] {
            let aws = provider != "example";
            let row = create_provider_connection(&pool, &json!({
                "provider":provider, "authType":"apikey", "name":"fixture", "apiKey":"keep",
                "refreshToken":"saved", "providerSpecificData":{
                    "proxyPoolId":"pool", "sessionToken":"private", "clientSecret":"other"
                }
            })).await?;
            let id = required(&row, "id")?;
            let blank = json!({"providerSpecificData":{"sessionToken":""}});
            let saved = update_provider_connection(&pool, id, &blank).await?.unwrap();
            assert_eq!(saved["providerSpecificData"]["sessionToken"], if aws { "private" } else { "" });
            assert_eq!(saved["providerSpecificData"]["proxyPoolId"], "pool");
            let clear = json!({"providerSpecificData":{"proxyPoolId":null,"sessionToken":null,"region":null}});
            let updated = update_provider_connection_if_current(&pool, id, &clear, Some(&saved)).await?.unwrap();
            let stored = get_provider_connection_by_id(&pool, id).await?.unwrap();
            assert_eq!(updated, stored);
            let data = &stored["providerSpecificData"];
            assert!(data.get("proxyPoolId").is_none());
            assert_eq!(data.get("sessionToken"), if aws { None } else { Some(&Value::Null) });
            assert_eq!(data.get("region"), Some(&Value::Null));
            assert_eq!(data["clientSecret"], "other");
            assert_eq!(stored["apiKey"], "keep");
            assert_eq!(stored["refreshToken"], "saved");
        }
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn oauth_conflict_and_failed_rotation_preserve_account() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::open(dir.path()).await?;
        let mut login = json!({
            "provider":"claude", "authType":"oauth", "allowOverwrite":false,
            "email":"example@invalid.test", "testStatus":"active", "accessToken":"first",
            "refreshToken":"keep", "providerSpecificData":{"accountUuid":"account-a"}
        });
        let created = create_provider_connection(&pool, &login).await?;
        let id = required(&created, "id")?;
        let other = crate::db::open(dir.path()).await?;
        let snapshot = get_provider_connection_by_id(&pool, id).await?.unwrap();
        let usage = json!({"lastUsedAt":"2026-01-01T00:00:00Z", "consecutiveUseCount":2});
        // Interleave a round-robin write between the refresh read and save.
        sqlx::query("UPDATE providerConnections SET data=json_patch(data,?) WHERE id=?")
            .bind(usage.to_string())
            .bind(id)
            .execute(&other)
            .await?;
        let refresh = json!({"accessToken":"rotated", "lastRefreshAt":"2026-01-01T00:00:01Z"});
        let rotated = update_provider_connection_if_current(&pool, id, &refresh, Some(&snapshot))
            .await?
            .unwrap();
        let stored = get_provider_connection_by_id(&other, id).await?.unwrap();
        assert!(rotated == stored);
        assert!(stored["accessToken"] == refresh["accessToken"]);
        for key in ["lastUsedAt", "consecutiveUseCount"] {
            assert_eq!(stored[key], usage[key]);
        }

        let late = json!({"accessToken":"late", "lastRefreshAt":"2026-01-01T00:00:02Z"});
        for change in [
            "UPDATE providerConnections SET data=json_set(data,'$.accessToken','replacement') WHERE id=?",
            "UPDATE providerConnections SET isActive=0 WHERE id=?",
        ] {
            let stale = get_provider_connection_by_id(&pool, id).await?.unwrap();
            sqlx::query(change).bind(id).execute(&other).await?;
            let current = get_provider_connection_by_id(&other, id).await?.unwrap();
            assert!(update_provider_connection_if_current(&pool, id, &late, Some(&stale))
                .await?
                .is_none());
            assert!(get_provider_connection_by_id(&other, id).await? == Some(current));
        }
        other.close().await;
        update_provider_connection(&pool, id, &json!({
            "quota":{"remaining":3}, "testStatus":"error", "lastError":"limited",
            "backoffLevel":2, "modelLock_example":"later", "isActive":false
        })).await?;
        let before = get_provider_connection_by_id(&pool, id).await?.unwrap();
        assert_eq!(before["providerSpecificData"]["accountUuid"], "account-a");
        assert_eq!(before["quota"]["remaining"], 3);
        assert_eq!(before["refreshToken"], "keep");
        login["accessToken"] = json!("second");
        login["refreshToken"] = Value::Null;
        assert!(create_provider_connection(&pool, &login).await.is_err());
        assert_eq!(get_provider_connections(&pool, Some("claude"), None).await?, vec![before.clone()]);
        login.as_object_mut().unwrap().remove("allowOverwrite");
        sqlx::query("CREATE TRIGGER reject_rotation AFTER UPDATE ON providerConnections BEGIN SELECT RAISE(ABORT, 'write rejected'); END")
            .execute(&pool).await?;
        assert!(update_provider_connection(&pool, id, &login).await.is_err());
        assert_eq!(get_provider_connection_by_id(&pool, id).await?, Some(before));
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn oauth_rotation_keeps_account_settings_and_catalog() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::open(dir.path()).await?;
        let old = create_provider_connection(
            &pool,
            &json!({
                "provider":"codex", "authType":"oauth", "name":"custom", "priority":7,
                "email":"example@invalid.test", "isActive":false, "accessToken":"old",
                "refreshToken":"keep", "expiresAt":"old", "testStatus":"error",
                "providerSpecificData":{"chatgptAccountId":"workspace", "region":"west"}
            }),
        )
        .await?;
        let id = required(&old, "id")?;
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('providerModels','codex','[]')")
            .execute(&pool)
            .await?;
        let mut patch = json!({
            "provider":"codex", "authType":"oauth", "testStatus":"active",
            "name":"default", "priority":1, "isActive":true, "email":null,
            "accessToken":"new", "refreshToken":null, "expiresAt":null,
            "providerSpecificData":{"plan":"new"}
        });
        update_provider_connection(&pool, id, &patch).await?;
        let saved = get_provider_connection_by_id(&pool, id).await?.unwrap();
        for key in [
            "id",
            "name",
            "priority",
            "isActive",
            "email",
            "refreshToken",
        ] {
            assert_eq!(saved[key], old[key]);
        }
        assert_eq!(saved["accessToken"], "new");
        assert!(saved["expiresAt"].is_null());
        assert_eq!(saved["providerSpecificData"]["plan"], "new");
        assert_eq!(saved["providerSpecificData"]["region"], "west");
        assert_eq!(
            saved["providerSpecificData"]["chatgptAccountId"],
            "workspace"
        );
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM kv WHERE scope='providerModels' AND key='codex'",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(count, 1);
        patch["provider"] = json!("other");
        assert!(update_provider_connection(&pool, id, &patch).await.is_err());
        assert_eq!(get_provider_connection_by_id(&pool, id).await?, Some(saved));
        pool.close().await;
        Ok(())
    }
}
