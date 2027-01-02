// DeepSeek Web chat executor (port of deepseek-web.js + deepseek-web/* + translator helpers).
mod done_terminator;
mod pow;
mod stream_format;
mod tools;

use super::{NetworkPolicy, TransportError, lookup};
use bytes::Bytes;
use done_terminator::{DEEPSEEK_FINISHED_DRAIN, FinishOnce, FinishedDrainScheduler};
use futures_util::Stream;
use reqwest::{Method, Response, Url, header::{AUTHORIZATION, CONTENT_TYPE, COOKIE, HeaderMap, HeaderValue}};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;
use stream_format::{append_search_citations, format_stream_content, is_search_model, is_thinking_model};
use tools::ToolContext;
use uuid::Uuid;

pub(super) const ID: &str = "deepseek-web";
pub(super) const BASE: &str = "https://chat.deepseek.com";
pub(super) const ENDPOINT: &str = "https://chat.deepseek.com/api/v0/chat/completion";
const USERS_CURRENT: &str = "https://chat.deepseek.com/api/v0/users/current";
const CREATE_SESSION: &str = "https://chat.deepseek.com/api/v0/chat_session/create";
const DELETE_SESSION: &str = "https://chat.deepseek.com/api/v0/chat_session/delete";
const DEFAULT_AUTO_HISTORY_WINDOW: usize = 20;
const CACHE_MAX_SIZE: usize = 100;
const HTTP_TIMEOUT: Duration = Duration::from_millis(300_000);
const SSE_DONE: &[u8] = b"data: [DONE]\n\n";
const CLIENT_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

struct TokenEntry {
    access_token: String,
    expires_at: i64,
}

static TOKEN_CACHE: Mutex<VecDeque<(String, TokenEntry)>> = Mutex::new(VecDeque::new());
static SESSION_CACHE: Mutex<VecDeque<(String, String)>> = Mutex::new(VecDeque::new());

fn now_secs() -> i64 { chrono::Utc::now().timestamp() }

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64() != Some(0.0),
        Value::String(v) => !v.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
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

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    if ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut buf).is_err() {
        for chunk in buf.chunks_mut(16) {
            let uuid = *Uuid::new_v4().as_bytes();
            chunk.copy_from_slice(&uuid[..chunk.len()]);
        }
    }
    buf
}

fn random_base36(len: usize) -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    random_bytes(len).iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

fn fake_cookie() -> String {
    let ts = chrono::Utc::now().timestamp_millis();
    let hex: String = random_bytes(18).iter().map(|b| char::from_digit((b & 0x0f) as u32, 16).unwrap_or('0')).collect();
    format!("intercom-HWWAFSESTIME={ts}; HWWAFSESID={hex}; Hm_lvt_{}={}; _frid={}",
        Uuid::new_v4(), ts / 1000, Uuid::new_v4())
}

fn set_header(headers: &mut HeaderMap, key: &'static str, value: HeaderValue) -> Result<(), TransportError> {
    headers.insert(key, value);
    Ok(())
}

fn fake_headers() -> Result<HeaderMap, TransportError> {
    let mut headers = HeaderMap::new();
    let static_headers: [(&'static str, &'static str); 9] = [
        ("Accept", "*/*"),
        // reqwest here has no decompression features, so identity keeps SSE readable.
        ("Accept-Encoding", "identity"),
        ("Accept-Language", "en-US,en;q=0.9"),
        ("Origin", BASE),
        ("Referer", "https://chat.deepseek.com/"),
        ("X-Client-Bundle-Id", "com.deepseek.chat"),
        ("X-Client-Locale", "en-US"),
        ("X-Client-Platform", "web"),
        ("X-Client-Version", "2.0.0"),
    ];
    for (key, value) in static_headers {
        set_header(&mut headers, key, HeaderValue::from_static(value))?;
    }
    headers.insert("User-Agent", HeaderValue::from_static(CLIENT_UA));
    Ok(headers)
}

fn bearer(token: &str) -> Result<HeaderValue, TransportError> {
    let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| TransportError::InvalidRequest)?;
    value.set_sensitive(true);
    Ok(value)
}

fn cookie_header(value: String) -> Result<HeaderValue, TransportError> {
    let mut header = HeaderValue::from_str(&value).map_err(|_| TransportError::InvalidRequest)?;
    header.set_sensitive(true);
    Ok(header)
}

fn json_header() -> HeaderValue { HeaderValue::from_static("application/json") }

fn token_cache_get(user_token: &str) -> Option<String> {
    let cache = TOKEN_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_secs();
    cache.iter().find_map(|(key, entry)| {
        (key.as_str() == user_token && entry.expires_at > now).then(|| entry.access_token.clone())
    })
}

fn token_cache_set(user_token: &str, access_token: String, expires_at: i64) {
    let mut cache = TOKEN_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= CACHE_MAX_SIZE { cache.pop_front(); }
    if let Some(existing) = cache.iter_mut().find(|(key, _)| key == user_token) {
        existing.1 = TokenEntry { access_token, expires_at };
    } else {
        cache.push_back((user_token.to_string(), TokenEntry { access_token, expires_at }));
    }
}

fn token_cache_delete(user_token: &str) {
    TOKEN_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|(key, _)| key != user_token);
}

fn session_cache_get(user_token: &str) -> Option<String> {
    let cache = SESSION_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.iter().find(|(key, _)| key == user_token).map(|(_, id)| id.clone())
}

fn session_cache_set(user_token: &str, session_id: &str) {
    let mut cache = SESSION_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= CACHE_MAX_SIZE { cache.pop_front(); }
    if let Some(existing) = cache.iter_mut().find(|(key, _)| key == user_token) {
        existing.1 = session_id.to_string();
    } else {
        cache.push_back((user_token.to_string(), session_id.to_string()));
    }
}

