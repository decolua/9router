use super::{NetworkPolicy, TransportError, base};
use crate::open_sse::translator::{RequestFormat, kiro};
use reqwest::{
    Response, Url,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue},
};
use serde_json::{Value, json};

#[path = "kiro_stream.rs"]
mod eventstream;

pub(super) const ID: &str = "kiro";
const LEGACY: &str = "generateAssistantResponse";
const TARGET: &str = "AmazonCodeWhispererStreamingService.GenerateAssistantResponse";
const CREATE_RETRY_ATTEMPTS: u64 = 1;
const CREATE_RETRY_DELAY_MS: u64 = 1_500;

// CreateResponse shares one upstream concurrency slot; absorb one transient 429.
fn create_retry_config() -> Value {
    json!({"retry":{
        "429":{"attempts":CREATE_RETRY_ATTEMPTS,"delayMs":CREATE_RETRY_DELAY_MS},
        "502":0,"503":0,"504":0
    }})
}

fn configured_mode() -> String {
    ["NINEROUTER_KIRO_CREATE_RESPONSE", "KIRO_CREATE_RESPONSE"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok())
        .find(|v| !v.is_empty())
        .unwrap_or_default()
}

fn api_key(data: &Value) -> bool {
    matches!(data["authMethod"].as_str(), Some("apikey" | "api_key"))
}

pub(crate) fn create_mode(data: &Value) -> bool {
    !api_key(data) && configured_mode().eq_ignore_ascii_case("always")
}

async fn rate_rejection(mut response: Response) -> Result<Option<Response>, TransportError> {
    const LIMIT: usize = 64 * 1024;
    const CODE: &str = "USER_REQUEST_RATE_EXCEEDED";
    let mut bytes = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while let Some(chunk) = tokio::time::timeout_at(deadline, response.chunk())
        .await
        .map_err(|_| TransportError::DeliveryUnknown)?
        .map_err(|_| TransportError::DeliveryUnknown)?
    {
        if bytes.len().saturating_add(chunk.len()) > LIMIT {
            return Err(TransportError::DeliveryUnknown);
        }
        bytes.extend_from_slice(&chunk);
    }
    let matches_code = |text: &str| {
        text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|s| s == CODE)
    };
    let rejected = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => ["", "/reason", "/code", "/message", "/__type", "/error", "/error/code",
            "/error/reason", "/error/message", "/error/type", "/type"]
            .iter().any(|path| value.pointer(path).and_then(Value::as_str).is_some_and(matches_code)),
        Err(_) => bytes.trim_ascii() == CODE.as_bytes(),
    };
    if rejected {
        return Ok(None);
    }
    let mut original = http::Response::new(reqwest::Body::from(bytes));
    *original.status_mut() = response.status();
    *original.headers_mut() = response.headers().clone();
    Ok(Some(original.into()))
}

fn secret(value: &str) -> Result<HeaderValue, TransportError> {
    let mut header = HeaderValue::from_str(value).map_err(|_| TransportError::InvalidRequest)?;
    header.set_sensitive(true);
    Ok(header)
}

