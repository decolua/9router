use super::{compression_client, configured_url, managed_owner};
use crate::open_sse::{transformer::MAX_BUFFER, translator::RequestFormat};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::time::Duration;
use tokio::time::timeout;

const DEFAULT_TIMEOUT_MS: u64 = 3000;
const MAX_TOOL_DEPTH: usize = 8;

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn failed(value: &Value) -> bool {
    crate::open_sse::translator::rtk::failed(value) || value["type"] == "error-text"
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

// A translator may flatten an error into unmarked text (notably Cursor).
fn has_error(value: &Value) -> bool {
    match value {
        Value::Array(list) => list.iter().any(has_error),
        Value::Object(map) => {
            failed(value)
                || map.iter().any(|(key, child)| {
                    matches!(
                        key.as_str(),
                        "request"
                            | "params"
                            | "input"
                            | "messages"
                            | "contents"
                            | "parts"
                            | "content"
                            | "output"
                            | "functionResponse"
                            | "response"
                            | "result"
                            | "conversationState"
                            | "history"
                            | "currentMessage"
                            | "userInputMessage"
                            | "userInputMessageContext"
                            | "toolResults"
                    ) && has_error(child)
                })
        }
        _ => false,
    }
}

#[derive(Default)]
struct Projection {
    messages: Vec<Value>,
    paths: Vec<Option<String>>,
    plain_tools: bool,
}

impl Projection {
    fn push(&mut self, message: Value, path: Option<String>) {
        self.messages.push(message);
        self.paths.push(path);
    }

    fn text(&mut self, value: &Value, path: String, role: &str, id: &Value, name: &Value) {
        let Some(text) = value.as_str() else { return };
        let mut message = json!({"role":role, "content":text});
        if id.is_string() {
            message["tool_call_id"] = id.clone();
        }
        if name.is_string() {
            message["name"] = name.clone();
        }
        self.push(message, Some(path));
    }

    fn content(&mut self, value: &Value, path: &str, role: &str, id: &Value) {
        if value.is_string() {
            self.text(value, path.into(), role, id, &Value::Null);
            return;
        }
        for (i, part) in items(value).iter().enumerate() {
            if matches!(
                part["type"].as_str(),
                Some("text" | "input_text" | "output_text")
            ) {
                self.text(
                    &part["text"],
                    format!("{path}/{i}/text"),
                    role,
                    id,
                    &Value::Null,
                );
            }
        }
    }

    fn output(&mut self, value: &Value, path: String, depth: usize) {
        if depth > MAX_TOOL_DEPTH || failed(value) {
            return;
        }
        match value {
            Value::String(s)
                if !s.trim().is_empty() && serde_json::from_str::<Value>(s).is_err() =>
            {
                let id = format!("headroom-tool-{}", self.messages.len());
                self.text(value, path, "tool", &Value::String(id), &Value::Null);
            }
            Value::Array(parts) => {
                for (i, part) in parts.iter().enumerate() {
                    self.output(part, format!("{path}/{i}"), depth + 1);
                }
            }
            Value::Object(_)
                if value["type"].is_null()
                    || value["type"] == "text"
                    || value["type"] == "input_text" =>
            {
                for field in ["result", "output", "content", "text"] {
                    if let Some(part) = value.get(field) {
                        self.output(part, format!("{path}/{field}"), depth + 1);
                    }
                }
            }
            _ => {}
        }
    }

    fn kiro_text(
        &mut self,
        value: &Value,
        path: String,
        role: &str,
        id: &Value,
        calls: Option<Value>,
    ) {
        let Some(text) = value.as_str() else { return };
        let mut message = json!({"role":role, "content":text});
        if truthy(id) {
            message["tool_call_id"] = id.clone();
        }
        if let Some(calls) = calls {
            message["tool_calls"] = calls;
        }
        self.push(message, Some(path));
    }

    fn kiro_tool_calls(tool_uses: &Value) -> Option<Value> {
        let uses = tool_uses.as_array()?;
        if uses.is_empty() {
            return None;
        }
        let mut calls = Vec::new();
        for tool_use in uses {
            let id = tool_use.get("toolUseId");
            let name = tool_use
                .get("name")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| json!(""));
            if id.is_none_or(|id| !truthy(id)) && !truthy(&name) {
                continue;
            }
            let input = tool_use
                .get("input")
                .filter(|v| truthy(v))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut call = json!({
                "type": "function",
                "function": {"name": name, "arguments": input.to_string()}
            });
            if let Some(id) = id {
                call["id"] = id.clone();
            }
            calls.push(call);
        }
        (!calls.is_empty()).then_some(Value::Array(calls))
    }

    fn kiro_item(&mut self, item: &Value, path: &str) {
        let user = &item["userInputMessage"];
        if truthy(user) {
            self.kiro_text(
                &user["systemInstruction"],
                format!("{path}/userInputMessage/systemInstruction"),
                "system",
                &Value::Null,
                None,
            );
            self.kiro_text(
                &user["content"],
                format!("{path}/userInputMessage/content"),
                "user",
                &Value::Null,
                None,
            );
            let results = &user["userInputMessageContext"]["toolResults"];
            for (i, result) in items(results).iter().enumerate() {
                let prefix = format!(
                    "{path}/userInputMessage/userInputMessageContext/toolResults/{i}"
                );
                for (j, part) in items(&result["content"]).iter().enumerate() {
                    self.kiro_text(
                        &part["text"],
                        format!("{prefix}/content/{j}/text"),
                        "tool",
                        &result["toolUseId"],
                        None,
                    );
                }
            }
            return;
        }
        let assistant = &item["assistantResponseMessage"];
        if truthy(assistant) {
            let calls = Self::kiro_tool_calls(&assistant["toolUses"]);
            self.kiro_text(
                &assistant["content"],
                format!("{path}/assistantResponseMessage/content"),
                "assistant",
                &Value::Null,
                calls,
            );
        }
    }

    fn kiro(&mut self, body: &Value) {
        let state = &body["conversationState"];
        if !state.is_object() {
            return;
        }
        for (i, item) in items(&state["history"]).iter().enumerate() {
            self.kiro_item(item, &format!("/conversationState/history/{i}"));
        }
        if truthy(&state["currentMessage"]) {
            self.kiro_item(&state["currentMessage"], "/conversationState/currentMessage");
        }
    }

    fn collect(&mut self, body: &Value, format: RequestFormat, command: bool) {
        use RequestFormat::*;
        // Kiro payloads carry native conversationState instead of messages[].
        if body.get("conversationState").is_some_and(Value::is_object) {
            self.kiro(body);
            return;
        }
        if format == Gemini {
            self.plain_tools = true;
            let key = if body["request"]["contents"].is_array() {
                "/request/contents"
            } else {
                "/contents"
            };
            let Some(turns) = body.pointer(key) else {
                return;
            };
            for (i, turn) in items(turns).iter().enumerate() {
                for (j, part) in items(&turn["parts"]).iter().enumerate() {
                    if let Some(output) = part.pointer("/functionResponse/response") {
                        self.output(
                            output,
                            format!("{key}/{i}/parts/{j}/functionResponse/response"),
                            0,
                        );
                    }
                }
            }
            return;
        }
        if format == Responses {
            if items(&body["input"])
                .iter()
                .any(|v| v["type"].as_str().is_some_and(|t| t != "message"))
            {
                self.plain_tools = true;
                for (i, item) in items(&body["input"]).iter().enumerate() {
                    if item["type"] == "function_call_output" {
                        self.output(&item["output"], format!("/input/{i}/output"), 0);
                    }
                }
                return;
            }
            if body["input"].is_string() {
                self.content(&body["input"], "/input", "user", &Value::Null);
                return;
            }
        }
        let (root, prefix) = if command {
            (&body["params"], "/params")
        } else {
            (body, "")
        };
        let key = if format == Responses {
            "input"
        } else {
            "messages"
        };
        let Some(messages) = root[key].as_array() else {
            return;
        };
        if command || format == Claude {
            self.content(
                &root["system"],
                &format!("{prefix}/system"),
                "system",
                &Value::Null,
            );
        }
        for (i, message) in messages.iter().enumerate() {
            let Some(role) = message["role"].as_str() else {
                continue;
            };
            let path = format!("{prefix}/{key}/{i}/content");
            let blocks = items(&message["content"]);
            if role == "assistant" {
                let mut calls = items(&message["tool_calls"]).to_vec();
                let (kind, id, name) = if command {
                    ("tool-call", "toolCallId", "toolName")
                } else {
                    ("tool_use", "id", "name")
                };
                for block in blocks.iter().filter(|v| v["type"] == kind) {
                    let args = if block["input"].is_null() {
                        "{}".into()
                    } else {
                        block["input"].to_string()
                    };
                    calls.push(json!({"id":block[id], "type":"function", "function":{"name":block[name], "arguments":args}}));
                }
                if !calls.is_empty() {
                    self.push(json!({"role":role,"content":"","tool_calls":calls}), None);
                }
            }
            if !command {
                self.content(&message["content"], &path, role, &message["tool_call_id"]);
            }
            for (j, block) in blocks.iter().enumerate() {
                if command && block["type"] == "text" {
                    self.text(
                        &block["text"],
                        format!("{path}/{j}/text"),
                        role,
                        &Value::Null,
                        &Value::Null,
                    );
                } else if command
                    && block["type"] == "tool-result"
                    && block["output"]["type"] == "text"
                {
                    self.text(
                        &block["output"]["value"],
                        format!("{path}/{j}/output/value"),
                        "tool",
                        &block["toolCallId"],
                        &block["toolName"],
                    );
                } else if format == Claude && block["type"] == "tool_result" {
                    self.content(
                        &block["content"],
                        &format!("{path}/{j}/content"),
                        "tool",
                        &block["tool_use_id"],
                    );
                }
            }
        }
    }

    fn apply(&self, body: &mut Value, result: &Value) -> Option<()> {
        let messages = result["messages"].as_array()?;
        if failed(result) || messages.len() != self.messages.len() {
            return None;
        }
        let mut updates = Vec::new();
        for ((expected, actual), path) in self.messages.iter().zip(messages).zip(&self.paths) {
            if has_error(actual)
                || expected["role"] != actual["role"]
                || expected["tool_call_id"] != actual["tool_call_id"]
            {
                return None;
            }
            let text = match &actual["content"] {
                Value::String(s) => s.clone(),
                Value::Array(parts) if !self.plain_tools && !parts.is_empty() => parts
                    .iter()
                    .map(|v| v.as_str().or_else(|| v["text"].as_str()))
                    .collect::<Option<Vec<_>>>()?
                    .join("\n"),
                _ => return None,
            };
            let Some(path) = path else { continue };
            let old = body.pointer(path)?.as_str()?;
            if old == text {
                continue;
            }
            if self.plain_tools
                && (text.trim().is_empty()
                    || text.encode_utf16().count() >= old.encode_utf16().count())
            {
                continue;
            }
            if text.trim().is_empty() {
                return None;
            }
            updates.push((path, text));
        }
        // All paths point to distinct, validated string leaves; no structure changes.
        for (path, text) in updates {
            *body.pointer_mut(path)? = Value::String(text);
        }
        Some(())
    }
}

