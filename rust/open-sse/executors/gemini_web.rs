// Gemini Web executor (port of gemini-web.js and gemini-web/*).
// Pure request/capability logic is complete; live execution needs a Playwright/CDP browser backend.
mod browser_flow;
mod capabilities;
mod cookies;
mod dom_capture;
mod mode_selection;
mod prompt;

use super::{NetworkPolicy, TransportError, lookup};
use reqwest::Response;
use serde_json::{Value, json};

pub(super) const ID: &str = "gemini-web";
pub(super) const GEMINI_URL: &str = "https://gemini.google.com/app";
const DEFAULT_MODEL_ID: &str = "gemini-2.5-pro";
#[allow(dead_code)] // Needed once a browser backend uses the Node UA verbatim.
pub(super) const GEMINI_USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

pub(super) fn is_missing_browser_executable(message: &str) -> bool {
    super::chatgpt_web::is_missing_browser_executable(message)
}
use capabilities::{GEMINI_WEB_UNSUPPORTED_CONTROL_CODE, requests_thinking_budget};
pub(super) use dom_capture::{ReplyState, ReplyTracker, WaitForReply, wait_for_gemini_reply};
pub(super) use mode_selection::{
    GEMINI_WEB_EXTENDED_THINKING_MODE, GEMINI_WEB_MODEL_MODES, describe_mode_selection_failure,
    indicator_matches, resolve_gemini_model_mode,
};
pub(super) use prompt::{build_gemini_prompt, build_gemini_tool_prompt};

fn error_response(status: u16, error: Value) -> Response {
    let body = json!({"error": error});
    let mut response = http::Response::new(reqwest::Body::from(body.to_string()));
    *response.status_mut() =
        http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::header::HeaderValue::from_static("application/json"),
    );
    Response::from(response)
}

fn format_chat_completion(content: &str, model: &str, finish_reason: &str) -> Value {
    json!({
        "id": format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis()),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": content,
                "finish_reason": finish_reason,
                "logprobs": Value::Null,
            },
        }],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    })
}

#[allow(dead_code)] // Used by the claimed browser streaming path.
fn format_stream_chunk(content: &str, model: &str, finish_reason: Option<&str>) -> Value {
    let delta = if content.is_empty() {
        json!({})
    } else {
        json!({"content": content})
    };
    json!({
        "id": format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis()),
        "object": "chat.completion.chunk",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish_reason
                .map(|value| Value::String(value.to_string()))
                .unwrap_or(Value::Null),
        }],
    })
}

#[allow(dead_code)] // Tool mode becomes reachable with the browser reply path.
pub(super) fn build_gemini_tool_response(
    response_text: &str,
    requested_tools: &Value,
    stream: bool,
    model: &str,
    cid: &str,
    created: i64,
) -> Response {
    let buffered = format_chat_completion(response_text, model, "stop");
    let meta = super::chatgpt_web::tools::ToolModeMeta {
        id_seed: "gwe",
        cid: cid.to_string(),
        created,
        model,
    };
    super::chatgpt_web::tools::build_tool_mode_response(
        buffered,
        requested_tools,
        None,
        stream,
        &meta,
    )
}

pub(super) fn test_connection(credentials: &Value) -> bool {
    cookies::test_connection(credentials)
}

pub(super) async fn execute(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    _policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let entry = lookup(ID).ok_or(TransportError::UnsupportedProvider)?;
    if entry.endpoint != GEMINI_URL
        || entry.category != "webCookie"
        || entry.format != "openai"
        || credentials["provider"] != ID
        || credentials["authType"] != "cookie"
        || credentials["isActive"] == false
    {
        return Err(TransportError::InvalidDestination);
    }
    match body.get("tools") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) if items.is_empty() => {}
        Some(_) => {
            return Ok(error_response(
                400,
                json!("Gemini Web does not support OpenAI function tools"),
            ));
        }
    }
    match body.get("functions") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) if items.is_empty() => {}
        Some(_) => {
            return Ok(error_response(
                400,
                json!("Gemini Web does not support legacy function tools"),
            ));
        }
    }

    let wants_extended_thinking = requests_thinking_budget(body.get("reasoning_effort"));
    let cookie = cookies::resolve_gemini_web_cookie(credentials);
    if cookie.is_empty() {
        return Ok(error_response(401, json!("Missing Gemini cookies")));
    }

    let messages: Vec<Value> = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt = prompt::build_gemini_prompt(&messages);
    let has_user_message = messages.iter().any(|message| {
        message.get("role").and_then(Value::as_str) == Some("user")
            && message
                .get("content")
                .and_then(Value::as_str)
                .is_some_and(|content| !content.trim().is_empty())
    });
    if prompt.is_empty() || !has_user_message {
        return Ok(error_response(400, json!("No user message found")));
    }

    let model_id = if model.is_empty() {
        DEFAULT_MODEL_ID.to_string()
    } else {
        model.to_string()
    };
    if !model.is_empty() && mode_selection::resolve_gemini_model_mode(&model_id).is_none() {
        return Ok(error_response(
            400,
            json!({
                "message": mode_selection::describe_mode_selection_failure(&model_id, Some("unknown_model")),
                "type": "invalid_request_error",
                "code": GEMINI_WEB_UNSUPPORTED_CONTROL_CODE,
            }),
        ));
    }

    match browser_flow::run(&model_id, &prompt, &cookie, wants_extended_thinking, stream).await {
        Ok(response) => Ok(response),
        Err(error) => Ok(error_response(error.status, json!(error.message))),
    }
}
