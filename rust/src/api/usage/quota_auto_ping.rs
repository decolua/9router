use crate::api::settings::{
    PING_WORKER, checked_ping_selection, provider_ping_enabled, register_ping_worker,
};
use super::{CLAUDE, CODEX, MAX_BYTES, View, check_and_refresh_token, codex_workspace, db,
    iso, json, proxy, read_once, reset, same_connection, text, NetworkPolicy, SqlitePool, Value};
use chrono::{DateTime, Utc};
use crate::open_sse::executors;
use std::{collections::{HashMap, HashSet}, time::Duration};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

#[path = "quota_ping_schedule.rs"]
mod schedule;
pub(crate) use schedule::fill_ping_defaults;

pub(crate) fn ping_timezone(value: &Value) -> String {
    schedule::timezone(value).iana_name().unwrap_or("UTC").to_owned()
}

const MINUTE: i64 = 60_000;
const REFRESH_AHEAD: i64 = 5 * MINUTE;
const LEAD: i64 = 5_000;
const DRIFT: i64 = 30_000;
const MIN_INTERVAL: i64 = 10 * MINUTE;
const COOLDOWN: Duration = Duration::from_secs(15 * 60);
const DELIVERY_TIMEOUT: Duration = Duration::from_secs(60);

static RUNNING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[derive(Default)]
struct State {
    selection: String,
    reset: Option<i64>,
    delivered_slot: Option<String>,
    delivered_reset: Option<i64>,
    failure: Option<Instant>,
    version: Option<(i64, i64)>,
}

// Saving a schedule rotates its selection but leaves the connection version intact.
fn version(row: &Value) -> Option<(i64, i64)> {
    let timestamp = |field: &str| DateTime::parse_from_rfc3339(row[field].as_str()?).ok()?.timestamp_nanos_opt();
    Some((timestamp("createdAt")?, timestamp("updatedAt")?))
}

pub(crate) async fn run_auto_ping(pool: SqlitePool, stop: CancellationToken) {
    let Ok(_guard) = RUNNING.try_acquire() else { return };
    let mut wake = register_ping_worker(&pool).await;
    let mut states = HashMap::new();
    let period = Duration::from_millis(MINUTE as u64);
    let mut next = Instant::now();
    let mut armed = true;
    loop {
        tokio::select! {
            biased;
            _ = stop.cancelled() => return,
            signal = wake.recv() => {
                if signal.is_none() { return; }
                next = Instant::now();
            }
            _ = tokio::time::sleep_until(next), if armed => {}
        }
        armed = match tick(&pool, &mut wake, &mut next, &mut states, &stop).await {
            Ok(enabled) => enabled,
            Err(_) => {
                tracing::warn!("Auto-ping settings or accounts unavailable");
                true
            }
        };
        // Without an opt-in, wait only for a settings change or shutdown.
        if !armed { continue; }
        // Skip elapsed ticks without shifting the next minute boundary.
        let elapsed = next.elapsed().as_millis() % period.as_millis();
        next = Instant::now() + (period - Duration::from_millis(elapsed as u64));
    }
}

async fn tick(
    pool: &SqlitePool,
    wake: &mut tokio::sync::mpsc::Receiver<()>,
    next: &mut Instant,
    states: &mut HashMap<String, State>,
    stop: &CancellationToken,
) -> Result<bool, sqlx::Error> {
    let settings = {
        let _guard = PING_WORKER.lock().await;
        // A save racing the timer is covered by this same snapshot.
        if wake.try_recv().is_ok() { *next = Instant::now(); }
        db::get_settings(pool).await?
    };
    let mut enabled = false;
    for (provider, name) in db::PING_PROVIDERS {
        if stop.is_cancelled() { return Ok(false); }
        let config = &settings[name];
        let prefix = format!("{provider}:");
        if !provider_ping_enabled(&settings, name) {
            states.retain(|key, state| {
                let Some(id) = key.strip_prefix(prefix.as_str()) else { return true };
                checked_ping_selection(&settings, name, id).is_some()
                    && (state.reset.is_some() || state.failure.is_some_and(|at| at.elapsed() < COOLDOWN))
            });
            continue;
        }
        enabled = true;
        let mut active = HashSet::new();
        for row in db::get_provider_connections(pool, Some(provider), Some(true)).await? {
            if stop.is_cancelled() { return Ok(false); }
            let id = text(&row, "id");
            let reactive = config["connections"][id] == true;
            let schedule = &config["schedules"][id];
            if row["authType"] != "oauth" || row["isActive"] != true || row["provider"] != provider
            { continue; }
            let Some(selection) = checked_ping_selection(&settings, name, id) else { continue };
            let key = format!("{prefix}{id}");
            let selected = reactive || schedule["enabled"] == true;
            if !selected && !states.contains_key(&key) { continue; }
            let state = states.entry(key.clone()).or_default();
            if state.selection != selection || !selected {
                // Reset observations belong to the connection, not its wall-clock schedule.
                if state.version.is_none() || state.version != version(&row) {
                    state.reset = None;
                    state.failure = None;
                }
                state.selection = selection.to_owned();
            }
            if (!selected && state.reset.is_some()) || state.failure.is_some_and(|at| at.elapsed() < COOLDOWN) {
                active.insert(key);
                continue;
            }
            if !selected { continue; }
            active.insert(key);
            let codex = provider == "codex";
            if !codex && schedule["enabled"] != true
                && state.reset.is_some_and(|at| at > Utc::now().timestamp_millis() + REFRESH_AHEAD)
            { continue; }
            state.version = version(&row);
            // Preserve repository priority order even when one account's handler unwinds.
            let attempt = ping(pool, &row, name, config, selection, state, stop);
            let outcome = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(attempt)).await;
            if !matches!(outcome, Ok(Some(()))) {
                state.failure = Some(Instant::now());
                tracing::warn!(provider, "Auto-ping unavailable; cooling down");
            }
        }
        states.retain(|key, _| !key.starts_with(&prefix) || active.contains(key));
    }
    Ok(enabled)
}

