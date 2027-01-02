mod balance;
pub(crate) use balance::quota_auto_ping::{fill_ping_defaults, run_auto_ping};
pub(crate) use balance::{ag_error, ag_retry, ag_success, probe_codex};
mod live;
use super::dashboard::{failure, response};
use crate::api::auto_options;
use axum::{
    Router,
    extract::{RawQuery, State},
    http::StatusCode as Code,
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use chrono::{DateTime, Days, Duration, Local, SecondsFormat, Utc};
use futures_util::{StreamExt, TryStreamExt};
pub(crate) use live::{PendingRequest, start_request, usage_committed};
use serde_json::{Value, json};
use sqlx::{Row, SqlitePool};
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;
type Result<T> = std::result::Result<T, sqlx::Error>;

pub fn router() -> Router<SqlitePool> {
    Router::new()
        .route("/api/usage/providers", auto_options!(get(providers)))
        .route("/api/usage/chart", auto_options!(get(chart)))
        .route("/api/usage/logs", auto_options!(get(logs)))
        .route("/api/usage/request-logs", auto_options!(get(logs)))
        .route("/api/usage/request-details", auto_options!(get(details)))
        .route_layer(axum::middleware::from_fn(reject_global_key_filter))
        .route("/api/usage/stats", auto_options!(get(stats)))
        .route("/api/usage/history", auto_options!(get(history)))
        .route("/api/usage/keys", auto_options!(get(keys)))
        .route("/api/usage/stream", auto_options!(get(stream)))
        .route("/api/usage/{connectionId}", auto_options!(get(balance::dashboard_quota)))
        .route(
            "/api/usage/{connectionId}/claude-reset",
            auto_options!(post(balance::claude_refresh)),
        )
        .route(
            "/api/usage/{connectionId}/codex-reset-credits",
            auto_options!(get(balance::codex_credits).post(balance::codex_refresh)),
        )
}
const MINUTE_BUCKETS: usize = 10;
const RECENT_LIMIT: usize = 20;
const RECENT_SCAN: i64 = 100;
const OVERLAY_DAYS: i64 = 2;
struct Filter {
    calendar_start: chrono::NaiveDateTime,
    calendar_days: u64,
    period: String,
    key: Option<String>,
    start: String,
    day: String,
}
fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn resolve_local(local: chrono::NaiveDateTime) -> Option<DateTime<Local>> {
    if let Some(time) = local.and_local_timezone(Local).earliest() {
        return Some(time);
    }
    // Date advances by the entire clock gap, preserving minutes within it.
    let previous = local.checked_sub_days(Days::new(1))?.and_local_timezone(Local).latest()?;
    Some(local.and_local_timezone(*previous.offset()).single()?.with_timezone(&Local))
}

fn filter(raw: &str) -> std::result::Result<Filter, &'static str> {
    filter_with_default(raw, "7d")
}
fn is_key_filter(name: &str) -> bool {
    let name = name.split('[').next().unwrap_or_default().trim();
    matches!(
        name.to_ascii_lowercase().replace(['_', '-'], "").as_str(),
        "key" | "keyid" | "apikey" | "apikeyid"
    )
}

async fn reject_global_key_filter(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let query = request.uri().query().unwrap_or_default();
    if url::form_urlencoded::parse(query.as_bytes()).any(|(name, _)| is_key_filter(&name)) {
        return failure(Code::BAD_REQUEST, "keyId is not supported for this report");
    }
    next.run(request).await
}

fn filter_with_default(
    raw: &str, default_period: &str,
) -> std::result::Result<Filter, &'static str> {
    let mut key = None;
    let mut invalid_key = false;
    let mut period = None;
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
        match k.as_ref() {
            "period" if period.is_none() => period = Some(v.into_owned()),
            "keyId" => {
                invalid_key |= key.is_some()
                    || v.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').is_empty();
                key = Some(v.into_owned())
            }
            name => invalid_key |= is_key_filter(name),
        }
    }
    let period = period.filter(|s| !s.is_empty()).unwrap_or_else(|| default_period.into());
    let now = Local::now();
    let days = match period.as_str() {
        "today" | "24h" | "all" => 1,
        "7d" => 7,
        "30d" => 30,
        "60d" => 60,
        _ => return Err("Invalid period"),
    };
    if invalid_key {
        return Err("Invalid keyId");
    }
    let calendar_start = now.naive_local() - Days::new(days - 1);
    let date = calendar_start.date();
    let start = match period.as_str() {
        "all" => String::new(),
        "24h" => iso(now.to_utc() - Duration::hours(24)),
        _ => {
            // JS normalizes today's midnight before moving the calendar date.
            let today_start = resolve_local(now.date_naive().and_time(chrono::NaiveTime::MIN))
                .ok_or("Invalid period")?;
            let start = resolve_local(date.and_time(today_start.time())).ok_or("Invalid period")?;
            iso(start.to_utc())
        }
    };
    let day = if period == "all" {
        String::new()
    } else {
        resolve_local(date.and_time(chrono::NaiveTime::MIN))
            .ok_or("Invalid period")?.date_naive().to_string()
    };
    Ok(Filter {
        calendar_start,
        calendar_days: days,
        period,
        key,
        start,
        day,
    })
}
fn reply(result: Result<Value>) -> Response {
    match result {
        Ok(Value::Null) => failure(Code::NOT_FOUND, "Unknown keyId"),
        Ok(v) => response(Code::OK, v),
        Err(_) => failure(Code::INTERNAL_SERVER_ERROR, "Failed to fetch usage stats"),
    }
}
async fn keys(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    let f = match filter(raw.as_deref().unwrap_or_default()) {
        Ok(f) => f,
        Err(e) => return failure(Code::BAD_REQUEST, e),
    };
    reply(key_totals(&pool, &f).await)
}

pub(crate) fn scan_start(start: &str) -> String {
    // An imported timestamp can be one calendar day behind its UTC instant.
    start.get(..10).and_then(|s| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
        .and_then(|d| d.pred_opt()).map(|d| d.to_string())
        .filter(|s| s.len() == 10).unwrap_or_default()
}

fn canonical_stamp(ts: &str) -> Option<std::borrow::Cow<'_, str>> {
    if ts.len() == 24 && ts.ends_with('Z') && ts.as_bytes()[19] == b'.' {
        return Some(std::borrow::Cow::Borrowed(ts));
    }
    filter_date(ts).map(std::borrow::Cow::Owned)
}

async fn key_totals(pool: &SqlitePool, f: &Filter) -> Result<Value> {
    // Keep inactive keys in the result and avoid loading the full history into memory.
    let mut rows = sqlx::query(
        "SELECT k.id,k.name,h.timestamp,h.promptTokens,h.completionTokens,h.cost,k.key
         FROM apiKeys k LEFT JOIN usageHistory h ON h.apiKey=k.key AND h.timestamp>=?
         WHERE (? IS NULL OR k.id=?) AND trim(k.key)<>'' ORDER BY k.createdAt,k.id",
    )
    .bind(scan_start(&f.start))
    .bind(&f.key)
    .bind(&f.key)
    .fetch(pool);
    let mut data = Vec::<Value>::new();
    while let Some(row) = rows.try_next().await? {
        let id = row.try_get::<&str, _>(0)?;
        if data.last().is_none_or(|item| text(item, "keyId") != id) {
            let raw = row.try_get::<&str, _>(6)?.trim();
            let name = row.try_get::<Option<&str>, _>(1)?
                .map(|name| safe_key_name(name, raw).unwrap_or("***"));
            data.push(json!({"keyId":id,"keyName":name,
                "requests":0,"promptTokens":0,"completionTokens":0,"cost":0.0,"lastUsed":null}));
        }
        let Some(ts) = row.try_get::<Option<&str>, _>(2)? else { continue };
        if !f.start.is_empty() && canonical_stamp(ts).is_none_or(|t| t.as_ref() < f.start.as_str()) {
            continue;
        }
        let Some(item) = data.last_mut() else { continue };
        let p = row.try_get::<Option<i64>, _>(3)?.unwrap_or_default();
        let c = row.try_get::<Option<i64>, _>(4)?.unwrap_or_default();
        for (name, value) in [("requests", 1), ("promptTokens", p), ("completionTokens", c)] {
            item[name] = json!(num(item, name).checked_add(value)
                .ok_or_else(|| sqlx::Error::Protocol("Usage overflow".into()))?);
        }
        item["cost"] = json!(cost(item) + row.try_get::<Option<f64>, _>(5)?.unwrap_or_default());
        if newer(ts, text(item, "lastUsed")) {
            item["lastUsed"] = json!(ts);
        }
    }
    if data.is_empty() && f.key.is_some() {
        return Ok(Value::Null);
    }
    Ok(json!({"period":f.period,"keys":data}))
}
// The remote chart only needs type identifiers and custom display labels.
pub(super) async fn viewer_providers(State(pool): State<SqlitePool>) -> Response {
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT provider FROM providerConnections WHERE isActive=1 ORDER BY provider"
    ).fetch_all(&pool).await;
    let Ok(rows) = rows else { return failure(Code::SERVICE_UNAVAILABLE, "Providers unavailable") };
    let connections = rows.into_iter().filter(|id| public_label(id, false)
        && !matches!(id.as_str(), "constructor" | "prototype" | "__proto__"))
        .map(|provider| json!({"provider":provider,"isActive":true})).collect::<Vec<_>>();
    axum::Json(json!({"connections":connections})).into_response()
}

