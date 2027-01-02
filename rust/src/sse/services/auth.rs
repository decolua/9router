use super::{Failure, Result, chat_core::Cooldown};
use axum::http::{HeaderMap, Uri};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

pub(super) async fn settings(pool: &SqlitePool) -> Result<Value> {
    Ok(crate::db::get_settings(pool).await?)
}

pub(super) async fn authenticate(
    pool: &SqlitePool,
    headers: &HeaderMap,
    uri: &Uri,
    cfg: &Value,
) -> Result<Option<String>> {
    let key = crate::proxy::extract_api_key(headers, uri);
    if cfg["requireApiKey"] != false {
        let internal = crate::proxy::header(headers, "authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .or_else(|| crate::proxy::header(headers, "x-api-key"))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Failure(401, "Missing API key".into()))?;
        if key.as_deref() != Some(internal) || !crate::proxy::validate_api_key(pool, internal).await
        {
            return Err(Failure(401, "Invalid API key".into()));
        }
    }
    Ok(key)
}

pub(super) async fn access(pool: &SqlitePool, key: Option<&str>) -> Result<Option<Vec<String>>> {
    match key_access(pool, key).await? {
        KeyAccess::Allowed(list) => Ok(list),
        KeyAccess::Expired(_) => Err(Failure(401, "Invalid API key".into())),
        KeyAccess::Quota { .. } => Err(Failure(429, "API key limit reached".into())),
    }
}

pub(super) enum KeyAccess {
    Allowed(Option<Vec<String>>),
    Expired(String),
    Quota {
        message: String,
        retry_after: Option<i64>,
    },
}

fn limit_amount(kind: &str, value: f64) -> String {
    if kind == "tokens" {
        let mut amount = value;
        let mut suffix = "";
        for unit in ["K", "M", "B", "T"] {
            if amount < 999.95 {
                break;
            }
            amount /= 1000.0;
            suffix = unit;
        }
        let rounded = (amount * 10.0).round() / 10.0;
        return format!("{rounded}{suffix} tokens");
    }
    // Match Intl halfExpand on decimal digits before binary scaling can shift a tie.
    let decimal = value.to_string();
    let (whole, fraction) = decimal.split_once('.').unwrap_or((&decimal, ""));
    let digit = |i: usize| fraction.as_bytes().get(i).copied().unwrap_or(b'0') - b'0';
    let cents = digit(0) * 10 + digit(1) + u8::from(digit(2) >= 5);
    let mut dollars = if cents == 100 {
        (value.trunc() + 1.0).to_string()
    } else {
        whole.to_owned()
    };
    for pos in (1..dollars.len()).rev().skip(2).step_by(3) {
        dollars.insert(pos, ',');
    }
    format!("${dollars}.{:02}", cents % 100)
}

pub(super) async fn key_access(pool: &SqlitePool, key: Option<&str>) -> Result<KeyAccess> {
    let Some(key) = key else {
        return Ok(KeyAccess::Allowed(None));
    };
    use sqlx::{Column, Row};
    let invalid = || Failure(401, "Invalid API key".into());
    // JS's getApiKeyByKey (keyAccess.js) matches by key value alone — restriction/limit
    // enforcement is independent of isActive and of requireApiKey.
    let row = sqlx::query("SELECT * FROM apiKeys WHERE key=?")
        .bind(key)
        .fetch_optional(pool)
        .await?
        .ok_or_else(invalid)?;
    let text = |field: &str| row.try_get::<Option<String>, _>(field);
    // JS's keyAccessFromColumns treats a missing/non-string accessAllow as `[]`, not an error.
    let (restricted, list) = crate::db::key_scope(&row)?;
    let kind = crate::db::key_text(&row,"limitType")?;
    let value = crate::db::key_amount(&row)?;
    let reset = crate::db::key_text(&row,"limitReset")?;
    let expires_at = crate::db::key_text(&row, "expiresAt")?;
    let name = text("name")?;
    let id: String = row.try_get("id")?;
    // Only a wholly legacy table can omit policy columns.
    let v2 = row.columns().iter().any(|col| matches!(col.name(),
        "kind" | "allowedModels" | "tokenLimit" | "usedTokens" | "updatedAt"));
    if v2 && text("kind")?.as_deref() != Some("llm") {
        return Err(invalid());
    }
    let label = name
        .as_deref()
        .into_iter()
        .chain([id.as_str()])
        .find(|s| !s.trim().is_empty() && !s.contains(key) && !s.chars().any(char::is_control))
        .unwrap_or("unnamed");
    let now = Utc::now();
    if crate::proxy::key_expired(expires_at.as_deref(), now) {
        let Some(at) = expires_at.as_deref().and_then(crate::proxy::key_expiry_iso) else {
            return Err(Failure(401, "Invalid API key".into()));
        };
        return Ok(KeyAccess::Expired(format!(
            r#"API key "{label}" expired at {at}."#
        )));
    }
    let models = if v2 {
        let counter = |field: &str| -> Result<i64> {
            row.try_get::<Option<i64>, _>(field)?.filter(|n| *n >= 0).ok_or_else(invalid)
        };
        let limit = counter("tokenLimit")?;
        let used = counter("usedTokens")?;
        // Older writers can append usage without advancing the lifetime counter.
        let exhausted = if limit > 0 && used < limit {
            let history: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(promptTokens + completionTokens),0) FROM usageHistory WHERE apiKey=?",
            ).bind(key).fetch_one(pool).await?;
            history >= limit
        } else {
            limit > 0
        };
        if exhausted {
            return Ok(KeyAccess::Quota {
                message: "API key token limit reached".into(),
                retry_after: None,
            });
        }
        text("allowedModels")?
            .map(|raw| serde_json::from_str::<Vec<String>>(&raw).map_err(|_| invalid()))
            .transpose()?
    } else {
        None
    };
    if let (Some(kind), Some(limit)) = (kind.filter(|k| !k.is_empty()), value.filter(|v| *v > 0.0))
    {
        if !matches!(kind.as_str(), "tokens" | "usd") {
            return Err(Failure(503, "Invalid limit type".into()));
        }
        let (period, start, span) = match reset.as_deref() {
            None | Some("" | "never") => ("total", "start of day", None),
            Some("daily") => ("daily", "start of day", Some("+1 day")),
            Some("weekly") => ("weekly", "weekly", Some("+7 days")),
            Some("monthly") => ("monthly", "start of month", Some("+1 month")),
            _ => return Err(Failure(503, "Invalid limit period".into())),
        };
        let (cost, tokens, end): (f64, i64, Option<i64>) = sqlx::query_as(
            "WITH bounds AS (SELECT CASE WHEN ?1='weekly' THEN
                datetime(?4,'localtime','start of day','-6 days','weekday 1')
                ELSE datetime(?4,'localtime',?1) END AS start)
            SELECT CAST(COALESCE(SUM(cost),0) AS REAL), COALESCE(SUM(promptTokens+completionTokens),0),
                unixepoch((SELECT start FROM bounds),?2,'utc')
            FROM usageHistory WHERE apiKey=?3 AND (?2 IS NULL OR
                timestamp>=strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT start FROM bounds),'utc'))",
        )
        .bind(start)
        .bind(span)
        .bind(key)
        .bind(now.to_rfc3339_opts(SecondsFormat::Millis, true))
        .fetch_one(pool)
        .await?;
        let used = if kind == "usd" { cost } else { tokens as f64 };
        if used >= limit {
            let tail =
                if let Some(at) = end.and_then(|t| chrono::DateTime::<Utc>::from_timestamp(t, 0)) {
                    format!(
                        "Resets at {}.",
                        at.to_rfc3339_opts(SecondsFormat::Millis, true)
                    )
                } else {
                    "Raise the limit in the dashboard to continue.".to_owned()
                };
            return Ok(KeyAccess::Quota {
                message: format!(
                    r#"API key "{label}" reached its {period} limit of {} ({} used). {tail}"#,
                    limit_amount(&kind, limit),
                    limit_amount(&kind, used)
                ),
                // Reset is a whole second, so flooring now rounds the remaining delay up.
                retry_after: end.map(|t| (t - now.timestamp()).max(1)),
            });
        }
    }
    let legacy = (restricted != 0).then(|| {
        let mut seen = HashSet::new();
        serde_json::from_str::<Vec<String>>(list.as_deref().unwrap_or("[]"))
            .unwrap_or_default()
            .iter()
            // ECMAScript trim includes BOM but excludes NEXT LINE.
            .map(|entry| entry.trim_matches(|c: char| {
                c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
            }))
            .filter(|entry| !entry.is_empty() && seen.insert(entry.to_lowercase()))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    });
    let Some(mut models) = models else {
        return Ok(KeyAccess::Allowed(legacy));
    };
    // Keep identical spellings only: case differences can change combo resolution.
    models.retain(|model| !model.trim().is_empty()
        && legacy.as_ref().is_none_or(|entries| entries.contains(model)));
    Ok(KeyAccess::Allowed(Some(models)))
}