pub(super) async fn execute(
    model: &str,
    body: Value,
    account: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    use TransportError::*;
    let data = &account["providerSpecificData"];
    let keyed = api_key(data);
    if account["authType"] != "oauth" && !(keyed && matches!(account["authType"].as_str(), Some("apikey" | "api_key"))) {
        return Err(UnsupportedProvider);
    }
    let token = account["apiKey"].as_str().filter(|s| keyed && !s.is_empty())
        .or_else(|| account["accessToken"].as_str())
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| b.is_ascii_whitespace()))
        .ok_or(InvalidRequest)?;
    // JS (kiro.js::regionalize) silently keeps the default us-east-1 base URL for any region it
    // doesn't have a regional endpoint for, rather than rejecting the request outright.
    let region = match data["region"].as_str().unwrap_or_default().trim() {
        "eu-central-1" => "eu-central-1",
        _ => "us-east-1",
    };
    let mode = configured_mode();
    let create = !keyed && mode.eq_ignore_ascii_case("always");
    // Only a scoped router dispatch can supply a prepared conversation.
    let (mut payload, names, chat) = if let Ok((names, chat)) = kiro::PREPARED.try_with(Clone::clone) {
        (body, names, chat)
    } else {
        let session = json!({
            "connectionId": account["connectionId"],
            "id": account["id"],
            "rawHeaders": account["rawHeaders"],
        });
        let (mut payload, names) =
            kiro::translate_for_account(&body, model, &session, false).ok_or(InvalidRequest)?;
        RequestFormat::apply_kiro_examples(&body, &mut payload);
        (payload, names, false)
    };
    if create {
        payload = kiro::create_response(&payload);
    }
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static(if create {
            "text/event-stream"
        } else {
            "application/vnd.amazon.eventstream"
        }),
    );
    headers.insert(AUTHORIZATION, secret(&format!("Bearer {token}"))?);
    headers.insert("x-amz-sso-bearer", secret(token)?);
    headers.insert(
        "x-amzn-codewhisperer-optout",
        HeaderValue::from_static("true"),
    );
    if keyed {
        headers.insert("tokentype", HeaderValue::from_static("API_KEY"));
    } else if data["authMethod"] == "external_idp" {
        headers.insert("tokentype", HeaderValue::from_static("EXTERNAL_IDP"));
    }
    if let Some(profile) = data["profileArn"].as_str().filter(|s| !s.is_empty()) {
        payload["profileArn"] = profile.into();
        headers.insert(
            if create {
                "x-amzn-kiro-profile"
            } else {
                "x-amzn-codewhisperer-profile-arn"
            },
            secret(profile)?,
        );
    }
    let create_url = format!("https://runtime.{region}.kiro.dev/v1/responses");
    let mut endpoints = Vec::new();
    if create {
        endpoints.push(create_url.clone());
    } else {
        endpoints.push(format!("https://q.{region}.amazonaws.com/{LEGACY}"));
        if region == "us-east-1" {
            endpoints.push(format!(
                "https://codewhisperer.us-east-1.amazonaws.com/{LEGACY}"
            ));
        }
        if !keyed && !matches!(data["authMethod"].as_str(), Some("idc" | "external_idp")) {
            endpoints.push(format!("https://runtime.{region}.kiro.dev/{LEGACY}"));
        }
    }
    let mut request = base::Request {
        urls: Vec::new(),
        headers,
        body: payload,
        config: if create {
            create_retry_config()
        } else {
            json!({"retry":{"502":0,"503":0,"504":0}})
        },
        policy,
        fixed: true,
    
        claude_tools: None,};
    let mut endpoints = endpoints.into_iter().peekable();
    while let Some(endpoint) = endpoints.next() {
        let url = Url::parse(&endpoint).map_err(|_| InvalidDestination)?;
        if url.host_str() == Some("codewhisperer.us-east-1.amazonaws.com") {
            request
                .headers
                .insert("x-amz-target", HeaderValue::from_static(TARGET));
        } else {
            request.headers.remove("x-amz-target");
        }
        request.urls.clear();
        request.urls.push(url);
        let response = match request.send().await {
            Err(Connection) if endpoints.peek().is_some() => continue,
            result => result?,
        };
        // A valid token can be rejected by one Kiro surface but accepted by another.
        if matches!(response.status().as_u16(), 401 | 403 | 404) && endpoints.peek().is_some() {
            continue;
        }
        if !keyed && !create && !mode.eq_ignore_ascii_case("off") && response.status().as_u16() == 429 {
            if let Some(original) = rate_rejection(response).await? {
                return Ok(original);
            }
            request.urls = vec![Url::parse(&create_url).map_err(|_| InvalidDestination)?];
            request.headers.remove("x-amz-target");
            request.headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
            request.body = kiro::create_response(&request.body);
            request.config = create_retry_config();
            if let Some(profile) = request.headers.remove("x-amzn-codewhisperer-profile-arn") {
                request.body["profileArn"] = data["profileArn"].clone();
                request.headers.insert("x-amzn-kiro-profile", profile);
            }
            let fallback = request.send().await?;
            return Ok(if fallback.status().is_success() {
                eventstream::fallback_chat(fallback, model, names)
            } else {
                fallback
            });
        }
        if !response.status().is_success() {
            return Ok(response);
        }
        if create {
            return Ok(if chat {
                eventstream::fallback_chat(response, model, names)
            } else {
                eventstream::restore_responses(response, names)
            });
        }
        let gate = std::env::var("KIRO_INTEGRITY_GATE").as_deref() != Ok("off");
        // A malformed tool in an accepted turn does not rule out billing or other side effects.
        return Ok(eventstream::convert(response, model, names, gate));
    }
    Err(InvalidDestination)
}
