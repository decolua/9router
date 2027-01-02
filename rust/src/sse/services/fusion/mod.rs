mod prompt;

use super::{Chat, Failure, Response, Result, combo};
use axum::body::to_bytes;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::Value;
use std::{collections::BTreeSet, sync::atomic::Ordering};
use tokio::{
    sync::Semaphore,
    time::{Duration, Instant, timeout_at},
};

const DEFAULT_PARALLEL: usize = 16;
const MAX_PARALLEL: usize = 64;
static PARALLEL: std::sync::LazyLock<Option<usize>> = std::sync::LazyLock::new(|| {
    std::env::var_os("ROUTER9_FUSION_PARALLEL").map(|v| {
        v.to_str().and_then(|v| v.trim().parse().ok())
            .filter(|n| (1..=MAX_PARALLEL).contains(n)).unwrap_or(DEFAULT_PARALLEL)
    })
});
const MAX_BYTES: usize = 32 * 1024 * 1024;
const HARD_MS: u64 = 90_000;
const GRACE_MS: u64 = 8_000;
const MIN_PANEL: usize = 2;
const MAX_DEPTH: usize = 8;
const GATEWAY_TIMEOUT: &str = "Gateway timeout";
pub(super) static SLOTS: std::sync::LazyLock<Option<Semaphore>> =
    std::sync::LazyLock::new(|| (*PARALLEL).map(Semaphore::new));

fn number(value: &Value, default: u64) -> u64 {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .unwrap_or(default)
}

struct Answer {
    text: String,
    response: Option<Response>,
}

enum PanelResult {
    Answer(Option<Answer>),
    Failed(Failure, Option<axum::http::HeaderValue>),
}

async fn member(
    chat: &Chat<'_>,
    seat: &combo::Seat<'_>,
    name: &str,
    body: &Value,
    index: usize,
    reusable: bool,
) -> (usize, Result<PanelResult>) {
    if let Err(error) = chat.check_replay() {
        return (index, Err(error));
    }
    let (response, continued) = match chat.child(seat, name, body, true).await {
        Ok(pair) if pair.0.status().is_success() => pair,
        Ok((mut response, _)) => {
            // Only trust the local failure metadata, never copy provider bodies.
            let status = response.status();
            let failure = if let Some(super::RequestFailure(code, message, delay)) =
                response.extensions_mut().remove()
            {
                PanelResult::Failed(Failure(code, message), Some(delay))
            } else {
                let exhausted = response.extensions_mut().remove::<super::Exhausted>();
                let delay = exhausted.as_ref().and_then(|e| e.1)
                    .map(|until| until - chrono::Utc::now()).filter(|d| *d > chrono::Duration::zero())
                    .map(|d| axum::http::HeaderValue::from(super::retry_seconds(d)))
                    .or_else(|| response.headers().get(axum::http::header::RETRY_AFTER).cloned());
                let error = exhausted.map(|e| e.0).unwrap_or_else(|| Failure(status.as_u16(), status.to_string()));
                PanelResult::Failed(error, delay)
            };
            return (index, Ok(failure));
        }
        // A failed token refresh did not dispatch the panel request.
        Err(error @ Failure(502, _)) if error.1 == super::OAUTH_REFRESH_UNAVAILABLE => {
            return (index, Ok(PanelResult::Failed(error, None)));
        }
        Err(error @ Failure(403 | 500 | 502 | 504, _)) => return (index, Err(error)),
        Err(error) => return (index, Ok(PanelResult::Failed(error, None))),
    };
    // Usage belongs to the individual upstream call, even when its prose is unusable.
    let (parts, body) = response.into_parts();
    let Ok(bytes) = to_bytes(body, MAX_BYTES).await else {
        return (index, Err(Failure(502, "Upstream delivery unknown".into())));
    };
    let answer = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|json| prompt::answer(&json))
        .map(|text| Answer {
            text,
            response: (continued && reusable).then(|| Response::from_parts(parts, bytes.into())),
        });
    (index, Ok(PanelResult::Answer(answer)))
}

#[derive(Default)]
struct PanelFailures {
    retry: combo::RetryAfter,
}