pub(super) async fn viewer_nodes(State(pool): State<SqlitePool>) -> Response {
    let rows = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT id,name FROM providerNodes WHERE EXISTS (SELECT 1 FROM providerConnections c WHERE c.provider=providerNodes.id AND c.isActive=1) ORDER BY id"
    ).fetch_all(&pool).await;
    let Ok(rows) = rows else { return failure(Code::SERVICE_UNAVAILABLE, "Provider labels unavailable") };
    let nodes = rows.into_iter().filter(|(id, _)| public_label(id, false)
        && !matches!(id.as_str(), "constructor" | "prototype" | "__proto__")).map(|(id, name)| {
        let label = name.as_deref().filter(|s| public_label(s, true)).unwrap_or(&id);
        json!({"id":id,"name":label})
    }).collect::<Vec<_>>();
    axum::Json(json!({"nodes":nodes})).into_response()
}

async fn providers(State(pool): State<SqlitePool>) -> Response {
    reply(provider_list(&pool).await)
}
async fn provider_list(pool: &SqlitePool) -> Result<Value> {
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT DISTINCT d.provider,nullif(n.name,'') FROM requestDetails d
         LEFT JOIN providerNodes n ON n.id=d.provider
         WHERE d.provider IS NOT NULL AND d.provider<>'' ORDER BY d.provider",
    )
    .fetch_all(pool)
    .await?;
    let providers = rows
        .into_iter()
        .filter(|(id, _)| public_label(id, false))
        .map(|(id, node)| {
            let name = node
                .as_deref()
                .filter(|name| public_label(name, true))
                .or_else(|| {
                    crate::open_sse::providers::lookup(&id)
                        .map(|p| p.name)
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or(&id);
            json!({"id":id,"name":name})
        })
        .collect::<Vec<_>>();
    Ok(json!({"providers":providers}))
}
async fn logs(State(pool): State<SqlitePool>) -> Response {
    reply(recent_logs(&pool).await)
}
async fn recent_logs(pool: &SqlitePool) -> Result<Value> {
    let rows = sqlx::query(
        "SELECT timestamp,model,provider,connectionId,promptTokens,completionTokens,
                cast(status as text),tokens FROM usageHistory ORDER BY id DESC LIMIT 200",
    )
    .fetch_all(pool)
    .await?;
    let mut ids = HashSet::new();
    for row in &rows {
        if let Some(id) = row.try_get::<Option<&str>, _>(3)?.filter(|id| !id.is_empty()) {
            ids.insert(id);
        }
    }
    let mut labels = HashMap::new();
    if !ids.is_empty() {
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT id,coalesce(nullif(name,''),nullif(email,'')) FROM providerConnections WHERE id IN (",
        );
        let mut params = query.separated(",");
        for id in ids {
            params.push_bind(id);
        }
        query.push(")");
        match query.build_query_as::<(String, Option<String>)>().fetch_all(pool).await {
            Ok(entries) => labels.extend(entries.into_iter().filter_map(|(id, name)| name.map(|n| (id, n)))),
            Err(err) => {
                // Only optional label failures can degrade; SQLite permission errors stay fatal.
                const SQLITE_PERM: i32 = 3;
                const SQLITE_AUTH: i32 = 23;
                let optional = match &err {
                    sqlx::Error::Database(db) => db.code().and_then(|s| s.parse::<i32>().ok())
                        .is_some_and(|code| !matches!(code & 0xff, SQLITE_PERM | SQLITE_AUTH)),
                    sqlx::Error::ColumnDecode { .. } => true,
                    _ => false,
                };
                if !optional {
                    return Err(err);
                }
                tracing::warn!("Connection labels unavailable for recent logs");
            }
        }
    }
    let mut lines = Vec::with_capacity(rows.len());
    for r in rows {
        let field = |i: usize| -> Result<String> {
            Ok(r.try_get::<Option<String>, _>(i)?
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "-".into())
                .replace(['\r', '\n'], " "))
        };
        let label = |i: usize| -> Result<String> {
            let value = field(i)?;
            Ok(if public_label(&value, i != 2) { value } else { "-".into() })
        };
        let account = match r.try_get::<Option<&str>, _>(3)?.and_then(|id| labels.get(id)) {
            Some(name) => {
                let name = name.replace(['\r', '\n'], " ");
                if public_label(&name, true) { name } else { "-".into() }
            }
            None => label(3)?.chars().take(8).collect(),
        };
        let status = field(6)?;
        let stamp = field(0)?;
        let t = DateTime::parse_from_rfc3339(canonical_stamp(&stamp).as_deref().unwrap_or_default())
            .map(|t| {
                t.with_timezone(&Local)
                    .format("%d-%m-%Y %H:%M:%S")
                    .to_string()
            })
            .unwrap_or_default();
        let tokens = token_object(r.try_get(7)?);
        let input = r.try_get::<Option<i64>, _>(4)?;
        let output = r.try_get::<Option<i64>, _>(5)?;
        let log_count = |column: Option<i64>, key: &str| match column {
            Some(n) => n.to_string(),
            None => tokens[key]
                .as_i64()
                .map(|n| n.to_string())
                .unwrap_or_else(|| "-".to_owned()),
        };
        lines.push(format!(
            "{} | {} | {} | {} | {} | {} | {}",
            t,
            label(1)?,
            label(2)?.to_uppercase(),
            account,
            log_count(input, "prompt_tokens"),
            log_count(output, "completion_tokens"),
            if public_status(&status) { &status } else { "-" }
        ));
    }
    Ok(json!(lines))
}
struct DetailQuery {
    page: i64,
    size: i64,
    offset: i64,
    filters: Vec<(&'static str, String)>,
}
fn page_number(raw: &str, default: i64) -> std::result::Result<i64, &'static str> {
    // URLSearchParams + parseInt accepts a numeric prefix and defaults only on NaN.
    let raw = raw.trim_start_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let unsigned = raw.strip_prefix(['+', '-']).unwrap_or(raw);
    let (digits, radix) = unsigned
        .strip_prefix("0x")
        .or_else(|| unsigned.strip_prefix("0X"))
        .map_or((unsigned, 10), |s| (s, 16));
    let len = digits.chars().take_while(|c| c.is_digit(radix)).count();
    if len == 0 {
        return Ok(default);
    }
    let n = i64::from_str_radix(&digits[..len], radix).map_err(|_| "Invalid page")?;
    Ok(if raw.starts_with('-') { -n } else { n })
}
pub(crate) fn date_bound(value: &str) -> Option<String> {
    // JavaScript fills omitted ISO month/day fields and rolls short months forward.
    if value.len() == 4 && value.bytes().all(|b| b.is_ascii_digit()) {
        return filter_date(&format!("{value}-01-01"));
    }
    if value.len() == 7 && value.as_bytes()[4] == b'-'
        && value.bytes().enumerate().all(|(i, b)| i == 4 || b.is_ascii_digit())
    {
        return filter_date(&format!("{value}-01"));
    }
    if value.get(16..19) == Some(":60") {
        return None;
    }
    if let Some(stamp) = filter_date(value) {
        return Some(stamp);
    }
    let (ymd, suffix) = value.split_at_checked(10)?;
    if ymd.as_bytes()[4] != b'-' || ymd.as_bytes()[7] != b'-'
        || !ymd.bytes().enumerate().all(|(i, b)| matches!(i, 4 | 7) || b.is_ascii_digit())
    {
        return None;
    }
    let day = ymd[8..].parse::<u64>().ok()?;
    if !(29..=31).contains(&day) {
        return None;
    }
    let first = chrono::NaiveDate::from_ymd_opt(ymd[..4].parse().ok()?, ymd[5..7].parse().ok()?, 1)?;
    filter_date(&format!("{}{suffix}", first.checked_add_days(Days::new(day - 1))?))
}

