use super::{
    ASSISTANT, FUNCTION, IMAGE, IMAGE_URL, MAX_TOKENS, SYSTEM, TEXT, TOOL, USER, items, text,
};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

const DEFAULT_MIME: &str = "image/png";
const DEFAULT_TEMPERATURE: f64 = 0.3;

fn thread_id(session: Option<&str>) -> Uuid {
    let Some(id) = session.filter(|id| !id.is_empty()) else {
        return Uuid::new_v4();
    };
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest(&SHA256, id.as_bytes()).as_ref()[..16]);
    uuid::Builder::from_random_bytes(bytes).into_uuid()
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

fn flatten(content: &Value) -> String {
    match content {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.as_str().or_else(|| p[TEXT].as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(_) => "[object Object]".into(),
        _ => content.to_string(),
    }
}

fn data_mime(uri: &str) -> Option<&str> {
    let (mime, data) = uri.strip_prefix("data:")?.split_once(";base64,")?;
    (!mime.is_empty() && !mime.contains(';') && !data.is_empty()).then_some(mime)
}

fn image(part: &Value) -> Option<Value> {
    let (uri, mime) = match text(&part["type"]) {
        IMAGE_URL => {
            let url = &part[IMAGE_URL];
            let uri = url.as_str().or_else(|| url["url"].as_str())?;
            (uri.to_owned(), data_mime(uri)?)
        }
        IMAGE if text(&part[IMAGE]).starts_with("data:") => {
            let uri = text(&part[IMAGE]);
            let mime = part["mimeType"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| data_mime(uri))
                .unwrap_or(DEFAULT_MIME);
            (uri.to_owned(), mime)
        }
        IMAGE if part["source"]["type"] == "base64" => {
            let source = &part["source"];
            let data = source["data"].as_str()?;
            let mime = source["media_type"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_MIME);
            (format!("data:{mime};base64,{data}"), mime)
        }
        _ => return None,
    };
    Some(json!({"type":IMAGE,"image":uri,"mimeType":mime,"mediaType":mime}))
}

fn text_block(s: &str) -> Value {
    json!({"type":TEXT,"text":s})
}

fn user_blocks(content: &Value) -> Vec<Value> {
    if !content.is_array() {
        return vec![text_block(&flatten(content))];
    }
    items(content)
        .iter()
        .filter_map(|p| {
            image(p).or_else(|| p.as_str().or_else(|| p[TEXT].as_str()).map(text_block))
        })
        .collect()
}

fn js_trim(s: &str) -> &str {
    // ECMAScript trims the BOM but not NEXT LINE, unlike Rust's str::trim.
    s.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{0085}' && c.is_whitespace()))
}

fn input(value: &Value) -> Value {
    let raw = match value {
        Value::Null => return json!({}),
        Value::String(s) => s,
        _ => return value.clone(),
    };
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(v) if v.is_object() || v.is_array() => v,
        Ok(v) => json!({"value":v}),
        Err(_) => json!({"raw":raw}),
    }
}

fn call_name(call: &Value) -> &str {
    call[FUNCTION]["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&call["name"]))
}

fn assistant_blocks(message: &Value) -> Vec<Value> {
    let mut blocks = Vec::new();
    if let Some(reasoning) = ["reasoning_content", "thought", "reasoning"]
        .iter()
        .map(|key| &message[*key])
        .find(|v| truthy(v))
        .and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty())
    {
        blocks.push(json!({"type":"reasoning","text":reasoning}));
    }
    let content = flatten(&message["content"]);
    if !content.is_empty() {
        blocks.push(text_block(&content));
    }
    for call in items(&message["tool_calls"]) {
        let args = call[FUNCTION]
            .get("arguments")
            .filter(|v| !v.is_null())
            .unwrap_or(&call["input"]);
        blocks.push(json!({
            "type":"tool-call", "toolCallId":text(&call["id"]),
            "toolName":call_name(call), "input":input(args)
        }));
    }
    blocks
}