fn session_cache_delete(user_token: &str) {
    SESSION_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|(key, _)| key != user_token);
}

pub(super) fn extract_user_token(credentials: &Value) -> Option<String> {
    let raw_value = credentials.get("apiKey").filter(|v| js_truthy(v))
        .or_else(|| credentials.get("accessToken").filter(|v| js_truthy(v)));
    let raw = match raw_value {
        Some(Value::String(s)) if !s.is_empty() => s,
        _ => return None,
    };
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw)
        && let Some(Value::String(value)) = map.get("value")
    {
        return Some(value.clone());
    }
    Some(raw.clone())
}

#[derive(Clone)]
struct OwnedPolicy {
    local_origin: Option<String>,
    proxy: Option<String>,
    unresolved_proxy: bool,
}

impl OwnedPolicy {
    fn from_policy(policy: &NetworkPolicy<'_>) -> Self {
        Self {
            local_origin: policy.local_origin.map(str::to_owned),
            proxy: policy.proxy.map(str::to_owned),
            unresolved_proxy: policy.unresolved_proxy,
        }
    }
    fn borrowed(&self) -> NetworkPolicy<'_> {
        NetworkPolicy {
            local_origin: self.local_origin.as_deref(),
            proxy: self.proxy.as_deref(),
            unresolved_proxy: self.unresolved_proxy,
            ..Default::default()
        }
    }
}

enum ExecError {
    Transport(TransportError),
    Message(String),
}

async fn send_request(
    method: Method, url: &str, headers: HeaderMap, body: Option<Bytes>, policy: &NetworkPolicy<'_>,
) -> Result<Response, ExecError> {
    let parsed = Url::parse(url).map_err(|_| ExecError::Transport(TransportError::InvalidDestination))?;
    let http = crate::open_sse::lib::client(&parsed, policy, true).await.map_err(ExecError::Transport)?;
    let mut request = http.request(method, parsed).headers(headers);
    if let Some(body) = body { request = request.body(body); }
    match tokio::time::timeout(HTTP_TIMEOUT, request.send()).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(err)) => Err(ExecError::Message(err.to_string())),
        Err(_) => Err(ExecError::Message("upstream response headers timed out".into())),
    }
}

async fn read_body(response: Response) -> Result<(u16, HeaderMap, Bytes), ExecError> {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    match tokio::time::timeout(HTTP_TIMEOUT, response.bytes()).await {
        Ok(Ok(bytes)) => Ok((status, headers, bytes)),
        Ok(Err(err)) => Err(ExecError::Message(err.to_string())),
        Err(_) => Err(ExecError::Message("upstream response body timed out".into())),
    }
}

async fn delete_session(access_token: &str, session_id: &str, policy: &NetworkPolicy<'_>) {
    let Ok(headers) = fake_headers() else { return; };
    let mut headers = headers;
    headers.insert(CONTENT_TYPE, json_header());
    let Ok(auth) = bearer(access_token) else { return; };
    headers.insert(AUTHORIZATION, auth);
    let body = json!({"chat_session_id": session_id}).to_string();
    let _ = send_request(Method::POST, DELETE_SESSION, headers, Some(Bytes::from(body)), policy).await;
}

fn spawn_delete(access_token: String, session_id: String, policy: &NetworkPolicy<'_>) {
    let owned = OwnedPolicy::from_policy(policy);
    let Ok(handle) = tokio::runtime::Handle::try_current() else { return; };
    handle.spawn(async move {
        let borrowed = owned.borrowed();
        delete_session(&access_token, &session_id, &borrowed).await;
    });
}

struct DeleteOnDrop {
    active: bool,
    access_token: String,
    session_id: String,
    policy: OwnedPolicy,
}

impl DeleteOnDrop {
    fn new(access_token: String, session_id: String, policy: &NetworkPolicy<'_>) -> Self {
        Self { active: true, access_token, session_id, policy: OwnedPolicy::from_policy(policy) }
    }
}

impl Drop for DeleteOnDrop {
    fn drop(&mut self) {
        if !self.active { return; }
        self.active = false;
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return; };
        let access_token = std::mem::take(&mut self.access_token);
        let session_id = std::mem::take(&mut self.session_id);
        let policy = self.policy.clone();
        handle.spawn(async move {
            let borrowed = policy.borrowed();
            delete_session(&access_token, &session_id, &borrowed).await;
        });
    }
}

async fn cleanup_session(persist: bool, access_token: &str, session_id: &str, policy: &NetworkPolicy<'_>) {
    if !persist { delete_session(access_token, session_id, policy).await; }
}

async fn acquire_access_token(user_token: &str, policy: &NetworkPolicy<'_>) -> Result<String, ExecError> {
    if let Some(token) = token_cache_get(user_token) { return Ok(token); }
    let mut headers = fake_headers().map_err(ExecError::Transport)?;
    headers.insert(AUTHORIZATION, bearer(user_token).map_err(ExecError::Transport)?);
    let response = send_request(Method::GET, USERS_CURRENT, headers, None, policy).await?;
    let (status, _, bytes) = read_body(response).await?;
    if status == 401 || status == 403 {
        return Err(ExecError::Message("Token invalid or expired — get a new userToken from DeepSeek localStorage".into()));
    }
    if !(200..300).contains(&status) {
        return Err(ExecError::Message(format!("users/current HTTP {status}")));
    }
    let json: Value = serde_json::from_slice(&bytes).map_err(|err| ExecError::Message(err.to_string()))?;
    if let Some(code) = json.get("code").filter(|v| js_truthy(v) && v.as_f64() != Some(0.0)) {
        let err_msg = json.get("msg").filter(|v| js_truthy(v)).map(js_str)
            .or_else(|| json["data"].get("biz_msg").filter(|v| js_truthy(v)).map(js_str))
            .unwrap_or_else(|| format!("error code {}", js_str(code)));
        token_cache_delete(user_token);
        return Err(ExecError::Message(format!("DeepSeek rejected token: {err_msg}")));
    }
    let biz = json["data"].get("biz_data").filter(|v| v.is_object())
        .or_else(|| json.get("biz_data").filter(|v| v.is_object()));
    let token = biz.and_then(|b| b.get("token")).filter(|v| js_truthy(v)).map(js_str);
    let Some(access_token) = token else {
        let err_msg = json.get("msg").filter(|v| js_truthy(v)).map(js_str)
            .or_else(|| json["data"].get("biz_msg").filter(|v| js_truthy(v)).map(js_str))
            .unwrap_or_else(|| "Unknown error".into());
        return Err(ExecError::Message(format!("Failed to acquire token: {err_msg}")));
    };
    token_cache_set(user_token, access_token.clone(), now_secs() + 3600);
    Ok(access_token)
}

