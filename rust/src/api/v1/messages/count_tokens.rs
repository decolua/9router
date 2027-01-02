use axum::{
    Json,
    body::Bytes,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Number, Value, json};

const CORS: [(&str, &str); 3] = [
    ("access-control-allow-origin", "*"),
    ("access-control-allow-methods", "POST, OPTIONS"),
    ("access-control-allow-headers", "*"),
];
const CHARS_PER_TOKEN: usize = 4;

pub(super) async fn options() -> impl IntoResponse {
    CORS
}

pub(super) async fn post(raw: Bytes) -> Response {
    let bytes = raw.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&raw);
    let Ok(body) = serde_json::from_slice::<Value>(bytes) else {
        return (
            StatusCode::BAD_REQUEST,
            CORS,
            Json(json!({"error": "Invalid JSON body"})),
        )
            .into_response();
    };
    // A top-level null fails in the Node estimator after JSON parsing.
    if body.is_null() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let mut chars = value_chars(&body["system"]) + value_chars(&body["tools"]);
    if let Some(messages) = body["messages"].as_array() {
        for message in messages {
            chars += match &message["content"] {
                Value::Array(blocks) => blocks.iter().map(block_chars).sum::<usize>(),
                content => value_chars(content),
            };
        }
    }
    let tokens = chars.div_ceil(CHARS_PER_TOKEN);
    (CORS, Json(json!({"input_tokens": tokens}))).into_response()
}

fn block_chars(block: &Value) -> usize {
    match block["type"].as_str() {
        Some("text") => value_chars(&block["text"]),
        Some("tool_use") => value_chars(&block["name"]) + value_chars(&block["input"]),
        Some("tool_result") => value_chars(&block["content"]),
        Some("thinking") => value_chars(&block["thinking"]),
        _ => value_chars(block),
    }
}

fn value_chars(value: &Value) -> usize {
    match value {
        Value::Null => 0,
        Value::Bool(b) => b.to_string().len(),
        Value::Number(n) => number_chars(n),
        Value::String(s) => s.encode_utf16().count(),
        Value::Array(items) => items.iter().map(value_chars).sum(),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, item)| key.encode_utf16().count() + value_chars(item))
            .sum(),
    }
}

fn number_chars(number: &Number) -> usize {
    let Some(n) = number.as_f64() else {
        return number.to_string().len();
    };
    // JavaScript prints unsigned zero and uses explicit signs in exponential notation.
    if n == 0.0 {
        1
    } else if (1e-6..1e21).contains(&n.abs()) {
        n.to_string().len()
    } else {
        format!("{n:e}").len() + usize::from(n.abs() >= 1e21)
    }
}