pub(super) struct Account {
    pub id: String,
    pub data: Value,
}

pub(super) async fn select(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
) -> Result<Account> {
    select_chat(pool, provider, model, skip, cfg, &mut None).await
}

fn expiry(value: &Value) -> Option<chrono::DateTime<Utc>> {
    Some(
        chrono::DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()?
            .to_utc(),
    )
}

pub(super) fn model_lock_until(row: &Value, model: &str) -> Option<chrono::DateTime<Utc>> {
    if !model.is_empty() {
        let specific = &row[&format!("modelLock_{model}")];
        if specific.as_str().is_some_and(|stamp| !stamp.is_empty()) {
            return expiry(specific);
        }
    }
    expiry(&row["modelLock___all"])
}

pub(super) async fn select_chat(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Option<chrono::DateTime<Utc>>,
) -> Result<Account> {
    select_account(pool, provider, model, skip, cfg, retry, Selection::Default).await
}

#[derive(Clone, Copy)]
pub(super) enum Selection<'a> {
    Default,
    Search { eligible: fn(&Value) -> bool },
    Audio,
    Chat {
        requested_model: &'a str,
        not_found_if_filtered: bool,
    },
    Image { preferred: Option<&'a str> },
}

pub(super) use self::model_enabled as image_model_enabled;

pub(super) fn model_enabled(provider: &str, model: &str, data: &Value) -> bool {
    provider != "codex"
        || model.is_empty()
        || data["providerSpecificData"]["enabledModels"]
            .as_array()
            .is_none_or(|enabled| enabled.is_empty() || enabled.iter().any(|m| m == model))
}

pub(super) fn verified_plan_account(row: &Value) -> bool {
    row["isActive"] == true
        && row["id"] != "noauth"
        && crate::lib::oauth::Provider::verified_plan_token(row).is_some()
}

pub(super) fn has_xai_audio_key(data: &Value) -> bool {
    data["apiKey"].as_str().is_some_and(|key| !key.trim().is_empty())
}

pub(super) async fn select_account(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Option<chrono::DateTime<Utc>>,
    selection: Selection<'_>,
) -> Result<Account> {
    select_with_status(pool, provider, model, skip, cfg, retry, selection, &mut None).await
}

pub(super) async fn select_with_status(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Option<chrono::DateTime<Utc>>,
    selection: Selection<'_>,
    lock_status: &mut Option<u16>,
) -> Result<Account> {
    let mut deadlines = Vec::new();
    let result = select_inner(pool, provider, model, skip, cfg, &mut deadlines, selection, lock_status).await;
    let now = Utc::now();
    *retry = deadlines.into_iter().filter(|t| *t > now).min();
    result
}

pub(super) async fn select_with_deadlines(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Vec<chrono::DateTime<Utc>>,
    selection: Selection<'_>,
) -> Result<Account> {
    let mut status = None;
    let result = select_inner(pool, provider, model, skip, cfg, retry, selection, &mut status).await;
    if matches!(&result, Err(Failure(503, _)))
        && let Some(code @ (401 | 403 | 429)) = status
    {
        return Err(Failure(code, account_failure_message(provider, code)));
    }
    result
}