async fn create_session(access_token: &str, policy: &NetworkPolicy<'_>) -> Result<String, ExecError> {
    let mut headers = fake_headers().map_err(ExecError::Transport)?;
    headers.insert(CONTENT_TYPE, json_header());
    headers.insert(AUTHORIZATION, bearer(access_token).map_err(ExecError::Transport)?);
    headers.insert(COOKIE, cookie_header(fake_cookie()).map_err(ExecError::Transport)?);
    let response = send_request(Method::POST, CREATE_SESSION, headers, Some(Bytes::from_static(b"{}")), policy).await?;
    let (status, _, bytes) = read_body(response).await?;
    if !(200..300).contains(&status) {
        return Err(ExecError::Message(format!("chat_session/create HTTP {status}")));
    }
    let json: Value = serde_json::from_slice(&bytes).map_err(|err| ExecError::Message(err.to_string()))?;
    let biz = json["data"].get("biz_data").filter(|v| js_truthy(v)).or_else(|| json.get("biz_data"));
    let id = biz.and_then(|b| b.get("chat_session")).and_then(|s| s.get("id")).filter(|v| js_truthy(v));
    match id {
        Some(Value::String(id)) if !id.is_empty() => Ok(id.clone()),
        Some(value) => Ok(js_str(value)),
        None => Err(ExecError::Message(format!("No session id: code={}", js_opt_str(json.get("code"))))),
    }
}

struct ModelOptions {
    model_type: &'static str,
    thinking: bool,
    search: bool,
}

fn resolve_model_options(model: &str, body: &Value) -> ModelOptions {
    let m = model.to_lowercase();
    let model_type = if m.contains("pro") || m.contains("expert") { "expert" } else { "default" };
    let thinking = m.contains("r1") || m.contains("think") || m.contains("reason")
        || body["thinking_enabled"] == true || body["thinking"] == true
        || js_truthy(&body["reasoning_effort"]);
    let search = m.contains("search") || body["search_enabled"] == true
        || body["search"] == true || body["web_search"] == true;
    ModelOptions { model_type, thinking, search }
}

async fn request_pow_challenge(access_token: &str, policy: &NetworkPolicy<'_>) -> Result<pow::Challenge, ExecError> {
    let headers = fake_headers().map_err(ExecError::Transport)?;
    pow::request_challenge(access_token, &headers, "/api/v0/chat/completion", policy).await
        .map_err(ExecError::Message)
}

