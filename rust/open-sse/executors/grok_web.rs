// Grok Web chat executor (port of grok-web.js + grok-web-tools.js + grokTlsClient.js).
mod tools;

use super::{NetworkPolicy, TransportError, lookup};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use futures_util::Stream;
use reqwest::{Response, Url, header::{HeaderMap, HeaderValue, CONTENT_TYPE}};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Map, Value, json};
use std::time::Duration;
use tools::{ToolRegistry, build_grok_message, build_tool_registry, has_open_tool_call_markup,
    map_native_tool_card, parse_client_tool_call_markup};
use uuid::Uuid;

pub(super) const ID: &str = "grok-web";
pub(super) const ENDPOINT: &str = "https://grok.com/rest/app-chat/conversations/new";
const USER_AGENT: &str = crate::open_sse::browser::tls::GROK_TLS_USER_AGENT;
const GROK_MODEL: &str = "grok-4-1-thinking-1129";
const TURN_TIMEOUT: Duration = Duration::from_millis(120_000);
const SSE_DONE: &[u8] = b"data: [DONE]\n\n";

struct ModelInfo {
    model_mode: &'static str,
    thinking: bool,
}

fn model_info(model: &str) -> ModelInfo {
    let (model_mode, thinking) = match model {
        "grok-3" | "grok-4" | "grok-4.1-fast" => ("MODEL_MODE_FAST", false),
        "grok-3-mini" | "grok-4-mini" | "grok-4.1-mini" => ("MODEL_MODE_GROK_4_1_MINI_THINKING", true),
        "grok-3-thinking" | "grok-4-thinking" | "grok-4.1-thinking" => ("MODEL_MODE_GROK_4_1_THINKING", true),
        "grok-4-heavy" | "grok-4.1-expert" => ("MODEL_MODE_EXPERT", true),
        "grok-4.2" | "grok-4.20" | "grok-4.20-beta" => ("MODEL_MODE_GROK_420", false),
        _ => ("MODEL_MODE_FAST", false),
    };
    ModelInfo { model_mode, thinking }
}

fn known_non_llm(model: &str) -> bool {
    lookup(ID).and_then(|entry| entry.models).is_some_and(|models| {
        models.iter().any(|m| m.id == model && m.kind != "llm")
    })
}

