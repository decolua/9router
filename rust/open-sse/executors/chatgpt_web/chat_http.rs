// ChatGPT Web chat over plain HTTP (port of chatgpt-web/chatHttp.js and sentinel.js usage).
use super::sentinel::fetch_sentinel_headers;
use super::tools;
use super::{CHATGPT_WEB_URL, Error, bearer_header, secret_header, send_with_cancel};
use reqwest::Response;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, COOKIE, HeaderMap, USER_AGENT};
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

const SSE_DEADLINE: Duration = Duration::from_secs(120);
const POLL_INTERVAL: Duration = Duration::from_millis(1500);
const POLL_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_SSE_BYTES: usize = 16 * 1024 * 1024;
const PREPARE_TIMEOUT: Duration = Duration::from_secs(60);
const CONVERSATION_TIMEOUT: Duration = Duration::from_secs(135);
const POLL_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

const TOOL_ORDER: &str = "Respond with ONLY <tool> blocks, one per line. No prose, no code fences, no explanation before or after the blocks.";
const TOOL_LEAD: &str = "Use the client tools provided below. Do not answer with prose when a tool is needed.";

pub(super) struct TurnResult {
    pub text: String,
    pub has_tools: bool,
    pub requested_tools: Value,
    pub nonce: Option<String>,
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_display(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(js_display).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub(super) fn with_tool_order(prompt: &str, has_tools: bool, messages: &[Value]) -> String {
    if !has_tools {
        return prompt.to_string();
    }
    let has_tool_results = messages.iter().any(|message| {
        let role = match message.get("role") {
            Some(value) if js_truthy(value) => js_display(value).to_lowercase(),
            _ => String::new(),
        };
        role == "tool"
    });
    if has_tool_results {
        prompt.to_string()
    } else {
        format!("{TOOL_LEAD}\n\n{prompt}\n\n{TOOL_ORDER}")
    }
}

fn flatten_messages(messages: &[Value]) -> String {
    let mut system_lines = Vec::new();
    let mut lines = Vec::new();
    for message in messages {
        let role = match message.get("role") {
            Some(value) if js_truthy(value) => js_display(value),
            _ => "user".into(),
        };
        let mut parts = Vec::new();
        match message.get("content") {
            Some(Value::String(text)) => parts.push(text.clone()),
            Some(Value::Array(items)) => {
                for part in items {
                    if let Some(text) = part.as_str() {
                        parts.push(text.to_string());
                    } else if let Some(text) = part.get("text").and_then(Value::as_str) {
                        parts.push(text.to_string());
                    }
                }
            }
            _ => {}
        }
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let function = call.get("function");
                let Some(name) = function.and_then(|f| f.get("name")).filter(|n| js_truthy(n)) else {
                    continue;
                };
                let arguments = match function.and_then(|f| f.get("arguments")) {
                    Some(Value::String(raw)) => serde_json::from_str::<Value>(raw)
                        .unwrap_or_else(|_| Value::String(raw.clone())),
                    Some(other) => other.clone(),
                    None => Value::Null,
                };
                let mut payload = Map::new();
                payload.insert("name".into(), name.clone());
                if function.and_then(|f| f.get("arguments")).is_some() {
                    payload.insert("arguments".into(), arguments);
                }
                parts.push(format!("<tool>{}</tool>", Value::Object(payload)));
            }
        }
        let text = parts.join("\n");
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        match role.as_str() {
            "system" | "developer" => system_lines.push(text.to_string()),
            "tool" => {
                let id = message
                    .get("tool_call_id")
                    .filter(|value| js_truthy(value))
                    .map(|value| format!(" ({})", js_display(value)))
                    .unwrap_or_default();
                lines.push(format!("Tool result{id}: {text}"));
            }
            "assistant" => lines.push(format!("Assistant: {text}")),
            _ => lines.push(text.to_string()),
        }
    }
    [system_lines, lines].concat().join("\n\n")
}

pub(super) struct FinishedTurn {
    pub text: String,
    pub error_text: String,
}

pub(super) fn finished_assistant_text(document: &Value) -> Option<FinishedTurn> {
    let mapping = document.get("mapping");
    let nodes: Vec<&Value> = match mapping {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(items)) => items.iter().collect(),
        _ => Vec::new(),
    };
    let mut text = String::new();
    let mut complete = false;
    let mut error_text = String::new();
    for node in nodes {
        let Some(message) = node.get("message").filter(|value| value.is_object()) else {
            continue;
        };
        let role = message["author"]["role"]
            .as_str()
            .unwrap_or("")
            .to_lowercase();
        if role != "assistant" {
            continue;
        }
        let metadata = &message["metadata"];
        if metadata["is_complete"] == Value::Bool(true) {
            complete = true;
        }
        let content = &message["content"];
        if content["content_type"].as_str() == Some("text") {
            for part in content["parts"].as_array().into_iter().flatten() {
                if let Some(value) = part.as_str() {
                    text.push_str(value);
                }
            }
        }
        if js_truthy(&metadata["is_error"]) {
            let joined: String = content["parts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            if !joined.is_empty() {
                error_text = joined;
            }
        }
    }
    if !complete {
        return None;
    }
    Some(FinishedTurn { text, error_text })
}