async fn perform_completion(
    access_token: &str, session_id: &str, prompt: &str, options: &ModelOptions,
    ref_file_ids: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, ExecError> {
    let challenge = request_pow_challenge(access_token, policy).await?;
    let pow_answer = pow::solve_pow_answer(&challenge).await.map_err(ExecError::Message)?;
    let mut headers = fake_headers().map_err(ExecError::Transport)?;
    headers.insert(CONTENT_TYPE, json_header());
    headers.insert(AUTHORIZATION, bearer(access_token).map_err(ExecError::Transport)?);
    headers.insert("X-Ds-Pow-Response", HeaderValue::from_str(&pow_answer).map_err(|_| ExecError::Transport(TransportError::InvalidRequest))?);
    let timezone_offset = chrono::Local::now().offset().local_minus_utc();
    headers.insert("X-Client-Timezone-Offset", HeaderValue::from_str(&timezone_offset.to_string()).map_err(|_| ExecError::Transport(TransportError::InvalidRequest))?);
    headers.insert(COOKIE, cookie_header(fake_cookie()).map_err(ExecError::Transport)?);
    let payload = json!({
        "chat_session_id": session_id,
        "parent_message_id": null,
        "model_type": options.model_type,
        "prompt": prompt,
        "ref_file_ids": ref_file_ids.clone(),
        "thinking_enabled": options.thinking,
        "search_enabled": options.search,
        "preempt": false,
    });
    let body = Bytes::from(serde_json::to_vec(&payload).map_err(|_| ExecError::Transport(TransportError::InvalidRequest))?);
    send_request(Method::POST, ENDPOINT, headers, Some(body), policy).await
}

fn error_response(status: u16, message: &str, code: Option<Value>, mark_original: bool) -> Result<Response, TransportError> {
    let code = code.unwrap_or_else(|| json!(format!("HTTP_{status}")));
    let body = json!({"error": {"message": message, "type": "upstream_error", "code": code}});
    let mut response = http::Response::builder().status(status).header(CONTENT_TYPE, "application/json")
        .body(body.to_string()).map(Response::from).map_err(|_| TransportError::InvalidRequest)?;
    if mark_original {
        let original = response.status();
        response.extensions_mut().insert(original);
    }
    Ok(response)
}

fn json_response(status: u16, body: Value) -> Result<Response, TransportError> {
    http::Response::builder().status(status).header(CONTENT_TYPE, "application/json")
        .body(body.to_string()).map(Response::from).map_err(|_| TransportError::InvalidRequest)
}

fn known_non_llm(model: &str) -> bool {
    lookup(ID).and_then(|entry| entry.models).is_some_and(|models| {
        models.iter().any(|m| m.id == model && m.kind != "llm")
    })
}

fn extract_prompt_text(content: &Value) -> String {
    match content {
        Value::Array(items) => items.iter()
            .filter(|item| item["type"] == "text")
            .map(|item| match item.get("text") {
                None | Some(Value::Null) => String::new(),
                Some(value) => js_str(value),
            })
            .collect::<Vec<_>>().join("\n"),
        Value::Null => String::new(),
        value if !js_truthy(value) => String::new(),
        value => js_str(value),
    }
}

fn messages_to_prompt(messages: &[Value], history_window: usize) -> String {
    if messages.is_empty() { return String::new(); }
    let mut system_parts: Vec<String> = Vec::new();
    let mut conversation: Vec<(String, String)> = Vec::new();
    let mut call_names: HashMap<String, String> = HashMap::new();
    let mut last_user_content = String::new();
    for message in messages {
        let text = extract_prompt_text(&message["content"]).trim().to_string();
        let role = message["role"].as_str().unwrap_or("");
        if role == "system" {
            if !text.is_empty() { system_parts.push(text); }
        } else if role == "user" || role == "assistant" {
            if !text.is_empty() { conversation.push((role.to_string(), text.clone())); }
            if role == "user" { last_user_content = text; }
            if let Some(calls) = message["tool_calls"].as_array() {
                for call in calls {
                    if let Some(id) = call.get("id").filter(|v| js_truthy(v))
                        && let Some(name) = call["function"]["name"].as_str()
                    {
                        call_names.insert(js_str(id), name.to_string());
                    }
                }
            }
        } else if role == "tool" && !text.is_empty() {
            let name = message.get("tool_call_id").filter(|v| js_truthy(v))
                .and_then(|id| call_names.get(&js_str(id))).filter(|name| !name.is_empty()).cloned()
                .or_else(|| message.get("name").filter(|v| js_truthy(v)).map(js_str))
                .unwrap_or_else(|| "tool".into());
            conversation.push(("tool".into(), format!("({name}) {text}")));
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !system_parts.is_empty() { parts.push(system_parts.join("\n\n")); }
    let effective = if history_window > 0 { history_window }
        else if conversation.len() > 1 { DEFAULT_AUTO_HISTORY_WINDOW } else { 0 };
    if effective > 0 && conversation.len() > 1 {
        let start = conversation.len().saturating_sub(effective);
        let transcript = conversation[start..].iter().map(|(role, text)| match role.as_str() {
            "assistant" => format!("Assistant: {text}"),
            "tool" => format!("Tool result {text}"),
            _ => format!("User: {text}"),
        }).collect::<Vec<_>>().join("\n\n");
        parts.push(transcript);
    } else if !last_user_content.is_empty() {
        parts.push(last_user_content);
    }
    tools::strip_markdown_images(&parts.join("\n\n"))
}

struct ChunkFrame {
    id: String,
    created: i64,
    model: String,
}

impl ChunkFrame {
    fn with_fingerprint(&self, delta: Value, finish: Option<&str>) -> Bytes {
        let finish = finish.map_or(Value::Null, |s| json!(s));
        Bytes::from(format!("data: {}\n\n", json!({
            "id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model,
            "system_fingerprint": null,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": null}],
        })))
    }
}

fn model_for_stream(model: &str) -> String {
    if model.trim().is_empty() { "deepseek-web".into() } else { model.trim().to_string() }
}

fn update_search_results(results: &mut Vec<Value>, o: Option<&str>, v: &[Value]) {
    if o != Some("BATCH") {
        results.clear();
        results.extend(v.iter().cloned());
        return;
    }
    for op in v {
        let p = op.get("p").filter(|v| js_truthy(v)).map(js_str).unwrap_or_default();
        let Some(suffix) = p.strip_suffix("/cite_index") else { continue };
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) { continue; }
        let Ok(index) = suffix.parse::<usize>() else { continue };
        if let Some(row) = results.get_mut(index) && let Some(map) = row.as_object_mut() {
            map.insert("cite_index".into(), op.get("v").cloned().unwrap_or(Value::Null));
        }
    }
}

fn fragment_type(frag: &Value) -> String {
    match frag.get("type").filter(|v| js_truthy(v)) {
        Some(value) => js_str(value).to_uppercase(),
        None => String::new(),
    }
}

fn apply_fragment_path(current_path: &mut String, frag: &Value) {
    match fragment_type(frag).as_str() {
        "THINK" => *current_path = "thinking".into(),
        "ANSWER" | "RESPONSE" => *current_path = "content".into(),
        _ => {}
    }
}

fn send_v_string(joined: &[Value]) -> String {
    joined.iter().map(|item| match item.get("content") {
        Some(value) if js_truthy(value) => js_str(value),
        _ => String::new(),
    }).collect::<Vec<_>>().join("")
}

struct TransformState {
    frame: ChunkFrame,
    emitted_role: bool,
    current_path: String,
    thinking_model: bool,
    search_results: Vec<Value>,
    finish_once: FinishOnce,
}

enum LineOutcome { Continue, EndStream }

impl TransformState {
    fn new(model: &str) -> Self {
        let ms = chrono::Utc::now().timestamp_millis();
        Self {
            frame: ChunkFrame {
                id: format!("chatcmpl-{ms}-{}", random_base36(6)),
                created: chrono::Utc::now().timestamp(),
                model: model.to_string(),
            },
            emitted_role: false,
            current_path: String::new(),
            thinking_model: is_thinking_model(model),
            search_results: Vec::new(),
            finish_once: FinishOnce::new(),
        }
    }

    fn ensure_role(&mut self, frames: &mut Vec<Bytes>) {
        if !self.emitted_role {
            self.emitted_role = true;
            frames.push(self.frame.with_fingerprint(json!({"role": "assistant", "content": ""}), None));
        }
    }

    fn send_by_path(&mut self, raw: &str, frames: &mut Vec<Bytes>) {
        let text = format_stream_content(raw, &self.frame.model);
        if text.is_empty() { return; }
        self.ensure_role(frames);
        let mut path = self.current_path.clone();
        if path.is_empty() && self.thinking_model { path = "thinking".into(); }
        else if path.is_empty() && is_search_model(&self.frame.model) { path = "content".into(); }
        if path == "thinking" {
            frames.push(self.frame.with_fingerprint(json!({"reasoning_content": text}), None));
        } else {
            frames.push(self.frame.with_fingerprint(json!({"content": text}), None));
        }
    }

    fn finish_stream(&mut self, frames: &mut Vec<Bytes>) {
        if !self.finish_once.run(|| {}) { return; }
        let citations = append_search_citations(&self.search_results, &self.frame.model);
        if !citations.is_empty() {
            self.ensure_role(frames);
            frames.push(self.frame.with_fingerprint(json!({"content": format!("\n\n{citations}")}), None));
        }
        self.ensure_role(frames);
        frames.push(self.frame.with_fingerprint(json!({}), Some("stop")));
        frames.push(Bytes::from_static(SSE_DONE));
    }

    fn handle_fragment(&mut self, frag: &Value, set_path_from_type: bool, frames: &mut Vec<Bytes>) {
        if set_path_from_type { apply_fragment_path(&mut self.current_path, frag); }
        let Some(content) = frag.get("content").and_then(Value::as_str) else { return; };
        if content.is_empty() { return; }
        if !set_path_from_type { apply_fragment_path(&mut self.current_path, frag); }
        let content = content.to_string();
        self.send_by_path(&content, frames);
    }

    fn process_line(&mut self, line: &[u8], frames: &mut Vec<Bytes>, drain: &mut FinishedDrainScheduler) -> LineOutcome {
        let line = String::from_utf8_lossy(line);
        if !line.starts_with("data: ") && !line.starts_with("data:") { return LineOutcome::Continue; }
        let payload = line.strip_prefix("data:").unwrap_or("").trim();
        if payload == "[DONE]" {
            self.finish_stream(frames);
            return LineOutcome::EndStream;
        }
        let Ok(data) = serde_json::from_str::<Value>(payload) else { return LineOutcome::Continue; };
        let p = data.get("p").and_then(Value::as_str);
        let o = data.get("o").and_then(Value::as_str);
        let v = data.get("v").unwrap_or(&Value::Null);
        if v.is_object() && let Some(response) = v.get("response").filter(|r| js_truthy(r)) {
            if response.get("thinking_enabled") == Some(&Value::Bool(true)) { self.current_path = "thinking".into(); }
            else if response.get("thinking_enabled") == Some(&Value::Bool(false)) { self.current_path = "content".into(); }
            if let Some(fragments) = response.get("fragments").and_then(Value::as_array) {
                for frag in fragments { self.handle_fragment(frag, false, frames); }
            }
        }
        if p == Some("response/fragments") {
            match v {
                Value::Array(items) => for frag in items { self.handle_fragment(frag, true, frames); },
                Value::Object(_) => self.handle_fragment(v, true, frames),
                _ => {}
            }
        }
        if p == Some("response") && let Some(items) = v.as_array() {
            for entry in items {
                if entry["p"] == "response" && entry["v"]["thinking_enabled"] == true {
                    self.current_path = "thinking".into();
                }
            }
        }
        if p == Some("response/search_status") { return LineOutcome::Continue; }
        if p == Some("response/search_results") && let Some(items) = v.as_array() {
            update_search_results(&mut self.search_results, o, items);
            return LineOutcome::Continue;
        }
        match v {
            Value::String(text) => self.send_by_path(text, frames),
            Value::Array(items) if p == Some("response") => {
                for entry in items {
                    if let Some(inner) = entry["v"].as_array() {
                        let joined = send_v_string(inner);
                        if !joined.is_empty() { self.send_by_path(&joined, frames); }
                    }
                }
            }
            _ => {}
        }
        if p == Some("response/status") && v.as_str() == Some("FINISHED") {
            drain.schedule_after_drain();
            return LineOutcome::Continue;
        }
        if drain.is_drain_pending() { drain.schedule_after_drain(); }
        LineOutcome::Continue
    }
}

struct CollectState {
    model: String,
    content: String,
    reasoning_content: String,
    current_path: String,
    thinking_model: bool,
    search_results: Vec<Value>,
    saw_finished: bool,
}

impl CollectState {
    fn new(model: &str) -> Self {
        Self {
            model: model.to_string(), content: String::new(), reasoning_content: String::new(),
            current_path: String::new(), thinking_model: is_thinking_model(model),
            search_results: Vec::new(), saw_finished: false,
        }
    }

    fn append_by_path(&mut self, raw: &str) {
        let text = format_stream_content(raw, &self.model);
        if text.is_empty() { return; }
        let mut path = self.current_path.clone();
        if path.is_empty() && self.thinking_model { path = "thinking".into(); }
        else if path.is_empty() && is_search_model(&self.model) { path = "content".into(); }
        if path == "thinking" { self.reasoning_content.push_str(&text); }
        else { self.content.push_str(&text); }
    }

    fn handle_fragment(&mut self, frag: &Value, set_path_from_type: bool) {
        if set_path_from_type { apply_fragment_path(&mut self.current_path, frag); }
        let Some(content) = frag.get("content").and_then(Value::as_str) else { return; };
        if content.is_empty() { return; }
        if !set_path_from_type { apply_fragment_path(&mut self.current_path, frag); }
        let content = content.to_string();
        self.append_by_path(&content);
    }

    fn process_line(&mut self, line: &[u8]) {
        let line = String::from_utf8_lossy(line);
        if !line.starts_with("data: ") && !line.starts_with("data:") { return; }
        let payload = line.strip_prefix("data:").unwrap_or("").trim();
        let Ok(data) = serde_json::from_str::<Value>(payload) else { return; };
        let p = data.get("p").and_then(Value::as_str);
        let o = data.get("o").and_then(Value::as_str);
        let v = data.get("v").unwrap_or(&Value::Null);
        if p == Some("response/status") && v.as_str() == Some("FINISHED") { self.saw_finished = true; }
        if v.is_object() && let Some(response) = v.get("response").filter(|r| js_truthy(r)) {
            if response.get("thinking_enabled") == Some(&Value::Bool(true)) { self.current_path = "thinking".into(); }
            else if response.get("thinking_enabled") == Some(&Value::Bool(false)) { self.current_path = "content".into(); }
            if let Some(fragments) = response.get("fragments").and_then(Value::as_array) {
                for frag in fragments { self.handle_fragment(frag, false); }
            }
        }
        if p == Some("response/fragments") {
            match v {
                Value::Array(items) => for frag in items { self.handle_fragment(frag, true); },
                Value::Object(_) => self.handle_fragment(v, true),
                _ => {}
            }
        }
        if p == Some("response") && let Some(items) = v.as_array() {
            for entry in items {
                if entry["p"] == "response" && entry["v"]["thinking_enabled"] == true {
                    self.current_path = "thinking".into();
                }
            }
        }
        if p == Some("response/search_status") { return; }
        if p == Some("response/search_results") && let Some(items) = v.as_array() {
            update_search_results(&mut self.search_results, o, items);
            return;
        }
        match v {
            Value::String(text) => self.append_by_path(text),
            Value::Array(items) if p == Some("response") => {
                for entry in items {
                    if let Some(inner) = entry["v"].as_array() {
                        let joined = send_v_string(inner);
                        if !joined.is_empty() { self.append_by_path(&joined); }
                    }
                }
            }
            _ => {}
        }
    }
}

async fn collect_sse_content(mut response: Response, model: &str) -> Result<(String, String), ExecError> {
    let mut state = CollectState::new(model);
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = match tokio::time::timeout(HTTP_TIMEOUT, response.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            Ok(Err(err)) => return Err(ExecError::Message(err.to_string())),
            Err(_) => return Err(ExecError::Message("upstream stream timed out".into())),
        };
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buffer.drain(..=pos).collect();
            state.process_line(&line[..line.len() - 1]);
        }
    }
    let citations = append_search_citations(&state.search_results, &state.model);
    if !citations.is_empty() { state.content.push_str("\n\n"); state.content.push_str(&citations); }
    if !state.saw_finished {
        return Err(ExecError::Message(
            "DeepSeek web session ended before completion (no FINISHED signal received) — likely a dropped cookie session or network interruption upstream. Retry the request.".into()
        ));
    }
    Ok((state.content, state.reasoning_content))
}