// A settled member stays usable when the panel deadline elapsed just as it resolved.
fn check_member_replay(chat: &Chat<'_>) -> Result<()> {
    match chat.check_replay() {
        Err(Failure(504, message)) if message == GATEWAY_TIMEOUT => Ok(()),
        outcome => outcome,
    }
}

impl PanelFailures {
    fn response(self, depth: usize) -> Result<Response> {
        let failure = Failure(503, "All fusion panel models failed".into());
        match self.retry.header() {
            Some(delay) => Ok(super::request_failure(failure, delay, depth + 1)),
            None => Err(failure),
        }
    }
}

async fn collect(
    chat: &Chat<'_>,
    seat: &combo::Seat<'_>,
    members: &[&str],
    body: &Value,
    tuning: &Value,
    failures: &mut PanelFailures,
) -> Result<(Vec<(usize, String)>, Option<Response>)> {
    let quorum =
        (number(&tuning["minPanel"], MIN_PANEL as u64) as usize).clamp(MIN_PANEL, members.len());
    let hard = number(&tuning["panelHardTimeoutMs"], HARD_MS).min(u32::MAX as u64);
    let grace = number(&tuning["stragglerGraceMs"], GRACE_MS).min(hard);
    let mut deadline = Instant::now() + Duration::from_millis(hard);
    if let Some(parent) = chat.panel_deadline {
        deadline = deadline.min(parent);
    }
    let branch = Chat { panel_deadline: Some(deadline), ..*chat };
    let mut panel = prompt::panel(body);
    // The panel strips tools and rewrites history; only the stream flag may differ.
    let reusable = if let Some(fields) = panel.as_object_mut() {
        if let Some(stream) = body.get("stream") {
            fields.insert("stream".into(), stream.clone());
        } else {
            fields.remove("stream");
        }
        let same = &panel == body;
        panel["stream"] = false.into();
        same && accepts_panel_json(chat, body)
    } else {
        false
    };
    let mut pending = FuturesUnordered::new();
    let mut started = 0;
    let mut settled = 0;
    let mut timed_out = false;
    let mut successful = 0;
    let mut answers: Vec<(usize, String)> = Vec::new();
    let mut sole = None;
    let mut used = 0;
    let mut cutoff = members.len();
    loop {
        if Instant::now() < deadline {
            while started < members.len()
                && PARALLEL.is_none_or(|limit| pending.len() < limit)
                && !chat.gemini_continued.load(Ordering::Relaxed)
            {
                pending.push(member(&branch, seat, members[started], &panel, started, reusable));
                started += 1;
            }
        }
        // timeout_at polls the ready member first, so results settled at the deadline still count.
        let Ok(Some((index, result))) = timeout_at(deadline, pending.next()).await else {
            break;
        };
        chat.check_partial_limit()?;
        settled += 1;
        let result = match result {
            Err(Failure(504, _)) => {
                check_member_replay(chat)?;
                timed_out = true;
                tracing::warn!(index, "Fusion panel call timed out");
                continue;
            }
            other => other?,
        };
        let answer = match result {
            PanelResult::Answer(answer) => answer,
            PanelResult::Failed(error, delay) => {
                check_member_replay(chat)?;
                tracing::warn!(index, status = error.0, "Fusion panel call failed");
                if let Some(delay) = delay {
                    failures.retry.record(&delay);
                }
                continue;
            }
        };
        // HTTP success starts the grace window; only usable prose reaches the judge.
        successful += 1;
        if successful == quorum {
            deadline = deadline.min(Instant::now() + Duration::from_millis(grace));
        }
        let Some(Answer { text, response }) = answer else {
            tracing::warn!(index, "Fusion panel answer empty or invalid");
            continue;
        };
        if index >= cutoff || text.len() > MAX_BYTES {
            tracing::warn!(index, "Fusion panel answer exceeds budget");
            continue;
        }
        // Keep a bounded prefix in panel order, independent of completion order.
        let pos = answers.partition_point(|(i, _)| *i < index);
        if pos == 0 {
            sole = response;
        }
        used += text.len();
        answers.insert(pos, (index, text));
        while used > MAX_BYTES {
            let Some((i, removed)) = answers.pop() else { break };
            cutoff = i;
            used -= removed.len();
            tracing::warn!(index = i, "Fusion panel answer exceeds budget");
        }
    }
    // No detached tasks: dropping the queue releases pending requests and permits.
    drop(pending);
    chat.check_partial_limit()?;
    if settled < members.len() {
        tracing::warn!(dropped = members.len() - settled, "Fusion panel deadline");
        timed_out |= settled < started;
    }
    // An aggregate 503 must not let an enclosing route replay an unresolved call.
    if timed_out && answers.is_empty() && (chat.outer_fallback || chat.depth > 0) {
        return Err(Failure(504, GATEWAY_TIMEOUT.into()));
    }
    Ok((answers, sole))
}

