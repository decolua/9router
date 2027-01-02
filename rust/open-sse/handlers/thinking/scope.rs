use ring::digest::{SHA256, digest as hash};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fmt::Write;

const SESSION_LIMIT: usize = 256;
const MAX_CALLS: usize = 256;
const SIGNED_ID_DELIMITER: &str = "__thought__";

// Construct only after authentication, never from raw request headers.
pub(crate) enum TrustedClient<'a> {
    VerifiedKey(&'a str),
    IsolatedLocal,
}

#[derive(Default)]
pub(crate) struct TrustedSessions<'a> {
    pub(crate) claude_session: Option<&'a str>,
    pub(crate) claude_agent: Option<&'a str>,
    pub(crate) x_session_id: Option<&'a str>,
    pub(crate) session_id: Option<&'a str>,
    pub(crate) session_underscore_id: Option<&'a str>,
    pub(crate) amp_thread: Option<&'a str>,
}

pub(crate) struct ScopeInput<'a> {
    pub(crate) provider: &'a str,
    pub(crate) model: &'a str,
    pub(crate) connection_id: Option<&'a str>,
    pub(crate) credentials: &'a Value,
    pub(crate) client: TrustedClient<'a>,
    pub(crate) sessions: TrustedSessions<'a>,
    pub(crate) source_format: &'a str,
    pub(crate) target_format: &'a str,
    pub(crate) account_changed: bool,
    // Resolved provider and endpoint policy, never a request field.
    pub(crate) policy: &'a Value,
}

pub(crate) struct ReasoningScope {
    pub(crate) owner: String,
    pub(crate) session_key: String,
    pub(crate) connection_id: String,
    pub(crate) capture: bool,
    pub(crate) track_issuer: bool,
    pub(crate) replay: bool,
    pub(crate) allow_history: bool,
    pub(crate) native: bool,
    pub(crate) translated: bool,
    pub(crate) codex: bool,
    pub(crate) gemini: bool,
    pub(crate) shared: bool,
}

fn normalized(s: &str) -> Option<&str> {
    let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    (!s.is_empty() && s.encode_utf16().count() <= SESSION_LIMIT).then_some(s)
}

fn claude_session(body: &Value) -> Option<String> {
    let user = body["metadata"]["user_id"].as_str()?;
    if let Some((_, id)) = user.rsplit_once("_session_")
        && !id.is_empty()
        && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
    {
        return Some(id.to_owned());
    }
    if !user.starts_with('{') {
        return None;
    }
    let metadata = serde_json::from_str::<Value>(user).ok()?;
    normalized(metadata["session_id"].as_str()?).map(str::to_owned)
}

fn antigravity_session(body: &Value) -> Option<String> {
    let value = &body["request"]["sessionId"];
    if !value.is_null() && value != "" {
        return match value {
            Value::String(s) => normalized(s).map(str::to_owned),
            Value::Number(n) => normalized(&js_number(n)).map(str::to_owned),
            _ => None,
        };
    }
    let (name, rest) = body["requestId"].as_str()?.split_once('/')?;
    let (id, _) = rest.split_once('/')?;
    (!name.is_empty() && name.bytes().all(|b| b.is_ascii_alphabetic()) && id.len() == 36
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
        .then(|| id.to_owned())
}

fn conversation(body: &Value, sessions: &TrustedSessions<'_>) -> Option<String> {
    if let Some(id) = claude_session(body).or_else(|| {
        sessions.claude_session.and_then(normalized).map(str::to_owned)
    }) {
        return Some(format!("claude:{id}"));
    }
    if let Some(id) = antigravity_session(body) {
        return Some(format!("antigravity:{id}"));
    }
    [sessions.x_session_id, sessions.session_id, sessions.session_underscore_id,
        sessions.amp_thread, body["session_id"].as_str(), body["conversation_id"].as_str()]
        .into_iter().flatten().find_map(normalized).map(str::to_owned)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub(crate) fn digest_str(s: &str) -> String {
    let mut hex = String::with_capacity(SHA256.output_len() * 2);
    for byte in hash(&SHA256, s.as_bytes()).as_ref() {
        write!(hex, "{byte:02x}").expect("writing to String");
    }
    hex
}

// JS converts even integer tokens to binary64 before choosing the shortest decimal.
fn js_number(number: &serde_json::Number) -> String {
    let n = number.as_f64().expect("finite JSON number");
    if n == 0.0 {
        return "0".into();
    }
    let raw = serde_json::Number::from_f64(n.abs()).expect("finite JSON number").to_string();
    let (mantissa, exponent) = raw.split_once('e').map_or((raw.as_str(), 0), |(m, e)| {
        (m, e.parse::<i32>().expect("decimal exponent"))
    });
    let point = mantissa.find('.').unwrap_or(mantissa.len()) as i32 + exponent;
    let digits = mantissa.replace('.', "");
    let significant = digits.trim_start_matches('0');
    let point = point - (digits.len() - significant.len()) as i32;
    let significant = significant.trim_end_matches('0');
    let mut out = String::from(if n < 0.0 { "-" } else { "" });
    if !(-5..=21).contains(&point) {
        out.push_str(&significant[..1]);
        if significant.len() > 1 {
            out.push('.');
            out.push_str(&significant[1..]);
        }
        write!(out, "e{:+}", point - 1).expect("writing to String");
    } else if point <= 0 {
        out.push_str("0.");
        out.push_str(&"0".repeat((-point) as usize));
        out.push_str(significant);
    } else if point as usize >= significant.len() {
        out.push_str(significant);
        out.push_str(&"0".repeat(point as usize - significant.len()));
    } else {
        let (whole, fraction) = significant.split_at(point as usize);
        write!(out, "{whole}.{fraction}").expect("writing to String");
    }
    out
}

fn array_index(key: &str) -> u32 {
    if key.starts_with('+') || (key.starts_with('0') && key.len() > 1) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

fn write_json(value: &Value, out: &mut String) {
    match value {
        Value::Number(n) => out.push_str(&js_number(n)),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 { out.push(','); }
                write_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            // JSON.stringify emits array indices first and preserves insertion order otherwise.
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(key, _)| array_index(key));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i != 0 { out.push(','); }
                out.push_str(&serde_json::to_string(key).expect("JSON string"));
                out.push(':');
                write_json(item, out);
            }
            out.push('}');
        }
        _ => write!(out, "{value}").expect("writing to String"),
    }
}