fn transform_sse(mut response: Response, model: String, guard: Option<DeleteOnDrop>) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    async_stream::stream! {
        let _guard = guard;
        let mut state = TransformState::new(&model);
        let mut drain = FinishedDrainScheduler::new(DEEPSEEK_FINISHED_DRAIN);
        let mut buffer: Vec<u8> = Vec::new();
        loop {
            let chunk_result: Result<Option<Bytes>, String> = if let Some(deadline) = drain.deadline() {
                match tokio::time::timeout_at(deadline, response.chunk()).await {
                    Ok(Ok(chunk)) => Ok(chunk),
                    Ok(Err(err)) => Err(err.to_string()),
                    Err(_) => {
                        let mut frames = Vec::new();
                        state.finish_stream(&mut frames);
                        for frame in frames { yield Ok(frame); }
                        return;
                    }
                }
            } else {
                match tokio::time::timeout(HTTP_TIMEOUT, response.chunk()).await {
                    Ok(Ok(chunk)) => Ok(chunk),
                    Ok(Err(err)) => Err(err.to_string()),
                    Err(_) => Err("upstream stream timed out".into()),
                }
            };
            match chunk_result {
                Err(err) => {
                    drain.clear_finished_drain();
                    if !state.finish_once.has_finished() {
                        yield Err(std::io::Error::other(err));
                    }
                    return;
                }
                Ok(None) => {
                    let mut frames = Vec::new();
                    state.finish_stream(&mut frames);
                    for frame in frames { yield Ok(frame); }
                    return;
                }
                Ok(Some(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    let mut frames = Vec::new();
                    let mut end = false;
                    while let Some(pos) = buffer.iter().position(|b| *b == b'\n') {
                        let line: Vec<u8> = buffer.drain(..=pos).collect();
                        if let LineOutcome::EndStream = state.process_line(&line[..line.len() - 1], &mut frames, &mut drain) {
                            end = true;
                            break;
                        }
                    }
                    for frame in frames { yield Ok(frame); }
                    if end { return; }
                }
            }
        }
    }
}

