use super::{Failure, Result, auth, chat, chat_core::Cooldown, key_limit_response, model};
use crate::open_sse::{
    lib::{NetworkPolicy, provider_request, provider_route},
    providers,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{collections::HashSet, time::Duration};

const MAX_RESPONSE: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);

pub(super) fn router() -> Router<SqlitePool> {
    let route = axum::routing::post(post).options(options);
    Router::new()
        .route("/v1/systemone", route.clone())
        .route("/api/v1/systemone", route.clone())
        .route("/systemone", route)
}

async fn options() -> impl IntoResponse {
    [
        ("access-control-allow-origin", "*"),
        ("access-control-allow-methods", "POST, OPTIONS"),
        ("access-control-allow-headers", "*"),
    ]
}

async fn custom_selector(pool: &SqlitePool, provider: &str, model: &str) -> Result<Option<String>> {
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT value FROM kv WHERE scope='customModels' ORDER BY key",
    )
    .fetch_all(pool)
    .await?;
    let entry = providers::lookup(provider);
    for row in rows {
        let Ok(item) = serde_json::from_str::<Value>(&row) else {
            continue;
        };
        if item["type"] != "systemone" || item["id"] != model {
            continue;
        }
        let Some(alias) = item["providerAlias"].as_str().filter(|v| !v.is_empty()) else {
            continue;
        };
        if alias != provider
            && !entry.is_some_and(|p| {
                alias == p.id
                    || alias == p.alias
                    || alias == p.ui_alias
                    || providers::model_provider_id(alias) == Some(p.id)
            })
        {
            continue;
        }
        if let Some(value) = item["upstreamModelId"]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Ok(Some(value.to_owned()));
        }
    }
    Ok(None)
}

pub(super) async fn resolve_selector(
    pool: &SqlitePool,
    provider: &str,
    model: &str,
    models: &[providers::Model],
) -> String {
    match custom_selector(pool, provider, model).await {
        Ok(Some(selector)) => return selector,
        Ok(None) => (),
        Err(_) => tracing::warn!("System One custom selector unavailable"),
    }
    registry_selector(models, model)
}

pub(super) fn split_selector(id: &str) -> (&str, &str) {
    if let Some((base, tag)) = id
        .trim_end()
        .strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
    {
        if !tag.is_empty() && !tag.contains(')') {
            return (base.trim(), &id[base.len()..]);
        }
    }
    (id, "")
}

fn registry_selector(models: &[providers::Model], id: &str) -> String {
    let (base, suffix) = split_selector(id);
    let level = suffix
        .trim_end()
        .trim_start_matches('(')
        .trim_end_matches(')')
        .trim()
        .to_ascii_lowercase();
    let single = [level.as_str()];
    let tiers: &[&str] = match level.as_str() {
        "xhigh" => &["xhigh", "high"],
        "max" => &["max", "xhigh", "high"],
        "minimal" => &["low"],
        "" => &[],
        _ => &single,
    };
    let tier = tiers.iter().enumerate().find_map(|(i, tier)| {
        let candidate = format!("{base}-{tier}");
        models.iter().find(|m| {
            m.id == candidate
                && (i + 1 == tiers.len() || m.upstream.ends_with(&format!("({tier})")))
        })
    });
    let resolved = tier
        .or_else(|| models.iter().find(|m| m.id == base))
        .map_or(base, |m| {
            if m.upstream.is_empty() {
                m.id
            } else {
                m.upstream
            }
        });
    if suffix.is_empty() {
        return resolved.to_owned();
    }
    format!("{}{suffix}", split_selector(resolved).0)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

async fn locked_failure(pool: &SqlitePool, provider: &str, model: &str) -> Result<Failure> {
    let code = sqlx::query_scalar::<_, Option<String>>(
        "SELECT CAST(json_extract(data, '$.errorCode') AS TEXT) FROM providerConnections
         WHERE provider=? AND isActive=1 AND EXISTS (
             SELECT 1 FROM json_each(data) WHERE key IN (?, 'modelLock___all')
             AND julianday(value) > julianday('now')
         ) ORDER BY COALESCE(priority,999),rowid LIMIT 1",
    )
    .bind(provider)
    .bind(format!("modelLock_{model}"))
    .fetch_optional(pool)
    .await?
    .flatten()
    .and_then(|s| s.trim().parse::<u16>().ok())
    .filter(|s| (400..=599).contains(s));
    // Never echo arbitrary persisted upstream messages to another caller.
    Ok(match code {
        Some(status) => Failure(status, format!("[{status}]: Upstream request failed")),
        None => Failure(503, "Unavailable".into()),
    })
}

fn unavailable(error: Failure, until: chrono::DateTime<chrono::Utc>) -> Response {
    let ms = (until - chrono::Utc::now()).num_milliseconds();
    let seconds = ((ms + 999) / 1000).max(1);
    let parts = [
        (seconds / 3600, "h"),
        (seconds / 60 % 60, "m"),
        (seconds % 60, "s"),
    ]
    .into_iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, unit)| format!("{n}{unit}"))
    .collect::<Vec<_>>();
    let message = format!("{} (reset after {})", error.1, parts.join(" "));
    let mut response = (
        StatusCode::from_u16(error.0).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
        Json(json!({"error":{"message":message}})),
    )
        .into_response();
    response
        .headers_mut()
        .insert(axum::http::header::RETRY_AFTER, seconds.into());
    response
}

