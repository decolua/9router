use crate::{api::auto_options, lib::auth::AuthState};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, SecondsFormat, Utc};
use ring::{
    digest, hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{Value, json};
use sqlx::{Column, QueryBuilder, Row, Sqlite, SqlitePool, sqlite::SqliteRow};
use std::{collections::HashSet, env};
use tokio::{fs, io::AsyncWriteExt};
use uuid::Uuid;

const MAX_NAME: usize = 100;
const MAX_NOTE: usize = 500;
const MAX_ALLOW: usize = 200;
const MAX_ENTRY: usize = 256;
use crate::db::{MAX_USD, MAX_TOKENS};
const ALPHABET: &[u8; 36] = b"abcdefghijklmnopqrstuvwxyz0123456789";

pub fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/keys", auto_options!(get(list).post(create)))
        .route("/api/cli-tools/copy-key", axum::routing::post(copy_key))
        .route("/api/keys/{id}", auto_options!(get(one).put(update).delete(remove)))
}

struct Reply(StatusCode, Value);
type Result<T> = std::result::Result<T, Reply>;

impl IntoResponse for Reply {
    fn into_response(self) -> Response {
        (self.0, [(header::CACHE_CONTROL, "no-store")], Json(self.1)).into_response()
    }
}

fn bad(message: impl Into<String>) -> Reply {
    Reply(StatusCode::BAD_REQUEST, json!({"error":message.into()}))
}

fn failed(action: &str) -> Reply {
    Reply(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({"error":format!("Failed to {action}")}),
    )
}

fn missing() -> Reply {
    Reply(StatusCode::NOT_FOUND, json!({"error":"Key not found"}))
}

fn body(raw: Bytes, action: &str) -> Result<Value> {
    serde_json::from_slice::<Value>(&raw)
        .ok()
        .filter(|v| !v.is_null())
        .ok_or_else(|| failed(action))
}

fn config(name: &str, default: &str) -> Result<String> {
    match env::var(name) {
        Ok(s) if !s.is_empty() => Ok(s),
        Err(env::VarError::NotUnicode(_)) => Err(failed("create key")),
        _ => Ok(default.to_owned()),
    }
}

fn hex(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02x}")).collect()
}

async fn ensure_identity(path: &std::path::Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path).await {
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    // Publish a complete UUID without overwriting a concurrent initializer.
    let tmp = path.with_extension(Uuid::new_v4().to_string());
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&tmp).await?;
    let result = async {
        file.write_all(Uuid::new_v4().to_string().as_bytes())
            .await?;
        file.sync_all().await?;
        match fs::hard_link(&tmp, path).await {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        }
    }
    .await;
    fs::remove_file(tmp).await?;
    result
}

async fn generate(pool: &SqlitePool) -> Result<(String, String)> {
    let fail = || failed("create key");
    let options = pool.connect_options();
    let dir = options.get_filename().parent().ok_or_else(fail)?;
    let root = dir.parent().ok_or_else(fail)?;
    if !dir.ends_with("db") || root.as_os_str().is_empty() {
        return Err(fail());
    }
    if !fs::symlink_metadata(root)
        .await
        .map_err(|_| fail())?
        .is_dir()
    {
        return Err(fail());
    }
    let path = root.join("machine-id");
    ensure_identity(&path).await.map_err(|_| fail())?;
    if !fs::symlink_metadata(&path)
        .await
        .map_err(|_| fail())?
        .is_file()
    {
        return Err(fail());
    }
    let raw = fs::read_to_string(path).await.map_err(|_| fail())?;
    let salt = config("MACHINE_ID_SALT", "endpoint-proxy-salt")?;
    if trim(&raw).is_empty() || salt == "9r-cli-auth" {
        return Err(fail());
    }
    let hash = digest::digest(&digest::SHA256, format!("{}{salt}", trim(&raw)).as_bytes());
    let machine = hex(&hash.as_ref()[..8]);
    let rng = SystemRandom::new();
    let mut suffix = String::new();
    while suffix.len() < 6 {
        let mut byte = [0];
        rng.fill(&mut byte).map_err(|_| fail())?;
        let n = byte[0] as usize;
        if n < 256 / ALPHABET.len() * ALPHABET.len() {
            suffix.push(ALPHABET[n % ALPHABET.len()] as char);
        }
    }
    let secret = config("API_KEY_SECRET", "endpoint-proxy-api-key-secret")?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, format!("{machine}{suffix}").as_bytes());
    let crc = hex(&tag.as_ref()[..4]);
    Ok((format!("sk-{machine}-{suffix}-{crc}"), machine))
}

fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn normalize(allow: &[Value]) -> Vec<&str> {
    let mut seen = HashSet::new();
    allow
        .iter()
        .filter_map(Value::as_str)
        .map(trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .collect()
}

fn access(v: &Value) -> Result<Value> {
    let obj = v
        .as_object()
        .ok_or_else(|| bad("access must be an object { restricted, allow }"))?;
    let extra: Vec<_> = obj
        .keys()
        .map(String::as_str)
        .filter(|k| !matches!(*k, "restricted" | "allow"))
        .collect();
    if !extra.is_empty() {
        return Err(bad(format!(
            "access: unexpected field(s) {}",
            extra.join(", ")
        )));
    }
    let restricted = v["restricted"]
        .as_bool()
        .ok_or_else(|| bad("access.restricted must be a boolean"))?;
    let allow: &[Value] = match v.get("allow") {
        None => &[],
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => a,
        _ => return Err(bad("access.allow must be an array of strings")),
    };
    if allow.len() > MAX_ALLOW {
        return Err(bad(format!(
            "access.allow has more than {MAX_ALLOW} entries"
        )));
    }
    if allow
        .iter()
        .filter_map(Value::as_str)
        .any(|s| trim(s).encode_utf16().count() > MAX_ENTRY)
    {
        return Err(bad(format!(
            "access.allow entries must be at most {MAX_ENTRY} characters"
        )));
    }
    let entries = if restricted { normalize(allow) } else { vec![] };
    Ok(json!({"restricted":restricted,"allow":entries}))
}

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn expiry(s: &str) -> Option<String> {
    crate::proxy::key_expiry_iso(trim(s))
}

fn number(v: &Value) -> Option<f64> {
    match v {
        Value::String(s) => {
            let s = trim(s);
            let radix = match s.as_bytes() {
                [b'0', b'x' | b'X', ..] => 16,
                [b'0', b'b' | b'B', ..] => 2,
                [b'0', b'o' | b'O', ..] => 8,
                _ => return s.parse().ok(),
            };
            let digits = &s[2..];
            if digits.starts_with('+') {
                return None;
            }
            u64::from_str_radix(digits, radix).ok().map(|n| n as f64)
        }
        Value::Bool(true) => Some(1.0),
        Value::Array(a) if a.len() == 1 && !a[0].is_boolean() => number(&a[0]),
        _ => v.as_f64(),
    }
}

fn limits(input: &Value, out: &mut Value) -> Result<()> {
    if let Some(v) = input.get("limit") {
        out["limit"] = Value::Null;
        if !v.is_null() {
            if !v.is_object() && !v.is_array() {
                return Err(bad("limit must be an object or null"));
            }
            let max = match v["type"].as_str() {
                Some("tokens") => MAX_TOKENS,
                Some("usd") => MAX_USD,
                _ => return Err(bad("limit.type must be one of: usd, tokens")),
            };
            if !matches!(
                v["reset"].as_str(),
                Some("never" | "daily" | "weekly" | "monthly")
            ) {
                return Err(bad(
                    "limit.reset must be one of: never, daily, weekly, monthly",
                ));
            }
            let n = number(&v["value"]).unwrap_or_default();
            if !n.is_finite() || n <= 0.0 || n > max as f64 {
                return Err(bad(format!(
                    "Limit must be greater than 0 and at most {max}"
                )));
            }
            if v["type"] == "tokens" && n.fract() != 0.0 {
                return Err(bad("Token limit must be a whole number"));
            }
            out["limit"] = json!({"type":v["type"],"value":n,"reset":v["reset"]});
        }
    }
    if let Some(v) = input.get("expiresAt") {
        out["expiresAt"] = if v.is_null() || v == "" {
            Value::Null
        } else {
            json!(
                v.as_str()
                    .and_then(expiry)
                    .ok_or_else(|| bad("expiresAt must be a valid date"))?
            )
        };
    }
    Ok(())
}

fn policy(input: &Value, out: &mut Value, v2: bool) -> Result<()> {
    if !v2 && ["kind", "tokenLimit", "allowedModels"].iter().any(|&k| input.get(k).is_some()) {
        return Err(bad("Key policy requires schema v2"));
    }
    if input.get("kind").is_some_and(|v| v != "llm") {
        return Err(bad("Unsupported key kind"));
    }
    if input.get("usedTokens").is_some() || input.get("updatedAt").is_some() {
        return Err(bad("usedTokens and updatedAt are read-only"));
    }
    if let Some(limit) = input.get("tokenLimit") {
        if !limit.as_u64().is_some_and(|n| n <= MAX_TOKENS) {
            return Err(bad("Invalid tokenLimit"));
        }
        out["tokenLimit"] = limit.clone();
    }
    if let Some(models) = input.get("allowedModels") {
        if !models.is_null() {
            let entries = models.as_array().ok_or_else(|| bad("Invalid allowedModels"))?;
            if entries.len() > MAX_ALLOW || entries.iter().any(|entry| {
                !entry.as_str().is_some_and(|s| !s.is_empty() && trim(s) == s
                    && s.encode_utf16().count() <= MAX_ENTRY)
            }) {
                return Err(bad("Invalid allowedModels"));
            }
        }
        out["allowedModels"] = models.clone();
    }
    Ok(())
}

fn record(row: &SqliteRow) -> sqlx::Result<Value> {
    let text = |name: &str| crate::db::key_text(row, name);
    let (flag, entries) = crate::db::key_scope(row)?;
    let restricted = flag != 0;
    let allow: Vec<Value> = entries
        .filter(|_| restricted)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let kind = text("limitType")?.filter(|s| !s.is_empty());
    let amount = crate::db::key_amount(row)?;
    let reset = text("limitReset")?.filter(|s| !s.is_empty());
    let limit = kind
        .zip(amount.filter(|n| *n > 0.0))
        .map(|(k, n)| json!({"type":k,"value":n,"reset":reset.as_deref().unwrap_or("never")}));
    let mut value = json!({
        "id":text("id")?, "key":text("key")?, "name":text("name")?,
        "note":text("note")?.filter(|s| !s.is_empty()), "machineId":text("machineId")?,
        "isActive":row.try_get::<Option<i64>,_>("isActive")? == Some(1),
        "createdAt":text("createdAt")?, "access":{"restricted":restricted,"allow":normalize(&allow)},
        "limit":limit,"expiresAt":text("expiresAt")?.filter(|s| !s.is_empty())
    });
    if has_policy(row) {
        value["kind"] = json!(text("kind")?);
        value["updatedAt"] = json!(text("updatedAt")?);
        value["allowedModels"] = json!(text("allowedModels")?
            .map(|raw| serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()));
        for field in ["tokenLimit", "usedTokens"] {
            value[field] = json!(row.try_get::<Option<i64>, _>(field)?);
        }
    }
    Ok(value)
}

fn has_policy(row: &SqliteRow) -> bool {
    row.columns().iter().any(|column| column.name() == "usedTokens")
}

async fn status(pool: &SqlitePool, secret: &str, key: &Value) -> sqlx::Result<Value> {
    let limit = &key["limit"];
    let expires = &key["expiresAt"];
    if limit.is_null() && expires.is_null() {
        return Ok(Value::Null);
    }
    let now = Utc::now();
    let expired = crate::proxy::key_expired(expires.as_str(), now);
    let mut result = json!({"expired":expired,"expiresAt":expires,"limit":limit});
    let Some(max) = limit["value"].as_f64() else {
        return Ok(result);
    };
    let (start, span) = match limit["reset"].as_str() {
        Some("daily") => ("start of day", Some("+1 day")),
        Some("weekly") => ("weekly", Some("+7 days")),
        Some("monthly") => ("start of month", Some("+1 month")),
        _ => ("start of day", None),
    };
    let (cost, tokens, end): (f64, i64, Option<String>) = sqlx::query_as(
        "WITH bounds AS (SELECT CASE WHEN ?1='weekly' THEN
         datetime(?2,'localtime','start of day','-6 days','weekday 1')
         ELSE datetime(?2,'localtime',?1) END AS start)
         SELECT CAST(COALESCE(SUM(cost),0) AS REAL), COALESCE(SUM(promptTokens+completionTokens),0),
         strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT start FROM bounds),?3,'utc')
         FROM usageHistory WHERE apiKey=?4 AND (?3 IS NULL OR
         timestamp>=strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT start FROM bounds),'utc'))",
    )
    .bind(start)
    .bind(iso(now))
    .bind(span)
    .bind(secret)
    .fetch_one(pool)
    .await?;
    let used = if limit["type"] == "tokens" {
        tokens as f64
    } else {
        cost
    };
    result["used"] = json!(used);
    result["ratio"] = json!(used / max);
    result["blocked"] = json!(used >= max);
    result["resetsAt"] = json!(end);
    Ok(result)
}

