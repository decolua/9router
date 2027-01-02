use super::{RawQuery, Response, StatusCode, Value, bad, json, response, text};
use crate::open_sse::lib::{NetworkPolicy, client, public_proxy_host};
use crate::open_sse::providers::Provider;
use std::{sync::{Arc, LazyLock}, time::{Duration, Instant}};
use tokio::{sync::Mutex, time::timeout};

const TTL: Duration = Duration::from_secs(3600);
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MIN_CONTEXT: u64 = 200_000;
static KILO: Mutex<Option<(Instant, Vec<Value>)>> = Mutex::const_new(None);

async fn fetch(target: &'static str) -> Option<Value> {
    fetch_catalog(target, false).await
}

async fn fetch_catalog(target: &'static str, desktop: bool) -> Option<Value> {
    let deadline = if desktop { OPENCODE_TIMEOUT } else { FETCH_TIMEOUT };
    timeout(deadline, async {
        let url = url::Url::parse(target).ok()?;
        if !public_proxy_host(&url) {
            return None;
        }
        let http = client(&url, &NetworkPolicy::default(), false).await.ok()?;
        let mut request = http.get(url).header("Accept", "application/json");
        if desktop {
            request = request.header("x-opencode-client", "desktop");
        }
        read_catalog(request).await
    })
    .await
    .ok()
    .flatten()
}