async fn post(
    State(pool): State<SqlitePool>,
    uri: Uri,
    headers: HeaderMap,
    raw: std::result::Result<Bytes, BytesRejection>,
) -> Result<Response> {
    let bytes = match raw {
        Ok(v) => v,
        Err(e) => return Ok(e.into_response()),
    };
    let mut body: Value =
        serde_json::from_slice(&bytes).map_err(|_| Failure(400, "Invalid JSON body".into()))?;
    let settings = auth::settings(&pool).await?;
    let key = auth::authenticate(&pool, &headers, &uri, &settings).await?;
    if !truthy(&body["model"]) {
        return Err(Failure(400, "Missing model".into()));
    }
    if body["state"].is_null() {
        return Err(Failure(400, "Missing required field: state".into()));
    }
    let requested = body["model"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Failure(400, "Invalid model format".into()))?;
    let name = requested.trim();
    let catalog = model::Catalog::load(&pool).await?;
    if catalog.combos.contains_key(name) {
        return Err(Failure(400, "Invalid model format".into()));
    }
    let (provider, model) = catalog.resolve(name)?;
    let (base, _) = split_selector(&model);
    let entry = providers::lookup(&provider);
    let models = entry.and_then(|p| p.models).unwrap_or_default();
    let meta = models.iter().find(|m| m.id == model || m.id == base);
    if entry
        .zip(meta)
        .is_some_and(|(p, m)| p.systemone_fields(m.id))
    {
        if !body["fields"].is_object() {
            return Err(Failure(400, "Missing required field: fields".into()));
        }
    } else if !body["questions"].is_object() && (meta.is_some() || !body["fields"].is_object()) {
        return Err(Failure(400, "Missing required field: questions".into()));
    }
    match auth::key_access(&pool, key.as_deref()).await? {
        auth::KeyAccess::Allowed(Some(list))
            if provider.is_empty() || model.is_empty() || !catalog.allowed(name, &list)? =>
        {
            return Err(Failure(
                403,
                format!(r#"This API key is not allowed to use model "{requested}""#),
            ));
        }
        auth::KeyAccess::Allowed(_) => (),
        auth::KeyAccess::Expired(message) => {
            return Ok(key_limit_response(
                StatusCode::UNAUTHORIZED,
                "authentication_error",
                "key_expired",
                message,
                None,
            ));
        }
        auth::KeyAccess::Quota {
            message,
            retry_after,
        } => {
            return Ok(key_limit_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "quota_exceeded",
                message,
                retry_after,
            ));
        }
    }
    body["model"] = Value::String(resolve_selector(&pool, &provider, &model, models).await);
    let mut skip = HashSet::new();
    let mut last = None;
    let mut require_proxy = false;
    loop {
        let account = if provider == "opencode" {
            public_account(&pool, &settings, &model).await?
        } else {
            let mut retry = None;
            match auth::select_chat(&pool, &provider, &model, &skip, &settings, &mut retry).await {
                Ok(a) => a,
                Err(Failure(404 | 503, _)) => {
                    let Some(until) = retry else {
                        return Err(last.unwrap_or_else(|| {
                            if skip.is_empty() {
                                Failure(400, format!("No credentials for provider: {provider}"))
                            } else {
                                Failure(503, "All accounts unavailable".into())
                            }
                        }));
                    };
                    let mut error = match last {
                        Some(error) => error,
                        None => locked_failure(&pool, &provider, &model).await?,
                    };
                    error.1 = format!("[{provider}/{model}] {}", error.1);
                    return Ok(unavailable(error, until));
                }
                Err(e) => return Err(e),
            }
        };
        let mut account = account;
        let mut policy = None;
        let result = routed_account(
            &pool,
            &settings,
            &provider,
            &model,
            &mut account,
            &body,
            &mut policy,
            &mut require_proxy,
        )
        .await;
        let reply = match result {
            Ok(reply) => reply,
            Err(e) => {
                if policy.is_none() && e.0 == 503 && account.id != "noauth" {
                    if e.1 == "Proxy unavailable" { return Err(e); }
                    skip.insert(account.id);
                    last = Some(e);
                    continue;
                }
                let Some(policy) = policy else {
                    return Err(e);
                };
                if account.id == "noauth" {
                    return Err(e);
                }
                auth::update_state(&pool, &account, &model, Some((policy, Some(e.0)))).await?;
                skip.insert(account.id);
                last = Some(e);
                continue;
            }
        };
        if auth::update_state(&pool, &account, &model, None)
            .await
            .is_err()
        {
            tracing::warn!("System One account state update failed");
        }
        let usage = &reply["usage"];
        if truthy(usage) {
            let input = usage
                .get("input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let output = usage
                .get("output_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let entry = json!({
                "provider":provider,"model":model,"connectionId":account.id,
                "apiKey":key,"endpoint":uri.path(),"status":"success",
                "tokens":{"prompt_tokens":input,"completion_tokens":output,
                    "total_tokens":input.saturating_add(output)}
            });
            if crate::db::save_request_usage(&pool, &entry).await.is_err() {
                tracing::error!("System One usage write failed");
            }
        }
        return Ok(([("access-control-allow-origin", "*")], Json(reply)).into_response());
    }
}