pub(crate) fn digest(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return digest_str(s);
    }
    let mut json = String::new();
    write_json(value, &mut json);
    digest_str(&json)
}

pub(crate) fn reasoning_scope(input: ScopeInput<'_>, body: &Value) -> Option<ReasoningScope> {
    let policy = input.policy;
    let adapter = policy["adapter"].as_str()?;
    let shared = match policy["scope"].as_str()? {
        "session" => true,
        "connection" => false,
        _ => return None,
    };
    if policy["enabled"] != true || input.provider.trim().is_empty() || input.model.trim().is_empty()
        || input.target_format.trim().is_empty() || !body.is_object()
    {
        return None;
    }
    let key = match input.client {
        TrustedClient::VerifiedKey(key) if !key.trim().is_empty() => Some(key),
        TrustedClient::IsolatedLocal => None,
        _ => return None,
    };
    let connection = input.connection_id.filter(|id| !id.is_empty())
        .or_else(|| input.credentials["connectionId"].as_str())
        .filter(|id| !id.trim().is_empty())?;
    let session = conversation(body, &input.sessions)?;
    let account = &input.credentials["providerSpecificData"];
    let workspace = [&account["workspaceId"], &account["chatgptAccountId"], &account["accountId"]]
        .into_iter().find(|v| truthy(v));
    let mut client = vec![json!(key), Value::String(session), json!(input.sessions.claude_session),
        json!(input.sessions.claude_agent)];
    if !shared {
        client.insert(0, json!(workspace));
        client.push(input.credentials["projectId"].clone());
        client.push(account["projectId"].clone());
    }
    let session_key = digest(&Value::Array(client));
    let owner = digest(&json!([input.provider, (!shared).then_some(connection), input.model,
        session_key, input.target_format]));
    let native = body["input"].is_array();
    let responses = adapter == "responses";
    let compact = truthy(&body["_compact"]);
    let single = match &body["n"] {
        Value::Null => true,
        Value::Number(n) => n.as_f64().is_some_and(|v| v <= 1.0),
        Value::String(s) => s.trim().parse::<f64>().is_ok_and(|v| v <= 1.0),
        _ => false,
    };
    let capture = single && !compact && !truthy(&body["previous_response_id"])
        && !truthy(&body["previous_interaction_id"]) && !truthy(&body["conversation"]);
    let allow_history = !input.account_changed || shared;
    Some(ReasoningScope {
        owner, session_key, connection_id: connection.to_owned(), capture,
        track_issuer: responses && !compact, replay: capture && allow_history, allow_history,
        native, translated: responses && !native && matches!(input.source_format, "claude" | "openai"),
        codex: policy["protocol"] == "codex", gemini: adapter == "gemini", shared,
    })
}

pub(crate) fn history_seed(scope: &ReasoningScope, body: &Value) -> Option<String> {
    (scope.capture && body.is_object()).then(|| digest(&json!([scope.owner, body["system"],
        body["systemInstruction"], body["instructions"], body["tools"], body["tool_choice"],
        body["response_format"], body["text"]["format"]])))
}

pub(crate) fn advance(prefix: &str, marker: &Value) -> Option<String> {
    (!prefix.is_empty() && !marker.is_null()).then(|| digest(&json!([prefix, marker])))
}

fn required(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn arguments(value: &Value) -> Value {
    value.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| value.clone())
}