fn build_tool_aware_result(
    stream: bool, client_model: &str, content: &str, reasoning_content: &str, tool_calls: Option<Vec<Value>>,
) -> Result<Response, TransportError> {
    let calls = tool_calls.unwrap_or_default();
    let has_calls = !calls.is_empty();
    let finish_reason = if has_calls { "tool_calls" } else { "stop" };
    let id = format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis());
    let created = chrono::Utc::now().timestamp();
    if stream {
        let frame = ChunkFrame { id, created, model: client_model.to_string() };
        let mut frames: Vec<Bytes> = Vec::new();
        frames.push(frame.with_fingerprint(json!({"role": "assistant", "content": ""}), None));
        if !reasoning_content.is_empty() {
            frames.push(frame.with_fingerprint(json!({"reasoning_content": reasoning_content}), None));
        }
        if !content.is_empty() {
            frames.push(frame.with_fingerprint(json!({"content": content}), None));
        }
        if has_calls {
            let mapped: Vec<Value> = calls.iter().enumerate().map(|(i, call)| json!({
                "index": i, "id": call["id"], "type": "function",
                "function": {"name": call["function"]["name"], "arguments": call["function"]["arguments"]},
            })).collect();
            frames.push(frame.with_fingerprint(json!({"tool_calls": mapped}), None));
        }
        frames.push(frame.with_fingerprint(json!({}), Some(finish_reason)));
        frames.push(Bytes::from_static(SSE_DONE));
        let output = futures_util::stream::iter(frames.into_iter().map(Ok::<Bytes, std::io::Error>));
        return http::Response::builder().header(CONTENT_TYPE, "text/event-stream")
            .header("cache-control", "no-cache").header("x-accel-buffering", "no")
            .body(reqwest::Body::wrap_stream(output))
            .map(Response::from).map_err(|_| TransportError::InvalidRequest);
    }
    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    message.insert("content".into(), json!(content));
    if !reasoning_content.is_empty() { message.insert("reasoning_content".into(), json!(reasoning_content)); }
    if has_calls {
        message.insert("tool_calls".into(), Value::Array(calls));
        if content.is_empty() { message.insert("content".into(), Value::Null); }
    }
    json_response(200, json!({
        "id": id, "object": "chat.completion", "created": created, "model": client_model,
        "choices": [{"index": 0, "message": Value::Object(message), "finish_reason": finish_reason, "logprobs": null}],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    }))
}

