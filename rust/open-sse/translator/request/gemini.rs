use super::*;
use std::collections::{HashMap, HashSet, VecDeque};

const MODEL: &str = "model";
const NAME_LIMIT: usize = 64;

fn response_part(part: &Value, ag: bool) -> Option<&Value> {
    if ag && part.get(TEXT).is_some()
        && (part["thought"] == true && !text(&part[TEXT]).is_empty()
            || !text(&part["thoughtSignature"]).is_empty())
    {
        return None;
    }
    part.get("functionResponse").filter(|c| c.is_object())
}

impl RequestFormat {
    // Keep failure metadata on each result until RTK has processed the final shape.
    pub(crate) fn gemini_rtk_chat(body: &Value, model: &str, stream: bool) -> Result<Value, &'static str> {
        let ag = body["userAgent"] == "antigravity" && body.get("request").is_some();
        let input = if ag { &body["request"] } else { body };
        if !input.is_object() || ag && !input["contents"].is_array() {
            return Ok(Value::Null);
        }
        let Some(mut chat) = chat_with_errors(input, model, stream, ag, true) else {
            return match antigravity::inline_error(input) {
                Some(message) => Err(message),
                None => Ok(Value::Null),
            };
        };
        clean_openai(&mut chat, false);
        Ok(chat)
    }
}

pub(super) fn to_chat(body: &Value, model: &str, stream: bool, ag: bool) -> Option<Value> {
    chat_with_errors(body, model, stream, ag, false)
}