pub(super) async fn public_account(
    pool: &SqlitePool,
    settings: &Value,
    model: &str,
) -> Result<auth::Account> {
    let mut account = auth::select_account(
        pool,
        "opencode",
        model,
        &HashSet::new(),
        settings,
        &mut None,
        auth::Selection::Chat {
            requested_model: model,
            not_found_if_filtered: false,
        },
    )
    .await?;
    if account.id != "noauth" {
        return Err(Failure(503, "Public provider unavailable".into()));
    }
    account.data["accessToken"] = json!("public");
    Ok(account)
}

async fn proxy_for(
    pool: &SqlitePool,
    settings: &Value,
    provider: &str,
    row: &Value,
) -> Result<Option<String>> {
    let blocked = || Failure(503, "Proxy unavailable".into());
    let extra = &row["providerSpecificData"];
    let outbound = &settings["outboundProxyEnabled"];
    if !outbound.is_null() && !outbound.is_boolean() {
        return Err(blocked());
    }
    if provider == "opencode" {
        if !extra.is_null() {
            if outbound == true || extra["connectionProxyEnabled"] != true {
                return Err(blocked());
            }
            let url = extra["connectionProxyUrl"].as_str().ok_or_else(blocked)?;
            if let Some(kind) = extra["relayPoolType"].as_str() {
                return crate::open_sse::lib::relay_route(kind, url).map(Some).map_err(|_| blocked());
            }
            return Ok(Some(url.to_owned()));
        }
        return if outbound == true {
            settings["outboundProxyUrl"]
                .as_str()
                .map(|s| Some(s.to_owned()))
                .ok_or_else(blocked)
        } else {
            Ok(None)
        };
    }
    let strategy = &settings["providerStrategies"][provider]["rotateStrategy"];
    if !strategy.is_null() && !matches!(strategy.as_str(), Some("" | "none")) {
        return Err(blocked());
    }
    let mut snapshot = row.clone();
    if extra.is_null() {
        snapshot["providerSpecificData"] = json!({});
    }
    let proxy = crate::lib::oauth::RefreshError::saved_proxy(pool, &snapshot, provider)
        .await
        .map_err(|_| blocked())?;
    if outbound == true && proxy.is_none() {
        return Err(blocked());
    }
    Ok(proxy)
}

