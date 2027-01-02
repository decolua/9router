use super::{NetworkPolicy, TransportError, base, default, lookup};
use crate::open_sse::translator::{RequestFormat, RequestOptions, translate_request_between};
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use reqwest::{Body, Response, Url, header::HeaderValue};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};
use tokio::time::{Duration, timeout};

#[path = "github_responses.rs"]
mod responses;
#[path = "github_stream.rs"]
mod sse;

pub(super) const ID: &str = "github";
const MAX_ERROR: usize = 256 * 1024;
const MAX_MODELS: usize = 1024;
static RESPONSES: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

fn text(part: &Value) -> String {
    for field in ["text", "content"] {
        let v = &part[field];
        if !v.is_null() && v != "" && v != false && v != 0 {
            return v.as_str().map_or_else(|| v.to_string(), str::to_owned);
        }
    }
    part.to_string()
}

fn chat(body: &mut Value, model: &str) -> Result<(), TransportError> {
    let obj = body.as_object_mut().ok_or(TransportError::InvalidRequest)?;
    if let Some(messages) = obj.get_mut("messages") {
        for msg in messages
            .as_array_mut()
            .ok_or(TransportError::InvalidRequest)?
        {
            if let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) {
                parts.retain_mut(|part| {
                    if !matches!(part["type"].as_str(), Some("text" | "image_url")) {
                        *part = json!({"type":"text","text":text(part)});
                    }
                    part["text"] != ""
                });
                if parts.is_empty() {
                    msg["content"] = Value::Null;
                }
            }
        }
    }
    if ["gpt-5", "gpt-6", "o1-", "o3-", "o4-"]
        .iter()
        .any(|&s| model.contains(s))
    {
        if let Some(limit) = obj.remove("max_tokens") {
            obj.insert("max_completion_tokens".into(), limit);
        }
    }
    if obj.get("reasoning_effort").is_some_and(|v| v == "none") {
        obj.remove("reasoning_effort");
    }
    if model.contains("gpt-5.4") {
        obj.remove("temperature");
    }
    Ok(())
}

// Matches /claude.*(opus|sonnet).*4\.6/i.
fn claude_opus_or_sonnet_46(lower_model: &str) -> bool {
    let Some(after_claude) = lower_model.split_once("claude").map(|(_, rest)| rest) else { return false };
    ["opus", "sonnet"].iter().any(|marker| {
        after_claude.split_once(marker).is_some_and(|(_, rest)| rest.contains("4.6"))
    })
}

// Preserve the original rejection, including unread bytes, unless it names the wrong endpoint.
async fn rejection(mut response: Response) -> Result<Option<Response>, TransportError> {
    let mut bytes = Vec::new();
    let mut saved = http::Response::new(());
    *saved.status_mut() = response.status();
    *saved.version_mut() = response.version();
    *saved.headers_mut() = response.headers().clone();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| TransportError::DeliveryUnknown)?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_ERROR {
            let prefix = stream::iter([Ok::<_, reqwest::Error>(Bytes::from(bytes)), Ok(chunk)]);
            return Ok(Some(
                saved
                    .map(|_| Body::wrap_stream(prefix.chain(response.bytes_stream())))
                    .into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let message = String::from_utf8_lossy(&bytes);
    if message.contains("not accessible via the /chat/completions endpoint")
        || message.contains("The requested model is not supported")
    {
        return Ok(None);
    }
    Ok(Some(saved.map(|_| Body::from(bytes)).into()))
}

pub(super) async fn execute(
    model: &str,
    mut body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    settings: &Value,
) -> Result<Response, TransportError> {
    use TransportError::*;
    // Only the translator may supply the reverse tool map.
    body.as_object_mut()
        .ok_or(InvalidRequest)?
        .remove("_toolNameMap");
    let entry = lookup(ID).ok_or(UnsupportedProvider)?;
    let url = Url::parse(entry.endpoint).map_err(|_| InvalidDestination)?;
    let token = [
        &credentials["copilotToken"],
        &credentials["providerSpecificData"]["copilotToken"],
        &credentials["accessToken"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|v| !v.is_empty())
    .ok_or(InvalidRequest)?;
    let lower = model.to_ascii_lowercase();
    let claude = lower.contains("claude");
    let eligible = !claude && !lower.contains("gemini");
    let cached = eligible && RESPONSES.lock().is_ok_and(|set| set.contains(model));
    let auth = json!({"accessToken":token});
    let mut headers = default::headers(&auth, ID, "openai", stream, false, url.host_str())?;
    if !stream {
        headers.insert("accept", HeaderValue::from_static("application/json"));
    }
    headers.insert(
        "x-github-api-version",
        HeaderValue::from_static("2025-04-01"),
    );
    let mut request = base::Request {
        urls: vec![url],
        headers,
        body: Value::Null,
        config: super::config(ID),
        policy,
        fixed: true,
    
        claude_tools: None,};
    if !claude && !cached {
        request.body = body.clone();
        chat(&mut request.body, &lower)?;
        // Only Chat uses overrides; Responses must start with the original headers.
        let defaults = request.headers.clone();
        super::provider_overrides::apply(settings, ID, &mut request.headers);
        let response = request.send().await?;
        request.headers = defaults;
        if !eligible || response.status() != 400 {
            return Ok(response);
        }
        if let Some(original) = timeout(Duration::from_secs(60), rejection(response))
            .await
            .map_err(|_| Timeout)??
        {
            return Ok(original);
        }
        if let Ok(mut set) = RESPONSES.lock() {
            if set.len() < MAX_MODELS && model.len() <= 256 {
                set.insert(model.to_owned());
            }
        }
    }
    request
        .headers
        .insert("accept", HeaderValue::from_static("text/event-stream"));
    let mut tool_names = Value::Null;
    if claude {
        request.urls[0].set_path("/v1/messages");
        request
            .headers
            .insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        request.body = translate_request_between(
            RequestFormat::OpenAi,
            RequestFormat::Claude,
            body,
            model,
            true,
            RequestOptions {
                provider: ID,
                ..Default::default()
            },
        );
        let obj = request.body.as_object_mut().ok_or(InvalidRequest)?;
        tool_names = obj.remove("_toolNameMap").unwrap_or_default();
        obj.remove("temperature");
        // Copilot rejects thinking + reasoning_effort for Claude, except opus/sonnet 4.6. #713
        if !claude_opus_or_sonnet_46(&lower) {
            obj.remove("thinking");
            obj.remove("reasoning_effort");
        }
    } else {
        request.urls[0].set_path("/responses");
        request.body = responses::convert(body, model);
    }
    request.config = json!({"retry":{"502":0,"503":0,"504":0}});
    let response = request.send().await?;
    // A bodyless success has no SSE terminator for the converter to consume.
    if !response.status().is_success()
        || response.status() == reqwest::StatusCode::NO_CONTENT
        || response.content_length() == Some(0)
    {
        return Ok(response);
    }
    Ok(sse::convert(response, model, tool_names, stream))
}
