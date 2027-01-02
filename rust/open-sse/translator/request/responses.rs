use super::*;
use ring::digest::{SHA256, digest};
use std::collections::{HashMap, HashSet};
const NAME_LIMIT: usize = 128;
const CALL_LIMIT: usize = 64;
const LABEL_LIMIT: usize = 28;
const HASH_BYTES: usize = 12;
fn nonempty(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}
fn string(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
fn lines(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.into();
    }
    items(v)
        .iter()
        .filter_map(|c| c["text"].as_str().or(c["content"].as_str()))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
fn reasoning_summary(item: &Value) -> String {
    [&item["summary"], &item["content"]].into_iter().map(|parts| {
        items(parts).iter().map(|part| text(&part[TEXT]))
            .filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
    }).find(|s| !s.is_empty()).unwrap_or_default()
}
fn schema(v: &Value) -> Value {
    let mut p = if v.is_null() {
        json!({"type":"object"})
    } else {
        v.clone()
    };
    if p["type"] == "object" && p["properties"].is_null() {
        p["properties"] = json!({})
    }
    p
}
fn function(f: &Value, name: &str) -> Value {
    let mut out = json!({"name":name,"description":text(&f["description"]),"parameters":schema(&f["parameters"])});
    if let Some(v) = f.get("strict") {
        out["strict"] = v.clone()
    }
    out
}
fn call_id(v: &Value) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static SEQ: AtomicU64 = AtomicU64::new(1);
    if let Some(id) = v.as_str().filter(|id| !id.is_empty()) {
        let units: Vec<_> = id.encode_utf16().take(CALL_LIMIT).collect();
        return String::from_utf16_lossy(&units);
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    format!("call_{}_{}", now.as_millis(), SEQ.fetch_add(1, Ordering::Relaxed))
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
fn joined_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(a) => a.iter().map(joined_text).collect::<Vec<_>>().join(","),
        _ => string(v),
    }
}
fn text_part(kind: &str, part: &Value) -> Value {
    let mut out = json!({"type":kind});
    if let Some(value) = part.get(TEXT) {
        out[TEXT] = value.clone();
    }
    out
}
fn chat_part(p: &Value) -> Value {
    match text(&p["type"]) {
        "input_text" | "output_text" => text_part(TEXT, p),
        "input_image" => {
            let mut image = json!({"url":"","detail":"auto"});
            if let Some(url) = [&p[IMAGE_URL], &p["file_id"]].into_iter().find(|v| truthy(v)) {
                image["url"] = url.clone();
            }
            if truthy(&p["detail"]) {
                image["detail"] = p["detail"].clone();
            }
            json!({"type":IMAGE_URL,"image_url":image})
        }
        _ => p.clone(),
    }
}
fn response_part(p: &Value, typ: &str) -> Value {
    match text(&p["type"]) {
        TEXT => text_part(typ, p),
        IMAGE_URL => {
            let image = &p[IMAGE_URL];
            let mut out = json!({"type":"input_image","detail":"auto"});
            if image.is_string() {
                out[IMAGE_URL] = image.clone();
            } else if let Some(url) = image.get("url") {
                out[IMAGE_URL] = url.clone();
            }
            if truthy(&image["detail"]) {
                out["detail"] = image["detail"].clone();
            }
            out
        }
        "input_image" => p.clone(),
        _ => {
            let value = [&p[TEXT], &p["content"]].into_iter().find(|v| truthy(v));
            json!({"type":typ,"text":value.map(string).unwrap_or_else(|| p.to_string())})
        }
    }
}
fn alias(ns: &str, name: &str, reserved: &HashSet<String>) -> String {
    let label: String = name
        .encode_utf16()
        .take(LABEL_LIMIT)
        .map(|u| {
            if u < 128 && ((u as u8).is_ascii_alphanumeric() || matches!(u as u8, b'_' | b'-')) {
                u as u8 as char
            } else {
                '_'
            }
        })
        .collect();
    let key = json!([ns, name]);
    let mut n = 0u64;
    loop {
        let d = digest(&SHA256, format!("{key}:{n}").as_bytes());
        let hash: String = d.as_ref()[..HASH_BYTES]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let a = format!("ns_{label}_{hash}");
        if !reserved.contains(&a) {
            return a;
        }
        n += 1;
    }
}
#[derive(Default)]
pub(crate) struct Tools {
    identities: HashMap<String, Value>,
    names: HashMap<(String, String), String>,
    aliases: HashMap<String, Option<String>>,
    reserved: HashSet<String>,
}
impl Tools {
    pub(crate) fn has_namespaces(&self) -> bool {
        !self.names.is_empty()
    }
    pub(crate) fn identity(&self, name: &str) -> Option<&Value> {
        self.identities.get(
            self.aliases
                .get(name)
                .and_then(|s| s.as_deref())
                .unwrap_or(name),
        )
    }
    fn resolve(&self, v: &Value, name: &str) -> String {
        if let Some(ns) = nonempty(&v["namespace"]) {
            return self
                .names
                .get(&(ns.into(), name.into()))
                .cloned()
                .unwrap_or_else(|| alias(ns, name, &self.reserved));
        }
        self.aliases
            .get(name)
            .cloned()
            .flatten()
            .unwrap_or_else(|| name.to_owned())
    }
    pub(crate) fn prepare(body: &Value) -> Option<(Self, Vec<Value>)> {
        let all: Vec<_> = items(&body["tools"])
            .iter()
            .chain(
                items(&body["input"])
                    .iter()
                    .filter(|v| v["type"] == "additional_tools")
                    .flat_map(|v| items(&v["tools"])),
            )
            .collect();
        let mut map = Self::default();
        let mut flat = vec![];
        for g in &all {
            if g["type"] != "namespace" {
                if let Some(name) = nonempty(&g[FUNCTION]["name"]).or(nonempty(&g["name"])) {
                    map.reserved.insert(name.into());
                }
            }
        }
        for g in all {
            let grouped = g["type"] == "namespace";
            let list = if grouped {
                items(&g["tools"])
            } else {
                std::slice::from_ref(g)
            };
            for t in list {
                if !matches!(text(&t["type"]), "" | FUNCTION | "custom") {
                    continue;
                }
                if !grouped && t[FUNCTION].is_object() {
                    flat.push(t.clone());
                    continue;
                }
                let Some(original) = nonempty(&t["name"]) else {
                    continue;
                };
                let mut name = original.to_string();
                let mut desc = text(&t["description"]).to_string();
                if grouped {
                    let Some(ns) = nonempty(&g["name"]) else {
                        continue;
                    };
                    let key = (ns.to_string(), name.clone());
                    if let Some(prev) = map.names.get(&key) {
                        if map.identities[prev]["type"] != t["type"] {
                            return None;
                        }
                        continue;
                    }
                    name = alias(ns, original, &map.reserved);
                    map.reserved.insert(name.clone());
                    map.names.insert(key, name.clone());
                    map.identities.insert(
                        name.clone(),
                        json!({"namespace":ns,"name":original,"type":t["type"]}),
                    );
                    for (spelling, enabled) in [
                        (format!("{ns}.{original}"), true),
                        (original.to_owned(), ns == "functions"),
                    ] {
                        map.aliases
                            .entry(spelling)
                            .and_modify(|a| *a = None)
                            .or_insert_with(|| enabled.then(|| name.clone()));
                    }
                    desc = [
                        format!("Namespace: {ns}."),
                        text(&g["description"]).to_owned(),
                        desc,
                    ]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                }
                let mut f = function(t, &name);
                if t["type"] == "custom" {
                    if !grouped {
                        map.identities
                            .insert(name.clone(), json!({"name":name,"type":"custom"}));
                    }
                    let hint = [
                        text(&t["format"]["syntax"]),
                        text(&t["format"]["definition"]),
                    ]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                    desc = [desc, hint]
                        .into_iter()
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    f = json!({"name":name,"parameters":{"type":"object","properties":{"input":{"type":"string","description":"Raw freeform input for this custom tool"}},"required":["input"],"additionalProperties":false}});
                }
                f["description"] = desc.into();
                flat.push(json!({"type":FUNCTION,"function":f}));
            }
        }
        map.aliases
            .retain(|k, v| v.is_some() && !map.reserved.contains(k));
        Some((map, flat))
    }
}
pub(super) fn to_chat(mut b: Value) -> Option<Value> {
    for k in ["_toolNameMap", "_customToolNames", "_namespaceToolMap"] {
        b.as_object_mut()?.remove(k);
    }
    if !b["input"].is_array() && !b["input"].is_string() {
        return Some(b);
    }
    let (map, tools) = Tools::prepare(&b)?;
    if b["tools"].is_array() || !tools.is_empty() {
        b["tools"] = tools.into()
    }
    let c = &b["tool_choice"];
    if matches!(text(&c["type"]), FUNCTION | "custom") {
        let name = map.resolve(c, nonempty(&c["name"]).or(nonempty(&c[FUNCTION]["name"]))?);
        let identity = map.identity(&name);
        if (nonempty(&c["namespace"]).is_some() || identity.is_some())
            && identity?["type"] != c["type"]
        {
            return None;
        }
        b["tool_choice"] = json!({"type":FUNCTION,"function":{"name":name}});
    }
    let mut messages = vec![];
    if truthy(&b["instructions"]) {
        messages.push(json!({"role":SYSTEM,"content":b["instructions"]}))
    }
    let input = b["input"].take();
    if items(&input).is_empty() {
        messages.push(
            json!({"role":USER,"content":[{"type":TEXT,"text":nonempty(&input).unwrap_or("...")}]}),
        )
    }
    let mut pending = json!({});
    let mut calls: Option<Value> = None;
    for i in items(&input) {
        let kind = text(&i["type"]);
        match kind {
            "reasoning" => {
                let s = reasoning_summary(i);
                if !s.is_empty() {
                    pending["reasoning_content"] = [text(&pending["reasoning_content"]), &s]
                        .into_iter()
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n")
                        .into()
                }
                if !text(&i["encrypted_content"]).is_empty() {
                    pending["encrypted_content"] = i["encrypted_content"].clone()
                }
            }
            "function_call" | "custom_tool_call" => {
                let m = calls.get_or_insert_with(|| {
                    let mut m = std::mem::replace(&mut pending, json!({}));
                    m["role"] = ASSISTANT.into();
                    m["content"] = Value::Null;
                    m["tool_calls"] = json!([]);
                    m
                });
                let Some(n) = nonempty(&i["name"]) else {
                    continue;
                };
                let args = if kind == "custom_tool_call" {
                    let input = if i["input"].is_null() {
                        Value::String(String::new()).to_string()
                    } else {
                        string(&i["input"])
                    };
                    json!({"input":input}).to_string()
                } else if i["arguments"].is_null() {
                    "{}".into()
                } else {
                    string(&i["arguments"])
                };
                let mut call = json!({"type":FUNCTION,"function":{"name":map.resolve(i,n),"arguments":args}});
                if let Some(id) = i.get("call_id") {
                    call["id"] = id.clone();
                }
                m["tool_calls"].as_array_mut()?.push(call);
            }
            "function_call_output" | "custom_tool_call_output" => {
                messages.extend(calls.take());
                let mut result = json!({"role":TOOL});
                if let Some(id) = i.get("call_id") {
                    result["tool_call_id"] = id.clone();
                }
                if let Some(output) = i.get("output") {
                    result["content"] = string(output).into();
                }
                messages.push(result);
            }
            "message" | "" if i["role"].is_string() => {
                messages.extend(calls.take());
                let mut m = std::mem::replace(&mut pending, json!({}));
                if i["role"] != ASSISTANT {
                    m = json!({})
                }
                m["role"] = i["role"].clone();
                m["content"] = if let Some(parts) = i["content"].as_array() {
                    Value::Array(parts.iter().map(chat_part).collect())
                } else {
                    i["content"].clone()
                };
                messages.push(m)
            }
            _ => {}
        }
    }
    messages.extend(calls);
    b["messages"] = messages.into();
    if b.get("max_tokens").is_none() && b.get("max_output_tokens").is_some() {
        b["max_tokens"] = b["max_output_tokens"].clone()
    }
    if b["reasoning"]["effort"].is_string() {
        b["reasoning_effort"] = b["reasoning"]["effort"].clone()
    }
    for k in [
        "max_output_tokens",
        "input",
        "instructions",
        "include",
        "prompt_cache_key",
        "store",
        "reasoning",
        "client_metadata",
    ] {
        b.as_object_mut()?.remove(k);
    }
    Some(b)
}
impl RequestFormat {
    pub(crate) fn gemini_rtk_responses(mut chat: Value) -> Value {
        normalize_tools(&mut chat);
        from_chat_inner(chat, true)
    }
}