pub(super) async fn request_account(
    pool: &SqlitePool,
    settings: &Value,
    provider: &str,
    model: &str,
    account: &mut auth::Account,
    body: &Value,
    policy: &mut Option<Cooldown>,
) -> Result<Value> {
    // The internal selector cannot carry proxy requirements across account retries.
    let mut proxied = false;
    let result = routed_account(pool, settings, provider, model, account, body, policy, &mut proxied).await;
    if let Err(e) = &result && (proxied || e.1 == "Proxy unavailable") {
        *policy = None;
        return Err(Failure(424, "System One route unavailable".into()));
    }
    result
}

async fn routed_account(
    pool: &SqlitePool,
    settings: &Value,
    provider: &str,
    model: &str,
    account: &mut auth::Account,
    body: &Value,
    policy: &mut Option<Cooldown>,
    require_proxy: &mut bool,
) -> Result<Value> {
    let changed = || Failure(503, "Connection changed".into());
    let mut rejected = None;
    loop {
        let previous = policy.take();
        if account.id != "noauth" {
            let current = async |expected: &Value| {
                crate::db::get_provider_connection_by_id(pool, &account.id)
                    .await
                    .map_err(|_| Failure(500, "Database unavailable".into()))?
                    .filter(|v| {
                        v["id"] == account.id
                            && v["provider"] == provider
                            && v["isActive"] == true
                            && auth::same_account(expected, v)
                    })
                    .ok_or_else(changed)
            };
            let mut row = current(&account.data).await?;
            if row["authType"] == "oauth" {
                let before = proxy_for(pool, settings, provider, &row).await?;
                if *require_proxy && before.is_none() {
                    return Err(Failure(503, "Proxy required".into()));
                }
                *require_proxy |= before.is_some();
                let refreshed = chat::refresh_account(pool, &row, rejected.is_some()).await?;
                if refreshed.is_none()
                    && let Some(error) = rejected.take()
                {
                    *policy = previous;
                    return Err(error);
                }
                row = current(refreshed.as_ref().unwrap_or(&row)).await?;
            }
            account.data = row;
        }
        let proxy = proxy_for(pool, settings, provider, &account.data).await?;
        let result = tokio::time::timeout(
            TIMEOUT,
            send(
                provider,
                model,
                &account.data,
                body,
                policy,
                proxy.as_deref(),
                require_proxy,
            ),
        )
        .await
        .unwrap_or_else(|_| Err(Failure(502, "[502]: Upstream timeout".into())));
        if policy.is_none()
            && let Err(Failure(status @ (401 | 502), _)) = &result
        {
            *policy = cooldown(*status, "");
        }
        if rejected.is_none()
            && account.data["authType"] == "oauth"
            && account.data["apiKey"].as_str().is_none_or(str::is_empty)
            && matches!(&result, Err(Failure(401 | 403, _)))
        {
            rejected = result.err();
            continue;
        }
        return result;
    }
}