pub(crate) fn filter_date(value: &str) -> Option<String> {
    // Date-only values are UTC; datetime-local inputs use the server's time zone.
    if let Ok(date) = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return Some(iso(date.and_hms_opt(0, 0, 0)?.and_utc()));
    }
    // JavaScript accepts ISO end-of-day notation only at exactly 24:00.
    let next_day;
    let value = if matches!(value.get(10..16), Some("T24:00" | "t24:00" | " 24:00")) {
        let suffix = &value[16..];
        let clock = suffix.split(['Z', 'z', '+', '-']).next()?;
        if !clock.is_empty()
            && clock != ":00"
            && !clock
                .strip_prefix(":00.")
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b == b'0'))
        {
            return None;
        }
        let date = chrono::NaiveDate::parse_from_str(&value[..10], "%Y-%m-%d").ok()?;
        next_day = format!("{}T00:00{suffix}", date.succ_opt()?);
        &next_day
    } else {
        value
    };
    let expanded;
    let value = if matches!(value.as_bytes().get(16), Some(b'Z' | b'z' | b'+' | b'-')) {
        expanded = format!("{}:00{}", &value[..16], &value[16..]);
        &expanded
    } else {
        value
    };
    // Date also accepts compact numeric offsets and space-separated local times.
    let normalized;
    let value = if let Some((clock, offset)) = value.split_at_checked(value.len().saturating_sub(5))
        && clock.len() >= 19
        && offset.starts_with(['+', '-'])
        && offset[1..].bytes().all(|b| b.is_ascii_digit())
    {
        normalized = format!("{clock}{}:{}", &offset[..3], &offset[3..]);
        &normalized
    } else {
        value
    };
    if let Ok(time) = DateTime::parse_from_rfc3339(value) {
        return Some(iso(time.to_utc()));
    }
    let local_iso;
    let value = if matches!(value.as_bytes().get(10), Some(b' ' | b't')) {
        local_iso = format!("{}T{}", &value[..10], &value[11..]);
        &local_iso
    } else {
        value
    };
    let local = value
        .parse::<chrono::NaiveDateTime>()
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M"))
        .ok()?;
    Some(iso(resolve_local(local)?.to_utc()))
}
fn detail_query(raw: &str) -> std::result::Result<DetailQuery, &'static str> {
    let (mut page, mut size) = (1_i64, 20_i64);
    let mut fields = Vec::new();
    let mut seen = HashSet::new();
    for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        if !seen.insert(key.clone()) || value.is_empty() {
            continue;
        }
        let condition = match key.as_ref() {
            "page" => {
                page = page_number(&value, 1)?;
                continue;
            }
            "pageSize" => {
                size = page_number(&value, 20)?;
                continue;
            }
            "provider" => "provider = ",
            "model" => "model = ",
            "connectionId" => "connectionId = ",
            "status" => "status = ",
            "startDate" => "timestamp >= ",
            "endDate" => "timestamp <= ",
            _ => continue,
        };
        let is_date = matches!(key.as_ref(), "startDate" | "endDate");
        fields.push((condition, value, is_date));
    }
    if page < 1 {
        return Err("Page must be >= 1");
    }
    if !(1..=100).contains(&size) {
        return Err("PageSize must be between 1 and 100");
    }
    let offset = (page - 1).checked_mul(size).ok_or("Invalid page")?;
    let mut filters = Vec::with_capacity(fields.len());
    for (condition, value, is_date) in fields {
        let value = if is_date {
            date_bound(&value).ok_or("Invalid date")?
        } else {
            value.into_owned()
        };
        filters.push((condition, value));
    }
    Ok(DetailQuery {
        page,
        size,
        offset,
        filters,
    })
}
// Legacy detail IDs can include the model after a timestamp and random suffix.
pub(crate) fn public_label(value: &str, display: bool) -> bool {
    const MAX_LABEL_BYTES: usize = 512;
    const SIGNED_ID_DELIMITER: &str = "__thought__";
    if value.len() > MAX_LABEL_BYTES
        || value.contains(SIGNED_ID_DELIMITER)
        || value.trim().is_empty()
        || value.contains("://")
        || !value.chars().all(|c| {
            c.is_alphanumeric() || "-_.:/+@[]".contains(c) || (display && " ()&,".contains(c))
        })
    {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "sk-", "sk_", "aiza", "ghp_", "gho_", "github_pat_", "eyj", "akia", "ya29.",
        "gsk_", "hf_", "xoxb-", "bearer", "basic:", "basic ", "authorization", "cookie:",
        "password:", "secret:", "api-key:", "api_key:", "apikey:", "token:", "accesstoken:",
        "refreshtoken:", "error:", "failed:", "error ", "failed ", "api key ", "token ",
    ];
    // Only the complete local ID is safe, never a longer sk- value.
    if value == "sk-local" {
        return true;
    }
    let lower = value.to_ascii_lowercase();
    // The character allowlist already rejects '=' anywhere in a label.
    if lower.match_indices(':').any(|(i, _)| {
        let name = lower[..i].trim_end();
        ["client_secret", "refresh_token", "access_token", "id_token", "api_key", "api-key",
         "apikey", "password", "secret", "token", "cookie", "authorization"]
            .iter().any(|suffix| name.ends_with(*suffix))
    }) {
        return false;
    }
    let mut boundary = true;
    for (i, c) in lower.char_indices() {
        if boundary {
            let part = &lower[i..];
            if PREFIXES.iter().any(|prefix| part.starts_with(*prefix))
                || part.strip_prefix("xai-").is_some_and(|s| s.len() >= 32)
            {
                return false;
            }
        }
        boundary = !c.is_ascii_alphanumeric();
    }
    true
}

fn public_status(s: &str) -> bool {
    matches!(s, "success" | "error" | "ok" | "failed")
        || matches!(s.as_bytes(), [b'1'..=b'5', b'0'..=b'9', b'0'..=b'9'])
}

fn detail_status(value: &Value) -> bool {
    // Imported HTTP codes use a text filter column but retain their JSON type.
    match value {
        Value::String(s) => public_status(s),
        Value::Number(n) => n.as_f64().is_some_and(|code| {
            code.fract() == 0.0 && (100.0..=599.0).contains(&code)
        }),
        _ => false,
    }
}

const DETAIL_LABELS: &[&str] = &["id", "timestamp", "model", "connectionId", "provider", "status"];
const DETAIL_PAYLOADS: &[&str] = &["request", "providerRequest", "providerResponse", "response"];
const DETAIL_METRICS: &[(&str, &[&str])] = &[
    ("latency", &["total", "ttft"]),
    ("tokens", &[
        "prompt_tokens", "completion_tokens", "input_tokens", "output_tokens",
        "cached_tokens", "reasoning_tokens", "cache_read_input_tokens",
        "cache_creation_input_tokens", "cache_creation_5m_input_tokens",
        "cache_creation_1h_input_tokens", "total_tokens",
    ]),
];
const CACHE_WINDOWS: &[(&str, &str)] = &[
    ("cache_creation_5m_input_tokens", "ephemeral_5m_input_tokens"),
    ("cache_creation_1h_input_tokens", "ephemeral_1h_input_tokens"),
];
const TOKEN_DETAILS: &[(&str, &str)] = &[
    ("prompt_tokens_details", "cached_tokens"),
    ("input_tokens_details", "cached_tokens"),
    ("completion_tokens_details", "reasoning_tokens"),
    ("output_tokens_details", "reasoning_tokens"),
];
const PIPE_METRICS: &[&str] = &[
    "originalChars", "threshold", "compressedBodyChars", "imagedChars", "imageCount",
    "imageBytes", "tokensBeforeEst", "tokensAfterEst", "tokensSavedEst", "savedPct", "durationMs",
];