fn js_str(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(v) => v.clone(),
        Value::Array(items) => items.iter().map(|v| match v {
            Value::Null => String::new(), _ => js_str(v),
        }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn js_opt_str(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".into(), js_str)
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64() != Some(0.0),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    let rng = SystemRandom::new();
    if rng.fill(&mut buf).is_err() {
        for chunk in buf.chunks_mut(16) {
            let uuid = *Uuid::new_v4().as_bytes();
            chunk.copy_from_slice(&uuid[..chunk.len()]);
        }
    }
    buf
}

fn random_string(length: usize, alphanumeric: bool) -> String {
    let chars: &[u8] = if alphanumeric { b"abcdefghijklmnopqrstuvwxyz0123456789" } else { b"abcdefghijklmnopqrstuvwxyz" };
    let bytes = random_bytes(length);
    bytes.iter().map(|b| chars[*b as usize % chars.len()] as char).collect()
}

fn random_hex(bytes: usize) -> String {
    random_bytes(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn statsig_id() -> String {
    let msg = if random_bytes(1)[0] < 128 {
        format!("x1:TypeError: Cannot read properties of null (reading 'children[\"{}\"]')", random_string(5, true))
    } else {
        format!("x1:TypeError: Cannot read properties of undefined (reading '{}')", random_string(10, false))
    };
    STANDARD.encode(msg.as_bytes())
}

fn ascii_prefix_eq(value: &str, prefix: &[u8]) -> bool {
    value.as_bytes().get(..prefix.len()).is_some_and(|b| b.eq_ignore_ascii_case(prefix))
}

fn strip_cookie_input_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() { return String::new(); }
    let without_bearer = if ascii_prefix_eq(trimmed, b"bearer")
        && trimmed.as_bytes().get(6).is_some_and(u8::is_ascii_whitespace)
    {
        trimmed[6..].trim_start()
    } else { trimmed };
    if ascii_prefix_eq(without_bearer, b"cookie:") {
        without_bearer[7..].trim().to_string()
    } else { without_bearer.to_string() }
}

fn extract_cookie_value(raw: &str, cookie_name: &str) -> String {
    let trimmed = strip_cookie_input_prefix(raw);
    if trimmed.is_empty() { return String::new(); }
    if trimmed.contains(';') {
        let prefix = format!("{cookie_name}=");
        for part in trimmed.split(';') {
            let segment = part.trim_start();
            if let Some(rest) = segment.strip_prefix(&prefix) {
                let value: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
                return value;
            }
        }
        return String::new();
    }
    let prefix = format!("{cookie_name}=");
    if let Some(rest) = trimmed.strip_prefix(&prefix) { return rest.to_string(); }
    trimmed
}

fn has_cookie_pair(raw: &str, name: &str) -> bool {
    let mut from = 0;
    while let Some(rel) = raw[from..].find(name) {
        let pos = from + rel;
        let starts = pos == 0 || raw[..pos].trim_end().ends_with(';');
        if starts && raw[pos + name.len()..].starts_with('=') { return true; }
        from = pos + name.len().max(1);
    }
    false
}

fn build_grok_cookie_header(raw: &str) -> String {
    let sso = extract_cookie_value(raw, "sso");
    if sso.is_empty() { return String::new(); }
    let mut parts = vec![format!("sso={sso}")];
    for name in ["sso-rw", "cf_clearance", "__cf_bm"] {
        if has_cookie_pair(raw, name) {
            let value = extract_cookie_value(raw, name);
            if !value.is_empty() { parts.push(format!("{name}={value}")); }
        }
    }
    parts.join("; ")
}

fn parse_openai_messages(messages: &[Value]) -> String {
    let mut extracted: Vec<(String, String)> = Vec::new();
    for msg in messages {
        // JS: String(msg.role || "user") — falsy roles fall back, others coerce.
        let role_raw = if js_truthy(&msg["role"]) { js_str(&msg["role"]) } else { "user".to_string() };
        let mut role = role_raw;
        if role == "developer" { role = "system".into(); }
        let content = match &msg["content"] {
            Value::String(s) => s.clone(),
            Value::Array(parts) => parts.iter()
                .filter(|part| part["type"].as_str() == Some("text"))
                .map(|part| match part.get("text") {
                    Some(Value::Null) | None => String::new(),
                    Some(value) if js_truthy(value) => js_str(value),
                    Some(_) => String::new(),
                })
                .collect::<Vec<_>>().join(" "),
            _ => String::new(),
        };
        if content.trim().is_empty() { continue; }
        extracted.push((role, content));
    }
    let last_user_idx = extracted.iter().rposition(|(role, _)| role == "user");
    extracted.iter().enumerate().map(|(i, (role, text))| {
        if Some(i) == last_user_idx { text.clone() } else { format!("{role}: {text}") }
    }).collect::<Vec<_>>().join("\n\n")
}

fn parse_ndjson(data: &[u8]) -> Vec<Value> {
    let mut events = Vec::new();
    for raw_line in data.split(|b| *b == b'\n') {
        let line = String::from_utf8_lossy(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            events.push(value);
        }
    }
    events
}

#[allow(dead_code)]
enum ExtractChunk {
    Error(String),
    Thinking(Value),
    ToolCard { card: Value, card_id: Option<Value>, fingerprint: Value, response_id: Value },
    FullMessage { message: Value, fingerprint: Value, response_id: Value },
    Delta { token: Value, fingerprint: Value, response_id: Value },
    Done { fingerprint: Value, response_id: Value },
}

struct ExtractState {
    fingerprint: Value,
    response_id: Value,
    think_opened: bool,
}

impl ExtractState {
    fn new() -> Self {
        Self { fingerprint: json!(""), response_id: json!(""), think_opened: false }
    }

    fn feed(&mut self, event: &Value, is_thinking_model: bool) -> Vec<ExtractChunk> {
        let mut out = Vec::new();
        if js_truthy(&event["error"]) {
            let message = match event["error"].get("message") {
                Some(value) if js_truthy(value) => js_str(value),
                _ => format!("Grok error: {}", js_opt_str(event["error"].get("code"))),
            };
            out.push(ExtractChunk::Error(message));
            return out;
        }
        let resp = &event["result"]["response"];
        if !js_truthy(resp) { return out; }
        if !js_truthy(&self.fingerprint) && let Some(hash) = resp.get("llmInfo").and_then(|v| v.get("modelHash"))
            && js_truthy(hash)
        {
            self.fingerprint = hash.clone();
        }
        if let Some(id) = resp.get("responseId").filter(|v| js_truthy(v)) {
            self.response_id = id.clone();
        }
        if let Some(card) = resp.get("toolUsageCard").filter(|v| js_truthy(v)) {
            out.push(ExtractChunk::ToolCard {
                card: card.clone(),
                card_id: resp.get("toolUsageCardId").cloned(),
                fingerprint: self.fingerprint.clone(),
                response_id: self.response_id.clone(),
            });
            return out;
        }
        if let Some(mr) = resp.get("modelResponse").filter(|v| js_truthy(v)) {
            let message = mr.get("message").filter(|v| js_truthy(v));
            if self.think_opened && is_thinking_model {
                if let Some(message) = message {
                    out.push(ExtractChunk::Thinking(message.clone()));
                }
                self.think_opened = false;
            }
            if let Some(message) = message {
                out.push(ExtractChunk::FullMessage {
                    message: message.clone(),
                    fingerprint: self.fingerprint.clone(),
                    response_id: self.response_id.clone(),
                });
            }
            if let Some(hash) = mr.get("metadata").and_then(|v| v.get("llm_info"))
                .and_then(|v| v.get("modelHash")).filter(|v| js_truthy(v))
            {
                self.fingerprint = hash.clone();
            }
            return out;
        }
        if let Some(token) = resp.get("token").filter(|v| !v.is_null()) {
            out.push(ExtractChunk::Delta {
                token: token.clone(),
                fingerprint: self.fingerprint.clone(),
                response_id: self.response_id.clone(),
            });
        }
        out
    }
}

fn extract_content(events: &[Value], is_thinking_model: bool) -> Vec<ExtractChunk> {
    let mut out = Vec::new();
    let mut state = ExtractState::new();
    for event in events {
        let chunks = state.feed(event, is_thinking_model);
        let had_error = chunks.iter().any(|chunk| matches!(chunk, ExtractChunk::Error(_)));
        out.extend(chunks);
        if had_error { return out; }
    }
    out.push(ExtractChunk::Done { fingerprint: state.fingerprint, response_id: state.response_id });
    out
}

fn fingerprint_or_null(fp: &Value) -> Value {
    if js_truthy(fp) { fp.clone() } else { Value::Null }
}

fn chunk_frame(id: &str, created: i64, model: &str, fp: &Value, delta: Value, finish: Option<&str>) -> Bytes {
    let finish = finish.map_or(Value::Null, |s| json!(s));
    let value = json!({
        "id": id, "object": "chat.completion.chunk", "created": created, "model": model,
        "system_fingerprint": fingerprint_or_null(fp),
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": null}],
    });
    Bytes::from(format!("data: {value}\n\n"))
}

fn merge_tool_call(index: usize, call: &Value) -> Value {
    let mut map = Map::new();
    map.insert("index".into(), json!(index));
    if let Some(obj) = call.as_object() {
        for (k, v) in obj {
            map.insert(k.clone(), v.clone());
        }
    }
    Value::Object(map)
}

fn build_streaming_response(
    events: Vec<Value>, model: String, cid: String, created: i64, is_thinking: bool, registry: ToolRegistry,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send {
    let events_result = extract_content(&events, is_thinking);
    async_stream::stream! {
        yield Ok(chunk_frame(&cid, created, &model, &Value::Null, json!({"role": "assistant"}), None));
        let mut fp = json!("");
        let mut pending = String::new();
        let mut holding = false;
        let mut tool_calls: Vec<Value> = Vec::new();
        let mut events_iter = events_result.into_iter();
        while let Some(chunk) = events_iter.next() {
            match chunk {
                ExtractChunk::Done { fingerprint, .. } => {
                    if js_truthy(&fingerprint) { fp = fingerprint; }
                    break;
                }
                ExtractChunk::Error(error) => {
                    yield Ok(chunk_frame(&cid, created, &model, &fp, json!({"content": format!("[Error: {error}]")}), None));
                    break;
                }
                ExtractChunk::Thinking(thinking) => {
                    yield Ok(chunk_frame(&cid, created, &model, &fp, json!({"reasoning_content": thinking}), None));
                    continue;
                }
                ExtractChunk::ToolCard { card, card_id, fingerprint, .. } => {
                    if js_truthy(&fingerprint) { fp = fingerprint; }
                    if let Some(call) = map_native_tool_card(&card, card_id.as_ref(), &registry) {
                        tool_calls.push(call);
                    }
                    continue;
                }
                ExtractChunk::FullMessage { message, fingerprint, .. } => {
                    if js_truthy(&fingerprint) { fp = fingerprint; }
                    if registry.enabled { pending = js_str(&message); }
                    continue;
                }
                ExtractChunk::Delta { token, fingerprint, .. } => {
                    if js_truthy(&fingerprint) { fp = fingerprint; }
                    if !js_truthy(&token) { continue; }
                    if registry.enabled {
                        pending.push_str(&js_str(&token));
                        if has_open_tool_call_markup(&pending) { holding = true; continue; }
                        if holding { continue; }
                        let count = pending.chars().count();
                        let keep = count.min(12);
                        let split_chars = count - keep;
                        let split_byte = pending.char_indices().nth(split_chars).map_or(pending.len(), |(i, _)| i);
                        let flush = pending[..split_byte].to_string();
                        if !flush.is_empty() {
                            yield Ok(chunk_frame(&cid, created, &model, &fp, json!({"content": flush}), None));
                        }
                        pending = pending[split_byte..].to_string();
                    } else {
                        yield Ok(chunk_frame(&cid, created, &model, &fp, json!({"content": token}), None));
                    }
                }
            }
        }
        let markup_calls = if registry.enabled { parse_client_tool_call_markup(&pending, &registry) } else { None };
        let calls = markup_calls.or_else(|| (!tool_calls.is_empty()).then_some(tool_calls));
        if let Some(calls) = calls.filter(|c| !c.is_empty()) {
            for (i, call) in calls.iter().enumerate() {
                let delta = json!({"tool_calls": [merge_tool_call(i, call)]});
                yield Ok(chunk_frame(&cid, created, &model, &fp, delta, None));
            }
            yield Ok(chunk_frame(&cid, created, &model, &fp, json!({}), Some("tool_calls")));
        } else {
            if !pending.is_empty() {
                yield Ok(chunk_frame(&cid, created, &model, &fp, json!({"content": pending}), None));
            }
            yield Ok(chunk_frame(&cid, created, &model, &fp, json!({}), Some("stop")));
        }
        yield Ok(Bytes::from_static(SSE_DONE));
    }
}

fn strip_tool_call_markup(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(open) = rest.find("<tool_call>") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + "<tool_call>".len()..];
        let Some(close) = after_open.find("</tool_call>") else {
            out.push_str(&rest[open..]);
            return out;
        };
        rest = &after_open[close + "</tool_call>".len()..];
    }
    out.push_str(rest);
    out
}

fn build_non_streaming_response(
    events: &[Value], model: &str, cid: &str, created: i64, is_thinking: bool, registry: &ToolRegistry,
) -> Result<Response, TransportError> {
    let mut full_content = String::new();
    let mut fingerprint = json!("");
    let mut thinking_parts: Vec<Value> = Vec::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    for chunk in extract_content(events, is_thinking) {
        match chunk {
            ExtractChunk::Done { fingerprint: fp, .. } => {
                if js_truthy(&fp) { fingerprint = fp; }
                break;
            }
            ExtractChunk::Error(error) => {
                return error_json(502, &error, "upstream_error", Some("GROK_ERROR"), false);
            }
            ExtractChunk::Thinking(thinking) => {
                thinking_parts.push(thinking);
            }
            ExtractChunk::ToolCard { card, card_id, fingerprint: fp, .. } => {
                if js_truthy(&fp) { fingerprint = fp; }
                if let Some(call) = map_native_tool_card(&card, card_id.as_ref(), registry) {
                    tool_calls.push(call);
                }
            }
            ExtractChunk::FullMessage { message, fingerprint: fp, .. } => {
                if js_truthy(&fp) { fingerprint = fp; }
                if js_truthy(&message) { full_content = js_str(&message); }
            }
            ExtractChunk::Delta { token, fingerprint: fp, .. } => {
                if js_truthy(&fp) { fingerprint = fp; }
                if js_truthy(&token) { full_content.push_str(&js_str(&token)); }
            }
        }
    }
    let mut msg = Map::new();
    msg.insert("role".into(), json!("assistant"));
    msg.insert("content".into(), json!(full_content));
    if !thinking_parts.is_empty() {
        let thinking = thinking_parts.iter().map(js_str).collect::<Vec<_>>().join("\n");
        msg.insert("reasoning_content".into(), json!(thinking));
    }
    let markup_calls = if registry.enabled { parse_client_tool_call_markup(&full_content, registry) } else { None };
    let calls = markup_calls.or_else(|| (!tool_calls.is_empty()).then_some(tool_calls));
    let mut finish_reason = "stop";
    if let Some(calls) = calls.filter(|c| !c.is_empty()) {
        msg.insert("content".into(), json!(strip_tool_call_markup(&full_content).trim()));
        msg.insert("tool_calls".into(), Value::Array(calls));
        finish_reason = "tool_calls";
    }
    let prompt_tokens = full_content.encode_utf16().count().div_ceil(4);
    let completion_tokens = prompt_tokens;
    let body = json!({
        "id": cid, "object": "chat.completion", "created": created, "model": model,
        "system_fingerprint": fingerprint_or_null(&fingerprint),
        "choices": [{"index": 0, "message": Value::Object(msg), "finish_reason": finish_reason, "logprobs": null}],
        "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens, "total_tokens": prompt_tokens + completion_tokens},
    });
    json_response(200, body)
}

fn json_response(status: u16, body: Value) -> Result<Response, TransportError> {
    http::Response::builder().status(status).header(CONTENT_TYPE, "application/json")
        .body(body.to_string()).map(Response::from).map_err(|_| TransportError::InvalidRequest)
}

fn error_json(status: u16, message: &str, kind: &str, code: Option<&str>, original: bool) -> Result<Response, TransportError> {
    let mut error = Map::new();
    error.insert("message".into(), json!(message));
    error.insert("type".into(), json!(kind));
    if let Some(code) = code { error.insert("code".into(), json!(code)); }
    let mut response = json_response(status, json!({"error": Value::Object(error)}))?;
    if original {
        let status_code = response.status();
        response.extensions_mut().insert(status_code);
    }
    Ok(response)
}

fn invalid_request(message: &str) -> Result<Response, TransportError> {
    error_json(400, message, "invalid_request", None, false)
}

fn is_cloudflare_challenge(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("just a moment") || lower.contains("attention required") || lower.contains("cf-mitigated")
}

enum GrokFetchError {
    Transport(TransportError),
    Network(String),
}

async fn grok_post(
    url: &Url, headers: HeaderMap, body: &Value, policy: &NetworkPolicy<'_>,
) -> Result<(u16, HeaderMap, Bytes), GrokFetchError> {
    let payload = serde_json::to_vec(body).map_err(|_| GrokFetchError::Transport(TransportError::InvalidRequest))?;
    let future = crate::open_sse::browser::tls::request(
        reqwest::Method::POST, url, &headers, Some(&payload), policy,
    );
    let result = match tokio::time::timeout(TURN_TIMEOUT, future).await {
        Ok(result) => result,
        Err(_) => return Err(GrokFetchError::Network("request timed out".into())),
    };
    let response = match result {
        Ok(response) => response,
        Err(error) => return Err(GrokFetchError::Network(error.message)),
    };
    let mut received = HeaderMap::new();
    for (name, value) in response.headers {
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            received.append(name, value);
        }
    }
    Ok((response.status, received, Bytes::from(response.body)))
}

// Dispatch: credentials.provider == ID, credentials.authType == "cookie", registry id/format/endpoint match, llm model.
pub(super) async fn execute(
    model: &str, body: Value, stream: bool, credentials: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let entry = lookup(ID).ok_or(TransportError::UnsupportedProvider)?;
    if entry.endpoint != ENDPOINT || entry.category != "webCookie" || entry.format != ID
        || credentials["provider"] != ID || credentials["authType"] != "cookie"
    {
        return Err(TransportError::InvalidDestination);
    }
    if known_non_llm(model) { return Err(TransportError::InvalidRequest); }
    let Some(messages) = body["messages"].as_array().filter(|m| !m.is_empty()) else {
        return invalid_request("Missing or empty messages array");
    };
    let model_owned = model.to_owned();
    let info = model_info(model);
    let registry = build_tool_registry(&body);
    let tool_choice = body.get("tool_choice").unwrap_or(&Value::Null);
    let message = if registry.enabled {
        build_grok_message(messages, &registry, tool_choice)
    } else {
        parse_openai_messages(messages)
    };
    if message.trim().is_empty() { return invalid_request("Empty query after processing"); }

    let payload = json!({
        "temporary": true, "modelName": GROK_MODEL, "modelMode": info.model_mode, "message": message,
        "fileAttachments": [], "imageAttachments": [],
        "disableSearch": false, "enableImageGeneration": false, "returnImageBytes": false,
        "returnRawGrokInXaiRequest": false, "enableImageStreaming": false, "imageGenerationCount": 0,
        "forceConcise": false, "toolOverrides": {}, "enableSideBySide": true, "sendFinalMetadata": true,
        "isReasoning": false, "disableTextFollowUps": false, "disableMemory": true,
        "forceSideBySide": false, "isAsyncChat": false, "disableSelfHarmShortCircuit": false,
        "deviceEnvInfo": {
            "darkModeEnabled": false, "devicePixelRatio": 2,
            "screenWidth": 2056, "screenHeight": 1329, "viewportWidth": 2056, "viewportHeight": 1083,
        },
    });
    let trace_id = random_hex(16);
    let span_id = random_hex(8);
    let mut headers = HeaderMap::new();
    let set = |headers: &mut HeaderMap, key: &'static str, value: String| -> Result<(), TransportError> {
        let val = HeaderValue::from_str(&value).map_err(|_| TransportError::InvalidRequest)?;
        headers.insert(key, val);
        Ok(())
    };
    set(&mut headers, "Accept", "*/*".into())?;
    // reqwest here has no decompression features, so identity keeps NDJSON readable.
    set(&mut headers, "Accept-Encoding", "identity".into())?;
    set(&mut headers, "Accept-Language", "en-US,en;q=0.9".into())?;
    set(&mut headers, "Baggage", "sentry-environment=production,sentry-release=d6add6fb0460641fd482d767a335ef72b9b6abb8,sentry-public_key=b311e0f2690c81f25e2c4cf6d4f7ce1c".into())?;
    set(&mut headers, "Cache-Control", "no-cache".into())?;
    set(&mut headers, "Content-Type", "application/json".into())?;
    set(&mut headers, "Origin", "https://grok.com".into())?;
    set(&mut headers, "Pragma", "no-cache".into())?;
    set(&mut headers, "Referer", "https://grok.com/".into())?;
    set(&mut headers, "Sec-Ch-Ua", "\"Chromium\";v=\"146\", \"Not(A:Brand\";v=\"24\"".into())?;
    set(&mut headers, "Sec-Ch-Ua-Mobile", "?0".into())?;
    set(&mut headers, "Sec-Ch-Ua-Platform", "\"macOS\"".into())?;
    set(&mut headers, "Sec-Fetch-Dest", "empty".into())?;
    set(&mut headers, "Sec-Fetch-Mode", "cors".into())?;
    set(&mut headers, "Sec-Fetch-Site", "same-origin".into())?;
    set(&mut headers, "User-Agent", USER_AGENT.into())?;
    set(&mut headers, "x-statsig-id", statsig_id())?;
    set(&mut headers, "Browser-Id", Uuid::new_v4().to_string())?;
    set(&mut headers, "x-xai-request-id", Uuid::new_v4().to_string())?;
    set(&mut headers, "traceparent", format!("00-{trace_id}-{span_id}-00"))?;
    if let Some(raw_cookie) = credentials["apiKey"].as_str().filter(|s| !s.is_empty()) {
        let cookie = build_grok_cookie_header(raw_cookie);
        if !cookie.is_empty() {
            let mut value = HeaderValue::from_str(&cookie)
                .map_err(|_| TransportError::InvalidRequest)?;
            value.set_sensitive(true);
            headers.insert("Cookie", value);
        }
    }
    let url = Url::parse(ENDPOINT).map_err(|_| TransportError::InvalidDestination)?;
    let (status, _, bytes) = match grok_post(&url, headers, &payload, policy).await {
        Ok(result) => result,
        Err(GrokFetchError::Transport(err)) => return Err(err),
        Err(GrokFetchError::Network(err)) => {
            let message = if err == crate::open_sse::browser::tls::CLOUDFLARE_MESSAGE {
                err
            } else {
                format!("Grok connection failed: {err}")
            };
            return error_json(502, &message, "upstream_error", None, false);
        }
    };
    if !(200..300).contains(&status) {
        let text = String::from_utf8_lossy(&bytes);
        let err_msg = if is_cloudflare_challenge(&text) {
            "Grok returned a Cloudflare challenge — cf_clearance in the pasted Cookie header no longer matches this machine. Re-copy the full Cookie header from a logged-in grok.com browser on this machine.".to_string()
        } else if status == 401 || status == 403 {
            "Grok auth failed — SSO cookie may be expired. Re-paste your sso cookie value from grok.com.".to_string()
        } else if status == 429 {
            "Grok rate limited. Wait a moment and retry, or rotate cookies.".to_string()
        } else {
            format!("Grok returned HTTP {status}")
        };
        let code = format!("HTTP_{status}");
        return error_json(status, &err_msg, "upstream_error", Some(code.as_str()), true);
    }
    let cid = format!("chatcmpl-grok-{}", &Uuid::new_v4().to_string()[..12]);
    let created = chrono::Utc::now().timestamp();
    let events = parse_ndjson(&bytes);
    if stream {
        // Move owned copies into the stream so nothing borrows the stack frame.
        let output = build_streaming_response(events, model_owned.clone(), cid.clone(), created, info.thinking, registry);
        http::Response::builder().header(CONTENT_TYPE, "text/event-stream")
            .header("cache-control", "no-cache").header("x-accel-buffering", "no")
            .body(reqwest::Body::wrap_stream(output))
            .map(Response::from).map_err(|_| TransportError::InvalidRequest)
    } else {
        build_non_streaming_response(&events, &model_owned, &cid, created, info.thinking, &registry)
    }
}