pub(super) fn systemone_base(provider: &str) -> &'static str {
    match provider {
        "opencode" => "https://opencode.ai/inference/systemone/v1/systemone",
        "opencode-zen" => "https://opencode.ai/zen/v1/systemone",
        "opencode-go" => "https://opencode.ai/inference/go/systemone/v1/systemone",
        "openrouter" => "https://openrouter.ai/api/v1/systemone",
        "ollama" => "https://ollama.com/v1/systemone",
        "ollama-local" => "http://localhost:11434/v1/systemone",
        "v1m" => "https://v1m.ir/v1/systemone",
        "nace" => "https://console.nace.ai/v1/systemone",
        "cloudflare-ai" => {
            "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/{model}"
        }
        _ => "",
    }
}

fn destination(provider: &str, model: &str, extra: &Value) -> Option<reqwest::Url> {
    let base = systemone_base(provider);
    if base.is_empty() { return None; }
    let saved = match &extra["baseUrl"] {
        Value::Null => "",
        v => v.as_str()?.trim(),
    };
    let mut target = if saved.is_empty() {
        base.to_owned()
    } else if matches!(provider, "nace" | "ollama-local") {
        let host = saved.trim_end_matches('/');
        if host.ends_with("/v1/systemone") {
            host.to_owned()
        } else if host.ends_with("/v1") {
            format!("{host}/systemone")
        } else {
            format!("{host}/v1/systemone")
        }
    } else {
        saved.to_owned()
    };
    if target.contains("{accountId}") {
        let id = extra["accountId"].as_str()?;
        if id.is_empty()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return None;
        }
        target = target.replace("{accountId}", id);
    }
    if target.contains("{model}")
        && model.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || !part.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'@' | b'-' | b'_' | b'.' | b':')
                })
        })
    {
        return None;
    }
    reqwest::Url::parse(&target.replace("{model}", model)).ok()
}
fn opencode_session() -> String {
    const CHARS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let time = chrono::Utc::now().timestamp_millis() as u64;
    let prefix = !((time << 12) | 1) & 0xffff_ffff_ffff;
    let mut bytes = [0; 14];
    let uuid = uuid::Uuid::new_v4();
    bytes.copy_from_slice(&uuid.as_bytes()[..14]);
    let suffix: String = bytes
        .iter()
        .map(|b| CHARS[usize::from(*b) % CHARS.len()] as char)
        .collect();
    format!("ses_{prefix:012x}{suffix}")
}

fn cooldown(status: u16, message: &str) -> Option<Cooldown> {
    let text = message.to_ascii_lowercase();
    if text.contains("no credentials") || text.contains("improperly formed request") {
        return Some(Cooldown::Fixed(120));
    }
    if text.contains("request not allowed") {
        return Some(Cooldown::Fixed(5));
    }
    if [
        "rate limit",
        "too many requests",
        "rate_limit_exceeded",
        "tokens per minute",
        "requests per minute",
        "exceeded your current quota",
        "quota exceeded",
        "insufficient credit",
        "credit balance is too low",
        "capacity",
        "overloaded",
    ]
    .iter()
    .any(|&phrase| text.contains(phrase))
    {
        return Some(Cooldown::Backoff);
    }
    match status {
        401..=404 => Some(Cooldown::Fixed(120)),
        429 => Some(Cooldown::Backoff),
        400..=499 => None,
        _ => Some(Cooldown::Fixed(30)),
    }
}

fn provider_failure(status: u16, bytes: &[u8], policy: &mut Option<Cooldown>) -> Failure {
    let fallback = match status {
        400 => "Bad request",
        401 => "Invalid API key provided",
        402 => "Payment required",
        403 => "You exceeded your current quota",
        404 => "Model not found",
        406 => "Model not supported",
        429 => "Rate limit exceeded",
        500 => "Internal server error",
        502 => "Bad gateway - upstream provider error",
        503 => "Service temporarily unavailable",
        504 => "Gateway timeout",
        _ => "Upstream request failed",
    };
    let parsed = serde_json::from_slice::<Value>(bytes).unwrap_or(Value::Null);
    let raw = String::from_utf8_lossy(bytes);
    let message = [
        &parsed["error"]["message"],
        &parsed["message"],
        &parsed["error"],
    ]
    .into_iter()
    .find(|v| truthy(v))
    .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
    .unwrap_or_else(|| raw.into_owned());
    // Use upstream details for routing only; they may contain credentials or prompts.
    *policy = cooldown(
        status,
        if message.is_empty() {
            fallback
        } else {
            &message
        },
    );
    Failure(status, format!("[{status}]: {fallback}"))
}