fn thinking(block: &Value) -> bool {
    matches!(block["type"].as_str(), Some("thinking" | "redacted_thinking"))
}

fn gemini_marker(message: &Value, role: &str) -> Option<Value> {
    let parts = message["parts"].as_array()?;
    if !parts.iter().all(Value::is_object) {
        return None;
    }
    if role != "model" {
        return Some(json!([role, parts]));
    }
    let mut text = String::new();
    let mut calls = Vec::new();
    for part in parts {
        if ["inlineData", "inline_data", "fileData", "functionResponse"].iter().any(|k| truthy(&part[*k])) {
            return None;
        }
        if !truthy(&part["thought"]) && let Some(s) = part["text"].as_str() {
            text.push_str(s);
        }
        let call = &part["functionCall"];
        if truthy(call) {
            let name = required(&call["name"])?;
            let args = if call["args"].is_null() { json!({}) } else { call["args"].clone() };
            calls.push(json!([name, args]));
        }
    }
    (!text.is_empty() || !calls.is_empty()).then(|| json!([role, text, calls]))
}

pub(crate) fn signed_turn_key(prefix: &str, message: &Value, gemini: bool) -> Option<String> {
    let role = required(&message["role"])?;
    if gemini {
        return advance(prefix, &gemini_marker(message, role)?);
    }
    if role != "assistant" {
        return advance(prefix, &json!([role, message["tool_call_id"], message["name"], message["content"]]));
    }
    let mut calls = Vec::new();
    let mut ids = HashSet::new();
    if !message["tool_calls"].is_null() {
        let tools = message["tool_calls"].as_array()?;
        if tools.len() > MAX_CALLS {
            return None;
        }
        for tool in tools {
            let id = required(&tool["id"])?.split(SIGNED_ID_DELIMITER).next()?;
            if id.is_empty() || !ids.insert(id) {
                return None;
            }
            let function = &tool["function"];
            let name = required(&function["name"])?;
            let args = &function["arguments"];
            let args = if args.is_null() { json!({}) } else { arguments(args) };
            calls.push(json!([id, name, args]));
        }
    }
    let mut text = String::new();
    match &message["content"] {
        Value::Null => (),
        Value::String(s) => text.push_str(s),
        Value::Array(parts) => for part in parts {
            if part["type"] == "text" {
                text.push_str(part["text"].as_str()?);
            } else if !thinking(part) {
                return None;
            }
        },
        _ => return None,
    }
    if text.is_empty() && calls.is_empty() {
        return None;
    }
    advance(prefix, &json!([role, text, calls]))
}

pub(crate) fn claude_advance(prefix: &str, role: &str, content: &Value) -> Option<String> {
    if prefix.is_empty() || role.is_empty() {
        return None;
    }
    let mut visible = Vec::new();
    if let Some(text) = content.as_str() {
        visible.push(json!(["text", text]));
    } else {
        for part in content.as_array()? {
            if thinking(part) {
                continue;
            }
            visible.push(match part["type"].as_str()? {
                "tool_use" => json!(["tool_use", part["id"], part["name"], part["input"]]),
                "text" => json!(["text", part["text"]]),
                _ => {
                    let mut block = part.as_object()?.clone();
                    block.shift_remove("cache_control");
                    Value::Object(block)
                }
            });
        }
    }
    Some(digest(&json!([prefix, role, visible])))
}

pub(crate) fn claude_turn_id(scope: &ReasoningScope, prefix: &str, ids: &[Value]) -> Option<Value> {
    let mut seen = HashSet::new();
    if !scope.capture || prefix.is_empty() || ids.iter().any(|id| !required(id).is_some_and(|s| seen.insert(s))) {
        return None;
    }
    Some(json!([scope.owner, prefix, ids]))
}

pub(crate) fn responses_item_hash(item: &Value) -> Option<String> {
    match item["type"].as_str() {
        Some("function_call" | "custom_tool_call") => {
            let id = required(&item["call_id"])?;
            let args = if item["arguments"].is_null() { &item["input"] } else { &item["arguments"] };
            return Some(digest(&json!([item["type"], id, item["name"], arguments(args)])));
        }
        Some("function_call_output" | "custom_tool_call_output") => {
            return Some(digest(&json!([item["type"], required(&item["call_id"])?, item["output"]])));
        }
        Some("reasoning") => return None,
        _ => (),
    }
    if !matches!(item["role"].as_str(), Some("user" | "assistant")) {
        return truthy(item).then(|| digest(item));
    }
    let content = &item["content"];
    let visible = match content {
        Value::String(s) if !s.is_empty() => content.clone(),
        Value::Array(parts) if !parts.is_empty() => {
            let mut parts: Vec<Value> = parts.iter().map(|p| {
                if p["text"].is_string() { p["text"].clone() } else { p.clone() }
            }).collect();
            if parts.len() == 1 { parts.pop()? } else { Value::Array(parts) }
        }
        _ => return None,
    };
    Some(digest(&json!([item["role"], visible])))
}
