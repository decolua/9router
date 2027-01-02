mod transport;
pub(super) use transport::execute;
pub(crate) use transport::models;
use super::TransportError::{DeliveryUnknown, InvalidRequest};
use super::{TransportError, lookup};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::Response;
use ring::digest::{Context, SHA256};
use serde_json::{Value, json};
use uuid::Uuid;

const MAX_LINE: usize = 8 * 1024 * 1024;
const DEFAULT_OUTPUT: u64 = 32_768;
const DONE: &str = "data: [DONE]\n\n";

fn text(content: &Value) -> String {
    match content {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|v| v["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => content.to_string(),
    }
}

const MAX_INLINE: usize = 512 * 1024;
const MAX_PAYLOAD: usize = 6 * 1024 * 1024;
const BUDGET_REASON: &str = "payload over Qoder size budget";
const DOCUMENT_REASON: &str = "Qoder reads documents via its file API, not inlined bytes";

fn omitted(name: &str, bytes: usize, reason: &str) -> String {
    let size = if bytes == 0 {
        String::new()
    } else {
        format!(", {bytes} bytes")
    };
    format!("[file omitted: {name}{size} — {reason}]")
}

fn decoded_size(data: &str) -> usize {
    let len = data.bytes().filter(|b| !b.is_ascii_whitespace()).count();
    let padding = data
        .trim_end()
        .bytes()
        .rev()
        .take(2)
        .take_while(|b| *b == b'=')
        .count();
    (len.saturating_mul(3) / 4).saturating_sub(padding)
}

fn data_uri(raw: &str) -> Option<(&str, &str)> {
    let (mime, data) = raw.strip_prefix("data:")?.split_once(";base64,")?;
    (!mime.is_empty()
        && mime.len() <= 128
        && mime
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/.-_+".contains(&b)))
    .then_some((mime, data))
}

fn clean_text(mut input: &str, strip: bool) -> String {
    let mut out = String::new();
    while let Some(pos) = input.find("data:") {
        out.push_str(&input[..pos]);
        input = &input[pos..];
        let header = &input.as_bytes()[..input.len().min(150)];
        let Some(end) = header.iter().position(|b| *b == b',') else {
            out.push_str("data:");
            input = &input[5..];
            continue;
        };
        let Some((mime, _)) = data_uri(&input[..=end]) else {
            out.push_str("data:");
            input = &input[5..];
            continue;
        };
        let rest = &input[end + 1..];
        let n = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || b"+/= \t\r\n".contains(b))
            .count();
        let bytes = decoded_size(&rest[..n]);
        if strip || bytes > MAX_INLINE {
            out.push_str(&omitted(
                mime,
                bytes,
                if strip {
                    BUDGET_REASON
                } else {
                    "inlined data URI stripped from Qoder context"
                },
            ));
        } else {
            out.push_str(&input[..end + 1 + n]);
        }
        input = &rest[n..];
    }
    out.push_str(input);
    out
}

fn image_url(raw: &str, strip: bool) -> Result<String, String> {
    if let Some((mime, data)) = data_uri(raw) {
        return inline_image(mime, data, strip);
    }
    if let Ok(url) = reqwest::Url::parse(raw) {
        if matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
        {
            return Ok(raw.to_owned());
        }
    }
    Err(omitted("attachment", 0, "unreadable data URI"))
}

fn inline_image(mime: &str, data: &str, strip: bool) -> Result<String, String> {
    let bytes = decoded_size(data);
    if strip {
        return Err(omitted("image", 0, BUDGET_REASON));
    }
    if !mime
        .get(..6)
        .is_some_and(|v| v.eq_ignore_ascii_case("image/"))
        || mime.len() <= 6
        || mime.len() > 128
        || !mime[6..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
    {
        return Err(omitted(
            "file",
            bytes,
            "non-image bytes are not inlined into Qoder context",
        ));
    }
    if bytes > MAX_INLINE {
        return Err(omitted("image", bytes, "upload unavailable; not inlined"));
    }
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let engine = if compact.ends_with('=') {
        &STANDARD
    } else {
        &STANDARD_NO_PAD
    };
    if bytes == 0 || engine.decode(&compact).is_err() {
        return Err(omitted("attachment", 0, "unreadable data URI"));
    }
    Ok(format!("data:{mime};base64,{compact}"))
}

fn normalize(message: &Value, strip: bool) -> Value {
    let mut prefix = Vec::new();
    let mut blocks = Vec::new();
    let content = &message["content"];
    if !content.is_array() {
        prefix.push(clean_text(&text(content), strip));
    }
    let parts = content.as_array().into_iter().flatten().filter_map(|part| {
        let source = &part["source"];
        let file = &part["file"];
        Some(match part["type"].as_str() {
            Some("image_url") => image_url(
                part["image_url"]
                    .as_str()
                    .or_else(|| part["image_url"]["url"].as_str())?,
                strip,
            ),
            Some("image") if source["type"] == "base64" => inline_image(
                source["media_type"].as_str().unwrap_or("image/png"),
                source["data"].as_str()?,
                strip,
            ),
            Some("image") => image_url(source["url"].as_str()?, strip),
            Some("file") => {
                let name = file["filename"]
                    .as_str()
                    .or_else(|| file["name"].as_str())
                    .unwrap_or("file");
                let raw = file["file_data"].as_str().unwrap_or_default();
                Err(omitted(
                    name,
                    decoded_size(data_uri(raw).map_or(raw, |(_, data)| data)),
                    DOCUMENT_REASON,
                ))
            }
            Some("document") => Err(omitted(
                part["title"].as_str().unwrap_or("document"),
                decoded_size(source["data"].as_str().unwrap_or_default()),
                DOCUMENT_REASON,
            )),
            _ => Err(clean_text(part["text"].as_str()?, strip)),
        })
    });
    let extras = message["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|raw| image_url(raw, strip));
    for part in parts.chain(extras) {
        match part {
            Ok(url) => {
                if !prefix.is_empty() {
                    blocks.push(json!({"type":"text","text":prefix.join("\n")}));
                    prefix.clear();
                }
                blocks.push(json!({"type":"image_url","image_url":{"url":url}}));
            }
            Err(value) if value.is_empty() => (),
            Err(value) if blocks.is_empty() => prefix.push(value),
            Err(value) => blocks.push(json!({"type":"text","text":value})),
        }
    }
    if blocks.is_empty() {
        Value::String(prefix.join("\n"))
    } else {
        Value::Array(blocks)
    }
}

fn normalized_messages(
    input: &[Value],
    strip: bool,
) -> Result<(String, Vec<Value>), TransportError> {
    let mut system = Vec::new();
    let mut messages = Vec::new();
    let mut size = 2usize;
    for m in input.iter().filter(|m| m.is_object()) {
        let content = normalize(m, strip);
        if m["role"] == "system" {
            let value = text(&content);
            size = size.saturating_add(value.len());
            if !value.is_empty() {
                system.push(value);
            }
        } else {
            let mut msg = json!({});
            for (k, v) in m.as_object().ok_or(InvalidRequest)? {
                if k != "images" && k != "content" {
                    msg[k.as_str()] = v.clone();
                }
            }
            msg["content"] = content;
            size = size.saturating_add(msg.to_string().len() + 1);
            messages.push(msg);
        }
        if size > MAX_PAYLOAD {
            if strip {
                return Err(InvalidRequest);
            }
            drop(messages);
            drop(system);
            return normalized_messages(input, true);
        }
    }
    Ok((system.join("\n\n"), messages))
}

fn short_hash(hash: Context) -> String {
    hash.finish().as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn count(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str()?.trim().parse().ok())
}

fn capacity(v: &Value) -> Option<u64> {
    if let Some(n) = count(v) {
        return (n > 0).then_some(n);
    }
    let s = v.as_str()?.trim().to_ascii_uppercase();
    let (number, factor) = if let Some(n) = s.strip_suffix('K') {
        (n, 1_000.)
    } else if let Some(n) = s.strip_suffix('M') {
        (n, 1_000_000.)
    } else {
        return None;
    };
    let n = number.trim().parse::<f64>().ok()? * factor;
    (n.is_finite() && n >= 1. && n < u64::MAX as f64).then_some(n as u64)
}

fn context_limit(config: &Value, system: &str, messages: &[Value], tools: &[Value]) -> Option<u64> {
    let list = config["context_config"]
        .as_array()
        .or_else(|| config["contextConfig"].as_array())?;
    let mut tiers: Vec<_> = list
        .iter()
        .filter_map(|tier| {
            let size = [
                "tokenCount",
                "token_count",
                "max_input_tokens",
                "maxInputTokens",
                "contextLength",
                "context_length",
            ]
            .iter()
            .find_map(|k| capacity(&tier[*k]))?;
            Some((size, tier))
        })
        .collect();
    tiers.sort_by_key(|t| t.0);
    let largest = tiers.last()?.0;
    let default = tiers
        .iter()
        .find(|(_, t)| t["isDefault"] == true || t["is_default"] == true || t["default"] == true)
        .unwrap_or(&tiers[0])
        .0;
    let mode = std::env::var("QODER_CONTEXT_TIER")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mode.as_str() {
        "max" => return Some(largest),
        "default" => return Some(default),
        "" | "auto" => (),
        _ => {
            for (size, tier) in &tiers {
                if capacity(&Value::String(mode.clone())) == Some(*size)
                    || ["name", "label", "display_name", "displayName", "key", "id"]
                        .iter()
                        .any(|k| {
                            tier[*k]
                                .as_str()
                                .is_some_and(|s| s.trim().eq_ignore_ascii_case(&mode))
                        })
                {
                    return Some(*size);
                }
            }
        }
    }
    let current = capacity(&config["max_input_tokens"])
        .or_else(|| capacity(&config["maxInputTokens"]))
        .unwrap_or(default);
    if current >= largest {
        return None;
    }
    let prompt = json!({"system":system,"messages":messages,"tools":tools}).to_string();
    let units: usize = prompt
        .chars()
        .map(|c| match c as u32 {
            0x1100..=0x11ff
            | 0x2e80..=0x9fff
            | 0xac00..=0xd7af
            | 0xf900..=0xfaff
            | 0xff00..=0xffef => 4,
            _ => c.len_utf16(),
        })
        .sum();
    let needed = (units.div_ceil(4) as u64 * 115).div_ceil(100);
    (needed > current).then(|| {
        tiers
            .iter()
            .find(|t| t.0 >= needed)
            .map_or(largest, |t| t.0)
    })
}

// The caller supplies the selected account's regional catalog, never client model_config.
pub(super) fn prepare(
    provider: &str,
    model: &str,
    body: &Value,
    credentials: &Value,
    catalog: &Value,
) -> Result<(&'static str, Value), TransportError> {
    let entry = lookup(provider)
        .filter(|p| matches!(p.id, "qoder" | "qoder-cn"))
        .ok_or(InvalidRequest)?;
    let region = if entry.id == "qoder-cn" { "cn" } else { "intl" };
    let psd = &credentials["providerSpecificData"];
    let token = credentials["accessToken"]
        .as_str()
        .unwrap_or_default()
        .trim();
    let api_key = credentials["apiKey"].as_str().unwrap_or_default().trim();
    if token.starts_with("pt-") || api_key.starts_with("pt-") {
        return Err(TransportError::UnsupportedProvider);
    }
    let user = psd["userId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(InvalidRequest)?;
    if token.is_empty()
        || credentials["provider"] != entry.id
        || psd["region"] != region
        || catalog["provider"] != entry.id
        || catalog["region"] != region
        || catalog["userId"] != user
    {
        return Err(InvalidRequest);
    }
    let key = model
        .strip_prefix(entry.id)
        .and_then(|s| s.strip_prefix('/'))
        .or_else(|| model.strip_prefix("qoder/"))
        .unwrap_or(model);
    let regional = catalog[region].as_object().ok_or(InvalidRequest)?;
    let mut config = match regional.get(key) {
        Some(v) => v.clone(),
        None if matches!(key, "smodel" | "cmodel") => {
            json!({"model":"","format":"openai","source":"system","url":"",
            "display_name":if key == "smodel" {"Sonus"} else {"Cantus"},"is_vl":true,"is_reasoning":true,"max_input_tokens":180000})
        }
        None => return Err(InvalidRequest),
    };
    if key.trim().is_empty()
        || !config.as_object().is_some_and(|v| !v.is_empty())
        || config.get("key").is_some_and(|v| v != key)
    {
        return Err(InvalidRequest);
    }
    config["key"] = json!(key);
    let mut limit = count(&config["max_output_tokens"])
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_OUTPUT);
    for field in ["max_tokens", "max_completion_tokens"] {
        if let Some(n) = body[field].as_u64().filter(|n| *n > 0) {
            limit = limit.min(n)
        }
    }
    let input = body["messages"].as_array().ok_or(InvalidRequest)?;
    let (system, messages) = normalized_messages(input, false)?;
    if messages.is_empty() {
        return Err(InvalidRequest);
    }
    let mut record = Context::new(&SHA256);
    record.update(b"qoder-record\0");
    record.update(key.as_bytes());
    for msg in &messages {
        for part in [&msg["role"], &msg["content"]] {
            if part.is_array() || part.as_str().is_some_and(|s| !s.is_empty()) {
                record.update(b"\0");
                if let Some(s) = part.as_str() {
                    record.update(s.as_bytes())
                } else {
                    record.update(part.to_string().as_bytes())
                }
            }
        }
    }
    let tools = body["tools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if body["tools"].is_array() {
        record.update(b"\0");
        record.update(body["tools"].to_string().as_bytes());
    }
    record.update(format!("\0mt={limit}").as_bytes());
    let record = short_hash(record);
    let mut session = Context::new(&SHA256);
    session.update(b"qoder-session\0");
    session.update(user.as_bytes());
    session.update(b"\0");
    session.update(key.as_bytes());
    let last = messages
        .iter()
        .rev()
        .find(|m| m["role"] == "user")
        .map(|m| text(&m["content"]))
        .unwrap_or_default();
    let mut name: String = last.chars().take(30).collect();
    if name.len() < last.len() {
        name.push_str("...")
    }
    let tier = context_limit(&config, &system, &messages, tools);
    let mut payload = json!({
        "request_id":Uuid::new_v4().to_string(), "request_set_id":record, "chat_record_id":record,
        "session_id":short_hash(session), "stream":true, "chat_task":"FREE_INPUT", "is_reply":true,
        "is_retry":false, "source":1, "version":"3", "session_type":"9router", "agent_id":"agent_common",
        "task_id":"common", "code_language":"", "chat_prompt":"", "image_urls":null, "aliyun_user_type":"",
        "system":system, "messages":messages, "tools":tools, "parameters":{"max_tokens":limit},
        "chat_context":{"chatPrompt":"", "imageUrls":null, "features":[], "text":last,
            "extra":{"context":[],"modelConfig":{"key":key,"is_reasoning":config["is_reasoning"] == true},"originalContent":last}},
        "model_config":config, "business":{"product":"9router", "version":env!("CARGO_PKG_VERSION"),
            "type":"agent", "stage":"start", "id":Uuid::new_v4().to_string(), "name":name,
            "begin_at":chrono::Utc::now().timestamp_millis()}
    });
    if let Some(size) = tier {
        payload["parameters"]["context_length"] = json!(size);
        payload["chat_context"]["extra"]["ideModelConfigOverride"] =
            json!({"max_input_tokens":size});
        payload["model_config"]["max_input_tokens"] = json!(size);
    }
    if payload.to_string().len() > MAX_PAYLOAD {
        return Err(InvalidRequest);
    }
    Ok((transport::endpoint(entry.id, token)?, payload))
}

fn usage(v: &Value) -> Option<Value> {
    let input = count(&v["prompt_tokens"]).or_else(|| count(&v["input_tokens"]));
    let output = count(&v["completion_tokens"]).or_else(|| count(&v["output_tokens"]));
    input.or(output)?;
    let (input, output) = (input.unwrap_or(0), output.unwrap_or(0));
    let mut out = json!({"prompt_tokens":input,"completion_tokens":output,
        "total_tokens":count(&v["total_tokens"]).unwrap_or(input.saturating_add(output))});
    let mut details = v["prompt_tokens_details"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(n) = count(&v["prompt_tokens_details"]["cached_tokens"]).or_else(|| {
        [
            "cached_tokens",
            "prompt_cache_hit_tokens",
            "cache_read_input_tokens",
        ]
        .iter()
        .find_map(|k| count(&v[*k]))
    }) {
        out["cached_tokens"] = json!(n);
        details.insert("cached_tokens".into(), json!(n));
    }
    if let Some(n) = count(&v["prompt_tokens_details"]["cache_creation_tokens"])
        .or_else(|| count(&v["cache_creation_input_tokens"]))
    {
        details.insert("cache_creation_tokens".into(), json!(n));
    }
    if !details.is_empty() {
        out["prompt_tokens_details"] = Value::Object(details)
    }
    if v["completion_tokens_details"].is_object() {
        out["completion_tokens_details"] = v["completion_tokens_details"].clone()
    }
    if let Some(n) = count(&v["reasoning_tokens"])
        .or_else(|| count(&v["completion_tokens_details"]["reasoning_tokens"]))
    {
        out["reasoning_tokens"] = json!(n);
    }
    Some(out)
}

struct Decoder {
    meta: Value,
    first: bool,
    done: bool,
    finish: Option<String>,
    finish_forwarded: bool,
    tokens: Option<Value>,
}

const MAX_ERROR: usize = 64 * 1024;
const QUEUE_CODE: u64 = 10605;
const MAX_QUEUE_DEPTH: usize = 6;
const MAX_QUEUE_NODES: usize = 1024;
const DEFAULT_RETRY: u64 = 30;
const MIN_RETRY: u64 = 15;
const MAX_RETRY: u64 = 60;

#[derive(Default, Clone)]
struct QueueFields {
    queue_type: Option<String>,
    queued: Option<bool>,
    available: Option<bool>,
    limited: Option<bool>,
    code: bool,
    retry: Option<u64>,
    wait: Option<u64>,
}

fn queue_flag(v: &Value) -> Option<bool> {
    v.as_bool().or_else(|| v.as_str()?.parse().ok())
}

fn seconds(v: &Value) -> Option<u64> {
    let n = v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())?;
    n.is_finite().then_some(n.ceil() as u64)
}

struct QueueScan {
    levels: [QueueFields; MAX_QUEUE_DEPTH + 1],
    nodes: usize,
    bytes: usize,
}

impl QueueScan {
    fn visit(&mut self, v: &Value, depth: usize) {
        if depth > MAX_QUEUE_DEPTH || self.nodes == 0 {
            return;
        }
        self.nodes -= 1;
        if let Some(s) = v.as_str() {
            let s = s.trim();
            if s.len() <= self.bytes && (s.starts_with('{') || s.starts_with('[')) {
                self.bytes -= s.len();
                if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                    self.visit(&parsed, depth);
                }
            }
            return;
        }
        if let Some(items) = v.as_array() {
            for item in items.iter().take(self.nodes) {
                if self.nodes == 0 {
                    break;
                }
                if item.is_object() || item.is_array() {
                    self.visit(item, depth + 1);
                } else {
                    self.nodes -= 1;
                }
            }
            return;
        }
        if !v.is_object() {
            return;
        }
        let fields = &mut self.levels[depth];
        fields.queue_type = fields.queue_type.take().or_else(|| v["queueType"].as_str()
            .filter(|s| s.len() <= 128 && !s.chars().any(char::is_control)).map(str::to_owned));
        fields.code |= count(&v["code"]) == Some(QUEUE_CODE);
        fields.limited = fields.limited.or_else(|| {
            v["subCode"].as_str().map(str::trim).filter(|s| !s.is_empty())
                .map(|s| s == "RESOURCE_LIMIT")
        });
        fields.queued = fields.queued.or_else(|| queue_flag(&v["isQueued"]));
        fields.available = fields.available.or_else(|| queue_flag(&v["serviceAvailable"]));
        fields.retry = fields.retry.or_else(|| seconds(&v["retryAfterSeconds"]));
        fields.wait = fields.wait.or_else(|| seconds(&v["waitTime"]));
        for key in ["error", "data", "body", "message", "cause", "result", "payload", "queueInfo"] {
            if let Some(child) = v.get(key) {
                self.visit(child, depth + 1);
            }
        }
    }
}

fn queue_retry(root: &Value, status: u64) -> Option<(u64, Option<String>)> {
    let mut scan = QueueScan {
        levels: std::array::from_fn(|_| QueueFields::default()),
        nodes: MAX_QUEUE_NODES,
        bytes: MAX_ERROR,
    };
    scan.visit(root, 0);
    // Prefer shallower fields without retaining copies of nested envelopes.
    let levels = &scan.levels;
    let queued = status == QUEUE_CODE
        || levels.iter().any(|f| f.code)
        || levels.iter().find_map(|f| f.limited) == Some(true)
        || levels.iter().find_map(|f| f.queued) == Some(true)
        || levels.iter().find_map(|f| f.available) == Some(false);
    queued.then(|| (levels.iter().find_map(|f| f.retry)
        .or_else(|| levels.iter().find_map(|f| f.wait))
        .unwrap_or(DEFAULT_RETRY).clamp(MIN_RETRY, MAX_RETRY), levels.iter().find_map(|f| f.queue_type.clone())))
}

fn upstream_error(status: u64, inner: &Value) -> (u16, Value) {
    let code = count(&inner["code"]).or_else(|| count(&inner["error"]["code"]));
    let retry = if matches!(status, 401 | 403 | 402 | 110 | 112) || matches!(code, Some(110 | 112 | 401 | 403 | 402))
        || inner.to_string().to_ascii_lowercase().contains("pricingurl") { None } else { queue_retry(inner, status) };
    let (http, kind, message, code) = if retry.is_some() {
        (429, "rate_limit_error", "Qoder model queued", json!("qoder_model_queued"))
    } else if matches!(status, 110 | 112) || matches!(code, Some(110 | 112))
        || inner
            .to_string()
            .to_ascii_lowercase()
            .contains("pricingurl")
    {
        (
            403,
            "quota_error",
            "Qoder quota exceeded",
            json!("qoder_billing_block"),
        )
    } else {
        let http = if (400..=599).contains(&status) {
            status as u16
        } else {
            502
        };
        (
            http,
            "upstream_error",
            "Qoder upstream error",
            json!(code.unwrap_or(http as u64)),
        )
    };
    let mut body = json!({"error":{"message":message,"code":code,"status":http,"type":kind}});
    if let Some((seconds, queue_type)) = retry {
        body["error"]["queueType"] = json!(queue_type);
        body["error"]["retryAfterSeconds"] = json!(seconds);
    }
    (http, body)
}

impl Decoder {
    fn flush(&mut self, out: &mut String) -> Result<(), (u16, Value)> {
        if self.done {
            return Ok(());
        }
        if self.tokens.is_some() || (self.finish.is_some() && !self.finish_forwarded) {
            self.meta["choices"] = json!([{"index":0,"delta":{},"finish_reason":self.finish.as_deref().unwrap_or("stop")}]);
            if let Some(tokens) = self.tokens.take() {
                self.meta["usage"] = tokens
            }
            out.push_str(&format!("data: {}\n\n", self.meta));
        }
        out.push_str(DONE);
        self.done = true;
        Ok(())
    }

    fn line(&mut self, bytes: &[u8], out: &mut String) -> Result<(), (u16, Value)> {
        let invalid = || upstream_error(502, &Value::Null);
        let line = std::str::from_utf8(bytes)
            .map_err(|_| invalid())?
            .trim_start_matches('\u{feff}');
        let Some(data) = line.trim().strip_prefix("data:").map(str::trim) else {
            return Ok(());
        };
        if data.is_empty() {
            return Ok(());
        }
        if data == "[DONE]" {
            return self.flush(out);
        }
        let Ok(mut env) = serde_json::from_str::<Value>(data) else {
            return Ok(());
        };
        if !env.is_object() {
            return Err(invalid());
        }
        let status = env
            .get("statusCodeValue")
            .map(count)
            .unwrap_or(Some(200))
            .ok_or_else(invalid)?;
        let terminal = env["body"].as_str().is_some_and(|s| s.trim() == "[DONE]");
        if let Some(raw) = env["body"].as_str().filter(|_| !terminal) {
            if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
                env["body"] = parsed;
            }
        }
        if !env["error"].is_null()
            || env.get("body").is_none()
            || count(&env["code"]).is_some_and(|c| !matches!(c, 0 | 200))
            || queue_retry(&env, status).is_some()
        {
            return Err(upstream_error(status, &env));
        }
        if terminal && status == 200 {
            return self.flush(out);
        }
        let mut inner = env["body"].take();
        if status != 200 && !self.first {
            let (http, error) = upstream_error(status, &inner);
            if error["error"]["type"] != "upstream_error" {
                return Err((http, error));
            }
            let now = chrono::Utc::now();
            let message = error["error"]["message"].as_str().unwrap_or_default();
            let chunk = json!({
                "id":format!("qoder-error-{}", now.timestamp_millis()),
                "object":"chat.completion.chunk", "created":now.timestamp(), "model":self.meta["model"],
                "choices":[{"index":0,"delta":{"content":format!("\n[qoder error {status}: {message}]")},"finish_reason":"stop"}]
            });
            out.push_str(&format!("data: {chunk}\n\n{DONE}"));
            self.done = true;
            return Ok(());
        }
        if status != 200
            || !inner["error"].is_null()
            || count(&inner["code"]).is_some_and(|c| !matches!(c, 0 | 200))
        {
            return Err(upstream_error(status, &inner));
        }
        if inner.is_null() || inner == "" {
            return Ok(());
        }
        if !inner.is_object() {
            return Err(invalid());
        }
        for k in ["id", "model"] {
            if inner[k].as_str().is_some_and(|s| !s.is_empty()) {
                self.meta[k] = inner[k].clone()
            }
        }
        if inner["created"].is_number() {
            self.meta["created"] = inner["created"].clone()
        }
        if let Some(tokens) = usage(&inner["usage"]) {
            self.tokens = Some(tokens)
        }
        let choice = &inner["choices"][0];
        let delta = &choice["delta"];
        let reason = [
            &choice["finish_reason"],
            &delta["finish_reason"],
            &inner["finish_reason"],
        ]
        .into_iter()
        .filter_map(Value::as_str)
        .find(|s| !s.is_empty());
        let valuable = ["role", "content", "reasoning_content", "refusal"]
            .iter()
            .any(|k| delta[*k].as_str().is_some_and(|s| !s.is_empty()))
            || delta["tool_calls"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            || delta["function_call"].is_object()
            || inner["choices"].as_array().is_some_and(|a| a.len() > 1);
        if valuable {
            // Tool fragments can follow an empty finish frame; preserve wire order and indices.
            self.first = false;
            out.push_str(&format!("data: {inner}\n\n"));
            if let Some(reason) = reason {
                self.finish_forwarded = true;
                self.finish = self.tokens.is_some().then(|| reason.to_owned());
            }
        } else if let Some(reason) = reason {
            self.finish = Some(reason.to_owned());
        }
        if self.tokens.is_some() && (self.finish.is_some() || (!valuable && self.finish_forwarded)) {
            self.flush(out)?
        }
        Ok(())
    }
}

#[derive(Clone)]
struct QueueHint(u64, Option<String>);

fn error_response((status, mut error): (u16, Value)) -> Result<Response, TransportError> {
    let mut builder = http::Response::builder().status(status);
    if let Some(delay) = error["error"]["retryAfterSeconds"].as_u64() {
        let queue_type = error["error"].as_object_mut().and_then(|o| o.remove("queueType"));
        builder = builder.header("retry-after", delay.to_string())
            .extension(QueueHint(delay, queue_type.and_then(|v| v.as_str().map(str::to_owned))));
    }
    builder
        .header("content-type", "application/json")
        .body(error.to_string())
        .map(Response::from)
        .map_err(|_| InvalidRequest)
}

pub(super) async fn unwrap_sse(
    mut response: Response,
    model: &str,
) -> Result<Response, TransportError> {
    const DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
    let until = tokio::time::Instant::now() + DEADLINE;
    if !response.status().is_success() {
        let status = u64::from(response.status().as_u16());
        let mut bytes = Vec::new();
        while let Ok(Ok(Some(chunk))) = tokio::time::timeout_at(until, response.chunk()).await {
            if chunk.len() > MAX_ERROR - bytes.len() {
                bytes.clear();
                break;
            }
            bytes.extend_from_slice(&chunk);
        }
        let detail = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        return error_response(upstream_error(status, &detail));
    }
    let now = chrono::Utc::now();
    let mut decoder = Decoder {
        meta: json!({"id":format!("qoder-{}",now.timestamp_millis()),"created":now.timestamp(),"model":model,"object":"chat.completion.chunk"}),
        first: true,
        done: false,
        finish: None,
        finish_forwarded: false,
        tokens: None,
    };
    let output = async_stream::stream! {
        let mut pending = Vec::new();
        loop {
            let chunk = match response.chunk().await {
                Ok(chunk) => chunk,
                Err(_) => { yield Err(None); return }
            };
            let eof = chunk.is_none();
            let chunk = chunk.unwrap_or_default();
            for part in chunk.split_inclusive(|b| *b == b'\n').chain(eof.then_some(&[][..])) {
                if part.len() > MAX_LINE - pending.len() { yield Err(None); return }
                pending.extend_from_slice(part);
                if !eof && part.last() != Some(&b'\n') { continue }
                let mut out = String::new();
                let result = decoder.line(&pending, &mut out).and_then(|_| {
                    if !eof || decoder.done { return Ok(()) }
                    decoder.flush(&mut out)
                });
                if let Err(error) = result {
                    if decoder.first { yield Err(Some(error)); return }
                    let mut detail = error.1;
                    if let Some(obj) = detail["error"].as_object_mut() { obj.remove("queueType"); }
                    out.push_str(&format!("data: {}\n\n{DONE}", detail));
                    decoder.done = true;
                }
                pending.clear();
                if decoder.done {
                    drop(response);
                    yield Ok(Bytes::from(out));
                    return;
                }
                if !out.is_empty() { yield Ok(Bytes::from(out)) }
            }
        }
    };
    let mut output = Box::pin(output);
    // Only the initial peek runs before chat_core takes over stall detection.
    let first = match tokio::time::timeout_at(until, output.next()).await.map_err(|_| DeliveryUnknown)? {
        Some(Ok(first)) => first,
        Some(Err(Some(error))) => return error_response(error),
        _ => return Err(DeliveryUnknown),
    };
    let stream = futures_util::stream::once(async move { Ok(first) })
        .chain(output.map(|item| item.map_err(|_| DeliveryUnknown)));
    http::Response::builder()
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .body(reqwest::Body::wrap_stream(stream))
        .map(Response::from)
        .map_err(|_| InvalidRequest)
}