pub(super) struct AudioLock {
    pub(super) status: u16,
    pub(super) until: chrono::DateTime<Utc>,
}

pub(super) async fn select_audio(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    lock: &mut Option<AudioLock>,
) -> Result<Account> {
    let mut deadlines = Vec::new();
    let mut status = None;
    let result = select_inner(
        pool, provider, model, skip, cfg, &mut deadlines, Selection::Audio, &mut status,
    ).await;
    let now = Utc::now();
    *lock = match &result {
        Err(Failure(429 | 503, _)) => deadlines.into_iter().filter(|t| *t > now).min()
            .map(|until| AudioLock { status: status.unwrap_or(503), until }),
        _ => None,
    };
    result
}

pub(super) fn claude_429(headers: &HeaderMap) -> Option<Cooldown> {
    const MAX_WINDOW_MS: i64 = (7 * 24 + 1) * 60 * 60 * 1000;
    let header = |name: &str| {
        let mut values = headers.get_all(name).iter();
        let first = values.next().and_then(|v| v.to_str().ok()).unwrap_or("");
        if values.next().is_some() { "" } else { first.trim() }
    };
    let unified = |key: &str| header(&format!("anthropic-ratelimit-unified-{key}"));
    let rejected = |key: &str| unified(key).eq_ignore_ascii_case("rejected");
    let allowed = |key: &str| {
        let value = unified(key);
        value.eq_ignore_ascii_case("allowed") || value.eq_ignore_ascii_case("allowed_warning")
    };
    if !rejected("5h-status") && !rejected("7d-status") {
        let overage = rejected("7d_oi-status") || rejected("overage-status")
            || !unified("overage-disabled-reason").is_empty()
            || unified("representative-claim").to_ascii_lowercase().contains("overage");
        if !rejected("status") || (overage && allowed("5h-status") && allowed("7d-status")) {
            return None;
        }
    }
    let now = Utc::now().timestamp_millis();
    let reset = |raw: &str| -> Option<i64> {
        if raw.split('.').count() <= 2 && raw.split('.').all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit())) {
            let seconds = raw.parse::<f64>().ok().filter(|n| n.is_finite())?;
            let base = if seconds < 1_000_000_000.0 { now } else { 0 };
            return Some(base.saturating_add((seconds * 1000.0) as i64));
        }
        chrono::DateTime::parse_from_rfc3339(raw)
            .or_else(|_| chrono::DateTime::parse_from_rfc2822(raw))
            .ok().map(|dt| dt.timestamp_millis())
    };
    let latest = [header("retry-after"), unified("reset")].into_iter()
        .chain(["5h", "7d", "7d_oi"].into_iter()
            .filter(|window| rejected(&format!("{window}-status")))
            .map(|window| unified(&format!("{window}-reset"))))
        .filter_map(reset).filter(|ms| *ms > now).max()
        .and_then(|ms| chrono::DateTime::<Utc>::from_timestamp_millis(ms.min(now + MAX_WINDOW_MS)));
    Some(latest.map_or(Cooldown::Backoff, |until| Cooldown::Reset(until, false)))
}

fn claude_usage_available(usage: &Value, model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    let applies = |family: &str| model.is_empty() || model.contains(&family.trim().to_ascii_lowercase());
    let mut available = false;
    for (key, window) in usage.as_object().into_iter().flatten() {
        if !matches!(key.as_str(), "five_hour" | "seven_day")
            && !key.strip_prefix("seven_day_").is_some_and(|name| !name.is_empty() && applies(name))
        {
            continue;
        }
        if window.is_null() { continue; }
        let Some(used) = window["utilization"].as_f64() else { continue };
        if !(0.0..100.0).contains(&used) { return false; }
        available = true;
    }
    for window in usage["limits"].as_array().into_iter().flatten() {
        if window["kind"] != "weekly_scoped" { continue; }
        let Some(name) = window["scope"]["model"]["display_name"].as_str() else { continue };
        if name.trim().is_empty() || !applies(name) { continue; }
        let Some(used) = window["percent"].as_f64() else { continue };
        if !(0.0..100.0).contains(&used) { return false; }
        available = true;
    }
    available && usage["error"].is_null()
}

fn claim_claude_probe(pool: &SqlitePool, id: &str) -> bool {
    use std::{sync::{Arc, Mutex, Weak}, time::Duration};
    use tokio::time::Instant;
    type Owner = Weak<sqlx::sqlite::SqliteConnectOptions>;
    const TTL: Duration = Duration::from_secs(300);
    static PROBES: Mutex<Vec<(Owner, String, Instant)>> = Mutex::new(Vec::new());
    let Ok(mut probes) = PROBES.lock() else { return false };
    let owner = Arc::downgrade(&pool.connect_options());
    let now = Instant::now();
    probes.retain(|(pool, _, at)| pool.strong_count() > 0 && now.duration_since(*at) < TTL);
    if probes.iter().any(|(pool, key, _)| pool.ptr_eq(&owner) && key == id) {
        return false;
    }
    probes.push((owner, id.to_owned(), now));
    true
}

async fn probe_claude(pool: &SqlitePool, mut account: Account, model: &str) -> Option<()> {
    use crate::{lib::oauth::RefreshError, open_sse::lib::{NetworkPolicy, provider_request}};
    const ENDPOINT: &str = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
    const MAX_BYTES: usize = 256 * 1024;
    let row = crate::db::get_provider_connection_by_id(pool, &account.id).await.ok()??;
    if row["id"] != account.id || row["isActive"] != true || !same_account(&account.data, &row)
        || !same_claude_lock(&account.data, &row, model) { return None; }
    let proxy = RefreshError::saved_proxy(pool, &row, "claude").await.ok()?;
    if proxy.as_deref().is_some_and(|s| s.trim().is_empty()) { return None; }
    let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
    let url = reqwest::Url::parse(ENDPOINT).ok()?;
    let request = provider_request(reqwest::Method::GET, &url, &policy, true).await.ok()?;
    let latest = super::chat::refresh_account(pool, &row, false).await.ok()?.unwrap_or(row);
    if !same_claude_lock(&account.data, &latest, model) { return None; }
    if RefreshError::saved_proxy(pool, &latest, "claude").await.ok()? != proxy
        || crate::db::get_provider_connection_by_id(pool, &account.id).await.ok()?? != latest { return None; }
    account.data = latest;
    let token = account.data["accessToken"].as_str().filter(|s| !s.trim().is_empty())?;
    let mut response = request.bearer_auth(token)
        .header("accept", "application/json")
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("anthropic-version", "2023-06-01")
        .send().await.ok()?;
    if !response.status().is_success() { return None; }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - body.len() { return None; }
        body.extend_from_slice(&chunk);
    }
    let usage: Value = serde_json::from_slice(&body).ok()?;
    let global = expiry(&account.data["modelLock___all"]).is_some_and(|t| t > Utc::now());
    if !claude_usage_available(&usage, if global { "" } else { model }) { return None; }
    update_state_inner(pool, &account, model, None, true, None).await.ok()
}