async fn read_catalog(request: reqwest::RequestBuilder) -> Option<Value> {
    let mut res = request.send().await.ok()?;
    if !res.status().is_success() || res.content_length().is_some_and(|n| n > MAX_BYTES as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<Value>(&bytes).ok()
}

const COMPATIBLE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_MODELS: usize = 10_000;

fn available(account: &Value, now: i64) -> bool {
    account["isActive"] == true
        && text(&account["apiKey"]).is_some()
        && text(&account["providerSpecificData"]["baseUrl"]).is_some()
        && !matches!(text(&account["testStatus"]), Some("error" | "expired" | "failed" | "invalid"))
        && !account.as_object().into_iter().flatten().any(|(key, value)| {
            if value.is_null() || !(key == "rateLimitedUntil" || key.starts_with("modelLock_")) {
                return false;
            }
            value.as_i64().or_else(|| {
                chrono::DateTime::parse_from_rfc3339(text(value)?).ok().map(|t| t.timestamp_millis())
            }).is_none_or(|until| until > now)
        })
}

async fn compatible_ids(owner: &str, account: &Value) -> Option<Vec<String>> {
    let data = &account["providerSpecificData"];
    // Custom hosts require local DNS pinning; never bypass a configured proxy.
    if !matches!(data["connectionProxyEnabled"], Value::Null | Value::Bool(false))
        || !matches!(data["strictProxy"], Value::Null | Value::Bool(false))
        || !matches!(data["proxyPoolId"].as_str(), Some("" | "__none__")) && !data["proxyPoolId"].is_null()
        || !data["proxyPoolIds"].is_null() && !data["proxyPoolIds"].as_array().is_some_and(Vec::is_empty)
        || !data["vercelRelayUrl"].is_null() && data["vercelRelayUrl"] != ""
    {
        return None;
    }
    let root = text(&data["baseUrl"])?;
    if !root.starts_with("https://") || root.starts_with("https:///")
        || root.contains(['?', '#', '@', '\\'])
        || root.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let anthropic = owner.starts_with("anthropic-compatible-");
    let base = root.trim_end_matches('/');
    let base = if anthropic { base.strip_suffix("/messages").unwrap_or(base) } else { base };
    let url = url::Url::parse(&format!("{base}/models")).ok()?;
    if !public_proxy_host(&url) {
        return None;
    }
    let key = text(&account["apiKey"])?;
    let http = client(&url, &NetworkPolicy::default(), false).await.ok()?;
    let mut request = http.get(url).bearer_auth(key)
        .header("content-type", "application/json")
        .header(crate::ModelOps::INTERNAL_MODELS_FETCH, "1");
    if anthropic {
        request = request.header("x-api-key", key).header("anthropic-version", "2023-06-01");
    }
    let payload = read_catalog(request).await?;
    let rows = payload.as_array().or_else(|| {
        ["data", "models", "results"].into_iter().find_map(|field| payload[field].as_array())
    })?;
    if rows.len() > MAX_MODELS {
        return None;
    }
    Some(rows.iter().filter_map(|row| {
        ["id", "name", "model"].into_iter().find_map(|field| model_id(&row[field]))
            .filter(|id| !id.contains(key)).map(str::to_owned)
    }).collect())
}

impl crate::ModelOps {
    pub(crate) const INTERNAL_MODELS_FETCH: &'static str = "x-9r-internal-models-fetch";

    pub(crate) async fn compatible_model_ids(owner: &str, accounts: &[Value]) -> Vec<String> {
        if !super::compatible(owner) {
            return Vec::new();
        }
        let now = chrono::Utc::now().timestamp_millis();
        let selected = accounts.iter()
            .filter(|a| a["provider"] == owner && available(a, now))
            .min_by_key(|a| !matches!(text(&a["testStatus"]), Some("active" | "success")));
        let Some(account) = selected else { return Vec::new() };
        timeout(COMPATIBLE_TIMEOUT, compatible_ids(owner, account))
            .await.ok().flatten().unwrap_or_default()
    }
}

const OPENCODE_TIMEOUT: Duration = Duration::from_secs(4);
const OPENCODE_TTL: Duration = Duration::from_secs(5 * 60);
const OPENCODE_RETRY: Duration = Duration::from_secs(30);
static OPENCODE: Mutex<Option<(Instant, Arc<[Value]>)>> = Mutex::const_new(None);

fn opencode_free(id: &str) -> bool {
    (id.ends_with("-free") || id == "big-pickle") && id != "deepseek-v4-flash-free"
}

fn opencode_model(raw: &Value) -> Option<Value> {
    let source = match raw.get("id") {
        None | Some(Value::Null) => &raw["name"],
        Some(v) if v == "" => &raw["name"],
        Some(v) => v,
    };
    let id = model_id(source)?;
    if source.as_str()? != id || !opencode_free(id) {
        return None;
    }
    let mut model = json!({"id":id,"name":model_id(&raw["name"]).unwrap_or(id)});
    model["capabilities"] = crate::ModelOps::infer_capabilities("opencode", id);
    crate::ModelOps::opencode_limits(id, raw, &mut model["capabilities"]);
    for key in ["reasoning", "tools"] {
        let supported = match &raw["capabilities"][key]["supported"] {
            Value::Null => false,
            Value::Bool(flag) => *flag,
            Value::Number(n) => n.as_f64().is_some_and(|v| v != 0.0),
            Value::String(s) => !s.is_empty(),
            Value::Array(_) | Value::Object(_) => true,
        };
        if supported {
            model["capabilities"][key] = json!(true);
        }
    }
    Some(model)
}

impl crate::ModelOps {
    pub(crate) fn live_catalog_allowed(extensions: &axum::http::Extensions) -> bool {
        use clap::Parser;
        // The bound port alone cannot distinguish an ephemeral test listener.
        static PORT: LazyLock<Option<u16>> = LazyLock::new(|| {
            crate::cli::Cli::try_parse().ok().map(|args| args.port).filter(|port| *port != 0)
        });
        !cfg!(test)
            && !std::env::var("OFFLINE").is_ok_and(|s| matches!(s.as_str(), "1" | "true"))
            && extensions.get::<crate::api::BoundPort>().is_some_and(|port| {
                Some(port.0) == *PORT && super::super::provider_schedule_enabled(port.0)
            })
            && !std::env::var("MODEL_CATALOG_SYNC").is_ok_and(|v| v.eq_ignore_ascii_case("off"))
    }

    pub(crate) async fn opencode_models() -> Option<Arc<[Value]>> {
        let mut cache = OPENCODE.lock().await;
        if let Some((_, rows)) = cache.as_ref().filter(|(until, _)| Instant::now() < *until) {
            return Some(rows.clone());
        }
        let (url, "opencode-free") = Provider::models_fetcher("opencode")? else {
            return None;
        };
        let (ttl, rows) = match fetch_catalog(url, true).await {
            Some(payload) => {
                let rows = payload["models"].as_array().or_else(|| payload["data"].as_array());
                let models: Arc<[Value]> = rows.into_iter().flatten().filter_map(opencode_model).collect();
                (OPENCODE_TTL, models)
            }
            None => (OPENCODE_RETRY, cache.as_ref().map(|(_, rows)| rows.clone()).unwrap_or_default()),
        };
        *cache = Some((Instant::now() + ttl, rows.clone()));
        Some(rows)
    }
}

fn model_id(value: &Value) -> Option<&str> {
    text(value).filter(|id| !id.chars().any(char::is_control))
}
fn number(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| text(v)?.parse().ok())
}
fn zero(v: &Value) -> bool {
    v.as_f64().or_else(|| text(v)?.parse().ok()) == Some(0.0)
}

pub(super) async fn kilo() -> Response {
    let mut cache = KILO.lock().await;
    if let Some((_, models)) = cache.as_ref().filter(|(at, _)| at.elapsed() < TTL) {
        return response(StatusCode::OK, json!({"models":models,"cached":true}));
    }
    let payload = match Provider::models_fetcher("kilocode") {
        Some((url, _)) => fetch(url).await,
        None => None,
    };
    let Some(all) = payload.as_ref().and_then(|v| v["data"].as_array()) else {
        let error = "Failed to fetch Kilo models";
        return match cache.as_ref() {
            Some((_, models)) => response(
                StatusCode::OK,
                json!({"models":models,"cached":true,"warning":error}),
            ),
            None => response(StatusCode::BAD_GATEWAY, json!({"models":[],"error":error})),
        };
    };
    let models: Vec<_> = all.iter().filter(|m| m["isFree"] == true).filter_map(|m| {
        let id = model_id(&m["id"])?;
        let mut item = json!({"id":id,"isFree":true,"context_length":number(&m["context_length"]).unwrap_or_default()});
        if let Some(name) = m["name"].as_str() {
            item["name"] = json!(name);
        }
        let levels = crate::ModelOps::dynamic_thinking_levels("kilocode", id);
        if !levels.is_empty() {
            item["thinking_levels"] = json!(levels);
        }
        Some(item)
    }).collect();
    let res = response(StatusCode::OK, json!({"models":models,"cached":false}));
    *cache = Some((Instant::now(), models));
    res
}