fn cache_windows(tokens: &Value) -> impl Iterator<Item = (&'static str, u64)> + '_ {
    CACHE_WINDOWS.iter().filter_map(move |&(flat, nested)| {
        tokens[flat].as_u64().or_else(|| tokens["cache_creation"][nested].as_u64())
            .map(|count| (flat, count))
    })
}

fn detail_metadata(record: &Value) -> Value {
    let mut out = json!({});
    for &key in DETAIL_LABELS {
        let Some(v) = record.get(key) else { continue };
        let visible = match key {
            "status" => detail_status(v),
            "timestamp" => v.as_str().is_some_and(|s| DateTime::parse_from_rfc3339(s).is_ok()),
            _ => v.as_str().is_some_and(|s| public_label(s, key == "model")),
        };
        if v.is_null() || visible {
            out[key] = v.clone();
        }
    }
    for &(group, fields) in DETAIL_METRICS {
        if !record[group].is_object() {
            continue;
        }
        out[group] = json!({});
        for &key in fields {
            let v = &record[group][key];
            if v.is_u64() || (group == "latency" && v.as_f64().is_some_and(|n| n >= 0.0)) {
                out[group][key] = v.clone()
            }
        }
    }
    for &(group, field) in TOKEN_DETAILS {
        let value = &record["tokens"][group][field];
        if value.is_u64() {
            out["tokens"][group][field] = value.clone();
        }
    }
    for &(_, nested) in CACHE_WINDOWS {
        if let Some(n) = record["tokens"]["cache_creation"][nested].as_u64() {
            out["tokens"]["cache_creation"][nested] = n.into();
        }
    }
    let mut created = Some(0_u64);
    for (key, n) in cache_windows(&record["tokens"]) {
        out["tokens"][key] = n.into();
        created = created.and_then(|total| total.checked_add(n));
    }
    if out["tokens"]["cache_creation_input_tokens"].is_null() {
        if let Some(total) = created.filter(|n| *n > 0) {
            out["tokens"]["cache_creation_input_tokens"] = total.into();
        }
    }
    if let Some(estimated) = record["tokens"]["estimated"].as_bool() {
        out["tokens"]["estimated"] = estimated.into();
    }
    let summary = &record["pxpipe"];
    if let Some(applied) = summary["applied"].as_bool() {
        let mut safe = json!({"applied": applied});
        for &key in PIPE_METRICS {
            if summary[key].is_number() {
                safe[key] = summary[key].clone();
            }
        }
        if summary["cacheOwnsControl"].is_boolean() {
            safe["cacheOwnsControl"] = summary["cacheOwnsControl"].clone();
        }
        // Never forward free-form transformer errors or detail text.
        if matches!(
            text(summary, "reason"),
            "applied"
                | "disabled"
                | "not_installed"
                | "missing_body"
                | "unsupported_format"
                | "below_threshold"
                | "timeout"
                | "passthrough"
                | "transform_error"
        ) {
            safe["reason"] = summary["reason"].clone();
        }
        out["pxpipe"] = safe;
    }
    for &key in DETAIL_PAYLOADS {
        if record.get(key).is_some() {
            out[key] = crate::db::detail_payload(&record[key]);
        }
    }
    out
}

// Project only known scalar paths in SQLite, including for unredacted legacy rows.
fn detail_projection() -> String {
    let mut fields = Vec::new();
    let mut scalar = |path: String, types: &str| {
        fields.push(format!("'{path}', CASE WHEN json_type(data,'$.{path}') IN ({types}) THEN data -> '$.{path}' END"));
    };
    for &key in DETAIL_LABELS {
        scalar(key.into(), "'text','integer','real','null'");
    }
    for &(group, keys) in DETAIL_METRICS {
        for key in keys {
            scalar(format!("{group}.{key}"), "'integer','real'");
        }
    }
    for &(group, field) in TOKEN_DETAILS {
        scalar(format!("tokens.{group}.{field}"), "'integer'");
    }
    for &(_, field) in CACHE_WINDOWS {
        scalar(format!("tokens.cache_creation.{field}"), "'integer'");
    }
    for path in ["tokens.estimated", "pxpipe.applied", "pxpipe.cacheOwnsControl"] {
        scalar(path.into(), "'true','false'");
    }
    for field in PIPE_METRICS {
        scalar(format!("pxpipe.{field}"), "'integer','real'");
    }
    scalar("pxpipe.reason".into(), "'text'");
    for key in DETAIL_PAYLOADS {
        for field in ["stream", "parallel_tool_calls", "store"] {
            scalar(format!("{key}.{field}"), "'true','false'");
        }
        for field in ["max_tokens", "max_completion_tokens", "max_output_tokens", "n", "status", "statusCode"] {
            scalar(format!("{key}.{field}"), "'integer'");
        }
        scalar(format!("{key}.finish_reason"), "'text'");
    }
    for group in DETAIL_PAYLOADS.iter().chain([&"tokens", &"latency"]) {
        fields.push(format!("'{group}', json_type(data,'$.{group}')"));
    }
    // Keep each object below the argument limit on older SQLite releases.
    let objects = fields.chunks(48).map(|chunk| format!("json_object({})", chunk.join(",")))
        .collect::<Vec<_>>().join(",");
    format!("SELECT CASE WHEN json_valid(data) THEN json_array({objects}) ELSE '[]' END FROM requestDetails WHERE 1=1")
}

fn projected_detail(raw: &str) -> Value {
    let Ok(groups) = serde_json::from_str::<Vec<serde_json::Map<String, Value>>>(raw) else {
        return json!({});
    };
    let mut record = json!({});
    for (path, value) in groups.into_iter().flatten() {
        if value.is_null() { continue; }
        if DETAIL_PAYLOADS.contains(&path.as_str()) || matches!(path.as_str(), "tokens" | "latency") {
            if record[&path].is_null() {
                record[&path] = json!({});
            }
            continue;
        }
        let mut target = &mut record;
        for key in path.split('.') {
            target = &mut target[key];
        }
        *target = value;
    }
    detail_metadata(&record)
}

async fn detail_page(pool: &SqlitePool, q: DetailQuery) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let mut count =
        sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT count(*) FROM requestDetails WHERE 1=1");
    // Select page IDs first so skipped rows never need JSON projection.
    let mut records = sqlx::QueryBuilder::<sqlx::Sqlite>::new(detail_projection());
    records.push(" AND rowid IN (SELECT rowid FROM requestDetails WHERE 1=1");
    for (condition, value) in &q.filters {
        for builder in [&mut count, &mut records] {
            builder
                .push(" AND ")
                .push(*condition)
                .push_bind(value.as_str());
        }
    }
    let total: i64 = count.build_query_scalar().fetch_one(&mut *tx).await?;
    let pages = total / q.size + i64::from(total % q.size != 0);
    let mut details = Vec::new();
    if q.offset < total {
        records
            .push(" ORDER BY timestamp DESC, rowid ASC LIMIT ")
            .push_bind(q.size)
            .push(" OFFSET ")
            .push_bind(q.offset)
            .push(") ORDER BY timestamp DESC, rowid ASC");
        let mut rows = records.build_query_scalar::<String>().fetch(&mut *tx);
        while let Some(raw) = rows.try_next().await? {
            details.push(projected_detail(&raw));
        }
    }
    tx.commit().await?;
    Ok(
        json!({"details": details,"pagination": {"page":q.page,"pageSize":q.size,"totalItems":total,"totalPages":pages,"hasNext":q.page<pages,"hasPrev":q.page>1}}),
    )
}
async fn details(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    let fetch_failure = || failure(Code::INTERNAL_SERVER_ERROR, "Failed to fetch request details");
    let query = match detail_query(raw.as_deref().unwrap_or_default()) {
        Ok(q) => q,
        // Node converts dates in the repository after validating pagination.
        Err("Invalid date") => return fetch_failure(),
        Err(message) => return failure(Code::BAD_REQUEST, message),
    };
    match detail_page(&pool, query).await {
        Ok(v) => response(Code::OK, v),
        Err(_) => fetch_failure(),
    }
}
async fn chart(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    let period = url::form_urlencoded::parse(raw.as_deref().unwrap_or_default().as_bytes())
        .find(|(k, _)| k == "period")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("period", &period)
        .finish();
    let f = match filter(&query) {
        Ok(f) => f,
        Err(e) => return failure(Code::BAD_REQUEST, e),
    };
    match chart_data(&pool, &f).await {
        Ok(data) => response(Code::OK, data),
        Err(_) => failure(Code::INTERNAL_SERVER_ERROR, "Failed to fetch chart data"),
    }
}
fn bucket(label: String) -> Value {
    json!({"label":label,"tokens":0,"cost":0.0,"requests":0})
}
// Only canonical UTC milliseconds sort by instant; imports need the wider scan and Rust parsing.
fn filter_utc_start<'a>(query: &mut sqlx::QueryBuilder<'a, sqlx::Sqlite>, start: &'a str) {
    query.push(" AND (timestamp >= ").push_bind(start)
        .push(" OR timestamp NOT GLOB '????-??-??T??:??:??.???Z' OR substr(timestamp,12,2) = '24')");
}