fn chat_with_errors(body: &Value, model: &str, stream: bool, ag: bool, mark_errors: bool) -> Option<Value> {
    let mut out = json!({"model":model,"stream":stream});
    let config = &body["generationConfig"];
    for (src, dst) in [("temperature", "temperature"), ("topP", "top_p")] {
        if let Some(v) = config.get(src) {
            out[dst] = v.clone();
        }
    }
    if let Some(n) = config["maxOutputTokens"].as_u64().filter(|n| *n > 0) {
        let input = json!({"max_tokens":n,"tools":body["tools"]});
        out["max_tokens"] = max_tokens(&input, MAX_TOKENS).into();
    }
    if ag {
        antigravity::generation(config, &mut out);
    }
    let mut remaining = antigravity::INLINE_LIMIT;
    let mut messages = vec![];
    let system = &body["systemInstruction"];
    let instruction: String = system.as_str().map(str::to_owned).unwrap_or_else(|| {
        items(&system["parts"])
            .iter()
            .map(|p| text(&p[TEXT]))
            .collect()
    });
    if !instruction.is_empty() {
        messages.push(json!({"role":SYSTEM,"content":instruction}));
    }
    for turn in items(&body["contents"]) {
        let mut parts = vec![];
        let mut calls = vec![];
        let mut reasoning = String::new();
        let before = messages.len();
        for p in items(&turn["parts"]) {
            if ag {
                let value = text(&p[TEXT]);
                if !value.is_empty() {
                    if p["thought"] == true {
                        reasoning.push_str(value);
                        continue;
                    }
                    parts.push(json!({"type":TEXT,"text":value}));
                }
                if !text(&p["thoughtSignature"]).is_empty() && p.get(TEXT).is_some() {
                    continue;
                }
            } else if let Some(t) = p.get(TEXT) {
                parts.push(json!({"type":TEXT,"text":t}));
            }
            if ag {
                if let Some(data) = antigravity::inline_data(p) {
                    parts.push(antigravity::inline(data, &mut remaining)?);
                }
            } else if let Some(data) = p.get("inlineData").or(p.get("inline_data")) {
                let mime = data["mimeType"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(text(&data["mime_type"]));
                let url = format!("data:{mime};base64,{}", text(&data["data"]));
                parts.push(json!({"type":IMAGE_URL,"image_url":{"url":url}}));
            }
            if let Some(c) = p.get("functionCall").filter(|c| c.is_object()) {
                let args = c.get("args").filter(|v| !v.is_null()).map(Value::to_string);
                calls.push(json!({"id":c["id"],"type":FUNCTION,"function":{"name":c["name"],"arguments":args.unwrap_or_else(|| "{}".into())}}));
            }
            if let Some(c) = response_part(p, ag) {
                let r = &c["response"];
                let value = match &r["result"] {
                    Value::Null | Value::Bool(false) => r,
                    Value::Number(n) if n.as_f64() == Some(0.0) => r,
                    Value::String(s) if s.is_empty() => r,
                    result => result,
                };
                let content = if value.is_null() {
                    "{}".to_owned()
                } else {
                    value.to_string()
                };
                let mut message = json!({"role":TOOL,"tool_call_id":c["id"],"name":c["name"],"content":content});
                if mark_errors {
                    use super::super::rtk::failed;
                    if failed(c) || failed(r) || failed(&r["result"]) {
                        message["is_error"] = true.into();
                    }
                }
                messages.push(message);
            }
        }
        if parts.is_empty() && calls.is_empty() && reasoning.is_empty() {
            continue;
        }
        let role = if ag && calls.is_empty() && before == messages.len() && turn["role"] != MODEL {
            text(&turn["role"])
        } else if !ag && calls.is_empty() && turn["role"] == USER {
            USER
        } else {
            ASSISTANT
        };
        let mut msg = json!({"role":role});
        if !reasoning.is_empty() {
            msg["reasoning_content"] = reasoning.into();
        }
        if parts.len() == 1 && parts[0]["type"] == TEXT {
            msg["content"] = parts[0][TEXT].take();
        } else if !parts.is_empty() {
            msg["content"] = Value::Array(parts);
        }
        if !calls.is_empty() {
            msg["tool_calls"] = Value::Array(calls);
        }
        messages.push(msg);
    }
    let _ = super::super::pair_chat_tools(&mut messages, true);
    out["messages"] = Value::Array(messages);
    let tools: Vec<_> = items(&body["tools"])
        .iter()
        .flat_map(|t| items(&t["functionDeclarations"]))
        .map(|f| {
            let mut tool = function_tool(f, "parameters");
            if ag {
                antigravity::schema(&mut tool["function"]["parameters"]);
            }
            tool
        })
        .collect();
    if !tools.is_empty() {
        out["tools"] = Value::Array(tools);
    }
    Some(out)
}

fn name(raw: &str) -> String {
    if raw.is_empty() {
        return "_unknown".into();
    }
    let mut s: String = raw
        .chars()
        .take(NAME_LIMIT)
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.:-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    if !s.starts_with('_') && !s.as_bytes()[0].is_ascii_alphabetic() {
        s.insert(0, '_');
        s.truncate(NAME_LIMIT);
    }
    s
}

fn media(p: &Value) -> Option<Value> {
    let url = match text(&p["type"]) {
        TEXT => return Some(json!({"text":p[TEXT]})),
        IMAGE_URL => text(&p[IMAGE_URL]["url"]),
        "audio_url" => text(&p["audio_url"]["url"]),
        "file" => text(&p["file"]["file_data"]),
        "input_audio" => {
            let a = &p["input_audio"];
            let data = a["data"].as_str().filter(|d| !d.is_empty())?;
            let mime = match text(&a["format"]) {
                "mp3" => "audio/mpeg".into(),
                "" => "audio/wav".into(),
                f => format!("audio/{f}"),
            };
            return Some(json!({"inlineData":{"mime_type":mime,"data":data}}));
        }
        _ => return None,
    };
    if let Some((meta, data)) = url.strip_prefix("data:").and_then(|s| s.split_once(',')) {
        return Some(json!({"inlineData":{"mime_type":meta.split(';').next(),"data":data}}));
    }
    if p["type"] != IMAGE_URL || !(url.starts_with("https://") || url.starts_with("http://")) {
        return None;
    }
    let path = url.split(['?', '#']).next()?.to_ascii_lowercase();
    let mime = match path.rsplit('.').next()? {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    };
    Some(json!({"fileData":{"fileUri":url,"mimeType":mime}}))
}

fn payload(v: &mut Value) {
    match v {
        Value::Object(map) => {
            if let Some(r) = map.remove("$ref") {
                map.insert("_ref".into(), r);
            }
            map.values_mut().for_each(payload);
        }
        Value::Array(a) => a.iter_mut().for_each(payload),
        _ => {}
    }
}

fn turn(turns: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if turns.is_empty() && role != USER {
        turns.push(json!({"role":USER,"parts":[{"text":"..."}]}));
    }
    if let Some(last) = turns.last_mut().filter(|t| t["role"] == role)
        && let Some(list) = last["parts"].as_array_mut()
    {
        list.extend(parts);
        return;
    }
    let mut t = json!({"role":role});
    t["parts"] = Value::Array(parts);
    turns.push(t);
}

#[path = "../../services/session_manager.rs"]
mod session_manager;

const AG: &str = "antigravity";
const CLI: &str = "gemini-cli";

pub(super) fn wrapped(provider: &str) -> bool {
    matches!(provider, CLI | AG)
}

fn numeric_session(raw: &str) -> Option<String> {
    use ring::digest::{SHA256, digest};
    let id = raw.trim();
    if id.is_empty() || id.encode_utf16().count() > 256 {
        return None;
    }
    let digits = id.strip_prefix('-').unwrap_or(id);
    if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        return Some(id.to_owned());
    }
    let hash = digest(&SHA256, id.as_bytes());
    let n = u64::from_be_bytes(hash.as_ref()[..8].try_into().ok()?) & i64::MAX as u64;
    Some(format!("-{n}"))
}

