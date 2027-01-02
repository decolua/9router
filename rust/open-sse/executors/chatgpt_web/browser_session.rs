// Direct first-party /f/conversation document parser (port of the pure half of browserSession.js).
use super::delta_v1::{DeltaV1Decoder, ParsedEvent, parse_encoded_item};
use serde_json::{Map, Value, json};
use url::Url;

const CHATGPT_WEB_ORIGIN: &str = "https://chatgpt.com";

#[derive(Clone, Debug, PartialEq)]
pub(super) struct DirectConversation {
    pub conversation_id: String,
    pub turn_exchange_id: String,
    pub text: String,
    pub status: String,
    pub end_turn: bool,
}

fn js_typeof(value: &Value) -> &'static str {
    match value {
        Value::Null => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => "object",
    }
}

fn sorted_keys(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value
        .as_object()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    keys.sort();
    keys
}

pub(super) fn maybe_terminal_result(
    snapshot: &Value,
    conversation_id: &str,
    turn_exchange_id: &str,
) -> Option<DirectConversation> {
    let message = snapshot.get("message").filter(|value| value.is_object())?;
    let author = message.get("author").filter(|value| value.is_object())?;
    let content = message.get("content").filter(|value| value.is_object())?;
    let parts = content.get("parts").and_then(Value::as_array);
    let part_values: Vec<&Value> = parts.map(|items| items.iter().collect()).unwrap_or_default();
    if author["role"].as_str() != Some("assistant")
        || content["content_type"].as_str() != Some("text")
        || !part_values.iter().all(|part| part.is_string())
        || message["status"].as_str() != Some("finished_successfully")
        || message["end_turn"] != Value::Bool(true)
    {
        return None;
    }
    let text: String = part_values
        .iter()
        .filter_map(|part| part.as_str())
        .collect();
    Some(DirectConversation {
        conversation_id: conversation_id.to_string(),
        turn_exchange_id: turn_exchange_id.to_string(),
        text,
        status: "finished_successfully".into(),
        end_turn: true,
    })
}

fn terminal_result(
    snapshot: &Value,
    conversation_id: &str,
    turn_exchange_id: &str,
) -> Result<DirectConversation, String> {
    if let Some(result) = maybe_terminal_result(snapshot, conversation_id, turn_exchange_id) {
        return Ok(result);
    }
    let Some(message) = snapshot.get("message").filter(|value| value.is_object()) else {
        let root_keys = if snapshot.is_object() {
            sorted_keys(snapshot).join(",")
        } else {
            "non-object".into()
        };
        return Err(format!(
            "ChatGPT Web assistant document is incomplete (root={root_keys})"
        ));
    };
    let author = message.get("author").filter(|value| value.is_object());
    let content = message.get("content").filter(|value| value.is_object());
    let parts = content.and_then(|value| value.get("parts")).and_then(Value::as_array);
    let part_values: Vec<&Value> = parts.map(|items| items.iter().collect()).unwrap_or_default();
    let mut summary = Map::new();
    summary.insert(
        "messageKeys".into(),
        Value::Array(sorted_keys(message).into_iter().map(Value::String).collect()),
    );
    summary.insert(
        "role".into(),
        author
            .and_then(|value| value.get("role"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null),
    );
    summary.insert(
        "contentType".into(),
        content
            .and_then(|value| value.get("content_type"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null),
    );
    summary.insert("partCount".into(), json!(part_values.len()));
    summary.insert(
        "partTypes".into(),
        Value::Array(part_values.iter().map(|part| json!(js_typeof(part))).collect()),
    );
    summary.insert(
        "status".into(),
        message
            .get("status")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null),
    );
    summary.insert(
        "endTurn".into(),
        message
            .get("end_turn")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(Value::Null),
    );
    Err(format!(
        "ChatGPT Web assistant document is incomplete ({})",
        Value::Object(summary)
    ))
}

fn encode_parsed_event(event: &ParsedEvent) -> String {
    let event_line = if event.event == "message" {
        String::new()
    } else {
        format!("event: {}\n", event.event)
    };
    format!("{event_line}data: {}\n\n", event.data)
}

#[allow(dead_code)]
pub(super) fn parse_direct_conversation(sse_text: &str) -> Result<DirectConversation, String> {
    if sse_text.trim().is_empty() {
        return Err("ChatGPT Web direct conversation returned an empty stream".into());
    }
    let mut decoder = DeltaV1Decoder::new();
    let mut conversation_id = String::new();
    let mut turn_exchange_id = String::new();
    let mut latest_terminal: Option<DirectConversation> = None;
    for event in parse_encoded_item(sse_text) {
        if let Some(json) = event.json.as_ref().filter(|value| value.is_object()) {
            if let Some(value) = json.get("conversation_id").and_then(Value::as_str) {
                conversation_id = value.to_string();
            }
            if let Some(value) = json.get("turn_exchange_id").and_then(Value::as_str) {
                turn_exchange_id = value.to_string();
            }
        }
        if event.event == "delta_encoding" {
            if let Some(result) =
                maybe_terminal_result(&decoder.snapshot(), &conversation_id, &turn_exchange_id)
            {
                latest_terminal = Some(result);
            }
            decoder = DeltaV1Decoder::new();
        }
        decoder.ingest(&encode_parsed_event(&event))?;
        if let Some(result) =
            maybe_terminal_result(&decoder.snapshot(), &conversation_id, &turn_exchange_id)
        {
            latest_terminal = Some(result);
        }
    }
    if let Some(result) = maybe_terminal_result(&decoder.snapshot(), &conversation_id, &turn_exchange_id)
        .or(latest_terminal)
    {
        return Ok(DirectConversation {
            conversation_id,
            turn_exchange_id,
            ..result
        });
    }
    terminal_result(&decoder.snapshot(), &conversation_id, &turn_exchange_id)
}

#[allow(dead_code)]
pub(super) fn require_prompt(value: Option<&Value>) -> Result<String, String> {
    match value.and_then(Value::as_str) {
        Some(text) if !text.trim().is_empty() => Ok(text.to_string()),
        _ => Err("ChatGPT Web browser turn requires a non-empty prompt".into()),
    }
}

#[allow(dead_code)]
pub(super) fn require_first_party_url(value: &str) -> Result<(), String> {
    let url = Url::parse(value)
        .map_err(|_| "ChatGPT Web browser session requires a valid URL".to_string())?;
    if url.origin().ascii_serialization() != CHATGPT_WEB_ORIGIN {
        return Err(
            "ChatGPT Web browser session requires the first-party chatgpt.com origin".into(),
        );
    }
    Ok(())
}