fn same_claude_lock(before: &Value, current: &Value, model: &str) -> bool {
    let key = format!("modelLock_{model}");
    current["provider"] == "claude" && current["authType"] == "oauth"
        && (current["errorCode"] == 429 || current["errorCode"] == "429")
        && current["lastErrorAt"] == before["lastErrorAt"]
        && current["modelLock___all"] == before["modelLock___all"]
        && current[&key] == before[&key]
        && [&current[&key], &current["modelLock___all"]].into_iter()
            .filter_map(expiry).any(|t| t > Utc::now())
}

async fn recover_claude(pool: &SqlitePool, locked: Vec<Account>, model: &str) -> bool {
    use std::time::Duration;
    const TIMEOUT: Duration = Duration::from_secs(15);
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let mut recovered = false;
    for account in locked {
        let Ok(_permit) = SLOTS.try_acquire() else { break };
        if !claim_claude_probe(pool, &account.id) { continue; }
        match tokio::time::timeout(TIMEOUT, probe_claude(pool, account, model)).await {
            Ok(Some(())) => recovered = true,
            _ => tracing::debug!("Claude quota recovery not confirmed"),
        }
    }
    recovered
}

async fn recover_quota(pool: &SqlitePool, locked: Vec<Account>, model: &str, codex: bool) -> bool {
    if !codex {
        return recover_claude(pool, locked, model).await;
    }
    // Bound concurrent reads; usage owns the per-account TTL and conditional unlock.
    static CODEX_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let mut recovered = false;
    for account in locked {
        let Ok(_permit) = CODEX_SLOTS.try_acquire() else { break };
        recovered |= crate::api::usage::probe_codex(pool, &account.id, model, &account.data).await;
    }
    recovered
}

async fn select_inner(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Vec<chrono::DateTime<Utc>>,
    selection: Selection<'_>,
    lock_status: &mut Option<u16>,
) -> Result<Account> {
    let mut locked = Vec::new();
    let result = select_once(pool, provider, model, skip, cfg, retry, selection, lock_status, Some(&mut locked)).await;
    if locked.is_empty() || !matches!(provider, "claude" | "codex") {
        return result;
    }
    // Selection has released its write transaction before any network I/O.
    let codex = provider == "codex";
    if result.is_ok() {
        let pool = pool.clone();
        let model = model.to_owned();
        tokio::spawn(async move { recover_quota(&pool, locked, &model, codex).await });
    } else if matches!(&result, Err(Failure(503, _)))
        && recover_quota(pool, locked, model, codex).await
    {
        return select_once(pool, provider, model, skip, cfg, retry, selection, lock_status, None).await;
    }
    result
}