fn messages(history: &[Value]) -> (Vec<Value>, String) {
    let names: HashMap<_, _> = history
        .iter()
        .filter(|m| m["role"] == ASSISTANT)
        .flat_map(|m| items(&m["tool_calls"]))
        .map(|call| (text(&call["id"]), call_name(call)))
        .filter(|(id, name)| !id.is_empty() && !name.is_empty())
        .collect();
    let mut system = Vec::new();
    let mut out = Vec::new();
    for m in history.iter().filter(|m| truthy(m)) {
        let (role, mut blocks) = match text(&m["role"]) {
            SYSTEM => {
                let s = flatten(&m["content"]);
                if !s.is_empty() {
                    system.push(s);
                }
                continue;
            }
            TOOL => {
                let id = text(&m["tool_call_id"]);
                let name = m["name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| names.get(id).copied())
                    .unwrap_or("unknown");
                let error = truthy(&m["is_error"]) || m["status"] == "error";
                let kind = if error { "error-text" } else { TEXT };
                let result = json!({
                    "type":"tool-result", "toolCallId":id, "toolName":name,
                    "output":{"type":kind,"value":flatten(&m["content"])}
                });
                (TOOL, vec![result])
            }
            ASSISTANT => (ASSISTANT, assistant_blocks(m)),
            _ => (USER, user_blocks(&m["content"])),
        };
        if blocks.is_empty() {
            blocks.push(text_block(""));
        }
        out.push(json!({"role":role,"content":blocks}));
    }
    (out, system.join("\n\n"))
}

fn tool(t: &Value) -> Option<Value> {
    let (source, schema) = if t["type"] == FUNCTION && truthy(&t[FUNCTION]) {
        let function = &t[FUNCTION];
        let schema = function
            .get("parameters")
            .filter(|v| truthy(v))
            .cloned()
            .unwrap_or_else(|| json!({"type":"object"}));
        (function, schema)
    } else if truthy(&t["name"]) {
        let schema = [&t["input_schema"], &t["parameters"]]
            .into_iter()
            .find(|v| truthy(v))?;
        (t, schema.clone())
    } else {
        return None;
    };
    let mut result = json!({});
    for key in ["name", "description"] {
        if let Some(value) = source.get(key) {
            result[key] = value.clone();
        }
    }
    result["input_schema"] = schema;
    Some(result)
}

pub(crate) fn translate(
    body: &Value,
    model: &str,
    stream: bool,
    client_session_id: Option<&str>,
) -> Value {
    let (messages, system) = messages(items(&body["messages"]));
    let mut params = json!({"model":model,"messages":messages,"stream":stream});
    params["max_tokens"] = [&body["max_tokens"], &body["max_output_tokens"]]
        .into_iter()
        .find(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| MAX_TOKENS.into());
    params["temperature"] = body
        .get("temperature")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| DEFAULT_TEMPERATURE.into());
    if !system.is_empty() {
        params["system"] = system.into();
    }
    let tools: Vec<_> = items(&body["tools"]).iter().filter_map(tool).collect();
    if !tools.is_empty() {
        params["tools"] = Value::Array(tools);
    }
    if !body["top_p"].is_null() {
        params["top_p"] = body["top_p"].clone();
    }
    if let Some(effort) = [
        &body["reasoning_effort"],
        &body["output_config"]["effort"],
        &body["reasoning"]["effort"],
    ]
    .into_iter()
    .find(|v| !v.is_null())
    .and_then(Value::as_str)
    .filter(|s| !s.is_empty())
    {
        params["reasoning_effort"] = effort.into();
    }
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    json!({
        "threadId":thread_id(client_session_id).to_string(),
        "memory":null,"taste":null,"skills":null,"permissionMode":"standard",
        "config":{
            "workingDir":std::env::current_dir().map(|p| p.display().to_string()).unwrap_or_default(),
            "date":chrono::Utc::now().date_naive().to_string(),
            "environment":platform,"structure":[],"isGitRepo":false,"currentBranch":"",
            "mainBranch":"","gitStatus":"","recentCommits":[]
        },
        "params":params
    })
}