fn session(account: &Value, ag: bool, client: Option<&str>) -> String {
    if let Some(id) = client
        .or_else(|| account["_clientSessionId"].as_str())
        .and_then(numeric_session)
    {
        return id;
    }
    let key = ["email", "connectionId", "id"]
        .into_iter()
        .filter_map(|k| account[k].as_str())
        .find(|s| ag && !s.trim().is_empty());
    session_manager::resolve(&Value::Null, &json!({"connectionId":key}))
}

fn default_safety_settings() -> Value {
    Value::Array(
        [
            "HATE_SPEECH",
            "DANGEROUS_CONTENT",
            "SEXUALLY_EXPLICIT",
            "HARASSMENT",
            "CIVIC_INTEGRITY",
        ]
        .map(|c| json!({"category":format!("HARM_CATEGORY_{c}"),"threshold":"OFF"}))
        .into(),
    )
}

pub(super) fn translate(body: &Value, model: &str, opts: &RequestOptions<'_>) -> Value {
    if opts.provider == "vertex" {
        return vertex_from_chat(body, model);
    }
    if !wrapped(opts.provider) {
        let mut request = from_chat(body, model);
        if request.is_object() && request.get("safetySettings").is_none() {
            request["safetySettings"] = default_safety_settings();
        }
        return request;
    }
    let account = opts.account.unwrap_or(&Value::Null);
    let project = [
        &account["projectId"],
        &account["providerSpecificData"]["projectId"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|v| !v.is_empty())
    .unwrap_or_default();
    let ag = opts.provider == AG;
    let mut request = if ag && model.to_ascii_lowercase().contains("claude") {
        claude_request(body, model, opts)
    } else {
        let mut base = from_chat(body, model);
        if let Some(fields) = base.as_object_mut() {
            fields.remove(MODEL);
        }
        base
    };
    request["sessionId"] = session(account, ag, opts.client_session_id).into();
    if !ag {
        request["safetySettings"] = default_safety_settings();
    }
    if !items(&request["tools"]).is_empty() {
        request["toolConfig"] = json!({"functionCallingConfig":{"mode":"VALIDATED"}});
    }
    let mut envelope = json!({
        "project":project,"model":model,"userAgent":opts.provider,
        "requestId":format!("agent-{}", uuid::Uuid::new_v4())
    });
    envelope["request"] = request;
    envelope
}

fn claude_result(content: &Value) -> Value {
    let raw = if let Some(parts) = content.as_array() {
        parts
            .iter()
            .map(|p| {
                if p["type"] == TEXT {
                    text(&p[TEXT]).to_owned()
                } else {
                    p.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else if let Some(s) = content.as_str() {
        s.to_owned()
    } else {
        return content.clone();
    };
    let mut result = serde_json::from_str::<Value>(&raw)
        .ok()
        .filter(|v| !v.is_null() && *v != false && v != "" && v.as_f64() != Some(0.0))
        .unwrap_or(Value::String(raw));
    payload(&mut result);
    result
}

fn claude_request(body: &Value, model: &str, opts: &RequestOptions<'_>) -> Value {
    let ceiling = opts
        .model_max_output
        .or_else(|| {
            providers::models(AG)?
                .iter()
                .find(|m| m.id == model || m.upstream == model)?
                .caps
                .map(|c| u64::from(c.max_output))
        })
        .filter(|n| *n > 0)
        .unwrap_or(MAX_TOKENS);
    let mut claude = json!({});
    let prefill = items(&body["messages"])
        .last()
        .is_some_and(|m| m["role"] == ASSISTANT);
    openai_to_claude::convert(body, &mut claude, prefill, AG);
    let temperature = body["temperature"]
        .as_f64()
        .filter(|n| *n != 0.0)
        .map_or(json!(1), |_| body["temperature"].clone());
    let mut out = json!({"generationConfig":{
        "temperature":temperature,"maxOutputTokens":max_tokens(body, ceiling)
    }});
    let system: Vec<_> = items(&claude[SYSTEM])
        .iter()
        .map(|p| text(&p[TEXT]))
        .filter(|s| !s.is_empty() && !s.contains("You are Claude Code"))
        .map(|s| json!({"text":s}))
        .collect();
    if !system.is_empty() {
        out["systemInstruction"] = json!({"role":USER,"parts":system});
    }
    let messages = items(&claude["messages"]);
    let names: HashMap<_, _> = messages
        .iter()
        .flat_map(|m| items(&m["content"]))
        .filter(|p| p["type"] == TOOL_USE && !text(&p["id"]).is_empty())
        .map(|p| (text(&p["id"]), name(text(&p["name"]))))
        .collect();
    let mut turns = Vec::new();
    for m in messages {
        let mut parts = Vec::new();
        for p in items(&m["content"]) {
            match text(&p["type"]) {
                TEXT => parts.push(json!({"text":p[TEXT]})),
                TOOL_USE => {
                    let label = name(text(&p["name"]));
                    let args = p
                        .get("input")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    parts.push(json!({"functionCall":{"id":p["id"],"name":label,"args":args}}));
                }
                TOOL_RESULT => {
                    let id = &p["tool_use_id"];
                    let label = names.get(text(id)).map_or(TOOL, String::as_str);
                    let result = claude_result(&p["content"]);
                    parts.push(json!({"functionResponse":{"id":id,"name":label,"response":{"result":result}}}));
                }
                _ => {}
            }
        }
        let role = if m["role"] == ASSISTANT { MODEL } else { USER };
        turn(&mut turns, role, parts);
    }
    finish_turns(&mut turns);
    out["contents"] = Value::Array(turns);
    declarations(&mut out, &claude);
    out
}

fn finish_turns(turns: &mut Vec<Value>) {
    if let Some(last) = turns.last().filter(|t| t["role"] == MODEL) {
        let mut replies: Vec<_> = items(&last["parts"])
            .iter()
            .filter_map(|p| p.get("functionCall"))
            .map(|c| json!({"functionResponse":{"id":c["id"],"name":c["name"],"response":{"result":"Continue."}}}))
            .collect();
        if replies.is_empty() {
            replies.push(json!({"text":"Continue."}));
        }
        turn(turns, USER, replies);
    }
}

pub(super) fn vertex_from_chat(body: &Value, model: &str) -> Value {
    let mut out = from_chat(body, model);
    let Some(turns) = out.get_mut("contents").and_then(Value::as_array_mut) else {
        return out;
    };
    for turn in turns {
        let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in parts {
            for key in ["functionCall", "functionResponse"] {
                if let Some(obj) = part.get_mut(key).and_then(Value::as_object_mut) {
                    obj.retain(|field, _| field != "id");
                }
            }
        }
    }
    out
}

pub(super) fn from_chat(body: &Value, model: &str) -> Value {
    let lower = model.to_ascii_lowercase();
    let fourth = lower.split('/').any(|s| {
        matches!(
            s.split(['.', '(']).next().unwrap_or_default(),
            "gemini-4" | "gemini-helium"
        ) || s.starts_with("gemini-4-")
            || s.starts_with("gemini-helium-")
    });
    let mut out = json!({"model":model,"generationConfig":{}});
    for (src, dst) in [
        ("max_tokens", "maxOutputTokens"),
        ("temperature", "temperature"),
        ("top_p", "topP"),
        ("top_k", "topK"),
    ] {
        if let Some(v) = body.get(src).filter(|_| !fourth || src == "max_tokens") {
            out["generationConfig"][dst] = v.clone();
        }
    }
    let messages = items(&body["messages"]);
    let mut reserved: HashSet<&str> = HashSet::new();
    let mut queues: HashMap<&str, VecDeque<usize>> = HashMap::new();
    for (index, msg) in messages.iter().enumerate() {
        match text(&msg["role"]) {
            ASSISTANT => reserved.extend(
                items(&msg["tool_calls"]).iter().filter_map(|c| c["id"].as_str()),
            ),
            TOOL => {
                let id = text(&msg["tool_call_id"]);
                if !id.is_empty() {
                    reserved.insert(id);
                    queues.entry(id).or_default().push_back(index);
                }
            }
            _ => {}
        }
    }
    let mut used = HashSet::new();
    let mut suffixes = HashMap::new();
    let mut consumed = HashSet::new();
    let mut turns = vec![];
    for (i, msg) in messages.iter().enumerate() {
        let content = &msg["content"];
        let plain = || -> String {
            content.as_str().map(str::to_owned).unwrap_or_else(|| {
                items(content)
                    .iter()
                    .filter(|p| p["type"] == TEXT)
                    .map(|p| text(&p[TEXT]))
                    .collect()
            })
        };
        match text(&msg["role"]) {
            SYSTEM if messages.len() > 1 => {
                out["systemInstruction"] = json!({"role":USER,"parts":[{"text":plain()}]});
            }
            SYSTEM | USER => {
                let parts = if content.is_string() {
                    vec![json!({"text":content})]
                } else {
                    items(content).iter().filter_map(media).collect()
                };
                turn(&mut turns, USER, parts);
            }
            ASSISTANT => {
                let mut parts = vec![];
                let calls: Vec<_> = items(&msg["tool_calls"])
                    .iter()
                    .filter(|c| c["type"] == FUNCTION)
                    .collect();
                let results: Vec<_> = messages.iter().enumerate().skip(i + 1)
                    .take_while(|(_, m)| m["role"] == TOOL)
                    .filter(|(j, _)| !consumed.contains(j))
                    .map(|(j, m)| (i, j, text(&m["tool_call_id"]), text(&m["name"])))
                    .collect();
                let matched = super::super::match_tool_ids(
                    calls.iter().map(|c| (i, text(&c["id"]), text(&c[FUNCTION]["name"]))),
                    &results,
                );
                let mut answers = vec![None; calls.len()];
                for ((_, j, _, _), slot) in results.into_iter().zip(matched) {
                    if let Some(k) = slot {
                        answers[k] = Some(&messages[j]);
                        consumed.insert(j);
                    }
                }
                // A result may arrive after a follow-up block rather than beside its call.
                for (call, answer) in calls.iter().zip(&mut answers) {
                    if answer.is_some() {
                        continue;
                    }
                    if let Some(queue) = queues.get_mut(text(&call["id"])) {
                        while let Some(j) = queue.pop_front() {
                            if j > i && consumed.insert(j) {
                                *answer = Some(&messages[j]);
                                break;
                            }
                        }
                    }
                }
                let mut replies = vec![];
                let t = plain();
                if !t.is_empty() {
                    parts.push(json!({"text":t}));
                }
                for (call, reply) in calls.into_iter().zip(answers) {
                    let orig = text(&call["id"]);
                    let mut emitted = orig.to_owned();
                    if !used.insert(orig) {
                        let n = suffixes.entry(orig).or_insert(2usize);
                        loop {
                            emitted = format!("{orig}-{n}");
                            *n += 1;
                            if !reserved.contains(emitted.as_str()) {
                                break;
                            }
                        }
                    }
                    let f = &call[FUNCTION];
                    let label = name(text(&f["name"]));
                    let args = match text(&f["arguments"]) {
                        "" => json!({}),
                        s => serde_json::from_str(s).unwrap_or(Value::Null),
                    };
                    parts.push(json!({"functionCall":{"id":emitted,"name":label,"args":args}}));
                    if reply.is_none() && i + 1 == messages.len() {
                        continue;
                    }
                    let empty = Value::String(String::new());
                    let val = reply.map_or(&empty, |r| &r["content"]);
                    let mut parsed = serde_json::from_str(text(val)).unwrap_or(Value::Null);
                    if parsed.is_null() {
                        parsed = val.clone();
                    }
                    payload(&mut parsed);
                    let result = if parsed.is_object() || parsed.is_array() {
                        parsed
                    } else {
                        json!({"result":parsed})
                    };
                    let mut response = json!({"functionResponse":{"id":emitted,"name":label,"response":{"result":result}}});
                    if reply.is_some_and(|r| super::super::rtk::failed(r)) {
                        response["functionResponse"]["response"]["is_error"] = true.into();
                    }
                    replies.push(response);
                }
                turn(&mut turns, MODEL, parts);
                turn(&mut turns, USER, replies);
            }
            _ => {}
        }
    }
    finish_turns(&mut turns);
    if fourth {
        for t in &mut turns {
            if let Some(parts) = t["parts"].as_array_mut() {
                parts.sort_by_key(|p| p["functionResponse"].is_object());
            }
        }
    }
    out["contents"] = Value::Array(turns);
    declarations(&mut out, body);
    out
}

fn declarations(out: &mut Value, body: &Value) {
    let mut declarations = vec![];
    for t in items(&body["tools"]) {
        let (f, key) = if t["input_schema"].is_object() {
            (t, "input_schema")
        } else if t["type"] == FUNCTION && t[FUNCTION].is_object() {
            (&t[FUNCTION], "parameters")
        } else {
            continue;
        };
        declarations.push(json!({"name":name(text(&f["name"])),"description":text(&f["description"]),"parameters":schema(f[key].clone())}));
    }
    if !declarations.is_empty() {
        out["tools"] = json!([{"functionDeclarations":declarations}]);
    }
}

fn best(v: &Value) -> Option<&Value> {
    items(v)
        .iter()
        .rev()
        .filter(|s| s.is_object() && s["type"] != "null")
        .max_by_key(|s| {
            if s["type"] == "object" || s["properties"].is_object() {
                3
            } else if s["type"] == "array" || s["items"].is_object() {
                2
            } else {
                usize::from(s["type"].is_string())
            }
        })
}

fn schema(mut s: Value) -> Value {
    if !s.is_object() {
        s = json!({});
    }
    if let Some(groups) = s.as_object_mut().and_then(|m| m.remove("allOf")) {
        let mut props = s["properties"].as_object().cloned().unwrap_or_default();
        let mut required = items(&s["required"]).to_vec();
        for group in items(&groups) {
            if let Some(fields) = group["properties"].as_object() {
                props.extend(fields.clone());
            }
            required.extend_from_slice(items(&group["required"]));
        }
        if !props.is_empty() {
            s["properties"] = Value::Object(props);
            s["required"] = Value::Array(required);
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(choice) = best(&s[key]).and_then(Value::as_object).cloned()
            && let Some(map) = s.as_object_mut()
        {
            map.extend(choice);
        }
    }
    if s["items"].is_null()
        && let Some(item) = best(&s["prefixItems"])
    {
        s["items"] = item.clone();
    }
    let ty = &s["type"];
    let kind = if ty.is_array() {
        ["object", "array", "string", "number", "integer", "boolean"]
            .into_iter()
            .find(|&t| {
                items(ty).iter().any(|v| v == t)
                    && (t != "object" || s["properties"].is_object())
                    && (t != "array" || s["items"].is_object())
            })
            .or_else(|| items(ty).iter().map(text).find(|t| *t != "null"))
            .unwrap_or("string")
            .to_owned()
    } else {
        text(ty).to_ascii_lowercase()
    };
    let kind = match kind.as_str() {
        "object" | "array" | "string" | "number" | "integer" | "boolean" => kind.as_str(),
        _ if s["properties"].is_object() => "object",
        _ if s["items"].is_object() => "array",
        _ if s["enum"].is_array() || s.get("const").is_some() || s["description"].is_string() => {
            "string"
        }
        _ => "object",
    };
    let mut out = json!({"type":kind});
    if s["description"].is_string() {
        out["description"] = s["description"].take();
    }
    if s["nullable"].is_boolean() {
        out["nullable"] = s["nullable"].take();
    }
    match kind {
        "object" => {
            let mut props = s["properties"].as_object().cloned().unwrap_or_default();
            for v in props.values_mut() {
                *v = if v.is_object() {
                    schema(v.take())
                } else {
                    json!({"type":"string"})
                };
            }
            if props.is_empty() {
                out["properties"] = json!({"reason":{"type":"string","description":"Brief explanation of why you are calling this tool"}});
                out["required"] = json!(["reason"]);
                return out;
            }
            for key in ["required", "propertyOrdering"] {
                let mut seen = HashSet::new();
                let list: Vec<_> = items(&s[key])
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|&n| props.contains_key(n) && seen.insert(n))
                    .collect();
                if !list.is_empty() {
                    out[key] = json!(list);
                }
            }
            out["properties"] = Value::Object(props);
        }
        "array" => {
            out["items"] = if s["items"].as_object().is_some_and(|v| !v.is_empty()) {
                schema(s["items"].take())
            } else {
                json!({"type":"string"})
            };
        }
        "string" => {
            if s["pattern"].is_string() {
                out["pattern"] = s["pattern"].take();
            }
            let values = s["enum"]
                .as_array()
                .cloned()
                .unwrap_or_else(|| s.get("const").cloned().into_iter().collect());
            if !values.is_empty() {
                out["enum"] = Value::Array(
                    values
                        .into_iter()
                        .map(|v| {
                            if v.is_string() {
                                v
                            } else {
                                v.to_string().into()
                            }
                        })
                        .collect(),
                );
            }
        }
        "number" | "integer" => {
            for k in ["minimum", "maximum"] {
                if s[k].is_number() {
                    out[k] = s[k].take();
                }
            }
        }
        _ => {}
    }
    out
}

pub(super) mod interactions {
    use super::{FUNCTION, HashMap, MODEL, TEXT, Value, VecDeque, items, json, text};

    const PACKED: &str = "gaip1:";
    const SKIP: &str = "skip_thought_signature_validator";
    const FALLBACK_SIGNATURES: &[&str] = &[
        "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",
    ];

    fn first<'a>(v: &'a Value, keys: &[&str]) -> &'a str {
        keys.iter().map(|key| text(&v[*key])).find(|s| !s.is_empty()).unwrap_or_default()
    }

    fn media(part: &Value) -> Option<Value> {
        for (camel, snake, field, keys) in [
            ("inlineData", "inline_data", "data", &["data"][..]),
            ("fileData", "file_data", "uri", &["fileUri", "file_uri"][..]),
        ] {
            let source = part.get(camel).filter(|v| v.is_object()).unwrap_or(&part[snake]);
            let data = first(source, keys);
            if data.is_empty() {
                continue;
            }
            let mime = match first(source, &["mimeType", "mime_type"]) {
                "" => "application/octet-stream",
                mime => mime,
            };
            let kind = match mime.split('/').next() {
                Some(kind @ ("image" | "audio" | "video")) => kind,
                _ => "document",
            };
            let mut item = json!({"type":kind, "mime_type":mime});
            item[field] = data.into();
            return Some(item);
        }
        None
    }

    fn result_text(mut value: &Value) -> String {
        while let Some(obj) = value.as_object().filter(|o| o.len() == 1) {
            let Some(inner) = obj.get("result") else { break };
            value = inner;
        }
        match value {
            Value::String(s) => s.clone(),
            Value::Null => "\"\"".into(),
            _ => value.to_string(),
        }
    }

    fn valid(sig: &str) -> bool {
        !sig.trim().is_empty()
            && sig != SKIP
            && !sig.starts_with(PACKED)
            && !FALLBACK_SIGNATURES.contains(&sig)
    }

    fn replay<'a>(part: &Value, raw: &'a str, steps: &mut Vec<Value>) -> Option<&'a str> {
        if part["functionCall"].is_object() {
            let Some(packed) = raw.strip_prefix(PACKED) else {
                return valid(raw).then_some(raw);
            };
            let (thoughts, own) = packed.split_once(':')?;
            if own.contains(':') || own.contains(',') {
                return None;
            }
            for sig in thoughts.split(',').filter(|s| valid(s)) {
                steps.push(json!({"type":"thought", "signature":sig}));
            }
            return valid(own).then_some(own);
        }
        let summary = text(&part[TEXT]);
        if valid(raw) && (part["thought"] == true || summary.is_empty()) {
            let mut step = json!({"type":"thought", "signature":raw});
            if !summary.is_empty() {
                step["summary"] = json!([{"type":TEXT,"text":summary}]);
            }
            steps.push(step);
        }
        None
    }

    fn flush(steps: &mut Vec<Value>, kind: &str, content: &mut Vec<Value>) {
        if !content.is_empty() {
            let mut step = json!({"type":kind});
            step["content"] = Value::Array(std::mem::take(content));
            steps.push(step);
        }
    }

    fn history(contents: &[Value], verified: impl Fn(usize, usize, &str) -> bool) -> Vec<Value> {
        let mut steps = Vec::new();
        let mut pending: HashMap<&str, VecDeque<String>> = HashMap::new();
        let mut seq = 0usize;
        let mut next_id = || {
            seq += 1;
            format!("call_{seq}")
        };
        for (turn, content) in contents.iter().enumerate() {
            let parts = items(&content["parts"]);
            if content["role"] == MODEL {
                // Authenticate the entire envelope before splitting its signed steps.
                let signatures: Vec<_> = parts.iter().enumerate().map(|(index, part)| {
                    let raw = first(part, &["thoughtSignature", "thought_signature"]);
                    if raw.is_empty() || raw == SKIP || !verified(turn, index, raw) {
                        return None;
                    }
                    replay(part, raw, &mut steps)
                }).collect();
                for (part, signature) in parts.iter().zip(signatures) {
                    let call = &part["functionCall"];
                    if call.is_object() {
                        let name = text(&call["name"]);
                        let id = match text(&call["id"]) {
                            "" => {
                                let id = next_id();
                                pending.entry(name).or_default().push_back(id.clone());
                                id
                            }
                            id => id.to_owned(),
                        };
                        let mut step = json!({"type":"function_call", "id":id, "name":name,
                            "arguments":call.get("args").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!({}))});
                        if let Some(sig) = signature {
                            step["signature"] = sig.into();
                        }
                        steps.push(step);
                    } else if part["thought"] != true && !text(&part[TEXT]).trim().is_empty() {
                        let item = json!({"type":TEXT, "text":part[TEXT]});
                        if let Some(previous) = steps.last_mut()
                            .filter(|step| step["type"] == "model_output")
                            .and_then(|step| step["content"].as_array_mut())
                        {
                            previous.push(item);
                        } else {
                            steps.push(json!({"type":"model_output", "content":[item]}));
                        }
                    }
                }
                continue;
            }
            let mut group = Vec::new();
            for part in parts {
                let response = &part["functionResponse"];
                if response.is_object() {
                    flush(&mut steps, "user_input", &mut group);
                    let name = text(&response["name"]);
                    let id = match text(&response["id"]) {
                        "" => pending.get_mut(name).and_then(VecDeque::pop_front).unwrap_or_else(&mut next_id),
                        id => id.to_owned(),
                    };
                    steps.push(json!({"type":"function_result", "name":name, "call_id":id,
                        "result":result_text(&response["response"]), "is_error":false}));
                } else if let Some(item) = media(part) {
                    group.push(item);
                } else if !text(&part[TEXT]).trim().is_empty() {
                    group.push(json!({"type":TEXT,"text":part[TEXT]}));
                }
            }
            flush(&mut steps, "user_input", &mut group);
        }
        steps
    }

    fn generation(gc: &Value) -> Value {
        let mut out = json!({});
        let thinking = &gc["thinkingConfig"];
        let level = text(&thinking["thinkingLevel"]);
        if !level.is_empty() {
            out["thinking_level"] = level.to_lowercase().into();
            if thinking["includeThoughts"] != false {
                out["thinking_summaries"] = "auto".into();
            }
        }
        for (key, target) in [("maxOutputTokens", "max_output_tokens"), ("temperature", "temperature"), ("topP", "top_p")] {
            if gc[key].is_number() {
                out[target] = gc[key].clone();
            }
        }
        if !items(&gc["stopSequences"]).is_empty() {
            out["stop_sequences"] = gc["stopSequences"].clone();
        }
        out
    }

    pub(crate) fn body(model: &str, body: &Value, verified: impl Fn(&str, usize, usize, &str) -> bool) -> Value {
        let req = body.get("request").filter(|v| v.is_object()).unwrap_or(body);
        let model = if model.is_empty() { text(&body[MODEL]) } else { model };
        let model = model.strip_prefix("models/").unwrap_or(model);
        let mut out = json!({"model":model, "store":false, "stream":true,
            "generation_config":generation(&req["generationConfig"])});
        out["input"] = Value::Array(history(items(&req["contents"]), |turn, part, raw| verified(model, turn, part, raw)));
        let system = items(&req["systemInstruction"]["parts"]).iter().map(|p| text(&p[TEXT]))
            .filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
        if !system.is_empty() {
            out["system_instruction"] = system.into();
        }
        let tools: Vec<_> = items(&req["tools"]).iter().flat_map(|t| items(&t["functionDeclarations"]))
            .filter(|f| !text(&f["name"]).is_empty()).map(|f| {
                let schema = f.get("parameters").filter(|v| v.is_object())
                    .or_else(|| f.get("parametersJsonSchema").filter(|v| v.is_object()));
                json!({"type":FUNCTION,"name":f["name"],"description":text(&f["description"]),
                    "parameters":schema.cloned().unwrap_or_else(|| json!({"type":"object","properties":{}}))})
            }).collect();
        if !tools.is_empty() {
            out["tools"] = Value::Array(tools);
            let cfg = &req["toolConfig"]["functionCallingConfig"];
            let names = items(&cfg["allowedFunctionNames"]);
            let choice = match text(&cfg["mode"]).to_ascii_lowercase().as_str() {
                "any" if !names.is_empty() => json!({"allowed_tools":{"mode":"any","tools":names}}),
                mode @ ("any" | "none") => mode.into(),
                _ => return out,
            };
            out["generation_config"]["tool_choice"] = choice;
        }
        out
    }
}