fn parse_error_payload(payload: &Value) -> Option<(Value, String)> {
    let code = payload.as_object()?.get("code")?.clone();
    if !code.is_number() || code.as_f64() == Some(0.0) { return None; }
    let message_raw = match payload.get("msg") {
        Some(Value::String(s)) => s.clone(),
        _ => match payload["data"].get("biz_msg") {
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        },
    };
    let message = if message_raw.is_empty() { format!("DeepSeek error {}", js_str(&code)) } else { message_raw };
    Some((code, message))
}

// Dispatch: credentials.provider == ID, credentials.authType == "cookie", registry id/format/endpoint match, llm model.
pub(super) async fn execute(
    model: &str, body: Value, stream: bool, credentials: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let entry = lookup(ID).ok_or(TransportError::UnsupportedProvider)?;
    if entry.endpoint != ENDPOINT || entry.category != "webCookie" || entry.format != "openai"
        || credentials["provider"] != ID || credentials["authType"] != "cookie"
    {
        return Err(TransportError::InvalidDestination);
    }
    if known_non_llm(model) { return Err(TransportError::InvalidRequest); }
    let requested_tools = body["tools"].as_array().cloned().unwrap_or_default();
    let has_tools = !requested_tools.is_empty();
    let ctx = has_tools.then(|| ToolContext::new(&requested_tools));
    let tool_system_prompt = ctx.as_ref().map_or_else(String::new, |ctx| tools::serialize_tool_prompt(&requested_tools, &ctx.nonce));
    let messages = body["messages"].as_array().cloned().unwrap_or_default();
    let Some(user_token) = extract_user_token(credentials).filter(|s| !s.is_empty()) else {
        return error_response(400,
            "Missing userToken — paste it from DeepSeek localStorage (DevTools → Application → Local Storage → chat.deepseek.com → userToken)",
            None, false);
    };
    let options = resolve_model_options(model, &body);
    let psd = &credentials["providerSpecificData"];
    let persist_session = psd["persistSession"] == true;
    let history_window = psd["historyWindow"].as_f64().filter(|v| *v > 0.0)
        .map(|v| v.trunc() as usize).unwrap_or(0);
    let prompt_messages: Vec<Value> = if tool_system_prompt.is_empty() { messages.clone() } else {
        let mut list = vec![json!({"role": "system", "content": tool_system_prompt})];
        list.extend(messages.clone());
        list
    };
    let prompt = if has_tools {
        tools::build_tool_conversation_prompt(&messages, &tool_system_prompt)
    } else {
        messages_to_prompt(&prompt_messages, history_window)
    };
    let client_model = model_for_stream(model);
    let ref_file_ids = body["ref_file_ids"].as_array().cloned().map(Value::Array).unwrap_or_else(|| json!([]));
    let result = run(
        model, stream, &user_token, &prompt, &options, has_tools, ctx.as_ref(),
        &client_model, persist_session, &ref_file_ids, policy,
    ).await;
    match result {
        Ok(response) => Ok(response),
        Err(ExecError::Transport(err)) => Err(err),
        Err(ExecError::Message(msg)) => error_response(502, &format!("DeepSeek error: {msg}"), None, false),
    }
}

