use super::{TransportError, base::Request};
use reqwest::{Response, StatusCode, header};
use serde_json::{Value, json};

pub(super) const CN: &str = "minimax-code";
pub(super) const GLOBAL: &str = "minimax-code-global";
const MAX_ERROR_BYTES: usize = 256 * 1024;
const QUOTA_TERMS: &[&str] = &[
    "insufficient", "balance", "credit", "quota", "exhaust", "limit",
    "余额", "积分", "额度", "不足", "用完", "上限",
];

pub(super) fn validate(id: &str, credentials: &Value) -> Result<(), TransportError> {
    if credentials["provider"] != id || credentials["authType"] != "oauth"
        || credentials["isActive"] == false
        || credentials["apiKey"].as_str().is_some_and(|key| !key.is_empty())
        || !credentials["accessToken"].as_str().is_some_and(|token| {
            !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic())
        })
    {
        return Err(TransportError::InvalidDestination);
    }
    Ok(())
}

fn timeout_ms(name: &str) -> Option<u64> {
    std::env::var(name).ok()?.trim().parse::<u64>().ok().filter(|ms| *ms > 0)
}

pub(super) async fn send(request: &mut Request<'_>) -> Result<Response, TransportError> {
    if let Some(ms) = timeout_ms("MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS")
        .or_else(|| timeout_ms("FETCH_CONNECT_TIMEOUT_MS"))
    {
        request.config["timeoutMs"] = ms.into();
    }
    let response = request.send().await?;
    if !matches!(response.status(), StatusCode::PAYMENT_REQUIRED | StatusCode::FORBIDDEN) {
        return Ok(response);
    }
    tokio::time::timeout(request.timeout_limit(), normalize_quota(response))
        .await.map_err(|_| TransportError::Timeout)?
}

async fn normalize_quota(mut response: Response) -> Result<Response, TransportError> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| TransportError::DeliveryUnknown)? {
        if chunk.len() > MAX_ERROR_BYTES - body.len() {
            return Err(TransportError::DeliveryUnknown);
        }
        body.extend_from_slice(&chunk);
    }
    let mut status = response.status();
    let headers = response.headers_mut();
    headers.remove(header::CONTENT_LENGTH);
    headers.remove(header::CONTENT_ENCODING);
    headers.remove(header::TRANSFER_ENCODING);
    let text = String::from_utf8_lossy(&body);
    let lower = text.to_ascii_lowercase();
    if QUOTA_TERMS.iter().any(|term| lower.contains(*term)) {
        let value = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
        let message = ["/error/message", "/message", "/msg", "/base_resp/status_msg"]
            .iter().find_map(|path| value.pointer(path).and_then(Value::as_str))
            .unwrap_or_else(|| text.trim());
        status = StatusCode::TOO_MANY_REQUESTS;
        headers.insert(header::CONTENT_TYPE, header::HeaderValue::from_static("application/json"));
        body = json!({"type":"error", "error": {
            "type":"rate_limit_error", "message":format!("usage limit reached: {message}")
        }}).to_string().into_bytes();
    }
    let mut rebuilt = http::Response::new(body);
    *rebuilt.status_mut() = status;
    *rebuilt.headers_mut() = std::mem::take(headers);
    Ok(Response::from(rebuilt))
}
