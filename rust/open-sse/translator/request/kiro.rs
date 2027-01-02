use super::{ASSISTANT, IMAGE, IMAGE_URL, SYSTEM, TEXT, TOOL, TOOL_RESULT, TOOL_USE, USER, items};
use super::{TOOL_MIN, text, thinking};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_NAME: usize = 64;
const MAX_DESCRIPTION: usize = 10237;

fn identifier(v: &Value) -> Option<&str> {
    v.as_str().or_else(|| v.is_null().then_some(""))
}

fn content(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_owned();
    }
    items(v)
        .iter()
        .filter_map(|p| p.as_str().or_else(|| p[TEXT].as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_url_image(part: &Value) -> bool {
    part["type"] == IMAGE && part["source"]["type"] == "url"
}

fn is_unsupported_file(part: &Value) -> bool {
    matches!(
        part["type"].as_str(),
        Some("document" | "file" | "input_file" | "container_upload")
    )
}

fn image(p: &Value) -> Option<Value> {
    let (mime, data) = if p["type"] == IMAGE && p["source"]["type"] == "base64" {
        (
            p["source"]["media_type"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("image/png"),
            p["source"]["data"].as_str()?,
        )
    } else {
        let url = p[IMAGE_URL]["url"]
            .as_str()
            .or_else(|| p[IMAGE_URL].as_str())?;
        url.strip_prefix("data:")?.split_once(";base64,")?
    };
    let format = match mime {
        "image/jpeg" | "image/jpg" => "jpeg",
        "image/png" | "image/webp" | "image/gif" => mime.strip_prefix("image/")?,
        _ => return None,
    };
    checked_image(format, data)
}

fn result_image(source: &Value) -> Option<Value> {
    let mime = source["media_type"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("image/png");
    let format = mime.strip_prefix("image/").unwrap_or(mime);
    if !matches!(format, "jpeg" | "jpg" | "png" | "webp" | "gif") {
        return None;
    }
    checked_image(format, source["data"].as_str()?)
}

fn checked_image(format: &str, data: &str) -> Option<Value> {
    if data.is_empty()
        || !data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return None;
    }
    Some(json!({"format":format,"source":{"bytes":data}}))
}

const AGENTIC_SUFFIX: &str = "-agentic";
const AGENTIC_SYSTEM_PROMPT: &str = r"# CRITICAL: CHUNKED WRITE PROTOCOL (MANDATORY)

You MUST follow these rules for ALL file operations. Violation causes server timeouts and task failure.

## ABSOLUTE LIMITS
- **MAXIMUM 350 LINES** per single write/edit operation - NO EXCEPTIONS
- **RECOMMENDED 300 LINES** or less for optimal performance
- **NEVER** write entire files in one operation if >300 lines

## MANDATORY CHUNKED WRITE STRATEGY

### For NEW FILES (>300 lines total):
1. FIRST: Write initial chunk (first 250-300 lines) using write_to_file/fsWrite
2. THEN: Append remaining content in 250-300 line chunks using file append operations
3. REPEAT: Continue appending until complete

### For EDITING EXISTING FILES:
1. Use surgical edits (apply_diff/targeted edits) - change ONLY what's needed
2. NEVER rewrite entire files - use incremental modifications
3. Split large refactors into multiple small, focused edits

### For LARGE CODE GENERATION:
1. Generate in logical sections (imports, types, functions separately)
2. Write each section as a separate operation
3. Use append operations for subsequent sections

## EXAMPLES OF CORRECT BEHAVIOR

CORRECT: Writing a 600-line file
- Operation 1: Write lines 1-300 (initial file creation)
- Operation 2: Append lines 301-600

CORRECT: Editing multiple functions
- Operation 1: Edit function A
- Operation 2: Edit function B
- Operation 3: Edit function C

WRONG: Writing 500 lines in single operation -> TIMEOUT
WRONG: Rewriting entire file to change 5 lines -> TIMEOUT
WRONG: Generating massive code blocks without chunking -> TIMEOUT

## WHY THIS MATTERS
- Server has 2-3 minute timeout for operations
- Large writes exceed timeout and FAIL completely
- Chunked writes are FASTER and more RELIABLE
- Failed writes waste time and require retry

REMEMBER: When in doubt, write LESS per operation. Multiple small operations > one large operation.";

const DEFAULT_BUDGET: u64 = 16000;
const MAX_BUDGET: u64 = 32000;

fn reasoning(body: &Value, requested: &str, model: &str, parts: &mut Vec<String>) -> Option<Value> {
    let (level, budget) = thinking::intent(body).or_else(|| {
        (requested.contains("thinking") || requested.contains("-reason"))
            .then(|| ("auto".into(), None))
    })?;
    if matches!(level.as_str(), "none" | "off" | "disabled") {
        return None;
    }
    let budget = budget
        .or_else(|| {
            thinking::BUDGETS
                .iter()
                .find(|(name, _)| *name == level)
                .map(|(_, n)| *n)
        })
        .unwrap_or(DEFAULT_BUDGET)
        .clamp(1, MAX_BUDGET);
    let tier = level.as_str();
    let explicit = !body["output_config"]["effort"].is_null()
        || !body["reasoning_effort"].is_null()
        || !body["reasoning"]["effort"].is_null();
    let native = explicit && matches!(tier, "low" | "medium" | "high" | "xhigh" | "max");
    if native && model.starts_with("gpt-5.6-") {
        let effort = if tier == "max" { "xhigh" } else { tier };
        return Some(json!({"reasoning":{"effort":effort}}));
    }
    parts.push(format!(
        "<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>{budget}</max_thinking_length>"
    ));
    if !native || !model.starts_with("claude-") {
        return None;
    }
    let mut version = model
        .split(['-', '.'])
        .filter_map(|v| v.parse::<u32>().ok());
    let major = version.next()?;
    let minor = version.next().unwrap_or_default();
    if major < 4 || (major == 4 && !(6..1000).contains(&minor)) {
        return None;
    }
    if body["output_config"]["effort"].is_null() {
        return Some(json!({"thinking":{"type":"enabled","budget_tokens":budget}}));
    }
    let effort = if major == 4 && minor == 6 && tier == "xhigh" {
        "high"
    } else {
        tier
    };
    Some(json!({
        "thinking":{"type":"adaptive","display":"summarized"},
        "output_config":{"effort":effort}
    }))
}

#[derive(Clone, Default)]
struct Turn {
    assistant: bool,
    parts: Vec<String>,
    images: Vec<Value>,
    omitted_media: bool,
    tools: Vec<Value>,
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

fn result_text(value: &Value) -> String {
    items(value)
        .iter()
        .map(|part| part[TEXT].as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n")
}

impl Turn {
    fn empty_user_content(&self) -> &'static str {
        if self.tools.is_empty() {
            "continue"
        } else {
            "Tool results provided."
        }
    }

    fn add_result(&mut self, block: &Value, id: &str) {
        let value = &block["content"];
        let mut has_image = false;
        let mut output = if value.is_array() {
            let mut texts = Vec::new();
            for part in items(value) {
                if part["type"] == IMAGE && part["source"]["type"] == "base64" {
                    has_image = true;
                    if let Some(img) = result_image(&part["source"]) {
                        self.images.push(img);
                    }
                } else if part["type"] == TEXT {
                    texts.push(part[TEXT].as_str().unwrap_or_default());
                }
            }
            texts.join("\n")
        } else {
            content(value)
        };
        if output.is_empty() && has_image {
            output = "(image attached)".into();
        } else if output.is_empty() && truthy(value) && !value.is_string() {
            output = value.to_string();
        }
        let status = if truthy(&block["is_error"]) {
            "error"
        } else {
            "success"
        };
        self.tools.push(json!({
            "toolUseId":id,"status":status,"content":[{"text":output}]
        }));
    }

    fn flatten_result(&mut self, result: Value) {
        let label = if result["status"] == "error" {
            "Tool result (error)"
        } else {
            "Tool result"
        };
        let output = text(&result["content"][0][TEXT]);
        self.parts.push(format!("[{label}: {output}]"));
    }

    fn render(self, model: &str) -> Value {
        let mut message = json!({"content":self.parts.join("\n\n")});
        if self.assistant {
            if message["content"] == "" {
                message["content"] = "...".into();
            }
            if !self.tools.is_empty() {
                message["toolUses"] = self.tools.into();
            }
            return json!({"assistantResponseMessage":message});
        }
        message["modelId"] = model.into();
        if message["content"] == "" {
            message["content"] = self.empty_user_content().into();
        }
        if !self.images.is_empty() {
            message["images"] = self.images.into();
        }
        if !self.tools.is_empty() {
            message["userInputMessageContext"]["toolResults"] = self.tools.into();
        }
        json!({"userInputMessage":message})
    }
}

pub(crate) type ToolNames = HashMap<String, String>;

tokio::task_local! {
    pub(crate) static PREPARED: (ToolNames, bool);
}

fn tool_name(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
}

#[derive(Default)]
struct Names {
    used: HashSet<String>,
    next: HashMap<String, usize>,
}

impl Names {
    fn assign(&mut self, raw: &str, index: usize) -> String {
        // JS replaces each non-ASCII UTF-16 code unit with one underscore.
        let cleaned: String = raw
            .trim()
            .encode_utf16()
            .map(|unit| match u8::try_from(unit) {
                Ok(b) if b.is_ascii_alphanumeric() || b == b'-' => b as char,
                _ => '_',
            })
            .collect();
        let mut base = cleaned.trim_matches('_').to_owned();
        if base.is_empty() {
            base = format!("tool_{}", index + 1);
        }
        base.truncate(MAX_NAME);
        self.reserve(base)
    }

    fn reserve(&mut self, base: String) -> String {
        if self.used.insert(base.clone()) {
            return base;
        }
        let next = self.next.entry(base.clone()).or_insert(2);
        loop {
            let tail = format!("_{next}");
            *next += 1;
            let prefix = &base[..base.len().min(MAX_NAME - tail.len())];
            let candidate = format!("{prefix}{tail}");
            if self.used.insert(candidate.clone()) {
                return candidate;
            }
        }
    }
}

const SESSION_LIMIT: usize = 5000;
const SESSION_TTL: Duration = Duration::from_secs(2 * 60 * 60);
const START_LIMIT: usize = 256 * 1024;
const CACHE_LIMIT: usize = 32 * 1024 * 1024;

struct Start {
    key: ring::digest::Digest,
    context: ring::digest::Digest,
    id: String,
    turn: Turn,
    bytes: usize,
    used: Instant,
}

static STARTS: Mutex<VecDeque<Start>> = Mutex::new(VecDeque::new());

fn session_key(body: &Value, account: &Value) -> Option<ring::digest::Digest> {
    fn normalized(v: &Value) -> Option<&str> {
        v.as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
    }
    let connection = normalized(&account["connectionId"]).or_else(|| normalized(&account["id"]))?;
    let headers = &account["rawHeaders"];
    let claude = body["metadata"]["user_id"].as_str().and_then(|id| {
        if let Some((_, suffix)) = id.rsplit_once("_session_")
            && !suffix.is_empty()
            && suffix.len() <= 256
            && suffix
                .bytes()
                .all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9' | b'-'))
        {
            return Some(suffix.to_owned());
        }
        if !id.starts_with('{') {
            return None;
        }
        let meta = serde_json::from_str::<Value>(id).ok()?;
        normalized(&meta["session_id"]).map(str::to_owned)
    });
    let ag = &body["request"]["sessionId"];
    let session = if let Some(id) = claude
        .as_deref()
        .or_else(|| normalized(&headers["x-claude-code-session-id"]))
    {
        format!("claude:{id}")
    } else if let Some(id) = normalized(ag) {
        format!("antigravity:{id}")
    } else if ag.is_number() {
        format!("antigravity:{ag}")
    } else if let Some((prefix, rest)) = body["requestId"].as_str().and_then(|s| s.split_once('/'))
        && let Some((id, _)) = rest.split_once('/')
        && !prefix.is_empty()
        && prefix.bytes().all(|b| b.is_ascii_alphabetic())
        && id.len() == 36
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        format!("antigravity:{id}")
    } else {
        [
            &headers["x-session-id"],
            &headers["session-id"],
            &headers["session_id"],
            &headers["x-amp-thread-id"],
            &body["prompt_cache_key"],
            &body["session_id"],
            &body["conversation_id"],
        ]
        .into_iter()
        .find_map(normalized)?
        .to_owned()
    };
    Some(ring::digest::digest(
        &ring::digest::SHA256,
        &serde_json::to_vec(&(connection, session)).ok()?,
    ))
}

fn replay(
    body: &Value,
    account: &Value,
    model: &str,
    prefix: Vec<String>,
    turns: &mut Vec<Turn>,
) -> String {
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let time = format!("[Context: Current time is {now}]");
    let mut id = uuid::Uuid::new_v4().to_string();
    let context = ring::digest::digest(
        &ring::digest::SHA256,
        json!([model, prefix]).to_string().as_bytes(),
    );
    let mut first = Turn {
        parts: prefix,
        ..Default::default()
    };
    first.parts.push(time.clone());
    let key = session_key(body, account);
    let mut store = key
        .as_ref()
        .map(|_| STARTS.lock().unwrap_or_else(|e| e.into_inner()));
    let mut hit = false;
    if let (Some(cache), Some(key)) = (&mut store, key) {
        cache.retain(|e| e.used.elapsed() <= SESSION_TTL);
        if let Some(i) = cache.iter().position(|e| e.key.as_ref() == key.as_ref()) {
            let entry = &mut cache[i];
            id = entry.id.clone();
            if entry.context.as_ref() == context.as_ref() {
                entry.used = Instant::now();
                first = entry.turn.clone();
                hit = true;
            } else {
                cache.remove(i);
            }
        }
        // A history starting with tool results keeps a separate, prefix-only session start.
        let separate = turns.len() > 1 && !turns[0].tools.is_empty();
        if !hit {
            if !separate {
                first.parts.append(&mut turns[0].parts);
                first.images = std::mem::take(&mut turns[0].images);
                first.tools = std::mem::take(&mut turns[0].tools);
            }
            let bytes = serde_json::to_vec(&(&first.parts, &first.images, &first.tools))
                .map_or(usize::MAX, |v| v.len());
            if bytes <= START_LIMIT {
                let mut total = cache.iter().map(|e| e.bytes).sum::<usize>() + bytes;
                while cache.len() >= SESSION_LIMIT || total > CACHE_LIMIT {
                    if let Some(old) = cache.pop_front() {
                        total -= old.bytes;
                    } else {
                        break;
                    }
                }
                cache.push_back(Start {
                    key,
                    context,
                    id: id.clone(),
                    turn: first.clone(),
                    bytes,
                    used: Instant::now(),
                });
            }
        }
        if hit && turns.len() == 1 {
            turns.insert(
                0,
                Turn {
                    assistant: true,
                    ..Default::default()
                },
            );
            turns.insert(0, first);
        } else {
            if separate {
                first.parts.append(&mut turns[0].parts);
                first.images.append(&mut turns[0].images);
                first.tools.append(&mut turns[0].tools);
            }
            turns[0] = first;
        }
    } else {
        turns[0].parts.splice(..0, first.parts);
    }
    if turns.len() > 1
        && let Some(current) = turns.last_mut()
    {
        current.parts.insert(0, time);
    }
    id
}

fn kiro_model_id(model: &str) -> &str {
    let lower = model.to_ascii_lowercase();
    let id = lower.rsplit_once('-')
        .filter(|(_, suffix)| suffix.len() == 8 && suffix.bytes().all(|b| b.is_ascii_digit()))
        .map_or(lower.as_str(), |(name, _)| name);
    let has = |variants: &[&str]| variants.iter().any(|v| id.contains(*v));
    match () {
        _ if id.contains("sonnet") => match () {
            _ if has(&["5.5", "5-5"]) => "claude-sonnet-5.5",
            _ if has(&["4.6", "4-6"]) => "claude-sonnet-4.6",
            _ if has(&["sonnet-5", "sonnet.5"]) => "claude-sonnet-5",
            _ if has(&["4.5", "4-5"]) => "claude-sonnet-4.5",
            _ if has(&["sonnet-4", "sonnet.4"]) => "claude-sonnet-4",
            _ => "claude-sonnet-4.5",
        },
        _ if id.contains("fable") => "claude-fable-5",
        _ if id.contains("opus") => match () {
            _ if has(&["5.5", "5-5"]) => "claude-opus-5.5",
            _ if has(&["opus-5", "opus.5", "opus 5"]) => "claude-opus-5",
            _ if has(&["4.8", "4-8"]) => "claude-opus-4.8",
            _ if has(&["4.7", "4-7"]) => "claude-opus-4.7",
            _ if has(&["4.5", "4-5"]) => "claude-opus-4.5",
            _ => "claude-opus-4.6",
        },
        _ if id.contains("haiku") && has(&["5.5", "5-5"]) => "claude-haiku-5.5",
        _ if id.contains("haiku") => "claude-haiku-4.5",
        _ if id == "auto" => "auto",
        _ if id.contains("deepseek") => "deepseek-3.2",
        _ if id.contains("glm") => "glm-5",
        _ if id.contains("minimax") && has(&["2.5", "2-5"]) => "minimax-m2.5",
        _ if id.contains("minimax") => "minimax-m2.1",
        _ if id.contains("qwen") => "qwen3-coder-next",
        _ if id.contains("kimi") => "kimi-k3",
        _ if id.contains("gpt") && id.contains("terra") => "gpt-5.6-terra",
        _ if id.contains("gpt") && id.contains("luna") => "gpt-5.6-luna",
        _ if id.contains("gpt") && has(&["sol", "5.6", "5-6"]) => "gpt-5.6-sol",
        _ => model,
    }
}

pub(crate) async fn inline_images(body: &mut Value, model: &str, policy: &crate::open_sse::lib::NetworkPolicy<'_>) -> Option<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    const MAX_BYTES: usize = 8 * 1024 * 1024;
    const MAX_IMAGES: usize = 8;
    if kiro_strip_media(model) { return Some(()); }
    let mut remaining = MAX_BYTES;
    let mut count = 0;
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else { return Some(()) };
    for msg in messages {
        if msg["role"] == ASSISTANT { continue; }
        let Some(parts) = msg.get_mut("content").and_then(Value::as_array_mut) else { continue };
        for part in parts.iter_mut().filter(|part| is_url_image(part)) {
            count += 1;
            if count > MAX_IMAGES { return None; }
            let url = reqwest::Url::parse(part["source"]["url"].as_str()?).ok()?;
            if url.scheme() != "https" || !crate::open_sse::lib::public_proxy_host(&url) { return None; }
            let http = crate::open_sse::lib::client(&url, policy, false).await.ok()?;
            let mut res = http.get(url).send().await.ok()?;
            if !res.status().is_success() || res.content_length().is_some_and(|size| size > remaining as u64) { return None; }
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.ok()? {
                remaining = remaining.checked_sub(chunk.len())?;
                bytes.extend_from_slice(&chunk);
            }
            let kind = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { "image/png" }
                else if bytes.starts_with(b"\xff\xd8\xff") { "image/jpeg" }
                else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { "image/gif" }
                else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) { "image/webp" }
                else { return None };
            part["source"] = json!({"type":"base64", "media_type":kind, "data":STANDARD.encode(bytes)});
        }
    }
    Some(())
}

fn kiro_strip_media(requested: &str) -> bool {
    matches!(requested, "deepseek-3.2" | "deepseek-3-2" | "qwen3-coder-next")
}

pub(crate) fn translate(body: &Value, model: &str) -> Option<(Value, ToolNames)> {
    translate_for_account(body, model, &Value::Null, false)
}

// JS's claude-to-kiro.js honors the client's `max_tokens` (default 32000); its
// openai-to-kiro.js (used for every other source, including pivoted ones)
// hardcodes 32000 regardless of what the body carries. `claude_direct` picks
// which behaviour applies.
pub(crate) fn translate_for_account(
    body: &Value,
    model: &str,
    account: &Value,
    claude_direct: bool,
) -> Option<(Value, ToolNames)> {
    let suffix = thinking::suffix(model).filter(|_| {
        !super::providers::models("kiro")
            .unwrap_or_default()
            .iter()
            .any(|m| m.id == model || m.upstream == model)
    });
    let override_body;
    let (requested, thinking_body) = if let Some((base, level, budget)) = suffix {
        override_body = match budget {
            Some(tokens) => json!({"thinking":{"type":"enabled","budget_tokens":tokens}}),
            None => json!({"output_config":{"effort":level}}),
        };
        (base, &override_body)
    } else {
        (model, body)
    };
    let base = requested.strip_suffix(AGENTIC_SUFFIX);
    let name = base.unwrap_or(requested);
    let model = kiro_model_id(name.strip_suffix("-thinking").unwrap_or(name));
    let strip_media = kiro_strip_media(requested);
    let mut turns = vec![Turn::default()];
    let mut prefix = Vec::new();
    let fields = reasoning(thinking_body, requested, model, &mut prefix);
    if base.is_some() {
        prefix.push(AGENTIC_SYSTEM_PROMPT.to_owned());
    }
    let system = content(&body["system"]);
    if !system.is_empty() {
        prefix.push(system);
    }
    let messages = body["messages"].as_array()?;
    if messages.is_empty() {
        return None;
    }
    for msg in messages {
        let role = msg["role"].as_str()?;
        let assistant = match role {
            ASSISTANT => true,
            SYSTEM | USER | TOOL | "developer" => false,
            _ => return None,
        };
        if turns.last()?.assistant != assistant {
            turns.push(Turn {
                assistant,
                ..Default::default()
            });
        }
        let leading = turns.len() == 1;
        let turn = turns.last_mut()?;
        let original = &msg["content"];
        // Claude URL images are unsupported by Kiro; drop them without ever resolving the URL.
        let url_image = |p: &Value| !assistant && is_url_image(p);
        if items(original).iter().any(|p| {
            !assistant
                && (url_image(p)
                    || (strip_media && matches!(p["type"].as_str(), Some(IMAGE | IMAGE_URL))))
        }) {
            turn.omitted_media = true;
        }
        let omit = |p: &Value| url_image(p)
            || matches!(p["type"].as_str(), Some("input_audio" | "audio_url"))
            || (strip_media && matches!(p["type"].as_str(), Some(IMAGE | IMAGE_URL)));
        let filtered;
        let value = if items(original).iter().any(omit) {
            filtered = Value::Array(items(original).iter().filter(|p| !omit(p)).cloned().collect());
            &filtered
        } else {
            original
        };
        let leading_instruction = matches!(role, SYSTEM | "developer")
            && leading
            && turn.parts.is_empty()
            && turn.tools.is_empty()
            && turn.images.is_empty();
        let has_text = |p: &Value| p[TEXT].as_str().is_some_and(|s| !s.is_empty());
        let remote_image = |p: &Value| {
            matches!(role, USER | SYSTEM)
                && p["type"] == IMAGE_URL
                && !has_text(p)
                && p[IMAGE_URL]["url"]
                    .as_str()
                    .is_some_and(|url| url.starts_with("http://") || url.starts_with("https://"))
        };
        let plain = if role == TOOL {
            String::new()
        } else if items(value).iter().any(remote_image) {
            items(value)
                .iter()
                .filter_map(|p| {
                    if remote_image(p) {
                        let url = p[IMAGE_URL]["url"].as_str()?;
                        return Some(std::borrow::Cow::Owned(format!("[Image: {url}]")));
                    }
                    p.as_str().or_else(|| p[TEXT].as_str()).map(std::borrow::Cow::Borrowed)
                })
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            content(value)
        };
        if !plain.is_empty() {
            let plain = if role == SYSTEM {
                format!("<instructions>\n{plain}\n</instructions>")
            } else {
                plain
            };
            if leading_instruction {
                prefix.push(plain);
            } else {
                turn.parts.push(plain);
            }
        }
        if leading_instruction && role == "developer" {
            continue;
        }
        if role == TOOL {
            let id = identifier(&msg["tool_call_id"])?;
            let mut texts = Vec::new();
            let mut attached = false;
            for p in items(value) {
                if p.is_string() {
                    texts.push(p.as_str().unwrap_or_default().to_owned());
                } else if matches!(p["type"].as_str(), Some(IMAGE | IMAGE_URL)) {
                    if has_text(p) {
                        texts.push(p[TEXT].as_str().unwrap_or_default().to_owned());
                    } else if let Some(img) = image(p) {
                        turn.images.push(img);
                        attached = true;
                    } else {
                        turn.omitted_media = true;
                        attached = true;
                    }
                } else if p["type"] == TOOL_RESULT {
                    let result_id = identifier(&p["tool_use_id"])?;
                    turn.add_result(p, result_id);
                } else if p["type"] == TEXT {
                    texts.push(p[TEXT].as_str().unwrap_or_default().to_owned());
                } else if is_unsupported_file(p) {
                    if let Some(t) = p[TEXT].as_str().filter(|s| !s.is_empty()) {
                        texts.push(t.to_owned());
                    }
                    turn.omitted_media = true;
                }
            }
            let status = if truthy(&msg["is_error"]) || msg["status"] == "error" {
                "error"
            } else {
                "success"
            };
            let mut output = if value.is_array() {
                texts.join("\n")
            } else {
                content(value)
            };
            if output.is_empty() && attached {
                output = "(image attached)".into();
            }
            turn.tools.push(json!({
                "toolUseId":id,"status":status,"content":[{"text":output}]
            }));
            continue;
        }
        let calls = items(&msg["tool_calls"]);
        let blocks = items(value).iter().filter(|p| {
            !remote_image(p) && !(assistant && !calls.is_empty() && p["type"] == TOOL_USE)
        });
        for p in blocks.chain(calls) {
            match p["type"].as_str() {
                Some(IMAGE | IMAGE_URL) if matches!(role, USER | SYSTEM) && has_text(p) => (),
                Some(IMAGE | IMAGE_URL) if assistant => (),
                Some(IMAGE | IMAGE_URL) if !assistant => {
                    if let Some(img) = image(p) {
                        turn.images.push(img);
                    } else {
                        turn.omitted_media = true;
                    }
                }
                _ if is_unsupported_file(p) => {
                    if !assistant {
                        turn.omitted_media = true;
                    }
                }
                Some(TOOL_RESULT) if !assistant => {
                    let id = identifier(&p["tool_use_id"])?;
                    turn.add_result(p, id);
                }
                Some(TOOL_USE | "function") if assistant => {
                    let id = identifier(&p["id"])?;
                    let f = p.get("function").unwrap_or(p);
                    let name = tool_name(&f["name"])?;
                    let arg = f.get("arguments").unwrap_or(&f["input"]);
                    let input = match arg.as_str() {
                        Some(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| arg.clone()),
                        None if arg.is_null() => json!({}),
                        None => arg.clone(),
                    };
                    turn.tools
                        .push(json!({"toolUseId":id,"name":name,"input":input}));
                }
                Some(TEXT | "thinking" | "redacted_thinking") => (),
                _ if p.is_string() => (),
                _ => return None,
            }
        }
    }
    if turns.last()?.assistant {
        turns.push(Turn::default());
    }
    let mut specs = Vec::new();
    let mut names = HashMap::new();
    let mut assigned = Names::default();
    for (index, tool) in items(&body["tools"]).iter().enumerate() {
        let f = tool.get("function").unwrap_or(tool);
        let raw = tool_name(&f["name"])?;
        if names.contains_key(raw) {
            continue;
        }
        let name = assigned.assign(raw, index);
        names.insert(raw, name.clone());
        let schema = f
            .get("parameters")
            .or_else(|| f.get("input_schema"))
            .cloned()
            .unwrap_or_else(|| json!({"type":"object","properties":{}}));
        if !schema.is_object() {
            return None;
        }
        let description: String = f["description"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(raw)
            .chars()
            .take(MAX_DESCRIPTION)
            .collect();
        specs.push(json!({"toolSpecification":{"name":name,"description":description,"inputSchema":{"json":schema}}}));
    }
    // Fill non-text turns before the session prefix makes their content non-empty.
    for turn in &mut turns {
        if !turn.assistant
            && (turn.omitted_media || !turn.images.is_empty() || !turn.tools.is_empty())
            && turn.parts.iter().all(|part| part.trim().is_empty())
        {
            turn.parts.clear();
            turn.parts.push(turn.empty_user_content().to_owned());
        }
    }
    let conversation = replay(body, account, model, prefix, &mut turns);
    reconcile(&mut turns, &names)?;
    let mut current = turns.pop()?.render(model);
    let user = &mut current["userInputMessage"];
    user["origin"] = "AI_EDITOR".into();
    if !specs.is_empty() {
        user["userInputMessageContext"]["tools"] = specs.into();
    }
    let mut payload = json!({"conversationState":{"chatTriggerType":"MANUAL","conversationId":conversation,"currentMessage":current}});
    if let Some(fields) = fields {
        payload["additionalModelRequestFields"] = fields;
    }
    payload["inferenceConfig"]["maxTokens"] = TOOL_MIN.into();
    if !turns.is_empty() {
        payload["conversationState"]["history"] = turns
            .into_iter()
            .map(|t| t.render(model))
            .collect::<Vec<_>>()
            .into();
    }
    if claude_direct {
        for key in ["max_tokens", "max_completion_tokens"] {
            if body[key].is_number() {
                payload["inferenceConfig"]["maxTokens"] = body[key].clone();
            }
        }
    }
    for (key, dest) in [("temperature", "temperature"), ("top_p", "topP")] {
        if body[key].is_number() {
            payload["inferenceConfig"][dest] = body[key].clone();
        }
    }
    let restored = names
        .into_iter()
        .filter(|(raw, name)| *raw != name.as_str())
        .map(|(raw, name)| (name, raw.to_owned()))
        .collect();
    Some((payload, restored))
}

// Only adjacent calls with a declared tool and a matching result stay executable.
fn reconcile(turns: &mut [Turn], names: &HashMap<&str, String>) -> Option<()> {
    let first = turns.first_mut()?;
    for result in std::mem::take(&mut first.tools) {
        first.flatten_result(result);
    }
    let spec_names: HashSet<&str> = names.values().map(String::as_str).collect();
    let mut seen = Names::default();
    for (index, pair) in turns[1..].chunks_exact_mut(2).enumerate() {
        let [assistant, user] = pair else {
            return None;
        };
        let mut results = std::mem::take(&mut user.tools);
        let mut slots: HashMap<String, VecDeque<usize>> = HashMap::new();
        for (i, result) in results.iter().enumerate() {
            slots
                .entry(text(&result["toolUseId"]).to_owned())
                .or_default()
                .push_back(i);
        }
        for (i, mut call) in std::mem::take(&mut assistant.tools).into_iter().enumerate() {
            let id = text(&call["toolUseId"]);
            let raw = text(&call["name"]);
            let name = names.get(raw).map_or(raw, String::as_str);
            let slot = slots.get_mut(id).and_then(VecDeque::pop_front);
            if spec_names.contains(name)
                && let Some(slot) = slot
                && call["input"].is_object()
            {
                let mut base: String = id
                    .chars()
                    .filter(|&c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
                    .take(MAX_NAME)
                    .collect();
                if base.is_empty() {
                    base = format!("call_msg{}_tc{i}_{name}", index * 2 + 1);
                    base.truncate(MAX_NAME);
                }
                let unique = seen.reserve(base);
                call["name"] = json!(name);
                call["toolUseId"] = json!(unique);
                results[slot]["toolUseId"] = unique.into();
                assistant.tools.push(call);
                user.tools.push(results[slot].take());
            } else {
                let input = &call["input"];
                let value = input
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| input.to_string());
                assistant
                    .parts
                    .push(format!("[Tool call: {name}({value})]"));
                if let Some(slot) = slot {
                    user.flatten_result(results[slot].take());
                }
            }
        }
        for result in results.into_iter().filter(|result| !result.is_null()) {
            user.flatten_result(result);
        }
    }
    Some(())
}

pub(crate) fn create_response(body: &Value) -> Value {
    let state = &body["conversationState"];
    let current = &state["currentMessage"];
    let user = &current["userInputMessage"];
    let mut input = Vec::new();
    for turn in items(&state["history"])
        .iter()
        .chain(std::iter::once(current))
    {
        if let Some(u) = turn.get("userInputMessage") {
            for result in items(&u["userInputMessageContext"]["toolResults"]) {
                input.push(json!({"type":"function_call_output","call_id":result["toolUseId"],"output":result_text(&result["content"])}));
            }
            let message = text(&u["content"]);
            let images = items(&u["images"]);
            if images.is_empty() {
                if !message.is_empty() {
                    input.push(json!({"role":"user","content":message}));
                }
                continue;
            }
            let mut parts = Vec::new();
            if !message.is_empty() {
                parts.push(json!({"type":"input_text","text":message}));
            }
            for img in images {
                let url = format!(
                    "data:image/{};base64,{}",
                    super::text(&img["format"]),
                    super::text(&img["source"]["bytes"])
                );
                parts.push(json!({"type":"input_image","image_url":url}));
            }
            input.push(json!({"role":"user","content":parts}));
        } else {
            let a = &turn["assistantResponseMessage"];
            if a["content"] != "" {
                input.push(json!({"role":"assistant","content":a["content"]}));
            }
            for call in items(&a["toolUses"]) {
                let arguments = match &call["input"] {
                    Value::String(raw) => raw.clone(),
                    Value::Null => "{}".to_owned(),
                    value => value.to_string(),
                };
                input.push(json!({"type":"function_call","call_id":call["toolUseId"],"name":call["name"],"arguments":arguments}));
            }
        }
    }
    let mut out = json!({"model":user["modelId"],"input":input,"stream":true,"origin":user["origin"],
        "metadata":{"kiro:conversation_id":state["conversationId"],"kiro:agent_mode":"vibe"}});
    let tools = items(&user["userInputMessageContext"]["tools"]);
    if !tools.is_empty() {
        out["tools"] = tools.iter().map(|t| {
            let spec = &t["toolSpecification"];
            json!({"type":"function","name":spec["name"],"description":spec["description"],"parameters":spec["inputSchema"]["json"]})
        }).collect::<Vec<_>>().into();
    }
    let fields = &body["additionalModelRequestFields"];
    let kind = fields["thinking"]["type"].as_str().filter(|s| !s.is_empty());
    let effort = fields["output_config"]["effort"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| fields["reasoning"]["effort"].as_str().filter(|s| !s.is_empty()));
    let summary = fields["thinking"]["display"].as_str().filter(|s| !s.is_empty());
    if fields.is_object() && (kind.is_some() || effort.is_some() || summary.is_some()) {
        let mut reasoning = serde_json::Map::new();
        if let Some(kind) = kind {
            reasoning.insert("type".into(), kind.into());
        }
        if let Some(effort) = effort {
            reasoning.insert("effort".into(), effort.into());
        }
        if let Some(summary) = summary {
            reasoning.insert("summary".into(), summary.into());
        }
        out["reasoning"] = Value::Object(reasoning);
    }
    out
}
