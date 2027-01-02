use super::{GOOGLE_AI_PLAN, NetworkPolicy, TransportError, base, google_ai_plan_preview};
use crate::open_sse::transformer::interactions::{self, Failure};
use futures_util::StreamExt;
use reqwest::{Body, Response, Url, header::{self, HeaderMap, HeaderValue}};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

const ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
const PROPAGATION_DELAYS_SECS: [u64; 4] = [2, 4, 8, 15];
const SSE: &str = "text/event-stream";
const JSON: &str = "application/json";

fn headers(account: &Value) -> Result<HeaderMap, TransportError> {
    use TransportError::InvalidDestination;
    let token = crate::lib::oauth::Provider::verified_plan_token(account)
        .ok_or(TransportError::UnsupportedProvider)?;
    if account["isActive"] != true || account["provider"] != GOOGLE_AI_PLAN || account["authType"] != "oauth"
        || token.is_empty() || token.starts_with("AIza") || !token.bytes().all(|b| b.is_ascii_graphic())
        || ["apiKey", "project", "projectId", "quotaProject", "quotaProjectId", "billingProject", "baseUrl"]
            .iter().any(|&key| !account[key].is_null() || !account["providerSpecificData"][key].is_null())
    {
        return Err(InvalidDestination);
    }
    let mut bearer = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| InvalidDestination)?;
    bearer.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, bearer);
    headers.insert(header::ACCEPT, HeaderValue::from_static(SSE));
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(JSON));
    headers.insert(header::USER_AGENT, HeaderValue::from_static("opencode/2.5.1"));
    Ok(headers)
}

fn response(code: u16, mime: &'static str, body: Body) -> Result<Response, TransportError> {
    http::Response::builder().status(code)
        .header(header::CONTENT_TYPE, mime).header(header::CACHE_CONTROL, "no-store")
        .body(body).map(Response::from).map_err(|_| TransportError::InvalidRequest)
}

fn failure(error: Failure) -> Result<Response, TransportError> {
    let code = match error {
        Failure::Upstream(code) | Failure::Plan { code, .. } if (400..600).contains(&code) => code,
        _ => 502,
    };
    let error = json!({"error":{"code":code,"message":"Google AI Plan interaction failed"}});
    response(code, JSON, Body::from(error.to_string()))
}

fn retry_delay(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get(header::RETRY_AFTER)?.to_str().ok()?.trim();
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        return raw.parse::<u64>().ok()?.checked_mul(1000);
    }
    let date = chrono::DateTime::parse_from_rfc2822(raw).ok()?;
    Some((date.timestamp_millis() - chrono::Utc::now().timestamp_millis()).max(0) as u64)
}

async fn http_error(mut upstream: Response, deadline: tokio::time::Instant) -> Result<(Response, bool), TransportError> {
    let status = upstream.status().as_u16();
    let delay = retry_delay(upstream.headers());
    let mut body = Vec::new();
    if matches!(status, 400 | 403 | 429) {
        loop {
            match tokio::time::timeout_at(deadline, upstream.chunk()).await {
                Ok(Ok(None)) => break,
                Ok(Ok(Some(chunk))) if chunk.len() <= interactions::MAX_PLAN_ERROR - body.len() => {
                    body.extend_from_slice(&chunk);
                }
                _ => {
                    body.clear();
                    break;
                }
            }
        }
    }
    let classified = interactions::http_failure(status, &body, delay);
    let reset = match &classified {
        Failure::Plan {
            code: 429,
            reason: interactions::PlanReason::Allowance { resets_at_ms: Some(ms) },
        } => i64::try_from(*ms).ok().filter(|&ms| ms > chrono::Utc::now().timestamp_millis()),
        _ => None,
    };
    let propagating = matches!(&classified, Failure::Plan {
        reason: interactions::PlanReason::PermissionPropagating, ..
    });
    let mut error = failure(classified)?;
    if let Some(resets_at_ms) = reset {
        error.extensions_mut().insert(super::GoogleAiPlanReset { resets_at_ms });
    }
    if let Some(seconds) = delay.and_then(|ms| u32::try_from(ms.div_ceil(1000)).ok()) {
        error.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    Ok((error, propagating))
}

pub(super) async fn execute(
    model: &str, gemini: &Value, stream: bool, account: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    use TransportError::{InvalidDestination, InvalidRequest};
    let headers = headers(account)?;
    let (destination, body) = google_ai_plan_preview(model, gemini).ok_or(InvalidRequest)?;
    if destination != ENDPOINT || policy.local_origin.is_some() || body["model"] != model
        || body["store"] != false || body["stream"] != true
    {
        return Err(InvalidDestination);
    }
    let url = Url::parse(ENDPOINT).map_err(|_| InvalidDestination)?;
    let request = base::Request {
        urls: vec![url.clone()], headers, body, config: Value::Null, policy, fixed: true,
    
        claude_tools: None,};
    // An admitted interaction can consume quota even when it fails.
    let deadline = tokio::time::Instant::now() + request.timeout_limit();
    let mut delays = PROPAGATION_DELAYS_SECS.into_iter();
    let upstream = loop {
        let upstream = request.send_once(&url, &request.body, deadline).await?;
        if upstream.status().is_success() {
            break upstream;
        }
        let (error, propagating) = http_error(upstream, deadline).await?;
        if !propagating {
            return Ok(error);
        }
        let Some(seconds) = delays.next() else { return Ok(error) };
        let wake = tokio::time::Instant::now() + std::time::Duration::from_secs(seconds);
        if wake >= deadline {
            return Ok(error);
        }
        tokio::time::sleep_until(wake).await;
    };
    if !upstream.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next()).is_some_and(|mime| mime.trim().eq_ignore_ascii_case(SSE))
    {
        return failure(Failure::PrematureEnd);
    }
    let cancel = CancellationToken::new();
    let source = upstream.bytes_stream();
    if !stream {
        return match interactions::to_gemini_json(source, model.to_owned(), cancel).await {
            Ok(value) => response(200, JSON, Body::from(value.to_string())),
            Err(error) => failure(error),
        };
    }
    match interactions::to_gemini_sse(source, model.to_owned(), cancel).await {
        Ok(events) => {
            let events = events.map(|event| event.map_err(|_| std::io::Error::other("Interaction interrupted")));
            response(200, SSE, Body::wrap_stream(events))
        }
        Err(error) => failure(error),
    }
}