async fn chart_data(pool: &SqlitePool, f: &Filter) -> Result<Value> {
    if matches!(f.period.as_str(), "today" | "24h") {
        let start = DateTime::parse_from_rfc3339(&f.start)
            .map_err(|_| sqlx::Error::Protocol("Invalid time".into()))?
            .with_timezone(&Local);
        const HOURS: usize = 24;
        let mut totals = [(0_i64, 0_f64, 0_i64); HOURS];
        let window_ms = Duration::hours(HOURS as i64).num_milliseconds();
        let hour_ms = Duration::hours(1).num_milliseconds();
        let include_end = f.period == "24h";
        // Include offset timestamps before comparing instants in milliseconds.
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT timestamp, coalesce(promptTokens,0), coalesce(completionTokens,0),
                    cast(coalesce(cost,0) as real) FROM usageHistory WHERE timestamp >= ",
        );
        query.push_bind(scan_start(&f.start));
        filter_utc_start(&mut query, &f.start);
        let mut rows = query.build().fetch(pool);
        while let Some(row) = rows.try_next().await? {
            let timestamp = row.try_get::<&str, _>(0)?;
            let Some(time) = DateTime::parse_from_rfc3339(timestamp).ok().or_else(|| {
                DateTime::parse_from_rfc3339(&filter_date(timestamp)?).ok()
            }) else {
                continue;
            };
            let elapsed = time.timestamp_millis() - start.timestamp_millis();
            if elapsed < 0 || elapsed > window_ms || (elapsed == window_ms && !include_end) {
                continue;
            }
            let index = ((elapsed / hour_ms) as usize).min(HOURS - 1);
            let (tokens, amount, requests) = &mut totals[index];
            let prompt = row.try_get::<i64, _>(1)?;
            let completion = row.try_get::<i64, _>(2)?;
            let cost = row.try_get::<f64, _>(3)?;
            *tokens = tokens.checked_add(prompt).and_then(|n| n.checked_add(completion))
                .ok_or_else(|| sqlx::Error::Protocol("Token count overflow".into()))?;
            *amount += cost;
            *requests += 1;
        }
        let data = totals.into_iter().enumerate().map(|(i, (tokens, cost, requests))| {
            let label = (start + Duration::hours(i as i64)).format("%H:%M").to_string();
            json!({"label":label,"tokens":tokens,"cost":cost,"requests":requests})
        }).collect();
        return Ok(Value::Array(data));
    }
    const MAX_CHART_SPAN_DAYS: i64 = 36600;
    let mut rows = sqlx::query_as::<_, (String, String)>(
        "SELECT dateKey,data FROM usageDaily WHERE dateKey>=? ORDER BY dateKey",
    )
    .bind(&f.day)
    .fetch(pool);
    let mut next = rows.try_next().await?;
    let invalid_date = || sqlx::Error::Protocol("Invalid date".into());
    let (start, span) = if f.day.is_empty() {
        let Some((day, _)) = &next else { return Ok(json!([])) };
        let first = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").map_err(|_| invalid_date())?;
        let earliest = resolve_local(first.and_time(chrono::NaiveTime::MIN)).ok_or_else(invalid_date)?;
        let today = resolve_local(f.calendar_start.date().and_time(chrono::NaiveTime::MIN))
            .ok_or_else(invalid_date)?;
        // Node rounds elapsed time between local midnights, then advances by calendar days.
        let elapsed = (today - earliest).num_seconds().max(0);
        let day_seconds = Duration::days(1).num_seconds();
        (earliest.naive_local(), (elapsed + day_seconds / 2) / day_seconds)
    } else {
        (f.calendar_start, f.calendar_days as i64 - 1)
    };
    if span > MAX_CHART_SPAN_DAYS {
        return Err(sqlx::Error::Protocol("Date out of range".into()));
    }
    let mut data = Vec::with_capacity(span as usize + 1);
    for i in 0..=span {
        let date = start.checked_add_days(Days::new(i as u64))
            .and_then(resolve_local).ok_or_else(invalid_date)?.date_naive();
        let day = date.to_string();
        let mut v = bucket(date.format("%b %-d").to_string());
        while next.as_ref().is_some_and(|(key, _)| key < &day) {
            next = rows.try_next().await?;
        }
        // A skipped local date can normalize to the same bucket as the next day.
        if let Some((key, raw)) = &next && key == &day {
            // Charts only use top-level counters, independently of account metadata.
            let d = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
            v["tokens"] = json!(num(&d, "promptTokens").saturating_add(num(&d, "completionTokens")));
            v["requests"] = json!(num(&d, "requests"));
            v["cost"] = json!(cost(&d));
        }
        data.push(v);
    }
    Ok(Value::Array(data))
}
fn daily_summary(raw: &str) -> Result<Value> {
    let day = parse(raw)?;
    // Match the writer's counter types while accepting missing legacy fields.
    let valid_counts = |v: &Value| {
        v.is_object()
            && ["requests", "promptTokens", "completionTokens", "cachedTokens"]
                .into_iter()
                .all(|k| v[k].is_null() || v[k].is_i64())
            && (v["cost"].is_null() || v["cost"].is_number())
    };
    if !valid_counts(&day) {
        return Err(sqlx::Error::Protocol("Invalid daily summary".into()));
    }
    for group in ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"] {
        if day[group].is_null() {
            continue;
        }
        if !day[group].as_object().is_some_and(|map| {
            map.values().all(|v| v.is_null() || valid_counts(v))
        }) {
            return Err(sqlx::Error::Protocol("Invalid daily grouping".into()));
        }
    }
    Ok(day)
}
fn parse(raw: &str) -> Result<Value> {
    serde_json::from_str(raw).map_err(|_| sqlx::Error::Protocol("Invalid usage record".into()))
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn num(v: &Value, k: &str) -> i64 {
    v[k].as_i64().unwrap_or_default()
}
fn cost(v: &Value) -> f64 {
    v["cost"].as_f64().unwrap_or_default()
}
fn add(dst: &mut Value, src: &Value) {
    for k in [
        "requests",
        "promptTokens",
        "completionTokens",
        "cachedTokens",
    ] {
        dst[k] = json!(num(dst, k).saturating_add(num(src, k)))
    }
    dst["cost"] = json!(cost(dst) + cost(src));
}
type Names = HashMap<String, (String, Option<String>)>;
#[derive(Default)]
struct Labels {
    accounts: HashMap<String, String>,
    nodes: HashMap<String, String>,
}
impl Labels {
    async fn load(conn: &mut sqlx::SqliteConnection) -> Result<Self> {
        let mut labels = Self::default();
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('providerConnections','providerNodes')",
        )
        .fetch_all(&mut *conn)
        .await?;
        for table in tables {
            let (query, map) = if table == "providerConnections" {
                (
                    "SELECT id,coalesce(nullif(name,''),nullif(email,''),id) FROM providerConnections",
                    &mut labels.accounts,
                )
            } else {
                (
                    "SELECT id,name FROM providerNodes WHERE id<>'' AND name<>''",
                    &mut labels.nodes,
                )
            };
            map.extend(
                sqlx::query_as::<_, (String, String)>(query)
                    .fetch_all(&mut *conn)
                    .await?,
            );
        }
        Ok(labels)
    }
    fn account(&self, id: &str) -> String {
        self.accounts
            .get(id)
            .filter(|s| match s.rsplit_once(" #") {
                Some((name, number)) => {
                    !name.trim().is_empty()
                        && !number.is_empty()
                        && number.bytes().all(|b| b.is_ascii_digit())
                        && public_label(&format!("{name}  {number}"), true)
                }
                None => public_label(s, true),
            })
            .cloned()
            .unwrap_or_else(|| format!("Account {}...", id.chars().take(8).collect::<String>()))
    }
}
fn public_model(model: &str) -> &str {
    if model.split('|').all(|part| part.is_empty() || public_label(part, true)) {
        model
    } else {
        "[redacted]"
    }
}

fn safe_key_name<'a>(name: &'a str, raw: &str) -> Option<&'a str> {
    (public_label(name, true) && !name.contains(raw)).then_some(name)
}

// Separate private buckets without returning any part of the original identifier.
fn private_bucket(value: &str) -> String {
    use std::hash::BuildHasher;
    static SALTS: std::sync::LazyLock<[std::hash::RandomState; 2]> =
        std::sync::LazyLock::new(Default::default);
    format!("{:016x}{:016x}", SALTS[0].hash_one(value), SALTS[1].hash_one(value))
}

