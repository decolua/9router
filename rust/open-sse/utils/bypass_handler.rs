use crate::open_sse::{
    translator::{
        RequestFormat::{self, Claude, OpenAi},
        response::ToClaude,
    },
    utils::now_ms,
};
use axum::{
    Json,
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{borrow::Cow, fmt::Write};

const TITLE_PROMPT: &str = "Please write a 5-10 word title for the following conversation:";
const TITLE_WORDS: usize = 3;

fn text(content: &Value) -> Cow<'_, str> {
    if let Some(s) = content.as_str() {
        return Cow::Borrowed(s);
    }
    let mut joined = String::new();
    for (i, part) in content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["type"] == "text")
        .enumerate()
    {
        if i != 0 {
            joined.push(' ');
        }
        joined.push_str(part["text"].as_str().unwrap_or_default());
    }
    Cow::Owned(joined)
}

// This is a display label only, never a tool call or a shell instruction.
const DEFAULT_TEXT: &str = "CLI Command Execution: Clear Terminal";

fn local_text(body: &Value, filter_naming: bool) -> Option<Cow<'static, str>> {
    let messages = body["messages"].as_array()?;
    let last = messages.last()?;
    if (last["role"] == "assistant" && last["content"][0]["text"] == "{")
        || text(&messages[0]["content"]) == "Warmup"
        || (messages.len() == 1 && last["role"] == "user" && text(&last["content"]) == "count")
    {
        return Some(Cow::Borrowed(DEFAULT_TEXT));
    }
    let mut users = messages
        .iter()
        .filter(|m| m["role"] == "user")
        .map(|m| text(&m["content"]));
    let first = users.next().unwrap_or_default();
    // Only a prompt-sized suffix can match across message boundaries.
    let mut suffix = String::new();
    for user in std::iter::once(Cow::Borrowed(first.as_ref())).chain(users) {
        if user.contains(TITLE_PROMPT) {
            return Some(Cow::Borrowed(DEFAULT_TEXT));
        }
        let prefix = user.floor_char_boundary(TITLE_PROMPT.len().min(user.len()));
        suffix.push_str(&user[..prefix]);
        if suffix.contains(TITLE_PROMPT) {
            return Some(Cow::Borrowed(DEFAULT_TEXT));
        }
        if prefix < user.len() {
            suffix.clear();
            suffix.push_str(&user[user.ceil_char_boundary(user.len() - TITLE_PROMPT.len())..]);
        }
        suffix.push(' ');
        let start = suffix.ceil_char_boundary(suffix.len().saturating_sub(TITLE_PROMPT.len()));
        suffix.drain(..start);
    }
    if !filter_naming {
        return None;
    }
    let system = messages
        .iter()
        .find(|m| m["role"] == "system")
        .map(|m| text(&m["content"]))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&body["system"]));
    if !system.contains("isNewTopic") {
        return None;
    }
    // ECMAScript whitespace includes BOM but excludes NEXT LINE.
    let title = first
        .split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .filter(|s| !s.is_empty())
        .take(TITLE_WORDS)
        .collect::<Vec<_>>()
        .join(" ");
    Some(Cow::Owned(json!({"isNewTopic":true,"title":title}).to_string()))
}

pub(in super::super) fn naming(
    headers: &HeaderMap,
    settings: &Value,
    body: &Value,
    model: &str,
) -> Option<Response> {
    if !headers.get("user-agent")?.to_str().ok()?.contains("claude-cli")
    {
        return None;
    }
    let source = RequestFormat::detect_source(body)?;
    if !matches!(source, OpenAi | Claude) {
        return None;
    }
    let content = local_text(body, settings["ccFilterNaming"] == true)?;
    let now = now_ms();
    let id = format!("chatcmpl-{now}");
    let created = (now / 1000) as u64;
    // Local reply usage is wire metadata only, never metered consumption.
    let local_usage = || json!({"prompt_tokens":1,"completion_tokens":1,"total_tokens":2});
    if body["stream"] == false && source == OpenAi {
        let value = json!({"id":id,"object":"chat.completion","created":created,"model":model,
            "choices":[{"index":0,"message":{"role":"assistant","content":content},"finish_reason":"stop"}],
            "usage":local_usage()});
        return Some(([("access-control-allow-origin", "*")], Json(value)).into_response());
    }
    let chunk = |delta: Value, finish: Value| {
        json!({"id":id,"object":"chat.completion.chunk","created":created,"model":model,
        "choices":[{"index":0,"delta":delta,"finish_reason":finish}]})
    };
    let start = chunk(json!({"role":"assistant","content":content}), Value::Null);
    let mut end = chunk(json!({}), json!("stop"));
    end["usage"] = local_usage();
    let mut out = String::new();
    if source == Claude {
        let mut translator = ToClaude::default();
        let events = translator
            .push(start)
            .into_iter()
            .chain(translator.push(end))
            .chain(translator.finish());
        if body["stream"] == false {
            // Node keeps the start message, not the text or stop deltas.
            let mut reply = None;
            let mut usage = None;
            for mut event in events {
                match event["type"].as_str() {
                    Some("message_start") => reply = Some(event["message"].take()),
                    Some("message_delta") => usage = Some(event["usage"].take()),
                    Some("message_stop") => {
                        let mut message = reply?;
                        if let Some(Value::Object(delta)) = usage {
                            let initial = message["usage"].as_object_mut()?;
                            for (key, value) in delta {
                                if !matches!(key.as_str(), "input_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens") || !initial.contains_key(&key) {
                                    initial.insert(key, value);
                                }
                            }
                        }
                        return Some(([("access-control-allow-origin", "*")], Json(message)).into_response());
                    }
                    _ => {}
                }
            }
            return None;
        }
        for event in events {
            let kind = event["type"].as_str()?;
            write!(out, "event: {kind}\ndata: {event}\n\n").ok()?;
        }
    } else {
        write!(out, "data: {start}\n\ndata: {end}\n\ndata: null\n\n").ok()?;
    }
    out.push_str("data: [DONE]\n\n");
    let mut response = (
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
            ("access-control-allow-origin", "*"),
        ],
        out,
    )
        .into_response();
    if headers.get_all("connection").iter().all(|value| {
        value.as_bytes().eq_ignore_ascii_case(b"keep-alive")
    }) {
        response.headers_mut().insert(
            axum::http::header::CONNECTION,
            axum::http::HeaderValue::from_static("keep-alive"),
        );
    }
    Some(response)
}