async fn run(
    model: &str, stream: bool, user_token: &str, prompt: &str, options: &ModelOptions,
    has_tools: bool, ctx: Option<&ToolContext>,
    client_model: &str, persist_session: bool, ref_file_ids: &Value, policy: &NetworkPolicy<'_>,
) -> Result<Response, ExecError> {
    let access_token = acquire_access_token(user_token, policy).await?;
    let (mut session_id, reused) = if persist_session {
        if let Some(cached) = session_cache_get(user_token) { (cached, true) } else {
            let created = create_session(&access_token, policy).await?;
            session_cache_set(user_token, &created);
            (created, false)
        }
    } else {
        (create_session(&access_token, policy).await?, false)
    };
    let mut response = perform_completion(&access_token, &session_id, prompt, options, ref_file_ids, policy).await?;
    if !response.status().is_success() && persist_session && reused {
        session_cache_delete(user_token);
        let created = create_session(&access_token, policy).await?;
        session_cache_set(user_token, &created);
        session_id = created;
        response = perform_completion(&access_token, &session_id, prompt, options, ref_file_ids, policy).await?;
    }
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let mut err_msg = format!("DeepSeek API error ({status})");
        if status == 401 || status == 403 {
            token_cache_delete(user_token);
            err_msg = "DeepSeek token expired — get a fresh userToken from localStorage.".into();
        } else if status == 429 {
            err_msg = "DeepSeek rate limited. Wait and retry.".into();
        }
        if let Ok((_, _, bytes)) = read_body(response).await
            && let Ok(err_body) = serde_json::from_slice::<Value>(&bytes)
            && let Some(code) = err_body.get("code").filter(|v| js_truthy(v) && v.as_f64() != Some(0.0))
        {
            err_msg = format!("DeepSeek error {}: {}", js_str(code), js_opt_str(err_body.get("msg")));
        }
        if persist_session { session_cache_delete(user_token); }
        spawn_delete(access_token, session_id, policy);
        return error_response(status, &err_msg, None, true).map_err(ExecError::Transport);
    }
    let content_type = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if content_type.contains("application/json") {
        let (_, _, bytes) = read_body(response).await?;
        let json: Value = serde_json::from_slice(&bytes)
            .map_err(|_| ExecError::Message("Invalid JSON completion response".into()))?;
        if let Some((code, message)) = parse_error_payload(&json) {
            let err_msg = format!("DeepSeek error {}: {message}", js_str(&code));
            let status = if code.as_f64() == Some(40003.0) { 401 }
                else if code.as_f64() == Some(40002.0) { 429 } else { 502 };
            if status == 401 { token_cache_delete(user_token); }
            if persist_session { session_cache_delete(user_token); }
            spawn_delete(access_token, session_id, policy);
            return error_response(status, &err_msg, Some(code), false).map_err(ExecError::Transport);
        }
        if !persist_session { spawn_delete(access_token, session_id, policy); }
        return json_response(200, json).map_err(ExecError::Transport);
    }
    if has_tools {
        let ctx = ctx.ok_or_else(|| ExecError::Message("Missing tool context".into()))?;
        let mut collected = collect_sse_content(response, client_model).await?;
        let mut parsed = tools::parse_tool_calls(&collected.0, &format!("call-{}", chrono::Utc::now().timestamp_millis()), ctx);
        if tools::has_malformed_tool_intent(&parsed.content, ctx) {
            session_cache_delete(user_token);
            delete_session(&access_token, &session_id, policy).await;
            session_id = create_session(&access_token, policy).await?;
            if persist_session { session_cache_set(user_token, &session_id); }
            let repair_prompt = format!(
                "{prompt}\n\nYour previous response used an invalid tool envelope and was rejected.\n\nRetry the requested next action from scratch. Follow the client tool contract exactly, including its _nonce binding and argument schema. Do not emit bare JSON or unbound DSML."
            );
            let repaired = perform_completion(&access_token, &session_id, &repair_prompt, options, ref_file_ids, policy).await?;
            if !repaired.status().is_success() {
                cleanup_session(persist_session, &access_token, &session_id, policy).await;
                return error_response(502, "DeepSeek tool-call repair request failed.", None, false).map_err(ExecError::Transport);
            }
            collected = collect_sse_content(repaired, client_model).await?;
            parsed = tools::parse_tool_calls(&collected.0, &format!("call-{}", chrono::Utc::now().timestamp_millis()), ctx);
            if tools::has_malformed_tool_markup(&parsed.content) {
                cleanup_session(persist_session, &access_token, &session_id, policy).await;
                return error_response(502, "DeepSeek emitted an invalid tool call after repair.", None, false).map_err(ExecError::Transport);
            }
        }
        cleanup_session(persist_session, &access_token, &session_id, policy).await;
        return build_tool_aware_result(stream, client_model, &parsed.content, &collected.1, parsed.tool_calls)
            .map_err(ExecError::Transport);
    }
    if stream {
        let guard = (!persist_session).then(|| DeleteOnDrop::new(access_token, session_id, policy));
        let output = transform_sse(response, client_model.to_owned(), guard);
        return http::Response::builder().header(CONTENT_TYPE, "text/event-stream")
            .header("cache-control", "no-cache").header("x-accel-buffering", "no")
            .body(reqwest::Body::wrap_stream(output))
            .map(Response::from).map_err(|_| ExecError::Transport(TransportError::InvalidRequest));
    }
    let (content, reasoning_content) = collect_sse_content(response, client_model).await?;
    cleanup_session(persist_session, &access_token, &session_id, policy).await;
    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    message.insert("content".into(), json!(content));
    if !reasoning_content.is_empty() { message.insert("reasoning_content".into(), json!(reasoning_content)); }
    let response_model = if model.is_empty() { options.model_type.to_string() } else { model.to_string() };
    json_response(200, json!({
        "id": format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis()),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": response_model,
        "choices": [{"index": 0, "message": Value::Object(message), "finish_reason": "stop", "logprobs": null}],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    })).map_err(ExecError::Transport)
}

pub(super) async fn test_connection(credentials: &Value, policy: &NetworkPolicy<'_>) -> bool {
    let Some(user_token) = extract_user_token(credentials).filter(|s| !s.is_empty()) else { return false; };
    match acquire_access_token(&user_token, policy).await {
        Ok(token) => !token.is_empty(),
        Err(_) => false,
    }
}