async fn list(State(pool): State<SqlitePool>, uri: axum::http::Uri) -> Result<Reply> {
    let selection = uri.query() == Some("view=cli");
    let fail = |_| failed("fetch keys");
    let rows = sqlx::query("SELECT * FROM apiKeys ORDER BY createdAt ASC")
        .fetch_all(&pool)
        .await
        .map_err(fail)?;
    let mut keys = Vec::with_capacity(rows.len());
    for row in rows {
        let mut k = record(&row).map_err(fail)?;
        k["limitStatus"] = status(&pool, row.try_get("key").map_err(fail)?, &k).await.map_err(fail)?;
        if selection && let Some(fields) = k.as_object_mut() {
            fields.retain(|name, _| matches!(name.as_str(), "id" | "name" | "isActive" | "kind" | "expiresAt" | "limitStatus" | "usedTokens" | "tokenLimit"));
        }
        keys.push(k);
    }
    Ok(Reply(StatusCode::OK, json!({"keys":keys})))
}

pub(super) async fn cli_key(pool: &SqlitePool, id: &str) -> sqlx::Result<Option<String>> {
    let Some(row) = sqlx::query("SELECT * FROM apiKeys WHERE id = ?")
        .bind(id)
        .fetch_optional(pool)
        .await?
    else {
        return Ok(None);
    };
    let key = record(&row)?;
    let limit = key["tokenLimit"].as_i64().unwrap_or_default();
    if key["isActive"] != true
        || (has_policy(&row) && key["kind"] != "llm")
        || (limit > 0 && key["usedTokens"].as_i64().unwrap_or_default() >= limit)
    {
        return Ok(None);
    }
    let secret: String = row.try_get("key")?;
    if secret.trim().is_empty() || secret.chars().any(char::is_control) {
        return Ok(None);
    }
    let usage = status(pool, &secret, &key).await?;
    Ok((usage["expired"] != true && usage["blocked"] != true).then_some(secret))
}

