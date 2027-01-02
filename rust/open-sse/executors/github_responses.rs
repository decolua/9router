use serde_json::{Value, json};

fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn plain(v: &Value) -> String {
    v.as_str().map(str::to_owned).unwrap_or_else(|| {
        items(v)
            .iter()
            .filter_map(|p| p["text"].as_str().or_else(|| p["content"].as_str()))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    })
}

fn short(v: &Value) -> String {
    v.as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .take(64)
        .collect()
}

fn string(v: &Value, fallback: &str) -> String {
    if v.is_null() {
        return fallback.to_owned();
    }
    v.as_str().map_or_else(|| v.to_string(), str::to_owned)
}

fn reasoning(msg: &Value, input: &mut Vec<Value>) {
    let encrypted = [
        &msg["encrypted_content"],
        &msg["reasoning_encrypted_content"],
        &msg["reasoning"]["encrypted_content"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|s| !s.is_empty());
    let summary = ["reasoning_content", "reasoning", "reasoning_details"]
        .into_iter()
        .map(|k| plain(&msg[k]))
        .find(|s| !s.trim().is_empty());
    if encrypted.is_none() && summary.is_none() {
        return;
    }
    let mut item = json!({"type":"reasoning"});
    if let Some(s) = summary {
        item["summary"] = json!([{"type":"summary_text","text":s}]);
    }
    if let Some(s) = encrypted {
        item["encrypted_content"] = s.into();
    }
    input.push(item);
}

fn tool(t: &Value) -> Option<Value> {
    if t["type"] != "function" {
        return Some(t.clone());
    }
    let f = &t["function"];
    let name = short(&f["name"]);
    if name.is_empty() {
        return None;
    }
    let mut params = f["parameters"].clone();
    if params.is_null() {
        params = json!({"type":"object"});
    }
    if params["type"] == "object" && params["properties"].is_null() {
        params["properties"] = json!({});
    }
    let mut out = json!({"type":"function","name":name,"description":string(&f["description"],""),"parameters":params});
    if let Some(strict) = f.get("strict") {
        out["strict"] = strict.clone();
    }
    Some(out)
}

pub(super) fn convert(mut body: Value, model: &str) -> Value {
    let limit = ["max_output_tokens", "max_completion_tokens", "max_tokens"]
        .into_iter()
        .find_map(|k| body.get(k).cloned());
    if !body["input"].is_null() {
        body["model"] = model.into();
        body["stream"] = true.into();
        if let Some(obj) = body.as_object_mut() {
            obj.remove("max_tokens");
            obj.remove("max_completion_tokens");
        }
        if let Some(n) = limit {
            body["max_output_tokens"] = n;
        }
        return body;
    }
    let mut input = Vec::new();
    let mut instructions = None;
    for msg in items(&body["messages"]) {
        let content = &msg["content"];
        match msg["role"].as_str() {
            Some("system" | "developer") => {
                instructions.get_or_insert_with(|| plain(content));
            }
            Some("user" | "assistant") => {
                let assistant = msg["role"] == "assistant";
                if assistant {
                    reasoning(msg, &mut input);
                }
                let kind = if assistant { "output_text" } else { "input_text" };
                let mut parts = Vec::new();
                if content.is_string() {
                    parts.push(json!({"type":kind,"text":content}));
                }
                for p in items(content) {
                    parts.push(match p["type"].as_str() {
                        Some("image_url") => {
                            let image = &p["image_url"];
                            let url = image.as_str().or_else(|| image["url"].as_str());
                            json!({"type":"input_image","image_url":url,"detail":image["detail"].as_str().unwrap_or("auto")})
                        }
                        Some("input_image") => p.clone(),
                        Some("text") => json!({"type":kind,"text":p["text"]}),
                        _ => json!({"type":kind,"text":super::text(p)}),
                    });
                }
                if !parts.is_empty() {
                    input.push(json!({"type":"message","role":msg["role"],"content":parts}));
                }
                if assistant {
                    for call in items(&msg["tool_calls"]) {
                        let f = &call["function"];
                        let name = short(&f["name"]);
                        if !name.is_empty() {
                            input.push(json!({"type":"function_call","call_id":short(&call["id"]),"name":name,"arguments":string(&f["arguments"],"{}")}));
                        }
                    }
                }
            }
            Some("tool") => input.push(json!({"type":"function_call_output","call_id":short(&msg["tool_call_id"]),"output":string(content,"")})),
            _ => {}
        }
    }
    let mut out = json!({"model":model,"stream":true,"store":false,"input":input,"instructions":instructions.unwrap_or_default()});
    if let Some(tools) = body["tools"].as_array() {
        out["tools"] = Value::Array(tools.iter().filter_map(tool).collect());
    }
    for key in [
        "temperature",
        "top_p",
        "reasoning",
        "service_tier",
        "prompt_cache_key",
    ] {
        if let Some(v) = body.get(key) {
            out[key] = v.clone();
        }
    }
    if let Some(n) = limit {
        out["max_output_tokens"] = n;
    }
    if let Some(effort) = body.get("reasoning_effort") {
        out["reasoning"] = json!({"effort":effort,"summary":"auto"});
    }
    out
}
