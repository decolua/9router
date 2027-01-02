use super::response;
use crate::open_sse::lib::{NetworkPolicy, TransportError, client};
use axum::{body::Bytes, http::StatusCode, response::Response};
use reqwest::Url;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const TEST_URL: &str = "https://google.com/";
const DEFAULT_TIMEOUT_MS: f64 = 8000.0;
const MAX_TIMEOUT_MS: f64 = 30000.0;

fn failure(status: StatusCode, message: &str) -> Response {
    response(status, json!({"ok": false, "error": message}))
}

fn timeout(value: &Value) -> Duration {
    let ms = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|ms| ms.is_finite() && *ms > 0.0)
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .min(MAX_TIMEOUT_MS);
    Duration::from_millis((ms as u64).max(1))
}

fn approved_target(value: &Value) -> Option<Url> {
    let raw = match value {
        Value::Null => "",
        Value::String(raw) => raw.trim(),
        _ => return None,
    };
    if raw.is_empty() { return Url::parse(TEST_URL).ok(); }
    Url::parse(raw).ok()
}

async fn probe(proxy: &str, target: Url) -> Result<StatusCode, TransportError> {
    let policy = NetworkPolicy {
        proxy: Some(proxy),
        ..Default::default()
    };
    let result = client(&target, &policy, true)
        .await?
        .head(target)
        .header(reqwest::header::USER_AGENT, "9Router")
        .send()
        .await
        .map_err(|err| {
            if err.is_timeout() {
                TransportError::Timeout
            } else {
                TransportError::Connection
            }
        })?;
    Ok(result.status())
}

pub(super) async fn test(body: Bytes) -> Response {
    let Ok(data) = serde_json::from_slice::<Value>(&body) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let proxy = data["proxyUrl"].as_str().unwrap_or_default().trim();
    if proxy.is_empty() {
        return failure(StatusCode::BAD_REQUEST, "proxyUrl is required");
    }
    let Some(target) = approved_target(&data["testUrl"]) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid test URL");
    };
    let started = Instant::now();
    let status = match tokio::time::timeout(timeout(&data["timeoutMs"]), probe(proxy, target.clone())).await {
        Ok(Ok(status)) => status,
        Ok(Err(TransportError::ProxyUnavailable)) => {
            return failure(StatusCode::BAD_REQUEST, "Invalid or unavailable proxy URL");
        }
        Err(_) | Ok(Err(TransportError::Timeout)) => {
            return failure(StatusCode::INTERNAL_SERVER_ERROR, "Proxy test timed out");
        }
        Ok(Err(_)) => return failure(StatusCode::INTERNAL_SERVER_ERROR, "Proxy test failed"),
    };
    if !status.is_success() {
        let code = if status.is_informational() || status == StatusCode::NOT_MODIFIED {
            StatusCode::BAD_GATEWAY
        } else {
            status
        };
        return failure(code, "Proxy test failed");
    }
    response(
        StatusCode::OK,
        json!({
            "ok": true,
            "status": status.as_u16(),
            "statusText": status.canonical_reason().unwrap_or_default(),
            "url": target.as_str(),
            "elapsedMs": started.elapsed().as_millis(),
        }),
    )
}
