use super::{Candidate, Routes, items};
use crate::open_sse::providers;
use crate::sse::{auth, systemone};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::time::Duration;
mod session;
pub(super) use session::{Binding, Session, session};

const MAX_STATE: usize = 2000;
const TIMEOUT: Duration = Duration::from_secs(8);
pub(super) const DEFAULT_ROUTER: &str = "oc/jev-1.13-free";
const DEFAULT_THRESHOLD: f64 = 0.8;

fn messages(body: &Value) -> &[Value] {
    body["messages"]
        .as_array()
        .map_or_else(|| items(&body["input"]), Vec::as_slice)
}
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn capped(s: &str) -> String {
    let mut left = MAX_STATE;
    trim(s)
        .chars()
        .take_while(|c| {
            if c.len_utf16() > left {
                return false;
            }
            left -= c.len_utf16();
            true
        })
        .collect()
}
fn text(msg: &Value) -> String {
    let content = msg
        .get("content")
        .filter(|v| !v.is_null())
        .unwrap_or(&msg["text"]);
    if let Some(s) = content.as_str() {
        return capped(s);
    }
    let parts = items(content)
        .iter()
        .filter_map(|p| match p {
            Value::String(s) => Some(s.as_str()),
            _ if p["type"] == "text" => p["text"].as_str(),
            _ => None,
        })
        .filter(|s| !s.is_empty());
    let mut joined = String::new();
    for part in parts {
        let part = if joined.is_empty() {
            part.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        } else {
            joined.push(' ');
            part
        };
        joined.extend(part.chars().take(MAX_STATE));
        if joined.len() >= MAX_STATE && joined.encode_utf16().count() >= MAX_STATE {
            break;
        }
    }
    capped(&joined)
}
pub(super) fn prompt(body: &Value) -> String {
    let turns = messages(body);
    for msg in turns.iter().rev() {
        if msg["role"] == "user"
            || msg["type"] == "message"
            || (msg["role"].as_str().unwrap_or_default().is_empty() && !msg["content"].is_null())
        {
            let state = text(msg);
            if !state.is_empty() {
                return state;
            }
        }
    }
    if let Some(last) = turns.last() {
        let c = last
            .get("content")
            .filter(|v| !v.is_null())
            .unwrap_or(&last["text"]);
        if c.as_str().is_some_and(|s| !s.is_empty())
            || items(c).iter().any(|p| {
                p.as_str()
                    .or_else(|| (p["type"] == "text").then(|| p["text"].as_str()).flatten())
                    .is_some_and(|s| !s.is_empty())
            })
        {
            return text(last);
        }
    }
    ["prompt", "input"]
        .into_iter()
        .filter_map(|k| body[k].as_str())
        .map(capped)
        .find(|s| !s.is_empty())
        .unwrap_or_default()
}