fn exhausted(quota: &Value) -> bool {
    if quota["unlimited"] == true { return false; }
    let number = |field: &str| {
        let v = &quota[field];
        v.as_f64().or_else(|| v.as_str()?.trim().parse::<f64>().ok()).filter(|n| n.is_finite())
    };
    if let Some(left) = number("remaining") { return left <= 0.0; }
    matches!((number("used"), number("total")), (Some(used), Some(total)) if total > 0.0 && used >= total)
}

fn millis(value: &Value) -> Option<i64> {
    Some(DateTime::parse_from_rfc3339(&reset(value)?).ok()?.timestamp_millis())
}

fn stamp(ms: i64) -> Option<String> {
    Some(iso(DateTime::<Utc>::from_timestamp_millis(ms)?))
}

fn minute(ms: i64) -> i64 { ms.div_euclid(MINUTE) * MINUTE }

async fn current(pool: &SqlitePool, row: &Value, name: &str, config: &Value, selection: &str) -> Option<bool> {
    let id = text(row, "id");
    let settings = db::get_settings(pool).await.ok()?;
    // A changed or paused schedule cancels this tick without starting a failure cooldown.
    if checked_ping_selection(&settings, name, id) != Some(selection) { return Some(false); }
    for field in ["connections", "schedules"] {
        if settings[name][field][id] != config[field][id] { return Some(false); }
    }
    Some(db::get_provider_connection_by_id(pool, id).await.ok()?.as_ref() == Some(row))
}