#[derive(Clone, Copy)]
enum Filter {
    Router,
    Code,
    Go,
    MiniMax,
    Airforce,
    Nous,
}

fn item(kind: Filter, m: &Value) -> Option<Value> {
    let id = model_id(&m["id"])?;
    let name = m["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(id);
    let mut out = json!({"id":id,"name":name});
    let price = &m["pricing"];
    let ctx = &m["context_length"];
    match kind {
        Filter::Code | Filter::Go => {
            if matches!(kind, Filter::Code)
                && !opencode_free(id)
            {
                return None;
            }
            out["name"] = json!(id);
        }
        Filter::Router => {
            if price["prompt"] != "0" || price["completion"] != "0" || number(ctx)? < MIN_CONTEXT {
                return None;
            }
            out["contextLength"] = ctx.clone();
            if !m["name"].is_string() {
                out.as_object_mut()?.remove("name");
            }
        }
        Filter::Airforce => {
            if !(m["tier"] == "free" || id.ends_with(":free"))
                || m["supports_chat"] != true
                || !matches!(m["media_type"].as_str(), None | Some("" | "chat" | "text"))
            {
                return None;
            }
            if ctx.is_number() || ctx.is_string() {
                out["contextLength"] = ctx.clone();
            }
        }
        Filter::Nous => {
            let top = &m["top_provider"];
            let context = number(if ctx.is_null() {
                &top["context_length"]
            } else {
                ctx
            })?;
            if context < MIN_CONTEXT
                || !zero(&price["prompt"])
                || !zero(&price["completion"])
                || m["architecture"]["output_modalities"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty() && !a.iter().any(|s| s == "text"))
            {
                return None;
            }
            out["contextLength"] = json!(context);
            if let Some(n) = number(&top["max_completion_tokens"]).filter(|n| *n > 0) {
                out["maxOutputTokens"] = json!(n);
            }
            if let Some(desc) = text(&m["description"]) {
                out["description"] = json!(desc);
            }
        }
        Filter::MiniMax => return None,
    }
    Some(out)
}

fn minimax(env: &Value) -> Vec<Value> {
    let Some(models) = env["providers"]
        .as_array()
        .and_then(|ps| ps.iter().find(|p| p["providerId"] == "minimax"))
        .and_then(|p| p["config"]["models"].as_object())
    else {
        return vec![];
    };
    models
        .iter()
        .filter_map(|(key, m)| {
            let id = key.trim();
            if id.is_empty() || id.chars().any(char::is_control) || !m.is_object() {
                return None;
            }
            let mut out = json!({"id":id,"name":text(&m["name"]).unwrap_or(id)});
            if let Some(n) = number(&m["limit"]["context"]).filter(|n| *n > 0) {
                out["contextLength"] = json!(n);
            }
            Some(out)
        })
        .collect()
}

fn filter(kind: Filter, payload: &Value) -> Vec<Value> {
    let raw = ["data", "models"]
        .into_iter()
        .find_map(|k| payload.get(k).filter(|v| !v.is_null()))
        .unwrap_or(payload);
    let rows = raw
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(raw));
    let mut data = if matches!(kind, Filter::MiniMax) {
        rows.first().map(minimax).unwrap_or_default()
    } else {
        rows.iter().filter_map(|m| item(kind, m)).collect()
    };
    match kind {
        Filter::Router | Filter::MiniMax | Filter::Nous => data.sort_by_key(|m| {
            (
                std::cmp::Reverse(number(&m["contextLength"]).unwrap_or_default()),
                matches!(kind, Filter::Nous)
                    && !m["id"]
                        .as_str()
                        .unwrap_or_default()
                        .starts_with("nousresearch/"),
            )
        }),
        Filter::Airforce => data.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str())),
        _ => {}
    }
    data
}

pub(super) async fn suggested(RawQuery(query): RawQuery) -> Response {
    let query = query.unwrap_or_default();
    let mut params = url::form_urlencoded::parse(query.as_bytes());
    let Some((key, id)) = params.next() else {
        return bad("Missing providerId");
    };
    if key != "providerId" || id.is_empty() || params.next().is_some() {
        return bad("Expected only providerId");
    }
    let Some((url, kind)) = Provider::models_fetcher(&id) else {
        return bad("Unknown provider");
    };
    let kind = match kind {
        "openrouter-free" => Filter::Router,
        "opencode-free" => Filter::Code,
        "opencode-go" => Filter::Go,
        "minimax-code" => Filter::MiniMax,
        "airforce-free" => Filter::Airforce,
        "nous-free" => Filter::Nous,
        _ => return bad("Unknown filter type"),
    };
    let data = fetch(url)
        .await
        .map(|payload| filter(kind, &payload))
        .unwrap_or_default();
    response(StatusCode::OK, json!({"data":data}))
}