// Manual-only guides cannot write settings; resolve one key on explicit copy.
async fn copy_key(
    State(pool): State<SqlitePool>,
    Extension(auth): Extension<AuthState>,
    Extension(peer): Extension<crate::proxy::Peer>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<Reply> {
    if !peer.local || peer.via_proxy || auth.session(&headers).is_none() || !same_origin(&headers) {
        return Err(Reply(StatusCode::FORBIDDEN, json!({"error":"Forbidden"})));
    }
    let data = body(raw, "copy key")?;
    let id = data["apiKeyId"].as_str().filter(|s| !s.trim().is_empty())
        .ok_or_else(|| bad("Invalid key selection"))?;
    let key = cli_key(&pool, id).await.map_err(|_| failed("copy key"))?
        .ok_or_else(|| bad("Key unavailable"))?;
    Ok(Reply(StatusCode::OK, json!({"key":key})))
}

pub(super) fn same_origin(headers: &HeaderMap) -> bool {
    let mut sites = headers.get_all("sec-fetch-site").iter();
    let site = sites.next();
    if sites.next().is_some() || site.is_some_and(|s| s != "same-origin") {
        return false;
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(origin) = origins.next() else {
        return site.is_some();
    };
    let mut hosts = headers.get_all(header::HOST).iter();
    let Some(host) = hosts.next().and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if hosts.next().is_some() || origins.next().is_some() || host.is_empty() {
        return false;
    }
    let Ok(origin) = origin.to_str() else { return false };
    let Ok(url) = url::Url::parse(origin) else { return false };
    // Forwarded protocol alone is not proof of a secure origin.
    (url.scheme() == "http" || (url.scheme() == "https" && site.is_some()))
        && url.origin().ascii_serialization().eq_ignore_ascii_case(origin)
        && origin.split_once("://").is_some_and(|(_, h)| h.eq_ignore_ascii_case(host))
}

async fn create(
    State(pool): State<SqlitePool>,
    Extension(auth): Extension<AuthState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<Reply> {
    if auth.session(&headers).is_none() {
        return Err(Reply(StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"})));
    }
    if !same_origin(&headers) {
        return Err(Reply(StatusCode::FORBIDDEN, json!({"error":"Forbidden"})));
    }
    let input = body(raw, "create key")?;
    let name = input["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("Name is required"))?;
    // JS's POST /api/keys (createApiKey) only reads name/limit/expiresAt — "access" and the
    // legacy v2 policy fields (kind/tokenLimit/allowedModels) are ignored on create, not applied.
    let mut data = json!({});
    let now = iso(Utc::now());
    limits(&input, &mut data)?;
    let limit = &data["limit"];
    let (key, machine) = generate(&pool).await?;
    let id = Uuid::new_v4().to_string();
    let names: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('apiKeys')")
        .fetch_all(&pool).await.map_err(|_| failed("read key schema"))?;
    let has = |field: &str| names.iter().any(|name| name == field);
    let scoped = has("accessRestricted") && has("accessAllow");
    if !scoped && (has("accessRestricted") || has("accessAllow")) {
        return Err(bad("This database cannot store API key permissions"));
    }
    if !has("limitType") && !limit.is_null() { return Err(bad("This database cannot store usage limits")); }
    if !has("expiresAt") && !data["expiresAt"].is_null() { return Err(bad("This database cannot store key expiry")); }
    let mut fields = vec!["id","key","name","machineId","isActive","createdAt"];
    if scoped { fields.extend(["accessRestricted", "accessAllow"]); }
    if has("limitType") { fields.extend(["limitType","limitValue","limitReset"]); }
    if has("expiresAt") { fields.push("expiresAt"); }
    let statement = format!("INSERT INTO apiKeys({}) VALUES({})", fields.join(","), vec!["?";fields.len()].join(","));
    let mut query = sqlx::query(&statement).bind(&id).bind(&key).bind(name).bind(&machine).bind(true)
        .bind(&now);
    if scoped {
        query = query.bind(false).bind("[]");
    }
    if has("limitType") {
        query = query.bind(limit["type"].as_str()).bind(limit["value"].as_f64()).bind(limit["reset"].as_str());
    }
    if has("expiresAt") { query = query.bind(data["expiresAt"].as_str()); }
    query.execute(&pool)
    .await
    .map_err(|_| failed("create key"))?;
    Ok(Reply(
        StatusCode::CREATED,
        json!({"key":key,"name":name,"id":id,"machineId":machine}),
    ))
}

const SELECT: &str = "SELECT * FROM apiKeys WHERE id=?";

async fn one(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Result<Reply> {
    let row = sqlx::query(SELECT)
        .bind(id)
        .fetch_optional(&pool)
        .await
        .map_err(|_| failed("fetch key"))?
        .ok_or_else(missing)?;
    let key = record(&row).map_err(|_| failed("fetch key"))?;
    Ok(Reply(StatusCode::OK, json!({"key":key})))
}

// JS's PUT handler assigns `isActive` to the raw body value with no type check;
// only `updateApiKey`'s `merged.isActive ? 1 : 0` coerces it — JS truthiness, not a bool check.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn patch(input: &Value, key: &mut Value) -> Result<()> {
    if let Some(v) = input.get("isActive") {
        key["isActive"] = Value::Bool(truthy(v));
    }
    if let Some(v) = input.get("name") {
        let name = v
            .as_str()
            .map(trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| bad("Name is required"))?;
        if name.encode_utf16().count() > MAX_NAME {
            return Err(bad(format!("Name must be {MAX_NAME} characters or fewer")));
        }
        key["name"] = json!(name);
    }
    if let Some(v) = input.get("note") {
        if !v.is_null() && !v.is_string() {
            return Err(bad("Note must be a string"));
        }
        let note = trim(v.as_str().unwrap_or_default());
        if note.encode_utf16().count() > MAX_NOTE {
            return Err(bad(format!("Note must be {MAX_NOTE} characters or fewer")));
        }
        key["note"] = json!((!note.is_empty()).then_some(note));
    }
    if let Some(v) = input.get("access") {
        key["access"] = access(v)?;
    }
    limits(input, key)
}

async fn update(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    raw: Bytes,
) -> Result<Reply> {
    let fail = |_| failed("update key");
    let input = body(raw, "update key")?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(fail)?;
    let row = sqlx::query(SELECT)
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(fail)?
        .ok_or_else(missing)?;
    let mut changes = json!({});
    let v2 = has_policy(&row);
    policy(&input, &mut changes, v2)?;
    if v2 && row.try_get::<Option<String>, _>("kind").map_err(fail)?.as_deref() != Some("llm") {
        return Err(bad("Unsupported key kind"));
    }
    patch(&input, &mut changes)?;
    let legacy = !row.columns().iter().any(|c| matches!(c.name(), "accessRestricted" | "accessAllow"));
    if legacy && changes["access"]["restricted"] == false {
        if let Some(obj) = changes.as_object_mut() { obj.remove("access"); }
    }
    if changes["isActive"] == true && legacy && changes.get("access").is_some() {
        return Err(bad("This database cannot store API key permissions"));
    }
    for (field, column) in [("note","note"),("limit","limitType"),("expiresAt","expiresAt"),("access","accessRestricted")] {
        if changes.get(field).is_some() && !row.columns().iter().any(|c| c.name() == column) {
            if !changes[field].is_null() { return Err(bad("This database cannot store that key field")); }
            if let Some(obj) = changes.as_object_mut() { obj.remove(field); }
        }
    }
    if changes.as_object().is_some_and(|fields| fields.is_empty()) {
        let key = record(&row).map_err(fail)?;
        tx.commit().await.map_err(fail)?;
        return Ok(Reply(StatusCode::OK, json!({"key":key})));
    }

    // Preserve omitted columns verbatim, including legacy access and quota data.
    let mut query = QueryBuilder::<Sqlite>::new("UPDATE apiKeys SET ");
    let mut fields = query.separated(", ");
    if v2 {
        fields.push("updatedAt=").push_bind_unseparated(iso(Utc::now()));
    }
    if let Some(limit) = changes.get("tokenLimit") {
        fields.push("tokenLimit=").push_bind_unseparated(limit.as_i64());
    }
    if let Some(models) = changes.get("allowedModels") {
        fields.push("allowedModels=").push_bind_unseparated(models.as_array().map(|_| models.to_string()));
    }
    if let Some(name) = changes.get("name") {
        fields.push("name=").push_bind_unseparated(name.as_str());
    }
    if let Some(active) = changes.get("isActive") {
        fields.push("isActive=").push_bind_unseparated(active.as_bool());
    }
    if let Some(note) = changes.get("note") {
        fields.push("note=").push_bind_unseparated(note.as_str());
    }
    if let Some(scope) = changes.get("access") {
        fields.push("accessRestricted=").push_bind_unseparated(scope["restricted"].as_bool());
        fields.push("accessAllow=").push_bind_unseparated(scope["allow"].to_string());
    }
    if let Some(limit) = changes.get("limit") {
        fields.push("limitType=").push_bind_unseparated(limit["type"].as_str());
        fields.push("limitValue=").push_bind_unseparated(limit["value"].as_f64());
        fields.push("limitReset=").push_bind_unseparated(limit["reset"].as_str());
    }
    if let Some(expiry) = changes.get("expiresAt") {
        fields.push("expiresAt=").push_bind_unseparated(expiry.as_str());
    }
    query.push(" WHERE id=").push_bind(&id);
    query.build().execute(&mut *tx).await.map_err(fail)?;
    let updated = sqlx::query(SELECT)
        .bind(&id)
        .fetch_one(&mut *tx)
        .await
        .map_err(fail)?;
    let key = record(&updated).map_err(fail)?;
    tx.commit().await.map_err(fail)?;
    Ok(Reply(StatusCode::OK, json!({"key":key})))
}

async fn remove(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Result<Reply> {
    let deleted = sqlx::query("DELETE FROM apiKeys WHERE id=?")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(|_| failed("delete key"))?;
    if deleted.rows_affected() == 0 {
        return Err(missing());
    }
    Ok(Reply(
        StatusCode::OK,
        json!({"message":"Key deleted successfully"}),
    ))
}