async fn send(
    provider: &str,
    model: &str,
    credentials: &Value,
    body: &Value,
    policy: &mut Option<Cooldown>,
    proxy: Option<&str>,
    require_proxy: &mut bool,
) -> Result<Value> {
    let extra = &credentials["providerSpecificData"];
    let url = destination(provider, model, extra).ok_or_else(|| {
        if provider == "cloudflare-ai" && extra["accountId"].as_str().unwrap_or_default().is_empty()
        {
            Failure(
                400,
                format!("Provider '{provider}' requires accountId in providerSpecificData."),
            )
        } else {
            Failure(
                400,
                format!("Provider '{provider}' does not support System One."),
            )
        }
    })?;
    let network = NetworkPolicy {
        proxy,
        local_origin: (provider == "ollama-local").then_some("http://localhost:11434"),
        ..Default::default()
    };
    let fixed = extra["baseUrl"].as_str().is_none_or(|base| base.trim().is_empty());
    let endpoint = provider_route(&url, &network, fixed)
        .map_err(|_| Failure(503, "Proxy unavailable".into()))?;
    if *require_proxy && endpoint.is_none() {
        return Err(Failure(503, "Proxy required".into()));
    }
    *require_proxy |= endpoint.is_some();
    let mut request = provider_request(reqwest::Method::POST, &url, &network, fixed)
        .await
        .map_err(|e| match e {
            crate::open_sse::lib::TransportError::ProxyUnavailable => {
                Failure(503, "Proxy unavailable".into())
            }
            _ => Failure(400, "Invalid System One destination".into()),
        })?;
    if let Some(token) = ["apiKey", "accessToken"]
        .iter()
        .find_map(|k| credentials[*k].as_str().filter(|s| !s.is_empty()))
    {
        request = request.bearer_auth(token);
    } else if provider != "ollama-local" {
        return Err(Failure(401, "Missing provider credentials".into()));
    }
    request = match provider {
        "opencode" => request
            .header("x-opencode-client", "cli")
            .header("User-Agent", crate::open_sse::executors::OPENCODE_UA)
            .header("x-opencode-session", opencode_session()),
        "opencode-zen" => request
            .header("x-opencode-client", "desktop")
            .header("User-Agent", "opencode/1.18.31")
            .header("x-opencode-session", opencode_session()),
        "openrouter" => request
            .header("HTTP-Referer", "https://endpoint-proxy.local")
            .header("X-Title", "Endpoint Proxy"),
        _ => request,
    };
    let failed = || Failure(502, "[502]: Upstream request failed".into());
    let mut response = request.json(body).send().await.map_err(|_| failed())?;
    let status = response.status();
    let mut bytes = Vec::new();
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) if chunk.len() <= MAX_RESPONSE - bytes.len() => chunk,
            Ok(None) => break,
            _ if !status.is_success() => {
                return Err(provider_failure(status.as_u16().max(400), &[], policy));
            }
            Ok(Some(_)) => return Err(Failure(502, "Upstream response too large".into())),
            Err(_) => return Err(failed()),
        };
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(provider_failure(status.as_u16().max(400), &bytes, policy));
    }
    let mut reply: Value = serde_json::from_slice(&bytes)
        .map_err(|_| Failure(502, format!("Invalid JSON response from {provider}")))?;
    if truthy(&reply["error"]) || reply["success"] == false {
        return Err(failed());
    }
    if !truthy(&reply["answers"]) && truthy(&reply["result"]["answers"]) {
        return Ok(reply["result"].take());
    }
    Ok(reply)
}