fn accepts_panel_json(chat: &Chat<'_>, body: &Value) -> bool {
    if let Some(stream) = body["stream"].as_bool() {
        return !stream;
    }
    let accepts = |mime: &str| {
        chat.headers.get_all("accept").iter()
            .filter_map(|v| v.to_str().ok())
            .any(|v| v.contains(mime))
    };
    (accepts("application/json") && !accepts("text/event-stream"))
        || chat.headers.get("user-agent").and_then(|v| v.to_str().ok())
            .is_some_and(|ua| ua.to_ascii_lowercase().contains("deepseek-tui"))
}

fn plan_models(
    chat: &Chat<'_>,
    seat: &combo::Seat<'_>,
    members: &[&str],
    judge: Option<&str>,
) -> BTreeSet<String> {
    let mut models = BTreeSet::new();
    let mut pending: Vec<&str> = members.to_vec();
    pending.extend(judge);
    let mut seen = std::collections::HashSet::new();
    while let Some(name) = pending.pop() {
        if name.is_empty() || seat.contains(name) || !seen.insert(name) {
            continue;
        }
        if !name.contains('/') && let Some(group) = chat.catalog.combos.get(name) {
            let Some(children) = group.as_array() else { continue };
            let options = &chat.cfg["comboStrategies"][name];
            let fusion = options["fallbackStrategy"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or(chat.cfg["comboStrategy"].as_str()) == Some("fusion");
            let start = pending.len();
            pending.extend(children.iter().filter_map(Value::as_str).filter(|id| {
                *id != name && !seat.contains(id) && (!fusion || !id.trim().is_empty())
            }));
            if fusion && pending.len() - start > 1
                && let Some(id) = options["judgeModel"].as_str()
            {
                pending.push(id.trim());
            }
        } else if let Ok((provider, model)) = chat.catalog.resolve(name)
            && provider == super::GOOGLE_AI_PLAN
        {
            models.insert(model);
        }
    }
    models
}

#[derive(Default)]
struct PlanGate {
    locked: BTreeSet<String>,
    block: Option<Response>,
}

// A direct panel leaf that resolves to a plan model every verified account is locked out of.
fn plan_locked(chat: &Chat<'_>, name: &str, locked: &BTreeSet<String>) -> bool {
    matches!(chat.catalog.resolve(name), Ok((provider, model))
        if provider == super::GOOGLE_AI_PLAN && locked.contains(&model))
}

// Nothing valid is left to answer: surface the recorded aggregate 503 when present.
fn blocked_response(block: Option<Response>) -> Result<Response> {
    block.map_or_else(
        || Err(Failure(503, "All accounts unavailable".into())),
        Ok,
    )
}

async fn preflight(
    chat: &Chat<'_>,
    seat: &combo::Seat<'_>,
    members: &[&str],
    judge: Option<&str>,
) -> Result<PlanGate> {
    let models = plan_models(chat, seat, members, judge);
    if models.is_empty() {
        return Ok(PlanGate::default());
    }
    // Selection would record rotation and may probe upstream before the panel is authorized.
    let provider = super::GOOGLE_AI_PLAN;
    let mut rows = crate::db::get_provider_connections(chat.pool, Some(provider), Some(true))
        .await?;
    if rows.is_empty() {
        return Err(Failure(404, format!("No active credentials for provider: {provider}")));
    }
    rows.retain(super::auth::verified_plan_account);
    if rows.is_empty() {
        return Err(chat.block_unverified_plan());
    }
    let now = chrono::Utc::now();
    let mut gate = PlanGate::default();
    let mut blocked_until = None;
    let mut blocked_status = None;
    for model in models {
        let key = format!("modelLock_{model}");
        // Both locks must expire for an account; any verified account can serve a model.
        let available_at = rows.iter().map(|row| {
            [&row[&key], &row["modelLock___all"]]
                .into_iter()
                .filter_map(Value::as_str)
                .filter_map(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
                .map(|stamp| stamp.to_utc())
                .max().unwrap_or(now)
        }).min();
        if let Some(until) = available_at.filter(|t| *t > now) {
            // Only a model no verified account can serve is skipped from the panel.
            gate.locked.insert(model.clone());
            if blocked_until.is_none_or(|previous| until > previous) {
                blocked_until = Some(until);
                blocked_status = rows.iter().find_map(|row| {
                    if !super::model_locked(row, &model) {
                        return None;
                    }
                    let code = &row["errorCode"];
                    code.as_u64().and_then(|n| u16::try_from(n).ok())
                        .or_else(|| code.as_str()?.trim().parse::<u16>().ok())
                        .filter(|n| (400..=599).contains(n))
                });
            }
        }
    }
    if let Some(until) = blocked_until {
        let (message, seconds) = super::unavailable_message(
            blocked_status.map(|code| super::auth::account_failure_message(provider, code))
                .unwrap_or_else(|| "All accounts unavailable".into()),
            until - now,
        );
        gate.block = Some(super::request_failure(Failure(503, message), seconds.into(), chat.depth + 1));
    }
    Ok(gate)
}

pub(super) async fn run(
    chat: &Chat<'_>,
    seat: &combo::Seat<'_>,
    body: &Value,
) -> Result<Response> {
    if chat.depth >= MAX_DEPTH {
        return Err(Failure(400, "Fusion nesting limit exceeded".into()));
    }
    let panel = &seat.panel;
    if panel.is_empty() {
        return Err(Failure(400, "Fusion combo has no models".into()));
    }
    // Every requested model stays authorized, including one later skipped as locked.
    for name in panel {
        if !chat.panel_grant(seat, name)? { chat.check(name)?; }
    }
    let request = seat.request(body);
    let body = request.as_ref();
    let options = &chat.cfg["comboStrategies"][seat.name];
    let configured_judge = options["judgeModel"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    // A one-model panel never judges; only a real panel authorizes its judge up front.
    let judge_scope = (panel.len() > 1).then_some(configured_judge).flatten();
    if let Some(judge) = judge_scope {
        if !chat.panel_grant(seat, judge)? { chat.check(judge)?; }
        if seat.contains(judge) {
            return Err(Failure(400, "Circular fusion judge".into()));
        }
    }
    let gate = preflight(chat, seat, panel, judge_scope).await?;
    let PlanGate { locked, block } = gate;
    // Drop a locked plan member only while a valid member survives to answer.
    let members: Vec<&str> = panel
        .iter()
        .copied()
        .filter(|name| !plan_locked(chat, name, &locked))
        .collect();
    let Some(&first) = members.first() else {
        return blocked_response(block);
    };
    // A single surviving member answers directly, exactly like a one-model panel.
    if members.len() == 1 {
        chat.check_replay()?;
        return chat.child(seat, first, body, false).await.map(|pair| pair.0);
    }
    // The default judge is the first surviving member; a configured one cannot be swapped.
    let judge = judge_scope.unwrap_or(first);
    if seat.contains(judge) {
        return Err(Failure(400, "Circular fusion judge".into()));
    }
    if plan_locked(chat, judge, &locked) {
        return blocked_response(block);
    }
    chat.check_replay()?;
    let mut failures = PanelFailures::default();
    let (answers, sole) =
        collect(chat, seat, &members, body, &options["fusionTuning"], &mut failures).await?;
    match answers.as_slice() {
        [] => failures.response(chat.depth),
        [(i, _)] => {
            if let Some(response) = sole {
                return Ok(response);
            }
            chat.check_replay()?;
            chat.child(seat, members[*i], body, false).await.map(|pair| pair.0)
        }
        _ => {
            let request = prompt::judge(body, &answers);
            chat.check_replay()?;
            chat.child(seat, judge, &request, false).await.map(|pair| pair.0)
        }
    }
}