async fn opencode_proxy(pool: &SqlitePool, prefs: &Value) -> Result<Option<Value>> {
    static LAST_POOL: std::sync::Mutex<Option<usize>> = std::sync::Mutex::new(None);
    let unavailable = || Failure(503, "Public provider proxy unavailable".into());
    let strategy = match &prefs["rotateStrategy"] {
        Value::Null => "none",
        Value::String(s) => s.as_str(),
        _ => return Err(unavailable()),
    };
    let (id, raw) = if matches!(strategy, "" | "none") {
        let id = match &prefs["proxyPoolId"] {
            Value::Null => return Ok(None),
            Value::String(s) if matches!(s.as_str(), "" | "__none__") => return Ok(None),
            Value::String(s) if !s.trim().is_empty() => s.trim(),
            _ => return Err(unavailable()),
        };
        sqlx::query_as::<_, (String, String)>("SELECT id,data FROM proxyPools WHERE isActive=1 AND id=?")
            .bind(id).fetch_optional(pool).await?.ok_or_else(unavailable)?
    } else {
        let mut pools = sqlx::query_as::<_, (String, String)>(
            "SELECT id,data FROM proxyPools WHERE isActive=1
             AND json_type(data,'$.proxyUrl')='text' AND json_extract(data,'$.proxyUrl')<>''
             ORDER BY CASE WHEN ?='random' THEN random() END, julianday(updatedAt) DESC, rowid",
        ).bind(strategy).fetch_all(pool).await?;
        if pools.is_empty() {
            return Err(unavailable());
        }
        let index = if strategy == "round-robin" && pools.len() > 1 {
            let mut last = LAST_POOL.lock().map_err(|_| unavailable())?;
            let next = last.map_or(0, |i| (i + 1) % pools.len());
            *last = Some(next);
            next
        } else {
            0
        };
        pools.swap_remove(index)
    };
    let data: Value = serde_json::from_str(&raw).map_err(|_| unavailable())?;
    let url = data["proxyUrl"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(unavailable)?;
    if !url.starts_with("https://") || id.trim().is_empty() || id == "__none__" { return Err(unavailable()); }
    if let Some(kind @ ("vercel" | "cloudflare" | "deno" | "netlify")) = data["type"].as_str() {
        crate::open_sse::lib::relay_route(kind, url).map_err(|_| unavailable())?;
        return Ok(Some(json!({
            "connectionProxyEnabled":true, "connectionProxyUrl":url, "connectionProxyPoolId":id,
            "connectionNoProxy":data["noProxy"].as_str().unwrap_or_default().trim(),
            "strictProxy":true, "relayPoolType":kind
        })));
    }
    Ok(Some(json!({
        "connectionProxyEnabled": true,
        "connectionProxyUrl": url,
        "connectionNoProxy": data["noProxy"].as_str().unwrap_or_default().trim(),
        "connectionProxyPoolId": id,
        "strictProxy": true,
    })))
}

async fn select_once(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    skip: &HashSet<String>,
    cfg: &Value,
    retry: &mut Vec<chrono::DateTime<Utc>>,
    selection: Selection<'_>,
    lock_status: &mut Option<u16>,
    mut locked: Option<&mut Vec<Account>>,
) -> Result<Account> {
    retry.clear();
    *lock_status = None;
    if let Selection::Chat { requested_model, .. } = selection
        && provider=="opencode"
    {
        let unavailable = || Failure(503, "Public provider unavailable".into());
        let entry = crate::open_sse::providers::lookup(provider)
            .filter(|p| p.id == provider && p.category == "free" && p.auth_modes.is_empty()
                && !p.hidden && !p.hidden_kinds.contains(&"llm") && p.service_kinds.contains(&"llm"))
            .ok_or_else(unavailable)?;
        if skip.contains("noauth") {
            return Err(unavailable());
        }
        let disabled = sqlx::query_scalar::<_, String>(
            "SELECT value FROM kv WHERE scope='disabledModels' AND key IN (?1,?2)",
        )
        .bind(entry.id)
        .bind(entry.alias)
        .fetch_all(pool)
        .await?;
        for raw in disabled {
            let blocked: HashSet<String> = serde_json::from_str(&raw).map_err(|_| unavailable())?;
            if blocked.contains("*") || [model, requested_model].iter().any(|name| {
                blocked.contains(*name) || blocked.contains(name.split('(').next().unwrap_or(name).trim())
            }) {
                return Err(Failure(404, "Model disabled".into()));
            }
        }
        let mut data = json!({"provider": provider, "isActive": true});
        if let Some(proxy) = opencode_proxy(pool, &cfg["providerStrategies"][provider]).await? {
            data["providerSpecificData"] = proxy;
        }
        return Ok(Account { id: "noauth".into(), data });
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let xai_audio = matches!(selection, Selection::Audio) && provider == "xai";
    let plan_chat = provider == crate::open_sse::executors::GOOGLE_AI_PLAN
        && matches!(selection, Selection::Chat { .. });
    let required_auth = xai_audio.then_some("apikey");
    let rows = sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>)>(
        "SELECT id,data,authType,email,createdAt FROM providerConnections WHERE provider=?1 AND isActive=1
         AND (?2 IS NULL OR authType=?2) ORDER BY COALESCE(NULLIF(priority,0),999),rowid",
    )
    .bind(provider)
    .bind(required_auth)
    .fetch_all(&mut *tx)
    .await?;
    let no_credentials = || {
        Failure(
            404,
            format!("No active credentials for provider: {provider}"),
        )
    };
    if rows.is_empty() {
        return Err(no_credentials());
    }
    let enabled_model = match selection {
        Selection::Chat { requested_model, .. } if !requested_model.is_empty() => requested_model,
        _ => model,
    };
    let now = Utc::now();
    let azure_deployment = provider == "azure" && !model.is_empty();
    let mut azure_pool_owns_model = false;
    let mut accounts = Vec::new();
    let mut all_rate_limited = xai_audio && skip.is_empty();
    let mut first_chat_lock = None;
    for (id, raw, auth_type, email, created) in rows {
        let mut data = parse_connection(&raw)?;
        if xai_audio && !has_xai_audio_key(&data) {
            continue;
        }
        if let Selection::Search { eligible } = selection {
            data["provider"] = json!(provider);
            data["authType"] = json!(auth_type);
            if !eligible(&data) {
                continue;
            }
        }
        if plan_chat {
            // Only verified grants can contribute lock deadlines or enter rotation.
            bind_identity(&mut data, provider, auth_type.clone(), email.clone(), created.clone());
            data["id"] = json!(id);
            data["isActive"] = Value::Bool(true);
            if !verified_plan_account(&data) {
                continue;
            }
        }
        // A locked or excluded pool still owns its deployments.
        let rejected_pool = if azure_deployment && data["providerSpecificData"]["deploymentMode"] == "pool" {
            let owns_model = data["providerSpecificData"]["enabledModels"]
                .as_array()
                .is_some_and(|names| names.iter().filter_map(Value::as_str).any(|s| s.trim() == model));
            azure_pool_owns_model |= owns_model;
            !owns_model
        } else {
            false
        };
        let quota = if provider == "antigravity" && !model.is_empty() {
            crate::api::usage::ag_retry(&id, model, now)
        } else {
            None
        };
        let model_locked = model_lock_until(&data, model).is_some_and(|until| until > now);
        let quota = quota.filter(|t| *t > now);
        if model_locked || quota.is_some() {
            // Keep the first lock's status separate from the earliest retry deadline.
            if model_locked && lock_status.is_none()
                && matches!(selection, Selection::Audio | Selection::Search { .. } | Selection::Chat { .. })
            {
                let code = &data["errorCode"];
                let status = code.as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .or_else(|| code.as_str()?.trim().parse::<u16>().ok())
                    .filter(|n| (400..=599).contains(n));
                *lock_status = Some(status.unwrap_or(503));
                if matches!(selection, Selection::Chat { .. }) {
                    first_chat_lock = status.map(|code| account_failure_message(provider, code));
                    if provider == "opencode-go" && status == Some(429) && model_locked
                        && let Some(detail) = data["lastError"].as_str().filter(|s| crate::open_sse::executors::safe_go_limit(s))
                    {
                        first_chat_lock = Some(detail.to_owned());
                    }
                }
            }
            // Keep all active hints until probing finishes, including non-probed accounts.
            retry.extend(quota);
            if model_locked && let Some(fields) = data.as_object() {
                retry.extend(
                    fields.iter()
                        .filter(|(key, _)| key.starts_with("modelLock_"))
                        .filter_map(|(_, value)| expiry(value))
                        .filter(|t| *t > now),
                );
            }
            if all_rate_limited {
                all_rate_limited = data["errorCode"] == 429 || data["errorCode"] == "429";
            }
            if provider == "claude" && auth_type == "oauth" && model_locked && !model.is_empty()
                && (data["errorCode"] == 429 || data["errorCode"] == "429")
                && model_enabled(provider, enabled_model, &data)
                && let Some(candidates) = locked.as_mut()
            {
                bind_identity(&mut data, provider, auth_type, email, created);
                candidates.push(Account { id, data });
                continue;
            }
            if provider == "codex" && model_locked && !skip.contains(&id)
                && (!model.is_empty() || expiry(&data["modelLock___all"]).is_some_and(|t| t > now))
                && matches!(auth_type.as_str(), "oauth" | "access_token")
                && (data["errorCode"] == 429 || data["errorCode"] == "429")
                && model_enabled(provider, enabled_model, &data)
                && let Some(candidates) = locked.as_mut()
            {
                // Include column-backed identity in the snapshot even for legacy JS rows.
                bind_identity(&mut data, provider, auth_type, email, created);
                candidates.push(Account { id, data });
            }
            continue;
        }
        if skip.contains(&id)
            || rejected_pool
            || !model_enabled(provider, enabled_model, &data)
        {
            continue;
        }
        if !plan_chat {
            bind_identity(&mut data, provider, auth_type, email, created);
        }
        accounts.push(Account { id, data });
    }
    if azure_pool_owns_model {
        accounts.retain(|account| {
            let data = &account.data["providerSpecificData"];
            data["deploymentMode"] == "pool" || data["deployment"] == model
        });
    }
    if accounts.is_empty() {
        if matches!(selection, Selection::Search { .. }) && skip.is_empty() && retry.is_empty() {
            return Err(no_credentials());
        }
        if xai_audio && skip.is_empty() {
            if retry.is_empty() {
                return Err(no_credentials());
            }
            if all_rate_limited {
                return Err(Failure(429, "All accounts rate limited".into()));
            }
        }
        // With no locks or exclusions, only the model filter removed active accounts.
        if skip.is_empty() && retry.is_empty()
            && let Selection::Chat {
                not_found_if_filtered: true,
                ..
            } = selection
        {
            return Err(no_credentials());
        }
        tx.rollback().await?;
        if matches!(selection, Selection::Chat { .. }) && !retry.is_empty() {
            return Err(Failure(503, first_chat_lock.unwrap_or_else(|| "Unavailable".into())));
        }
        return Err(Failure(503, "All accounts unavailable".into()));
    }
    // A preferred image account bypasses rotation only on the first attempt.
    if skip.is_empty()
        && let Selection::Image {
            preferred: Some(id),
        } = selection
        && let Some(index) = accounts.iter().position(|a| a.id == id)
    {
        tx.commit().await?;
        return Ok(accounts.remove(index));
    }
    let prefs = &cfg["providerStrategies"][provider];
    if prefs["fallbackStrategy"]
        .as_str()
        .filter(|strategy| !strategy.is_empty())
        .or(cfg["fallbackStrategy"].as_str())
        != Some("round-robin")
    {
        tx.commit().await?;
        return Ok(accounts.remove(0));
    }
    let limit = [prefs, cfg]
        .into_iter()
        .filter_map(|settings| {
            let limit = &settings["stickyRoundRobinLimit"];
            limit.as_u64().or_else(|| limit.as_str()?.trim().parse::<u64>().ok())
        })
        .find(|&limit| limit > 0)
        .unwrap_or(3);
    fn last_used(account: &Account) -> Option<i64> {
        expiry(&account.data["lastUsedAt"]).map(|time| time.timestamp_millis())
    }
    accounts.sort_by_cached_key(last_used);
    let latest = last_used(&accounts[accounts.len() - 1]);
    let recent_index = accounts.partition_point(|account| last_used(account) < latest);
    let recent = &accounts[recent_index].data;
    let count = recent["consecutiveUseCount"].as_u64().unwrap_or_default();
    let sticky = latest.is_some() && count < limit;
    let mut account = accounts.remove(if sticky { recent_index } else { 0 });
    account.data["lastUsedAt"] = json!(now.to_rfc3339_opts(SecondsFormat::Millis, true));
    account.data["consecutiveUseCount"] = json!(if sticky { count + 1 } else { 1 });
    // Round-robin use breaks priority ties on the next reorder, but must not regress a newer version.
    let saved = sqlx::query(
        "UPDATE providerConnections SET data=json_patch(data,?1),
            updatedAt=CASE WHEN julianday(updatedAt)>=julianday(json_extract(?1,'$.lastUsedAt'))
                THEN updatedAt ELSE json_extract(?1,'$.lastUsedAt') END
         WHERE id=?2 AND provider=?3 AND isActive=1",
    )
    .bind(json!({
        "lastUsedAt": account.data["lastUsedAt"],
        "consecutiveUseCount": account.data["consecutiveUseCount"],
    }).to_string())
    .bind(&account.id)
    .bind(provider)
    .execute(&mut *tx)
    .await?;
    if saved.rows_affected() != 1 {
        tx.rollback().await?;
        return Err(no_credentials());
    }
    tx.commit().await?;
    Ok(account)
}

fn parse_connection(raw: &str) -> Result<Value> {
    let data: Value = serde_json::from_str(raw)?;
    if !data.is_object() {
        return Err(Failure(500, "Invalid connection".into()));
    }
    Ok(data)
}

fn bind_identity(
    data: &mut Value,
    provider: &str,
    auth_type: String,
    email: Option<String>,
    created: Option<String>,
) {
    data["provider"] = json!(provider);
    data["authType"] = json!(auth_type);
    data["email"] = json!(email);
    data["createdAt"] = json!(created);
}

pub(super) fn account_failure_message(provider: &str, status: u16) -> String {
    let reason = match (provider, status) {
        (_, 401) => "Provider authentication failed",
        (_, 403) => "Provider access denied",
        (_, 429) => "Provider rate limit reached",
        _ => "Upstream request failed",
    };
    format!("[{status}]: {reason}")
}

pub(super) fn chat_token(row: &Value) -> Option<&str> {
    let nonempty = |s: &&str| !s.trim().is_empty();
    if row["provider"] == "github" {
        return [
            &row["copilotToken"],
            &row["providerSpecificData"]["copilotToken"],
            &row["accessToken"],
        ]
        .into_iter()
        .filter_map(Value::as_str)
        .find(nonempty);
    }
    row["accessToken"].as_str().filter(nonempty)
}

pub(crate) fn same_account(selected: &Value, current: &Value) -> bool {
    if selected["provider"] == "kiro" && selected["accessToken"] != current["accessToken"]
        && crate::lib::oauth::RefreshError::committed_rotation(selected, current) { return true; }
    let old = &selected["providerSpecificData"];
    let new = &current["providerSpecificData"];
    let oauth = selected["authType"] == "oauth";
    let bound = [
        "chatgptAccountId", "accountUuid", "sub", "githubUserId",
        "kiroAccountBinding", "antigravityAccountBinding", "clineUserId",
        "userId",
    ].iter().any(|key| {
        old[*key].as_str().is_some_and(|v| !v.trim().is_empty()) || old[*key].is_number()
    }) || selected["email"].as_str().is_some_and(|v| !v.trim().is_empty());
    let same_grant = selected["refreshToken"].as_str().is_some_and(|v| !v.trim().is_empty())
        && selected["refreshToken"] == current["refreshToken"];
    let device_rotation = if oauth && (selected["accessToken"] != current["accessToken"]
        || selected["refreshToken"] != current["refreshToken"]
        || selected["lastRefreshAt"] != current["lastRefreshAt"])
    {
        crate::lib::oauth::RefreshError::device_rotation(selected, current)
    } else {
        None
    };
    let rotated = oauth && device_rotation.unwrap_or(bound || same_grant)
        && current["accessToken"].as_str().is_some_and(|v| !v.trim().is_empty())
        && expiry(&current["lastRefreshAt"]).is_some_and(|stamp| {
            selected["lastRefreshAt"].is_null()
                || expiry(&selected["lastRefreshAt"]).is_some_and(|before| stamp > before)
        });
    if device_rotation.is_some() {
        return rotated;
    }
    let copilot = oauth && selected["provider"] == "github"
        && !old["githubUserId"].is_null() && selected["accessToken"] == current["accessToken"];
    // Compare both directions so added or removed credentials also invalidate a selection.
    let matches = |left: &Value, right: &Value, extra: bool| {
        left.as_object().is_some_and(|fields| fields.iter().all(|(key, value)| {
            let key = key.as_str();
            if extra {
                return (copilot && matches!(key, "copilotToken" | "copilotTokenExpiresAt"))
                    || (rotated && matches!(key, "refreshExpiresAt" | "aicodeScopeGranted"))
                    || right.get(key) == Some(value);
            }
            key.starts_with("modelLock_") || matches!(key,
                "id" | "name" | "priority" | "isActive" | "updatedAt" | "lastUsedAt"
                | "consecutiveUseCount" | "lastError" | "lastErrorAt" | "errorCode"
                | "backoffLevel" | "testStatus" | "providerSpecificData")
                || (rotated && selected["provider"] == "antigravity" && key == "scope")
                || (rotated && matches!(key, "accessToken" | "refreshToken" | "idToken"
                    | "expiresAt" | "expiresIn" | "tokenExpiresAt" | "lastRefreshAt"))
                || right.get(key) == Some(value)
        }))
    };
    matches(selected, current, false) && matches(current, selected, false)
        && (old == new || (matches(old, new, true) && matches(new, old, true))
            || (rotated && matches!(selected["provider"].as_str(), Some("claude" | "antigravity"))
                && old.is_null() && matches(new, old, true)))
}

pub(super) async fn cooldown(
    pool: &SqlitePool,
    account: &Account,
    model: &str,
    policy: Cooldown,
) -> Result<()> {
    update_state(pool, account, model, Some((policy, None))).await
}

pub(super) async fn update_state(
    pool: &SqlitePool,
    account: &Account,
    model: &str,
    failure: Option<(Cooldown, Option<u16>)>,
) -> Result<()> {
    update_state_inner(pool, account, model, failure, false, None).await
}

pub(super) async fn record_rejection(
    pool: &SqlitePool, account: &Account, model: &str, policy: Cooldown, failure: &Failure,
) -> Result<()> {
    update_state_inner(pool, account, model, Some((policy, Some(failure.0))), false, Some(&failure.1)).await
}

async fn update_state_inner(
    pool: &SqlitePool,
    account: &Account,
    model: &str,
    failure: Option<(Cooldown, Option<u16>)>,
    quota_probe: bool,
    detail: Option<&str>,
) -> Result<()> {
    if account.id == "noauth" {
        return Ok(());
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let row: Option<(String, String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT provider,data,authType,email,createdAt FROM providerConnections WHERE id=? AND isActive=1",
    )
    .bind(&account.id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((provider, raw, auth_type, email, created)) = row else { return Ok(()) };
    let mut data = parse_connection(&raw)?;
    bind_identity(&mut data, &provider, auth_type, email, created);
    // A result for an obsolete token must not clear or impose a newer session's auth state.
    let stale_auth = account.data["authType"] == "oauth"
        && matches!(&failure, None | Some((_, Some(401 | 403))))
        && (chat_token(&account.data) != chat_token(&data)
            || account.data["refreshToken"] != data["refreshToken"]);
    if stale_auth || !same_account(&account.data, &data)
        || (quota_probe && !same_claude_lock(&account.data, &data, model))
    {
        tx.rollback().await?;
        return Ok(());
    }
    let now = Utc::now();
    let stamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut patch = json!({});
    if let Some((policy, status)) = failure {
        const MAX_LEVEL: u64 = 15;
        const MAX_SECONDS: i64 = 300;
        let mut key = if model.is_empty() {
            "modelLock___all".to_owned()
        } else {
            format!("modelLock_{model}")
        };
        let until = match policy {
            Cooldown::Fixed(seconds) => {
                patch["backoffLevel"] = json!(data["backoffLevel"].as_u64().unwrap_or(0));
                now + chrono::Duration::seconds(seconds)
            }
            Cooldown::Backoff => {
                let level = data["backoffLevel"]
                    .as_u64()
                    .unwrap_or(0)
                    .min(MAX_LEVEL - 1);
                patch["backoffLevel"] = json!(level + 1);
                now + chrono::Duration::seconds((Cooldown::BASE_SECONDS << level).min(MAX_SECONDS))
            }
            Cooldown::Reset(until, global) => {
                if global {
                    key = "modelLock___all".into();
                }
                patch["backoffLevel"] = json!(0);
                until
            }
        };
        let previous = expiry(&data[&key]);
        // Replace the selected lock, but do not shorten a concurrent failure's deadline.
        let until = if account.data[&key] == data[&key] {
            until
        } else {
            until.max(previous.unwrap_or(now))
        }.to_rfc3339_opts(SecondsFormat::Millis, true);
        patch[&key] = json!(until);
        if let Some(status) = status {
            patch["testStatus"] = json!("unavailable");
            patch["errorCode"] = json!(status);
            patch["lastErrorAt"] = json!(stamp);
            let mut message = account_failure_message(&provider, status);
            // Never attribute an inherited deadline to the latest 429.
            let scope = if key == "modelLock___all" { "__all" } else { model };
            if provider == "codex" && status == 429
                && (data[&key].is_null() || previous.is_some_and(|t| t <= now))
                && (scope == "__all" || model == "gpt-5.3-codex-spark"
                    || crate::open_sse::providers::models("codex").is_some_and(|models| {
                        models.iter().any(|m| m.kind == "llm" && m.id == model)
                    }))
            {
                message = format!("[429]: Codex {scope} until {until}");
            }
            if provider == "opencode-go" && status == 429
                && let Some(safe) = detail.filter(|s| crate::open_sse::executors::safe_go_limit(s))
            {
                message = safe.to_owned();
            }
            patch["lastError"] = json!(message);
        } else if provider == "codex" && data["lastError"].as_str().is_some_and(|message| {
            let scope = key.trim_start_matches("modelLock_");
            message == format!("[429]: Codex {scope} until {}", data[&key].as_str().unwrap_or_default())
        }) {
            patch["lastError"] = json!("[429]: Upstream request failed");
        }
    } else {
        let mut active = false;
        let succeeded = format!("modelLock_{model}");
        for (key, value) in data.as_object().into_iter().flatten() {
            if !key.starts_with("modelLock_") || value.is_null() {
                continue;
            }
            // A success cannot clear a newer lock recorded by another request.
            let selected = !model.is_empty() && (key == &succeeded || key == "modelLock___all")
                && account.data.get(key) == Some(value);
            let deadline = expiry(value);
            if selected || deadline.is_some_and(|t| t <= now) {
                patch[key] = Value::Null;
            } else if deadline.is_some_and(|t| t > now) {
                active = true;
            }
        }
        if !active
            && (patch != json!({}) || data["testStatus"] == "unavailable"
                || data["lastError"].as_str().is_some_and(|s| !s.is_empty()))
        {
            patch["testStatus"] = json!("active");
            patch["backoffLevel"] = json!(0);
            for key in ["lastError", "lastErrorAt", "errorCode"] {
                patch[key] = Value::Null;
            }
        }
    }
    if patch != json!({}) {
        sqlx::query(
            "UPDATE providerConnections SET data=json_patch(data,?),updatedAt=? WHERE id=?",
        )
        .bind(patch.to_string())
        .bind(stamp)
        .bind(&account.id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod disabled_key_tests {
    use super::*;

    // JS's getKeyAccessContext (keyAccess.js) matches a key by value alone — isActive only
    // gates the requireApiKey=true authentication step, never the restriction/limit lookup.
    // A disabled key still has its access policy enforced (chat_alias_disabled_* parity tests).
    #[tokio::test]
    async fn optional_chat_enforces_disabled_keys_access_policy() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE apiKeys (id TEXT, name TEXT, key TEXT, isActive INTEGER,
             accessRestricted INTEGER, accessAllow TEXT, limitType TEXT, limitValue REAL,
             limitReset TEXT, expiresAt TEXT)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (key, list) in [("listed", json!(["test/model"])), ("empty", json!([]))] {
            sqlx::query(
                "INSERT INTO apiKeys (id, key, isActive, accessRestricted, accessAllow)
                 VALUES (?, ?, 0, 1, ?)",
            )
            .bind(key)
            .bind(key)
            .bind(list.to_string())
            .execute(&pool)
            .await
            .unwrap();
            let mut headers = HeaderMap::new();
            headers.insert("x-api-key", key.parse().unwrap());
            let uri = Uri::from_static("/v1/chat/completions");
            let cfg = json!({"requireApiKey": false});
            let result = match authenticate(&pool, &headers, &uri, &cfg).await {
                Ok(candidate) => key_access(&pool, candidate.as_deref()).await,
                Err(error) => Err(error),
            };
            let expected: Vec<String> = serde_json::from_value(list).unwrap();
            assert!(matches!(result, Ok(KeyAccess::Allowed(Some(allow))) if allow == expected));
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn keyless_chat_skips_key_limits_only_when_optional() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let headers = HeaderMap::new();
    let uri = Uri::from_static("/v1/chat/completions");
    let optional = json!({"requireApiKey": false});
    let key = match authenticate(&pool, &headers, &uri, &optional).await {
        Ok(None) => None,
        _ => panic!("optional request must remain anonymous"),
    };
    assert!(matches!(
        key_access(&pool, key).await,
        Ok(KeyAccess::Allowed(None))
    ));
    for cfg in [json!({"requireApiKey": true}), json!({})] {
        assert!(matches!(
            authenticate(&pool, &headers, &uri, &cfg).await,
            Err(Failure(401, message)) if message == "Missing API key"
        ));
    }
}