struct Groups<'a> {
    keys: &'a Names,
    labels: &'a Labels,
}
impl Groups<'_> {
    fn resolve(&self, kind: &str, id: &str, v: &Value, ts: &str) -> Option<(String, Value)> {
        // Only daily keys encode the provider; history IDs are literal model names.
        let (fallback_model, fallback_provider) = if kind == "byModel" && ts.len() == 10 {
            let mut parts = id.split('|');
            (parts.next().unwrap_or_default(), parts.next().unwrap_or_default())
        } else {
            ("", "")
        };
        let model = v["rawModel"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_model);
        let provider = v["provider"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_provider);
        let masked_model;
        let model = if public_model(model) != model || self.keys.contains_key(model.trim())
            || (!text(v, "apiKey").trim().is_empty() && model.trim() == text(v, "apiKey").trim())
        {
            masked_model = format!("[redacted]-{}", private_bucket(model));
            masked_model.as_str()
        } else {
            model
        };
        let provider = if provider.is_empty() || public_label(provider, false) {
            provider
        } else {
            "[redacted]"
        };
        let display = self
            .labels
            .nodes
            .get(provider)
            .filter(|s| public_label(s, true))
            .map_or(provider, String::as_str);
        let provider_id = if provider.is_empty() {
            "unknown"
        } else {
            provider
        };
        // JS stringifies SQL null in group keys but preserves it in the payload.
        let history = ts.len() != 10;
        let mut entry = json!({"rawModel":model,"provider":display});
        let model = if history && v["rawModel"].is_null() {
            entry["rawModel"] = Value::Null;
            "null"
        } else {
            model
        };
        let provider_key = if history && v["provider"].is_null() {
            entry["provider"] = Value::Null;
            "null"
        } else {
            provider
        };
        let key = match kind {
            "byProvider" => {
                entry = json!({});
                if history { provider_key } else if id.is_empty() || public_label(id, false) { id } else { "[redacted]" }.to_owned()
            }
            "byAccount" => {
                // History skips unassigned requests; daily buckets survive connection removal.
                if (history && id.is_empty()) || (!id.is_empty() && !public_label(id, false)) {
                    return None;
                }
                let name = self.labels.account(id);
                entry["connectionId"] = json!(id);
                entry["accountName"] = json!(name);
                format!("{model} ({provider_key} - {name})")
            }
            "byEndpoint" => {
                let endpoint = text(v, "endpoint");
                // Node appends model and provider after the entire endpoint, including any pipes.
                let daily_parts = (ts.len() == 10)
                    .then(|| {
                        let (prefix, p) = id.rsplit_once('|')?;
                        let (path, m) = if model.is_empty() {
                            prefix.rsplit_once('|')?
                        } else {
                            (prefix.strip_suffix(model)?.strip_suffix('|')?, model)
                        };
                        Some((path, m, p))
                    })
                    .flatten();
                let (fallback, m, p) = daily_parts.unwrap_or_default();
                let path = if !endpoint.is_empty() {
                    endpoint
                } else if !fallback.is_empty() {
                    fallback
                } else {
                    id.split('|').next().unwrap_or_default()
                };
                // Daily identity comes from the stored key, not the display metadata.
                let key_path = if history {
                    path
                } else if !fallback.is_empty() {
                    fallback
                } else {
                    id.split('|').next().unwrap_or_default()
                };
                let visible_path = |s: &str| {
                    (matches!(s, "/v1" | "/api/v1") || s.starts_with("/v1/") || s.starts_with("/api/v1/"))
                        && s.split('|').all(|part| part.is_empty() || public_label(part, false))
                };
                let display_path = path.split(['?', '#']).next().filter(|s| visible_path(s));
                entry["endpoint"] = json!(display_path.unwrap_or("Unknown"));
                // Keep distinct historical URLs separate without exposing query strings or fragments.
                let clean = key_path.split(['?', '#']).next().unwrap_or_default();
                let masked_path;
                let path = if !visible_path(clean) {
                    "Unknown"
                } else if clean != key_path {
                    masked_path = format!("{clean}#{}", private_bucket(key_path));
                    masked_path.as_str()
                } else {
                    clean
                };
                let safe = |s: &str| {
                    public_label(s, true)
                        && !self.keys.contains_key(s.trim())
                };
                let key_model = if model.is_empty() && safe(m) { m } else { model };
                let key_provider = if provider.is_empty() && safe(p) { p } else { provider_id };
                format!("{path}|{key_model}|{key_provider}")
            }
            "byApiKey" => {
                // Legacy daily rows may retain the key only in the composite bucket.
                let legacy = !history && text(v, "apiKey").is_empty()
                    && !id.starts_with("local-no-key|") && id != "local-no-key";
                let raw = if legacy {
                    id.split_once('|').map_or(id, |(key, _)| key).trim()
                } else {
                    text(v, "apiKey").trim()
                };
                let info = self.keys.get(raw);
                let alias;
                let public = if raw.is_empty() {
                    "local-no-key"
                } else if let Some((id, _)) = info.filter(|(id, _)| {
                    public_label(id, false) && id != "local-no-key" && id != raw
                }) {
                    id.as_str()
                } else {
                    alias = format!("removed-{}", private_bucket(raw));
                    &alias
                };
                entry["apiKeyMasked"] = if raw.is_empty() {
                    Value::Null
                } else {
                    json!("***")
                };
                entry["apiKeyKey"] = json!(public);
                entry["keyName"] = json!(
                    info.and_then(|(_, n)| n.as_deref())
                        .and_then(|name| safe_key_name(name, raw))
                        .filter(|name| !self.keys.contains_key(name.trim()))
                        .unwrap_or(if raw.is_empty() {
                            "Local (No API Key)"
                        } else {
                            "***"
                        })
                );
                // Daily summaries split local traffic by model; raw history has one local bucket.
                if raw.is_empty() && id.is_empty() {
                    public.to_owned()
                } else {
                    // Only recover JS nullish markers, never arbitrary text from a private bucket ID.
                    let key_model = if !history && model.is_empty() {
                        match id.strip_suffix(provider_id)
                            .and_then(|prefix| prefix.strip_suffix('|'))
                            .and_then(|prefix| prefix.rsplit_once('|'))
                        {
                            Some((_, "undefined")) => "undefined",
                            Some((_, "null")) => "null",
                            _ => model,
                        }
                    } else {
                        model
                    };
                    if !history && (key_model.is_empty() || provider.is_empty()) {
                        // Preserve distinct legacy model buckets even when display metadata is missing.
                        format!("{public}|{}", private_bucket(id))
                    } else {
                        format!("{public}|{key_model}|{provider_id}")
                    }
                }
            }
            _ => {
                if provider.is_empty() {
                    model.to_owned()
                } else {
                    format!("{model} ({provider})")
                }
            }
        };
        if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
            return None;
        }
        Some((key, entry))
    }
    fn group(&self, out: &mut Value, kind: &str, id: &str, v: &Value, ts: &str, overlay: bool) {
        let Some((key, entry)) = self.resolve(kind, id, v, ts) else { return };
        if overlay {
            if let Some(target) = out[kind].get_mut(&key) {
                let previous = text(target, "lastUsed");
                if newer(ts, previous) {
                    target["lastUsed"] = json!(ts);
                }
            }
            return;
        }
        let target = &mut out[kind][&key];
        if target.is_null() {
            *target = entry
        }
        add(target, v);
        if kind != "byProvider" && newer(ts, text(target, "lastUsed")) {
            target["lastUsed"] = json!(ts)
        }
    }
}
fn newer(ts: &str, previous: &str) -> bool {
    if previous.is_empty() || ts == previous {
        return previous.is_empty();
    }
    if ts.len() == 10 && previous.len() == 10 {
        return ts > previous;
    }
    match (canonical_stamp(ts), canonical_stamp(previous)) {
        (Some(a), Some(b)) => a > b,
        _ => ts > previous,
    }
}

pub(crate) fn token_object(raw: Option<&str>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub(crate) fn counts(tk: &Value, input: Option<i64>, output: Option<i64>) -> (i64, i64, i64) {
    let read = |primary: &str, alt: &str, column: Option<i64>| {
        [num(tk, primary), num(tk, alt), column.unwrap_or_default()]
            .into_iter().find(|n| *n > 0).unwrap_or_default()
    };
    (
        read("prompt_tokens", "input_tokens", input),
        read("completion_tokens", "output_tokens", output),
        read("cached_tokens", "cache_read_input_tokens", ["prompt_tokens_details", "input_tokens_details"]
            .iter().map(|&group| num(&tk[group], "cached_tokens")).find(|n| *n > 0)),
    )
}

fn row_counts(r: &sqlx::sqlite::SqliteRow) -> (i64, i64, i64) {
    counts(&token_object(r.try_get(10).unwrap_or_default()),
        r.try_get(6).unwrap_or_default(), r.try_get(7).unwrap_or_default())
}

#[derive(Default)]
struct Recent {
    items: Vec<Value>,
    seen: HashSet<(String, String, i64, i64, String)>,
}
impl Recent {
    fn push(&mut self, r: &sqlx::sqlite::SqliteRow) {
        let tokens = token_object(r.try_get(10).unwrap_or_default());
        let (p, c, cached) = counts(&tokens, r.try_get(6).unwrap_or_default(), r.try_get(7).unwrap_or_default());
        let field = |i: usize| r.try_get::<String, _>(i).unwrap_or_default();
        let ts = field(0);
        let provider = field(1);
        let model = r.try_get::<Option<&str>, _>(2).unwrap_or_default();
        let endpoint = field(5);

        if self.items.len() < RECENT_LIMIT
            && (matches!(
                endpoint.strip_suffix('/').unwrap_or(&endpoint),
                "/v1/images/generations" | "/api/v1/images/generations"
            ) || ((p != 0 || c != 0)
                && self.seen.insert((
                    model.unwrap_or("null").to_owned(),
                    provider.clone(),
                    p,
                    c,
                    ts.get(..16).unwrap_or_default().to_owned(),
                ))))
        {
            let status = r.try_get::<&str, _>(9).ok().filter(|s| !s.is_empty());
            let mut item = json!({
                "timestamp": ts, "model": model.map(public_model),
                "provider": if public_label(&provider, false) { provider.as_str() } else { "" },
                "promptTokens": p, "completionTokens": c, "cachedTokens": cached,
            });
            for (key, count) in cache_windows(&tokens) {
                item["tokens"][key] = count.into();
            }
            if let Some(code) = status.filter(|s| public_status(s)) {
                item["status"] = json!(code);
            } else if status.is_none() {
                item["status"] = json!("ok");
            }
            self.items.push(item);
        }
    }
}

async fn recent_requests(conn: &mut sqlx::SqliteConnection, selected: Option<&str>) -> Result<Recent> {
    // Recent activity is ordered by insertion, independently of the aggregation window.
    let mut recent = Recent::default();
    let mut activity = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT timestamp,provider,model,NULL,NULL,endpoint,promptTokens,completionTokens,NULL,cast(status as text),tokens FROM usageHistory",
    );
    if let Some(key) = selected {
        activity.push(" WHERE apiKey = ").push_bind(key);
    }
    activity.push(" ORDER BY id DESC LIMIT ").push_bind(RECENT_SCAN);
    let mut rows = activity.build().fetch(conn);
    while let Some(row) = rows.try_next().await? {
        recent.push(&row);
        if recent.items.len() == RECENT_LIMIT {
            break;
        }
    }
    drop(rows);
    Ok(recent)
}

#[derive(Default)]
struct HistoryTotals {
    requests: i64,
    prompt: i64,
    completion: i64,
    cached: i64,
    cost: f64,
}