async fn decide<'a>(
    routes: &Routes<'a>,
    pool: &SqlitePool,
    seat: &super::Seat<'a>,
    models: &[Candidate<'a>],
) -> Option<Value> {
    let options = &routes.cfg["comboStrategies"][seat.name];
    let router = match &options["routerModel"] {
        Value::Null => "",
        v => v.as_str()?.trim(),
    };
    let router = if router.is_empty() {
        if !routes.has_non_plan_leaf(models, &seat.path) {
            return None;
        }
        DEFAULT_ROUTER
    } else {
        router
    };
    if routes.catalog.combos.contains_key(router)
        || routes
            .allow
            .is_some_and(|list| !matches!(routes.catalog.allowed(router, list), Ok(true)))
    {
        return None;
    }
    let (provider, model) = routes.catalog.resolve(router).ok()?;
    let provider = provider.as_str();
    let entry = providers::lookup(provider)?;
    if systemone::systemone_base(provider).is_empty() { return None; }
    let registry = entry.models.unwrap_or_default();
    let (base, _) = systemone::split_selector(&model);
    if registry.iter().find(|m| m.id == model || m.id == base)
        .is_some_and(|m| entry.systemone_fields(m.id))
    {
        return None;
    }
    let mut criteria = serde_json::Map::new();
    for (id, _, _) in models {
        if !id.trim().is_empty() {
            criteria.insert(id.trim().to_owned(), Value::Null);
        }
    }
    if criteria.is_empty() {
        return None;
    }
    let selector = systemone::resolve_selector(pool, provider, &model, registry).await;
    if selector.trim().is_empty() || systemone::split_selector(&selector).0 == "clairic" { return None; }
    let payload = json!({"model":selector,"state":routes.prompt,"questions":{"route":{"type":"choice","instructions":"Which of these configured models is the most appropriate for this request?","criteria":criteria}}});
    let mut account = if provider == "opencode" {
        systemone::public_account(pool, routes.cfg, &model)
            .await
            .ok()?
    } else {
        auth::select(
            pool,
            provider,
            &model,
            &std::collections::HashSet::new(),
            routes.cfg,
        )
        .await
        .ok()?
    };
    let mut policy = None;
    let mut reply = systemone::request_account(
        pool,
        routes.cfg,
        provider,
        &model,
        &mut account,
        &payload,
        &mut policy,
    )
    .await
    .ok()?;
    if account.id != "noauth" {
        crate::db::get_provider_connection_by_id(pool, &account.id)
            .await
            .ok()?
            .filter(|row| {
                row["provider"] == provider
                    && row["isActive"] == true
                    && auth::same_account(&account.data, row)
            })?;
    }
    let answer = reply.get_mut("answers")?.get_mut("route")?.take();
    Some(answer)
}

pub(super) async fn order<'a>(
    routes: &Routes<'a>,
    pool: &SqlitePool,
    seat: &super::Seat<'a>,
    models: &mut Vec<Candidate<'a>>,
) -> Option<Binding> {
    let name = seat.name;
    let cfg = &routes.cfg["comboStrategies"][name];
    let policy = cfg["smartPolicy"]
        .as_str()
        .unwrap_or("smart")
        .to_ascii_lowercase();
    let threshold = match policy.as_str() {
        "smart-switch-70" => 0.7,
        "smart-switch-90" => 0.9,
        p if p == "custom" || p == "smart" || p.starts_with("smart-switch") => {
            cfg["confidenceThreshold"]
                .as_f64()
                .filter(|n| n.is_finite() && *n > 0.)
                .unwrap_or(DEFAULT_THRESHOLD)
        }
        _ => DEFAULT_THRESHOLD,
    };
    let session = routes
        .session
        .filter(|_| policy != "per-turn" && cfg["sessionSticky"] != false);
    let mut sticky = session.and_then(|s| Binding::get(name, s, models));
    let answer = if models.len() > 1
        && !routes.prompt.is_empty()
        && !(sticky.is_some() && policy == "strict")
    {
        tokio::time::timeout(TIMEOUT, decide(routes, pool, seat, models))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    let accepted = answer.as_ref().and_then(|a| {
        let choice = a["choice"].as_str()?.trim();
        let confidence = a["confidence"].as_f64().filter(|n| n.is_finite());
        let switch = match &sticky {
            Some(b) => choice != b.model && confidence.is_some_and(|c| c >= threshold),
            None => confidence.is_none_or(|c| c >= threshold),
        };
        (switch && !choice.is_empty() && models.iter().any(|m| m.0 == choice))
            .then_some((choice, &a["probabilities"]))
    });
    if let Some((choice, probabilities)) = accepted {
        let score = |model: &str| {
            let p = &probabilities[model];
            p.as_f64()
                .or_else(|| p.as_str()?.trim().parse().ok())
                .filter(|n| n.is_finite())
                .unwrap_or(0.)
        };
        models.sort_by(|a, b| {
            score(b.0)
                .partial_cmp(&score(a.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        sticky = session.map(|s| Binding::set(name, s, choice));
    }
    if let Some(first) = accepted
        .map(|p| p.0)
        .or_else(|| sticky.as_ref().map(|b| b.model.as_str()))
        && let Some(index) = models.iter().position(|m| m.0 == first)
    {
        let chosen = models.remove(index);
        models.retain(|m| m.0 != first);
        models.insert(0, chosen);
    }
    sticky
}