pub(super) fn from_chat(b: Value) -> Value {
    from_chat_inner(b, false)
}

fn from_chat_inner(mut b: Value, keep_errors: bool) -> Value {
    let limit = ["max_output_tokens", "max_completion_tokens", "max_tokens"]
        .iter()
        .find_map(|k| b.get(*k))
        .cloned();
    if !b["input"].is_null() {
        b["stream"] = true.into();
        if let Some(n) = limit {
            b["max_output_tokens"] = n
        }
        if let Some(o) = b.as_object_mut() {
            o.remove("max_tokens");
            o.remove("max_completion_tokens");
        }
        return b;
    }
    let mut out = json!({"model":b["model"],"stream":true,"store":false});
    let mut input = vec![];
    let mut instructions = None;
    for m in items(&b["messages"]) {
        let role = text(&m["role"]);
        let c = &m["content"];
        match role {
            SYSTEM | "developer" => {
                instructions.get_or_insert_with(|| lines(c));
                continue;
            }
            TOOL => {
                let output = match c {
                    Value::Null => String::new(),
                    Value::Array(a) => a
                        .iter()
                        .map(|p| {
                            if p[TEXT].is_null() {
                                p.to_string()
                            } else {
                                joined_text(&p[TEXT])
                            }
                        })
                        .collect(),
                    _ => string(c),
                };
                let mut item = json!({"type":"function_call_output","call_id":call_id(&m["tool_call_id"]),"output":output});
                if keep_errors && m["is_error"] == true {
                    item["is_error"] = true.into();
                }
                input.push(item);
                continue;
            }
            USER | ASSISTANT => {}
            _ => continue,
        }
        if role == ASSISTANT {
            let encrypted = [
                &m["encrypted_content"],
                &m["reasoning_encrypted_content"],
                &m["reasoning"]["encrypted_content"],
            ]
            .into_iter()
            .find_map(nonempty);
            let summary = nonempty(&m["reasoning_content"])
                .or(nonempty(&m["reasoning"]))
                .map(str::to_owned)
                .unwrap_or_else(|| lines(&m["reasoning_details"]));
            let mut item = json!({"type":"reasoning"});
            if !summary.is_empty() {
                item["summary"] = json!([{"type":"summary_text","text":summary}])
            }
            if let Some(e) = encrypted {
                item["encrypted_content"] = e.into()
            }
            if encrypted.is_some() || !summary.is_empty() {
                input.push(item)
            }
        }
        let typ = if role == USER {
            "input_text"
        } else {
            "output_text"
        };
        let content = if c.is_string() {
            vec![json!({"type":typ,"text":c})]
        } else {
            items(c).iter().map(|p| response_part(p, typ)).collect()
        };
        if !content.is_empty() {
            input.push(json!({"type":"message","role":role,"content":content}))
        }
        if role == ASSISTANT {
            for tc in items(&m["tool_calls"]) {
                let f = &tc[FUNCTION];
                let Some(name) = nonempty(&f["name"]) else {
                    continue;
                };
                let mut args = string(&f["arguments"]);
                if f["arguments"].is_null() || serde_json::from_str::<Value>(&args).is_err() {
                    args = "{}".into()
                }
                input.push(json!({"type":"function_call","name":name.trim().chars().take(NAME_LIMIT).collect::<String>(),"call_id":call_id(&tc["id"]),"arguments":args}));
            }
        }
    }
    out["instructions"] = instructions.unwrap_or_default().into();
    out["input"] = input.into();
    if let Some(tools) = b["tools"].as_array() {
        out["tools"] = Value::Array(
            tools
                .iter()
                .filter_map(|t| {
                    if t["type"] != FUNCTION {
                        return Some(t.clone());
                    }
                    let f = &t[FUNCTION];
                    let mut v = function(
                        f,
                        &nonempty(&f["name"])?
                            .trim()
                            .chars()
                            .take(NAME_LIMIT)
                            .collect::<String>(),
                    );
                    v["type"] = FUNCTION.into();
                    Some(v)
                })
                .collect(),
        )
    }
    for k in [
        "temperature",
        "top_p",
        "reasoning",
        "service_tier",
        "prompt_cache_key",
    ] {
        if let Some(v) = b.get(k) {
            out[k] = v.clone()
        }
    }
    if let Some(n) = limit {
        out["max_output_tokens"] = n
    }
    if let Some(v) = b.get("reasoning_effort") {
        out["reasoning"] = json!({"effort":v,"summary":"auto"})
    }
    out
}