async fn ping(pool: &SqlitePool, original: &Value, name: &str, config: &Value, selection: &str, state: &mut State, stop: &CancellationToken) -> Option<()> {
    let id = text(original, "id");
    let codex = original["provider"] == "codex";
    let (plan, endpoint, session) = if codex {
        ("Codex", CODEX, "session")
    } else {
        ("Claude Code", CLAUDE, "session (5h)")
    };
    let route = proxy(pool, original).await?;
    if !current(pool, original, name, config, selection).await? { return Some(()); }
    let mut row = original.clone();
    let refreshable = !text(original, "refreshToken").trim().is_empty()
        && route.as_deref().is_none_or(|path| super::can_route_refresh(original, endpoint, path));
    let mut forced = text(original, "accessToken").trim().is_empty();
    let usage: Value = loop {
        if stop.is_cancelled() { return Some(()); }
        if forced { if !current(pool, &row, name, config, selection).await? { return Some(()); } }
        let refreshed = refreshable && check_and_refresh_token(pool, &row, forced).await.ok()?;
        if refreshed {
            let next = db::get_provider_connection_by_id(pool, id).await.ok()??;
            if !same_connection(&row, &next) || (forced && row["accessToken"] == next["accessToken"]) {
                return None;
            }
            state.version = version(&next);
            row = next;
        }
        if !current(pool, &row, name, config, selection).await? { return Some(()); }
        let token = text(&row, "accessToken").trim();
        if token.is_empty() || ["expiresAt", "tokenExpiresAt"].iter().map(|k| &row[*k])
            .find(|v| !v.is_null() && *v != "")
            .is_some_and(|v| millis(v).is_none_or(|at| at <= Utc::now().timestamp_millis()))
            || proxy(pool, &row).await? != route
        { return None; }
        if stop.is_cancelled() { return Some(()); }
        // Read-only quota GET; do not redeem credits or clear routing locks.
        let res = read_once(pool, &row, plan, endpoint, true, token, View::UsageAfterRefresh).await;
        if res.status() == super::Code::UNAUTHORIZED && refreshable && !forced && !refreshed {
            forced = true;
            continue;
        }
        if !res.status().is_success() { return None; }
        let bytes = axum::body::to_bytes(res.into_body(), MAX_BYTES).await.ok()?;
        break serde_json::from_slice(&bytes).ok()?;
    };
    let quotas = usage["quotas"].as_object();
    if !usage.is_object() || !usage["error"].is_null() || !usage["message"].is_null()
        || (!usage["quotas"].is_null() && quotas.is_none())
    {
        return None;
    }
    let cached = state.reset;
    let fresh = millis(&usage["quotas"][session]["resetAt"]);
    if fresh.is_some() { state.reset = fresh; }
    if usage["limitReached"] == true || quotas.into_iter().flatten().any(|(key, quota)| {
        (key == session || (codex && !key.to_ascii_lowercase().contains("session")))
            && exhausted(quota)
    }) { return Some(()); }
    let now = Utc::now().timestamp_millis();
    if codex && millis(&row["lastPingAt"]).is_some_and(|at| now - at < MIN_INTERVAL) {
        return Some(());
    }
    let schedule = &config["schedules"][id];
    let slot = schedule::due_slot(schedule, now).filter(|key| {
        row["lastPingedSlotKey"] != key.as_str() && state.delivered_slot.as_ref() != Some(key)
    });
    let mut target = fresh;
    if slot.is_none() {
        if config["connections"][id] != true { return Some(()); }
        let Some(at) = fresh else { return Some(()) };
        let last = millis(&row["lastPingedResetKey"]).or_else(|| millis(&row["lastPingedResetAt"])).map(minute);
        if codex {
            if cached.is_none_or(|old| at - old < DRIFT) { return Some(()); }
        } else if let Some(old) = cached.filter(|old| now >= *old - LEAD && Some(minute(*old)) != last
            && Some(minute(*old)) != state.delivered_reset) {
            target = Some(old);
        } else if now < at - LEAD { return Some(()); }
        if target.map(minute) == last || target.map(minute) == state.delivered_reset { return Some(()); }
    }
    if proxy(pool, &row).await? != route { return None; }
    if !current(pool, &row, name, config, selection).await? { return Some(()); }
    // Once delivery starts, drain it and its conditional write before stopping.
    if stop.is_cancelled() { return Some(()); }
    // Keep a missed deadline retryable until delivery completes.
    state.reset = target.or(cached);
    tokio::time::timeout(DELIVERY_TIMEOUT, deliver(&row, route.as_deref())).await.ok()??;
    state.reset = fresh.or(cached);
    // An accepted delivery must not repeat if the conditional DB write loses a race.
    if slot.is_some() { state.delivered_slot.clone_from(&slot); }
    if target.is_some() { state.delivered_reset = target.map(minute); }
    let mut patch = json!({"lastPingAt":iso(Utc::now())});
    if let Some(at) = target {
        patch["lastPingedResetAt"] = json!(stamp(at)?);
        patch["lastPingedResetKey"] = json!(stamp(minute(at))?);
    }
    if let Some(key) = slot { patch["lastPingedSlotKey"] = json!(key); }
    let saved = db::update_provider_connection_if_current(pool, id, &patch, Some(&row)).await.ok()??;
    state.version = version(&saved);
    state.failure = None;
    Some(())
}

async fn deliver(row: &Value, route: Option<&str>) -> Option<()> {
    let policy = NetworkPolicy { proxy: route, ..Default::default() };
    let mut credentials = json!({"accessToken":text(row,"accessToken").trim(),"connectionId":row["id"]});
    let codex = row["provider"] == "codex";
    let (model, mut body) = if codex {
        if let Some(workspace) = codex_workspace(&row["providerSpecificData"])? {
            credentials["providerSpecificData"] = json!({"workspaceId":workspace});
        }
        ("gpt-5.6-terra", json!({"stream":true,"store":false,"instructions":"Reply with OK.",
            "reasoning":{"effort":"none","summary":"auto"},
            "input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}]}))
    } else {
        ("claude-haiku-4-5-20251001", json!({"max_tokens":1,"messages":[{"role":"user","content":"hi"}]}))
    };
    body["model"] = json!(model);
    let mut response = if codex {
        executors::execute("codex", model, body, true, &credentials, &policy).await.ok()?
    } else {
        let url = super::Url::parse("https://api.anthropic.com/v1/messages?beta=true").ok()?;
        crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, &policy, true).await.ok()?
            .bearer_auth(text(&credentials, "accessToken"))
            .header("anthropic-version", "2023-06-01")
            .header("anthropic-beta", "claude-code-20250219,oauth-2025-04-20")
            .header("user-agent", "claude-cli/2.1.337 (external, sdk-cli)")
            .header("x-app", "cli")
            .json(&body).send().await.ok()?
    };
    if !response.status().is_success() { return None; }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - bytes.len() { return None; }
        bytes.extend_from_slice(&chunk);
    }
    if !codex {
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        return (value["type"] == "message" && value["error"].is_null()).then_some(());
    }
    let mut complete = false;
    for line in std::str::from_utf8(&bytes).ok()?.lines() {
        let Some(data) = line.strip_prefix("data:").map(str::trim) else { continue };
        if data == "[DONE]" { continue; }
        let event: Value = serde_json::from_str(data).ok()?;
        if !event["error"].is_null() || !event["response"]["error"].is_null() { return None; }
        match event["type"].as_str()? {
            "response.completed" => complete = event["response"]["status"] == "completed",
            "error" | "response.failed" | "response.incomplete" => return None,
            _ => {}
        }
    }
    complete.then_some(())
}