impl HistoryTotals {
    fn record(&mut self, (prompt, completion, cached): (i64, i64, i64), cost: f64) {
        self.requests = self.requests.saturating_add(1);
        self.prompt = self.prompt.saturating_add(prompt);
        self.completion = self.completion.saturating_add(completion);
        self.cached = self.cached.saturating_add(cached);
        self.cost += cost;
    }

    fn write(self, dst: &mut Value) {
        dst["requests"] = json!(self.requests);
        dst["promptTokens"] = json!(self.prompt);
        dst["completionTokens"] = json!(self.completion);
        dst["cachedTokens"] = json!(self.cached);
        dst["cost"] = json!(self.cost);
    }
}

#[derive(Default)]
struct HistoryBucket {
    totals: HistoryTotals,
    last: String,
}

// Bound raw identifier retention even when every URL or key is different.
const HISTORY_ROUTES: usize = 64;
struct HistoryRoute {
    fields: [Option<String>; 5],
    date_only: bool,
    indices: Vec<usize>,
}

async fn report(pool: &SqlitePool, f: &Filter) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let mut lookup = sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT key,id,name FROM apiKeys");
    if let Some(id) = &f.key {
        lookup.push(" WHERE id = ").push_bind(id.as_str());
    }
    let rows: Vec<(String, String, Option<String>)> =
        lookup.build_query_as().fetch_all(&mut *tx).await?;
    let selected = if let Some(id) = &f.key {
        let [(key, public_id, _)] = rows.as_slice() else {
            return Ok(Value::Null);
        };
        if public_id != id || key.trim().is_empty() {
            return Ok(Value::Null);
        }
        Some(key.clone())
    } else {
        None
    };
    let keys: Names = rows
        .into_iter()
        .filter(|(k, _, _)| !k.trim().is_empty())
        .map(|(k, i, n)| (k.trim().to_owned(), (i, n)))
        .collect();
    let labels = Labels::load(&mut tx).await?;
    let groups = Groups {
        keys: &keys,
        labels: &labels,
    };
    let mut out = json!({"byProvider":{},"byModel":{},"byApiKey":{},"byAccount":{},"byEndpoint":{},"activeRequests":[],"pending":{"byAccount":{},"byModel":{}},"errorProvider":""});
    let mut totals = json!({});
    let daily = selected.is_none() && !matches!(f.period.as_str(), "today" | "24h");
    if daily {
        let mut rows = sqlx::query_as::<_, (String, String)>(
            "SELECT dateKey,data FROM usageDaily WHERE dateKey>=? ORDER BY dateKey",
        )
        .bind(&f.day)
        .fetch(&mut *tx);
        while let Some((day, raw)) = rows.try_next().await? {
            let d = daily_summary(&raw)?;
            add(&mut totals, &d);
            for k in [
                "byProvider",
                "byModel",
                "byAccount",
                "byApiKey",
                "byEndpoint",
            ] {
                if let Some(map) = d[k].as_object() {
                    for (id, v) in map {
                        groups.group(&mut out, k, id, v, &day, false)
                    }
                }
            }
        }
    }
    let now = Utc::now();
    let minute = now.timestamp().div_euclid(60) - (MINUTE_BUCKETS as i64 - 1);
    let mut minutes =
        vec![json!({"requests":0,"promptTokens":0,"completionTokens":0,"cost":0}); MINUTE_BUCKETS];
    let recent = recent_requests(&mut tx, selected.as_deref()).await?;
    let minutes_start = iso(DateTime::<Utc>::from_timestamp(minute * 60, 0)
        .ok_or_else(|| sqlx::Error::Protocol("Invalid minute".into()))?);
    let overlay_start = iso(now - Duration::days(OVERLAY_DAYS));
    let group_start = if daily { &overlay_start } else { &f.start };
    let start = group_start.min(&minutes_start);
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT timestamp,provider,model,connectionId,apiKey,endpoint,promptTokens,completionTokens,cost,cast(status as text),tokens
         FROM usageHistory WHERE timestamp >= ");
    query.push_bind(scan_start(start));
    if !start.is_empty() {
        filter_utc_start(&mut query, start);
    }
    if let Some(key) = selected.as_deref() {
        query.push(" AND apiKey = ").push_bind(key);
    }
    // First use determines the model of local traffic and the ID of same-name accounts.
    query.push(" ORDER BY timestamp, id");
    let mut rows = query.build().fetch(&mut *tx);
    let mut routes: Vec<HistoryRoute> = Vec::new();
    let mut indices = HashMap::new();
    let mut buckets: Vec<HistoryBucket> = Vec::new();
    let mut history = HistoryTotals::default();
    let minutes_end = iso(now);
    while let Some(r) = rows.try_next().await? {
        let ts = r.try_get::<&str, _>(0).unwrap_or_default();
        let stamp = canonical_stamp(ts);
        let instant = stamp.as_deref().unwrap_or_default();
        if instant >= minutes_start.as_str() && instant <= minutes_end.as_str()
            && let Ok(time) = DateTime::parse_from_rfc3339(instant)
        {
            let i = time.timestamp().div_euclid(60) - minute;
            if (0..MINUTE_BUCKETS as i64).contains(&i) {
                let bucket = &mut minutes[i as usize];
                bucket["requests"] = json!(num(bucket, "requests") + 1);
                for (name, column) in [("promptTokens", 6usize), ("completionTokens", 7usize)] {
                    let n = r.try_get::<Option<i64>, _>(column)?.unwrap_or_default();
                    bucket[name] = json!(num(bucket, name).saturating_add(n));
                }
                bucket["cost"] = json!(cost(bucket) + r.try_get::<f64, _>(8).unwrap_or_default());
            }
        }
        if instant >= group_start.as_str() {
            let provider = r.try_get::<Option<&str>, _>(1)?;
            let model = r.try_get::<Option<&str>, _>(2)?;
            let field = |i: usize| r.try_get::<&str, _>(i).unwrap_or_default();
            let (account, key, endpoint) = (field(3), field(4), field(5));
            let fields = [provider, model, Some(account), Some(key), Some(endpoint)];
            let date_only = ts.len() == 10;
            let route = routes.iter().position(|route| {
                route.date_only == date_only && route.fields.each_ref().map(Option::as_deref) == fields
            });
            let route = match route {
                Some(i) => &routes[i],
                None => {
                    let v = json!({"rawModel":model,"provider":provider,"endpoint":endpoint,"apiKey":key});
                    let mut resolved = Vec::with_capacity(fields.len());
                    for (kind, id) in [
                        ("byProvider", provider.unwrap_or_default()),
                        ("byModel", model.unwrap_or_default()),
                        ("byAccount", account),
                        ("byApiKey", ""),
                        ("byEndpoint", endpoint),
                    ] {
                        if daily && kind == "byProvider" { continue; }
                        let Some((name, entry)) = groups.resolve(kind, id, &v, ts) else { continue };
                        let target = &mut out[kind];
                        if daily && target.get(&name).is_none() { continue; }
                        // Different routes can share a public bucket; keep its first metadata.
                        let index = indices.entry((kind, name)).or_insert_with_key(|(_, name)| {
                            if !daily { target[name] = entry; }
                            let mut bucket = HistoryBucket::default();
                            if daily { bucket.last = text(&target[name], "lastUsed").to_owned(); }
                            buckets.push(bucket);
                            buckets.len() - 1
                        });
                        resolved.push(*index);
                    }
                    if routes.len() == HISTORY_ROUTES { routes.clear(); }
                    let i = routes.len();
                    routes.push(HistoryRoute {
                        fields: fields.map(|s| s.map(str::to_owned)),
                        date_only,
                        indices: resolved,
                    });
                    &routes[i]
                }
            };
            let counts = if daily { (0, 0, 0) } else { row_counts(&r) };
            let amount = r.try_get::<f64, _>(8).unwrap_or_default();
            if !daily { history.record(counts, amount); }
            for &index in &route.indices {
                let bucket = &mut buckets[index];
                if !daily { bucket.totals.record(counts, amount); }
                if newer(ts, &bucket.last) { ts.clone_into(&mut bucket.last); }
            }
        }
    }
    drop(rows);
    tx.commit().await?;
    if !daily { history.write(&mut totals); }
    for ((kind, name), index) in indices {
        let bucket = std::mem::take(&mut buckets[index]);
        let target = &mut out[kind][&name];
        if !daily { bucket.totals.write(target); }
        if kind != "byProvider" && !bucket.last.is_empty() {
            target["lastUsed"] = Value::String(bucket.last);
        }
    }
    out["last10Minutes"] = json!(minutes);
    out["recentRequests"] = Value::Array(recent.items);
    if selected.is_none() {
        live::overlay(&mut out, Some(&labels));
    }
    // Stats count provider requests; chart buckets use the stored daily count.
    let requests = out["byProvider"]
        .as_object()
        .into_iter()
        .flat_map(|map| map.values())
        .fold(0_i64, |n, v| n.saturating_add(num(v, "requests")));
    out["totalRequests"] = json!(requests);
    for (dst, k) in [
        ("totalPromptTokens", "promptTokens"),
        ("totalCompletionTokens", "completionTokens"),
        ("totalCachedTokens", "cachedTokens"),
    ] {
        out[dst] = json!(num(&totals, k))
    }
    out["totalCost"] = json!(cost(&totals));
    Ok(out)
}
async fn stats(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    usage_report(&pool, filter(raw.as_deref().unwrap_or_default())).await
}
async fn history(State(pool): State<SqlitePool>, RawQuery(raw): RawQuery) -> Response {
    // Keep the all-time window, but never silently broaden a key-scoped report.
    let raw = raw.as_deref().unwrap_or_default();
    usage_report(&pool, filter(&format!("period=all&{raw}"))).await
}
async fn usage_report(pool: &SqlitePool, query: std::result::Result<Filter, &'static str>) -> Response {
    match query {
        Ok(f) => reply(report(pool, &f).await),
        Err(e) => failure(Code::BAD_REQUEST, e),
    }
}
async fn stream(
    State(pool): State<SqlitePool>,
    RawQuery(raw): RawQuery,
    stop: Option<axum::Extension<CancellationToken>>,
) -> Response {
    // A key-scoped request must never receive global usage.
    if url::form_urlencoded::parse(raw.as_deref().unwrap_or_default().as_bytes())
        .any(|(name, _)| is_key_filter(&name))
    {
        return failure(Code::BAD_REQUEST, "keyId is not supported for live usage");
    }
    let Ok(f) = filter("period=all") else {
        return failure(Code::INTERNAL_SERVER_ERROR, "Invalid period");
    };
    let stop = stop.map(|token| token.0).unwrap_or_default();
    let events = live::events(pool, f).take_until(stop.cancelled_owned());
    (
        [(axum::http::header::CACHE_CONTROL, "no-cache")],
        Sse::new(events).keep_alive(
            KeepAlive::new()
                .interval(std::time::Duration::from_secs(25))
                .text("ping"),
        ),
    )
        .into_response()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detail_bounds_and_dates() {
        for raw in [
            "page=0",
            "pageSize=101",
            "pageSize=-1",
            "page=9223372036854775807",
            "endDate=invalid",
        ] {
            assert!(detail_query(raw).is_err());
        }
        let partial = detail_query("page=3.5&pageSize=0x10").unwrap();
        assert_eq!((partial.page, partial.size, partial.offset), (3, 16, 32));
        assert!(detail_query("pageSize=999999999999999999999").is_err());
        let local = "2025-01-02T12:00:00"
            .parse::<chrono::NaiveDateTime>()
            .unwrap()
            .and_local_timezone(Local)
            .earliest()
            .unwrap();
        assert_eq!(
            detail_query("startDate=2025-01-02T12:00:00")
                .unwrap()
                .filters[0]
                .1,
            iso(local.to_utc())
        );
        let q = detail_query("page=3&startDate=2026-01-01&model=first&model=second").unwrap();
        assert_eq!(q.offset, 40);
        assert_eq!(q.filters[0].1, "2026-01-01T00:00:00.000Z");
        assert_eq!(q.filters[1].1, "first");
    }
    #[test]
    fn details_keep_only_numeric_nested_cache_and_reasoning() {
        let v = detail_metadata(&json!({"tokens": {
            "cached_tokens": 8,
            "reasoning_tokens": 9,
            "prompt_tokens_details": {"cached_tokens": 0, "apiKey": "PRIVATE"},
            "input_tokens_details": {"cached_tokens": 2, "other": 7},
            "completion_tokens_details": {"reasoning_tokens": 3, "text": "PRIVATE"},
            "output_tokens_details": {"reasoning_tokens": 4}
        }}));
        assert_eq!(
            v["tokens"],
            json!({
                "cached_tokens": 8,
                "reasoning_tokens": 9,
                "prompt_tokens_details": {"cached_tokens": 0},
                "input_tokens_details": {"cached_tokens": 2},
                "completion_tokens_details": {"reasoning_tokens": 3},
                "output_tokens_details": {"reasoning_tokens": 4}
            })
        );
        let invalid = detail_metadata(&json!({"tokens": {
            "input_tokens_details": {"cached_tokens": "PRIVATE"},
            "output_tokens_details": {"reasoning_tokens": {"text": "PRIVATE"}}
        }}));
        assert_eq!(invalid["tokens"], json!({}));
    }
    #[test]
    fn details_exclude_payloads() {
        let v = detail_metadata(
            &json!({"request":{"text":"PRIVATE"},"response":"PRIVATE","tokens":{"prompt_tokens":12,"other":"PRIVATE"},"latency":{"total":"PRIVATE"},"apiKey":"PRIVATE","pxpipe":{"body":"PRIVATE"}}),
        );
        assert_eq!(v["request"]["redacted"], true);
        assert_eq!(v["tokens"]["prompt_tokens"], 12);
        assert!(!v.to_string().contains("PRIVATE"));
    }
    #[test]
    fn rejects_bad_query() {
        for q in ["keyId=+", "keyId=a&keyId=b", "period=week"] {
            assert!(filter(q).is_err())
        }
    }
    #[tokio::test]
    async fn cache_priority_in_history_and_daily_totals() -> Result<()> {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        for sql in [
            "CREATE TABLE apiKeys (key TEXT, id TEXT, name TEXT)",
            "INSERT INTO apiKeys VALUES ('PRIVATE', 'k1', 'Test')",
            "CREATE TABLE usageDaily (dateKey TEXT, data TEXT)",
            "CREATE TABLE usageHistory (id INTEGER PRIMARY KEY, timestamp TEXT, provider TEXT, model TEXT, connectionId TEXT, apiKey TEXT, endpoint TEXT, promptTokens INTEGER, completionTokens INTEGER, cost REAL, status TEXT, tokens TEXT)",
        ] {
            sqlx::query(sql).execute(&pool).await?;
        }
        for (prompt, tokens) in [
            (10, json!({"cached_tokens":2,"cache_read_input_tokens":9})),
            (11, json!({"cached_tokens":0,"cache_read_input_tokens":3})),
            (12, json!({"cache_read_input_tokens":4})),
            (13, json!({})),
        ] {
            sqlx::query("INSERT INTO usageHistory VALUES (NULL,'2025-01-01T00:00:00.000Z','p','m',NULL,'PRIVATE','/v1/chat',?,1,0,'ok',?)")
                .bind(prompt)
                .bind(tokens.to_string())
                .execute(&pool)
                .await?;
        }
        for (day, count) in [("2025-01-01", 9), ("2025-01-02", 5)] {
            let data = json!({"byProvider":{"p":{"requests":1}},"byModel":{"m|p":{"requests":1}},"cachedTokens":count,"byApiKey":{"PRIVATE|m|p":{
                "apiKey":"PRIVATE","rawModel":"m","provider":"p","cachedTokens":count
            }}});
            sqlx::query("INSERT INTO usageDaily VALUES (?,?)")
                .bind(day)
                .bind(data.to_string())
                .execute(&pool)
                .await?;
        }
        for (query, expected) in [("period=all&keyId=k1", 9), ("period=all", 14)] {
            let stats = report(&pool, &filter(query).unwrap()).await?;
            assert_eq!(stats["totalCachedTokens"], expected);
            let requests = if query.contains("keyId") { 4 } else { 2 };
            assert_eq!(stats["totalRequests"], requests);
            assert_eq!(stats["byModel"]["m (p)"]["requests"], requests);
            let key = &stats["byApiKey"]["k1|m|p"];
            assert_eq!(key["cachedTokens"], expected);
            assert_eq!(key["apiKeyMasked"], "***");
            assert!(!stats.to_string().contains("PRIVATE"));
            let recent = stats["recentRequests"].as_array().unwrap();
            assert_eq!(recent.len(), 4);
            for (row, count) in recent.iter().zip([0, 4, 3, 2]) {
                assert_eq!(row["cachedTokens"], count);
            }
        }
        Ok(())
    }
    #[test]
    fn overlay_updates_only_existing_groups_without_recounting() {
        let mut out = json!({"byModel":{"m (p)":{"lastUsed":"2025-01-01","requests":2}}});
        for model in ["m", "absent"] {
            Groups {
                keys: &HashMap::new(),
                labels: &Labels::default(),
            }
            .group(
                &mut out,
                "byModel",
                model,
                &json!({"rawModel":model,"provider":"p","requests":1}),
                "2025-01-01T01:00:00.000Z",
                true,
            );
        }
        assert_eq!(
            out["byModel"],
            json!({"m (p)":{"lastUsed":"2025-01-01T01:00:00.000Z","requests":2}})
        );
    }
    #[test]
    fn hides_bucket_key() {
        let mut out = json!({"byApiKey":{}});
        Groups {
            keys: &HashMap::new(),
            labels: &Labels::default(),
        }
        .group(
            &mut out,
            "byApiKey",
            "PRIVATE|model",
            &json!({"apiKey":"PRIVATE","requests":1}),
            "today",
            false,
        );
        assert!(!out.to_string().contains("PRIVATE"));
    }
}