async fn compress(
    pool: &SqlitePool,
    settings: &Value,
    model: &str,
    projection: &Projection,
) -> Option<Value> {
    let mut url = configured_url(settings)?;
    if !super::approved(pool, &url).await { return None; }
    let pid = if super::external_compressor(&url) {
        None
    } else {
        Some(managed_owner(pool, &url).await?)
    };
    let endpoint = url.clone();
    super::append_path(&mut url, "/v1/compress");
    let mut payload = json!({"messages":projection.messages,"model":model});
    if settings["headroomCompressUserMessages"] == true {
        payload["config"] = json!({"compress_user_messages":true});
    }
    let bytes = serde_json::to_vec(&payload).ok()?;
    if bytes.len() > MAX_BUFFER {
        return None;
    }
    drop(payload);
    let size = bytes.len();
    let db = pool.clone();
    // Only release chat data after the connection opens and ownership is rechecked.
    let body = reqwest::Body::wrap_stream(futures_util::stream::once(async move {
        let authorized = match pid {
            Some(id) => managed_owner(&db, &endpoint).await == Some(id) && super::approved(&db, &endpoint).await,
            None => super::external_compressor(&endpoint) && super::approved(&db, &endpoint).await,
        };
        if !authorized {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        Ok(bytes::Bytes::from(bytes))
    }));
    let mut response = compression_client(&url).await?
        .post(url)
        .header("content-type", "application/json")
        .header("content-length", size.to_string())
        .body(body)
        .send()
        .await
        .ok()?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|n| n > MAX_BUFFER as u64)
    {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_BUFFER - data.len() {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).ok()
}

impl RequestFormat {
    pub(crate) async fn compress_headroom(
        self,
        pool: &SqlitePool,
        settings: &Value,
        model: &str,
        original: &Value,
        body: &mut Value,
        command: bool,
    ) {
        if has_error(original) || has_error(body) {
            return;
        }
        let mut projection = Projection::default();
        projection.collect(body, self, command);
        if !projection.paths.iter().any(Option::is_some) {
            return;
        }
        let ms = settings["headroomTimeoutMs"]
            .as_u64()
            .filter(|n| (1..=i32::MAX as u64).contains(n))
            .unwrap_or(DEFAULT_TIMEOUT_MS);
        match timeout(
            Duration::from_millis(ms),
            compress(pool, settings, model, &projection),
        )
        .await
        {
            Ok(Some(result)) if projection.apply(body, &result).is_some() => {
                tracing::debug!(saved = ?result["tokens_saved"].as_u64(), "Headroom compression applied");
            }
            Ok(Some(_)) => tracing::warn!("Headroom skipped: invalid message mapping"),
            Ok(None) => {
                tracing::warn!("Headroom skipped: managed proxy unavailable or invalid response")
            }
            Err(_) => tracing::warn!("Headroom skipped: timeout"),
        }
    }
}