fn skip_json_space(bytes: &[u8], index: &mut usize) {
    while *index < bytes.len()
        && matches!(bytes[*index], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
    {
        *index += 1;
    }
}

pub(super) fn extract_conversation_id(sse: &str) -> Option<String> {
    let bytes = sse.as_bytes();
    let needle = b"\"conversation_id\"";
    let mut cursor = 0;
    while cursor + needle.len() <= bytes.len() {
        let Some(relative) = sse[cursor..].find("\"conversation_id\"") else {
            break;
        };
        let start = cursor + relative;
        let mut index = start + needle.len();
        skip_json_space(bytes, &mut index);
        if bytes.get(index) != Some(&b':') {
            cursor = start + 1;
            continue;
        }
        index += 1;
        skip_json_space(bytes, &mut index);
        if bytes.get(index) != Some(&b'"') {
            cursor = start + 1;
            continue;
        }
        index += 1;
        let end = index + 36;
        if end < bytes.len()
            && bytes[end] == b'"'
            && bytes[index..end]
                .iter()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b) || *b == b'-')
        {
            return Some(String::from_utf8_lossy(&bytes[index..end]).into_owned());
        }
        cursor = start + 1;
    }
    None
}

async fn read_sse(
    mut response: Response,
    limit: usize,
    deadline: Duration,
    cancel: Option<&CancellationToken>,
) -> String {
    let mut raw: Vec<u8> = Vec::new();
    let read = async {
        loop {
            let chunk = response.chunk();
            let next = match cancel {
                Some(cancel) => tokio::select! {
                    _ = cancel.cancelled() => break,
                    result = chunk => result,
                },
                None => chunk.await,
            };
            match next {
                Ok(Some(bytes)) => {
                    if bytes.is_empty() {
                        continue;
                    }
                    raw.extend_from_slice(&bytes);
                    if raw.len() > limit {
                        break;
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }
    };
    let _ = tokio::time::timeout(deadline, read).await;
    String::from_utf8_lossy(&raw).into_owned()
}

fn endpoint(path: &str) -> Result<Url, Error> {
    Url::parse(&format!("{CHATGPT_WEB_URL}{path}")).map_err(|_| Error::Message("Invalid ChatGPT URL".into()))
}

fn auth_headers(
    sentinel: &[(&'static str, String)],
    access_token: &str,
    user_agent: &str,
    cookie: &str,
) -> Result<HeaderMap, Error> {
    let mut headers = HeaderMap::new();
    for (name, value) in sentinel {
        headers.insert(*name, secret_header(value)?);
    }
    headers.insert(AUTHORIZATION, bearer_header(access_token)?);
    headers.insert(USER_AGENT, secret_header(user_agent)?);
    if !cookie.is_empty() {
        headers.insert(COOKIE, secret_header(cookie)?);
    }
    Ok(headers)
}

async fn sleep_cancellable(duration: Duration, cancel: Option<&CancellationToken>) -> Result<(), Error> {
    match cancel {
        Some(cancel) => tokio::select! {
            _ = cancel.cancelled() => Err(Error::Message("Request aborted".into())),
            _ = tokio::time::sleep(duration) => Ok(()),
        },
        None => {
            tokio::time::sleep(duration).await;
            Ok(())
        }
    }
}

pub(super) async fn run_turn(
    http: &reqwest::Client,
    access_token: &str,
    cookie: &str,
    user_agent: &str,
    body: &Value,
    cancel: Option<&CancellationToken>,
) -> Result<TurnResult, Error> {
    if access_token.is_empty() {
        return Err(Error::Message("ChatGPT session has no access token".into()));
    }
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(Error::Message("Request aborted".into()));
    }
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if messages.is_empty() {
        return Err(Error::Message("ChatGPT Web requires messages".into()));
    }
    let prepared = tools::prepare_tool_messages(body, &messages);
    let prompt = with_tool_order(
        &flatten_messages(&prepared.effective_messages),
        prepared.has_tools,
        &messages,
    );
    if prompt.trim().is_empty() {
        return Err(Error::Message("ChatGPT Web requires non-empty text".into()));
    }

    let sentinel = fetch_sentinel_headers(http, CHATGPT_WEB_URL, access_token, user_agent, cancel).await?;
    let headers = auth_headers(&sentinel, access_token, user_agent, cookie)?;

    let prepare_body = json!({
        "action": "next",
        "parent_message_id": Uuid::new_v4().to_string(),
        "model": "auto",
        "client_prepare_state": "success",
        "timezone_offset_min": 0,
        "timezone": "UTC",
        "conversation_mode": {"kind": "primary_assistant"},
        "partial_query": {
            "id": Uuid::new_v4().to_string(),
            "author": {"role": "user"},
            "content": {"content_type": "text", "parts": [prompt]},
        },
        "supports_buffering": true,
        "supported_encodings": ["v1"],
        "client_contextual_info": {"app_name": "chatgpt.com"},
    });
    let mut prepare_headers = headers.clone();
    prepare_headers.insert(CONTENT_TYPE, reqwest::header::HeaderValue::from_static("application/json"));
    prepare_headers.insert(ACCEPT, reqwest::header::HeaderValue::from_static("application/json"));
    let prepare_request = http
        .post(endpoint("/backend-api/f/conversation/prepare")?)
        .headers(prepare_headers)
        .timeout(PREPARE_TIMEOUT)
        .body(prepare_body.to_string());
    let prepare = send_with_cancel(prepare_request.send(), cancel).await?;
    if !prepare.status().is_success() {
        let status = prepare.status().as_u16();
        let detail: String = prepare.text().await.unwrap_or_default().chars().take(200).collect();
        return Err(Error::Message(format!("ChatGPT prepare failed (HTTP {status}) {detail}")));
    }
    let prepare_json: Value = prepare.json().await.unwrap_or(Value::Null);
    let conduit_token = prepare_json["conduit_token"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();

    let create_time = chrono::Utc::now().timestamp_millis() as f64 / 1000.0;
    let conversation_body = json!({
        "action": "next",
        "messages": [{
            "id": Uuid::new_v4().to_string(),
            "author": {"role": "user"},
            "create_time": create_time,
            "content": {"content_type": "text", "parts": [prompt]},
            "metadata": {"serialization_metadata": {"custom_symbol_offsets": []}},
        }],
        "parent_message_id": Uuid::new_v4().to_string(),
        "model": "auto",
        "client_prepare_state": "sent",
        "timezone_offset_min": 0,
        "timezone": "UTC",
        "conversation_mode": {"kind": "primary_assistant"},
        "enable_message_followups": true,
        "supports_buffering": true,
        "supported_encodings": ["v1"],
        "client_contextual_info": {"app_name": "chatgpt.com"},
        "force_parallel_switch": "auto",
    });
    let mut conversation_headers = headers;
    conversation_headers.insert(CONTENT_TYPE, reqwest::header::HeaderValue::from_static("application/json"));
    conversation_headers.insert(ACCEPT, reqwest::header::HeaderValue::from_static("text/event-stream"));
    conversation_headers.insert("x-conduit-token", secret_header(&conduit_token)?);
    conversation_headers.insert("x-oai-turn-trace-id", secret_header(&Uuid::new_v4().to_string())?);
    let conversation_request = http
        .post(endpoint("/backend-api/f/conversation")?)
        .headers(conversation_headers)
        .timeout(CONVERSATION_TIMEOUT)
        .body(conversation_body.to_string());
    let conversation = send_with_cancel(conversation_request.send(), cancel).await?;
    if !conversation.status().is_success() {
        return Err(Error::Message(format!(
            "ChatGPT conversation failed (HTTP {})",
            conversation.status().as_u16()
        )));
    }
    let sse_text = read_sse(conversation, MAX_SSE_BYTES, SSE_DEADLINE, cancel).await;
    let Some(conversation_id) = extract_conversation_id(&sse_text) else {
        return Err(Error::Message("ChatGPT conversation produced no conversation id".into()));
    };

    let mut poll_headers = auth_headers(&[], access_token, user_agent, cookie)?;
    poll_headers.insert(ACCEPT, reqwest::header::HeaderValue::from_static("application/json"));
    let started = Instant::now();
    while started.elapsed() <= POLL_TIMEOUT {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::Message("Request aborted".into()));
        }
        let poll = async {
            let url = endpoint(&format!("/backend-api/conversation/{conversation_id}")).ok()?;
            let request = http
                .get(url)
                .headers(poll_headers.clone())
                .timeout(POLL_REQUEST_TIMEOUT);
            match send_with_cancel(request.send(), cancel).await {
                Ok(response) => Some(response),
                Err(_) => None,
            }
        };
        let response = poll.await;
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::Message("Request aborted".into()));
        }
        match response {
            Some(response) if response.status().is_success() => {
                let document: Option<Value> = response.json().await.ok();
                if let Some(document) = document
                    && let Some(finished) = finished_assistant_text(&document)
                {
                    if finished.text.trim().is_empty() && !finished.error_text.is_empty() {
                        let detail: String = finished.error_text.chars().take(200).collect();
                        return Err(Error::Message(format!("ChatGPT refused the turn: {detail}")));
                    }
                    if !prepared.has_tools {
                        tracing::debug!("CGPT-WEB chat turn complete ({} chars)", finished.text.chars().count());
                    }
                    return Ok(TurnResult {
                        text: finished.text,
                        has_tools: prepared.has_tools,
                        requested_tools: prepared.requested_tools.clone(),
                        nonce: prepared.nonce.clone(),
                    });
                }
            }
            Some(response) => {
                tracing::debug!("CGPT-WEB conversation poll status {}, retrying", response.status().as_u16());
            }
            None => {
                tracing::debug!("CGPT-WEB conversation poll status network, retrying");
            }
        }
        sleep_cancellable(POLL_INTERVAL, cancel).await?;
    }
    Err(Error::Message("ChatGPT chat turn timed out".into()))
}
