use crate::open_sse::lib::NetworkPolicy;
use crate::open_sse::providers;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const BILLING_PREFIX: &str = "x-anthropic-billing-header:";
const FINGERPRINT_SALT: &str = "59cf53e54c78";
const FINGERPRINT_POSITIONS: [usize; 3] = [4, 7, 20];
const CCH_SEED: u64 = 0x4D65_9218_E32A_3268;
const CCH_PLACEHOLDER: &str = "00000";
const CLAUDE_TOOL_SUFFIX: &str = "_ide";
const CLAUDE_IDENTITY_MARKERS: [&str; 2] = ["You are Claude Code", "Claude Agent SDK"];
const CLAUDE_SYSTEM_PROMPT: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
const CLAUDE_CODE_VERSION: &str = "2.1.337";
const CLAUDE_CODE_ENTRYPOINT: &str = "cli";
const PROFILE_URL: &str = "https://api.anthropic.com/api/oauth/profile";
const ACCOUNT_IDENTITY_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const ACCOUNT_IDENTITY_RETRY: Duration = Duration::from_secs(5 * 60);
const ACCOUNT_IDENTITY_TIMEOUT: Duration = Duration::from_secs(5);

const ANTHROPIC_BETA_CLAUDE_CODE: &str = "claude-code-20250219";
const ANTHROPIC_BETA_OAUTH: &str = "oauth-2025-04-20";
const ANTHROPIC_BETA_CONTEXT_1M: &str = "context-1m-2025-08-07";
const ANTHROPIC_BETA_INTERLEAVED_THINKING: &str = "interleaved-thinking-2025-05-14";
const ANTHROPIC_BETA_REDACT_THINKING: &str = "redact-thinking-2026-02-12";
const ANTHROPIC_BETA_THINKING_TOKEN_COUNT: &str = "thinking-token-count-2026-05-13";
const ANTHROPIC_BETA_CONTEXT_MANAGEMENT: &str = "context-management-2025-06-27";
const ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM: &str = "mid-conversation-system-2026-04-07";
const ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG: &str = "mid-conversation-output-config-2026-07-01";
const ANTHROPIC_BETA_PER_TURN_CONTROL: &str = "per-turn-control-2026-07-01";
const ANTHROPIC_BETA_TIMING: &str = "timing-2026-09-09";
const ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES: &str = "mid-conversation-tool-changes-2026-07-01";
const ANTHROPIC_BETA_INLINE_TOOLS: &str = "inline-tools-2026-09-15";
const ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT: &str = "mid-conversation-system-clear-at-2026-08-21";
const ANTHROPIC_BETA_DANGEROUS_TOOL_USE: &str = "dangerous-tool-use-2026-09-03";
const ANTHROPIC_BETA_ADVISOR_TOOL: &str = "advisor-tool-2026-03-01";
const ANTHROPIC_BETA_ADVANCED_TOOL_USE: &str = "advanced-tool-use-2025-11-20";
const ANTHROPIC_BETA_EFFORT: &str = "effort-2025-11-24";
const ANTHROPIC_BETA_SERVER_SIDE_FALLBACK: &str = "server-side-fallback-2026-06-01";
const ANTHROPIC_BETA_FALLBACK_CREDIT: &str = "fallback-credit-2026-06-01";
const ANTHROPIC_BETA_STRUCTURED_OUTPUTS: &str = "structured-outputs-2025-12-15";
const ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES: &str = "thinking-display-updates-2026-08-18";
const ANTHROPIC_BETA_THINKING_BINDING: &str = "thinking-binding-controls-2026-08-01";
const ANTHROPIC_BETA_THINKING_RESUMPTION: &str = "thinking-resumption-2026-07-17";
const ANTHROPIC_BETA_EXTENDED_CACHE_TTL: &str = "extended-cache-ttl-2025-04-11";
const ANTHROPIC_BETA_PROMPT_CACHING_EVICT: &str = "prompt-caching-evict-2026-05-12";
const ANTHROPIC_BETA_CACHE_DIAGNOSIS: &str = "cache-diagnosis-2026-04-07";
const ANTHROPIC_BETA_FAST_MODE: &str = "fast-mode-2026-02-01";
const ANTHROPIC_BETA_AFK_MODE: &str = "afk-mode-2026-01-31";

const CC_DEFAULT_TOOLS: [&str; 20] = [
    "Task", "TaskOutput", "TaskStop", "TaskCreate", "TaskGet", "TaskUpdate", "TaskList",
    "Bash", "Glob", "Grep", "Read", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch",
    "AskUserQuestion", "Skill", "EnterPlanMode", "ExitPlanMode",
];
const CC_DECOY_NAMES: [&str; 20] = CC_DEFAULT_TOOLS;

pub(crate) type ToolMap = HashMap<String, String>;

struct IdentityEntry {
    uuid: Option<String>,
    fetched: Instant,
}

static ACCOUNT_IDENTITY: LazyLock<Mutex<HashMap<String, IdentityEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Bool(true) => true,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn raw_header<'a>(credentials: &'a Value, name: &str) -> &'a str {
    credentials["rawHeaders"]
        .as_object()
        .and_then(|headers| headers.iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .and_then(|(_, value)| value.as_str()))
        .map(str::trim)
        .unwrap_or("")
}

fn token(credentials: &Value) -> String {
    credentials["accessToken"].as_str().filter(|s| !s.is_empty())
        .or_else(|| credentials["apiKey"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
        .to_owned()
}

pub(crate) fn is_claude_oauth_token(credentials: &Value) -> bool {
    token(credentials).contains("sk-ant-oat")
}

fn base_url(credentials: &Value) -> String {
    credentials["runtimeTransport"]["baseUrl"].as_str()
        .or_else(|| credentials["providerSpecificData"]["baseUrl"].as_str())
        .unwrap_or("")
        .trim()
        .to_owned()
}

pub(crate) fn is_official_anthropic_base(base: &str) -> bool {
    let raw = base.trim();
    if raw.is_empty() {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(raw) else { return false };
    url.scheme() == "https"
        && url.host_str() == Some("api.anthropic.com")
        && url.port().is_none_or(|port| port == 443)
}

fn official(provider: &str, credentials: &Value) -> bool {
    provider == "claude" || is_official_anthropic_base(&base_url(credentials))
}

pub(crate) fn needs_identity(provider: &str, credentials: &Value) -> bool {
    (provider == "claude" || provider.starts_with("anthropic-compatible-"))
        && is_claude_oauth_token(credentials)
        && official(provider, credentials)
}

fn sha256_hex(input: &[u8]) -> String {
    format!("{:x}", Sha256::digest(input))
}

fn derive_uuid(seed: &str) -> String {
    let h = sha256_hex(seed.as_bytes());
    let variant = ((u8::from_str_radix(&h[16..17], 16).unwrap_or(0) & 0x3) | 0x8);
    format!("{}-{}-4{}-{}{}-{}", &h[0..8], &h[8..12], &h[13..16], variant, &h[17..20], &h[20..32])
}

fn valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) { *b == b'-' } else { b.is_ascii_hexdigit() }
        })
}

fn rotl64(value: u64, bits: u32) -> u64 {
    value.rotate_left(bits)
}

fn round64(acc: u64, input: u64) -> u64 {
    rotl64(acc.wrapping_add(input.wrapping_mul(0xC2B2_AE3D_27D4_EB4F)), 31)
        .wrapping_mul(0x9E37_79B1_85EB_CA87)
}

fn merge_round64(acc: u64, value: u64) -> u64 {
    (acc ^ round64(0, value)).wrapping_mul(0x9E37_79B1_85EB_CA87)
        .wrapping_add(0x85EB_CA77_C2B2_AE63)
}

fn xxhash64(buffer: &[u8], seed: u64) -> u64 {
    const P1: u64 = 0x9E37_79B1_85EB_CA87;
    const P2: u64 = 0xC2B2_AE3D_27D4_EB4F;
    const P3: u64 = 0x1656_67B1_9E37_79F9;
    const P4: u64 = 0x85EB_CA77_C2B2_AE63;
    const P5: u64 = 0x27D4_EB2F_1656_67C5;
    let read64 = |at: usize| u64::from_le_bytes(buffer[at..at + 8].try_into().unwrap());
    let read32 = |at: usize| u32::from_le_bytes(buffer[at..at + 4].try_into().unwrap());
    let length = buffer.len();
    let mut offset = 0usize;
    let mut hash;
    if length >= 32 {
        let mut v1 = seed.wrapping_add(P1).wrapping_add(P2);
        let mut v2 = seed.wrapping_add(P2);
        let mut v3 = seed;
        let mut v4 = seed.wrapping_sub(P1);
        let limit = length - 32;
        while offset <= limit {
            v1 = round64(v1, read64(offset)); offset += 8;
            v2 = round64(v2, read64(offset)); offset += 8;
            v3 = round64(v3, read64(offset)); offset += 8;
            v4 = round64(v4, read64(offset)); offset += 8;
        }
        hash = rotl64(v1, 1).wrapping_add(rotl64(v2, 7))
            .wrapping_add(rotl64(v3, 12)).wrapping_add(rotl64(v4, 18));
        hash = merge_round64(hash, v1);
        hash = merge_round64(hash, v2);
        hash = merge_round64(hash, v3);
        hash = merge_round64(hash, v4);
    } else {
        hash = seed.wrapping_add(P5);
    }
    hash = hash.wrapping_add(length as u64);
    while offset + 8 <= length {
        hash ^= round64(0, read64(offset));
        hash = rotl64(hash, 27).wrapping_mul(P1).wrapping_add(P4);
        offset += 8;
    }
    if offset + 4 <= length {
        hash ^= (read32(offset) as u64).wrapping_mul(P1);
        hash = rotl64(hash, 23).wrapping_mul(P2).wrapping_add(P3);
        offset += 4;
    }
    while offset < length {
        hash ^= (buffer[offset] as u64).wrapping_mul(P5);
        hash = rotl64(hash, 11).wrapping_mul(P1);
        offset += 1;
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(P2);
    hash ^= hash >> 29;
    hash = hash.wrapping_mul(P3);
    hash ^= hash >> 32;
    hash
}

fn is_billing_text(text: &str) -> bool {
    text.starts_with(BILLING_PREFIX)
}

pub(crate) fn find_billing_text(body: &Value) -> Option<&str> {
    if let Some(system) = body.get("system") {
        if let Some(items) = system.as_array() {
            if let Some(text) = items.iter().find_map(|item| item.get("text").and_then(Value::as_str)
                .filter(|text| is_billing_text(text)))
            {
                return Some(text);
            }
        }
        if let Some(text) = system.as_str().filter(|text| is_billing_text(text)) {
            return Some(text);
        }
    }
    body.get("x-anthropic-billing-header").and_then(Value::as_str)
        .filter(|text| is_billing_text(text))
}

fn first_user_message_text(body: &Value) -> String {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else { return String::new() };
    for message in messages {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        match message.get("content") {
            Some(Value::String(text)) => return text.clone(),
            Some(Value::Array(blocks)) => {
                let mut fallback = String::new();
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) != Some("text") {
                        continue;
                    }
                    let Some(text) = block.get("text").and_then(Value::as_str) else { continue };
                    if fallback.is_empty() {
                        fallback = text.to_owned();
                    }
                    if !text.trim().to_ascii_lowercase().starts_with("<system-reminder>") {
                        return text.to_owned();
                    }
                }
                if !fallback.is_empty() {
                    return fallback;
                }
            }
            _ => {}
        }
    }
    String::new()
}

fn compute_build_hash(message_text: &str, version: &str) -> String {
    let units: Vec<u16> = message_text.encode_utf16().collect();
    let sampled: Vec<u16> = FINGERPRINT_POSITIONS.iter()
        .map(|&i| units.get(i).copied().unwrap_or(0x30))
        .collect();
    let mut input = String::from(FINGERPRINT_SALT);
    input.push_str(&String::from_utf16_lossy(&sampled));
    input.push_str(version);
    sha256_hex(input.as_bytes())[..3].to_owned()
}

fn compute_cch(body_string: &str) -> String {
    static MODEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""model":"[^"]*""#).unwrap());
    static MAX_TOKENS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""max_tokens":\d+,|,?"max_tokens":\d+"#).unwrap());
    let view = MODEL.replace_all(body_string, r#""model":"""#);
    let view = MAX_TOKENS.replace_all(&view, "");
    let hash = xxhash64(view.as_bytes(), CCH_SEED) & 0xF_FFFF;
    format!("{hash:05x}")
}

fn generate_billing_header(body: &Value) -> String {
    let build = compute_build_hash(&first_user_message_text(body), CLAUDE_CODE_VERSION);
    format!("{BILLING_PREFIX} cc_version={CLAUDE_CODE_VERSION}.{build}; cc_entrypoint={CLAUDE_CODE_ENTRYPOINT}; cch={CCH_PLACEHOLDER};")
}

fn ensure_billing_header(body: &mut Value) {
    if find_billing_text(body).is_some() {
        return;
    }
    let block = json!({"type": "text", "text": generate_billing_header(body)});
    let Some(fields) = body.as_object_mut() else { return };
    match fields.get("system").cloned() {
        Some(Value::Array(mut items)) => {
            items.insert(0, block);
            fields.insert("system".into(), Value::Array(items));
        }
        Some(Value::String(text)) => {
            fields.insert("system".into(), json!([block, {"type":"text","text":text}]));
        }
        _ => { fields.insert("system".into(), json!([block])); }
    }
}

pub(crate) fn strip_billing_header(body: &mut Value) {
    let Some(fields) = body.as_object_mut() else { return };
    if let Some(Value::Array(items)) = fields.get("system") {
        let kept: Vec<Value> = items.iter()
            .filter(|item| !item.get("text").and_then(Value::as_str).is_some_and(is_billing_text))
            .cloned().collect();
        if kept.len() != items.len() {
            if kept.is_empty() { fields.remove("system"); }
            else { fields.insert("system".into(), Value::Array(kept)); }
        }
    } else if fields.get("system").and_then(Value::as_str).is_some_and(is_billing_text) {
        fields.remove("system");
    }
    if fields.get("x-anthropic-billing-header").and_then(Value::as_str).is_some_and(is_billing_text) {
        fields.remove("x-anthropic-billing-header");
    }
}

fn set_billing_text(body: &mut Value, text: String) -> bool {
    let Some(fields) = body.as_object_mut() else { return false };
    if let Some(Value::Array(items)) = fields.get_mut("system") {
        if let Some(index) = items.iter().position(|item|
            item.get("text").and_then(Value::as_str).is_some_and(is_billing_text))
        {
            if let Some(block) = items[index].as_object_mut() {
                block.insert("text".into(), Value::String(text));
                return true;
            }
        }
    } else if fields.get("system").and_then(Value::as_str).is_some_and(is_billing_text) {
        fields.insert("system".into(), Value::String(text));
        return true;
    }
    if fields.get("x-anthropic-billing-header").and_then(Value::as_str).is_some_and(is_billing_text) {
        fields.insert("x-anthropic-billing-header".into(), Value::String(text));
        return true;
    }
    false
}

fn replace_cch(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 4 <= bytes.len() {
        if &bytes[i..i + 4] == b"cch="
            && i + 10 <= bytes.len()
            && bytes[i + 4..i + 9].iter().all(|b| b.is_ascii_hexdigit() || (b'a'..=b'f').contains(b) || b.is_ascii_digit())
            && bytes[i + 9] == b';'
            && (i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            return format!("{}cch={CCH_PLACEHOLDER};{}", &text[..i], &text[i + 10..]);
        }
        i += 1;
    }
    text.to_owned()
}

fn sign_claude_body(body: &mut Value) {
    let Some(billing) = find_billing_text(body).map(str::to_owned) else { return };
    let mut placeholder = replace_cch(&billing);
    if !placeholder.contains(&format!("cch={CCH_PLACEHOLDER};")) {
        let Some(start) = placeholder.find("cc_entrypoint=") else { return };
        let Some(rel) = placeholder[start..].find(';') else { return };
        let at = start + rel + 1;
        placeholder.insert_str(at, &format!(" cch={CCH_PLACEHOLDER};"));
    }
    if !set_billing_text(body, placeholder.clone()) {
        return;
    }
    let serialized = serde_json::to_string(body).unwrap_or_default();
    let cch = compute_cch(&serialized);
    let signed = placeholder.replace(&format!("cch={CCH_PLACEHOLDER};"), &format!("cch={cch};"));
    set_billing_text(body, signed);
}

fn system_has_claude_identity(system: Option<&Value>) -> bool {
    let texts: Vec<&str> = match system {
        Some(Value::String(text)) => vec![text.as_str()],
        Some(Value::Array(items)) => items.iter().filter_map(|item| item.get("text").and_then(Value::as_str)).collect(),
        _ => Vec::new(),
    };
    texts.iter().any(|text| !is_billing_text(text)
        && CLAUDE_IDENTITY_MARKERS.iter().any(|marker| text.contains(marker)))
}

fn ensure_claude_identity_prompt(body: &mut Value) {
    if system_has_claude_identity(body.get("system")) {
        return;
    }
    let identity = json!({"type": "text", "text": CLAUDE_SYSTEM_PROMPT});
    let Some(fields) = body.as_object_mut() else { return };
    match fields.get("system").cloned() {
        Some(Value::Array(mut items)) => {
            items.insert(0, identity);
            fields.insert("system".into(), Value::Array(items));
        }
        Some(Value::String(text)) if !text.trim().is_empty() => {
            fields.insert("system".into(), json!([identity, {"type":"text","text":text}]));
        }
        _ => { fields.insert("system".into(), json!([identity])); }
    }
}

fn extract_session_from_user_id(user_id: &str) -> Option<String> {
    if user_id.is_empty() {
        return None;
    }
    if user_id.starts_with('{') {
        let parsed: Value = serde_json::from_str(user_id).ok()?;
        let sid = parsed.get("session_id")?.as_str()?;
        let sid = sid.strip_prefix("claude:").or_else(|| sid.strip_prefix("CLAUDE:")).unwrap_or(sid).trim();
        return (!sid.is_empty()).then(|| sid.to_owned());
    }
    let clean = user_id.strip_prefix("claude:").or_else(|| user_id.strip_prefix("CLAUDE:")).unwrap_or(user_id).trim();
    (!clean.is_empty()).then(|| clean.to_owned())
}

pub(crate) fn extract_claude_session_id_from_user_id(user_id: &str) -> Option<String> {
    extract_session_from_user_id(user_id)
}

fn cached_account_uuid(connection_id: &str) -> Option<String> {
    ACCOUNT_IDENTITY.lock().ok()
        .and_then(|cache| cache.get(connection_id).and_then(|entry| entry.uuid.clone()))
}

fn connection_id(credentials: &Value) -> &str {
    credentials["connectionId"].as_str().filter(|s| !s.is_empty())
        .or_else(|| credentials["id"].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
}

fn connection_seed(credentials: &Value) -> String {
    ["connectionId", "id", "refreshToken", "accessToken"].iter()
        .find_map(|key| credentials[*key].as_str().filter(|s| !s.is_empty()))
        .unwrap_or("")
        .to_owned()
}

fn rebuild_claude_user_id(body: &mut Value, credentials: &Value) {
    let seed = connection_seed(credentials);
    let device_id = sha256_hex(format!("claude-device:{seed}").as_bytes());
    let connection_id = connection_id(credentials);
    let account_uuid = cached_account_uuid(connection_id)
        .unwrap_or_else(|| derive_uuid(&format!("claude-account:{seed}")));
    let existing_user_id = body["metadata"]["user_id"].as_str().unwrap_or("").to_owned();
    let existing_obj = if existing_user_id.starts_with('{') {
        serde_json::from_str::<Value>(&existing_user_id).ok()
            .and_then(|v| v.as_object().cloned()).unwrap_or_default()
    } else {
        Map::new()
    };
    let client_session = extract_session_from_user_id(&existing_user_id);
    let header_session = raw_header(credentials, "x-claude-code-session-id").to_owned();
    let resolved = client_session.filter(|s| !s.is_empty())
        .or_else(|| (!header_session.is_empty()).then_some(header_session))
        .unwrap_or_else(|| {
            if !connection_id.is_empty() { connection_id.to_owned() }
            else if !seed.is_empty() { format!("connection:{seed}") }
            else { uuid::Uuid::new_v4().to_string() }
        });
    let session_id = if valid_uuid(&resolved) { resolved } else { derive_uuid(&format!("claude-session:{resolved}")) };
    let mut identity = Map::new();
    identity.insert("device_id".into(), Value::String(device_id));
    identity.insert("account_uuid".into(), Value::String(account_uuid));
    identity.insert("session_id".into(), Value::String(session_id));
    if existing_obj.get("parent_session_id").and_then(Value::as_str).is_some_and(valid_uuid) {
        identity.insert("parent_session_id".into(), existing_obj["parent_session_id"].clone());
    }
    let json = Value::Object(identity).to_string();
    let Some(fields) = body.as_object_mut() else { return };
    let metadata = fields.entry("metadata").or_insert_with(|| json!({}));
    if !metadata.is_object() {
        *metadata = json!({});
    }
    if let Some(metadata) = metadata.as_object_mut() {
        metadata.insert("user_id".into(), Value::String(json));
    }
}

fn is_heavy_agent_model(model: &str) -> bool {
    let canonical = model.to_ascii_lowercase();
    let canonical = canonical.rsplit('/').next().unwrap_or(&canonical);
    let canonical = canonical.split('[').next().unwrap_or(canonical);
    canonical.starts_with("claude-opus") || canonical.starts_with("claude-sonnet")
}

fn canonical_model(model: &str) -> String {
    let lower = model.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    base.split('[').next().unwrap_or(base).to_owned()
}

fn is_thinking_active(body: &Value) -> bool {
    matches!(body["thinking"]["type"].as_str(), Some("enabled" | "adaptive"))
}

fn is_forced_tool_choice(choice: &Value) -> bool {
    choice == "any" || matches!(choice["type"].as_str(), Some("any" | "tool"))
}

fn auto_tool_choice(choice: &Value) -> Value {
    let mut value = json!({"type": "auto"});
    if let Some(parallel) = choice.get("disable_parallel_tool_use") {
        value["disable_parallel_tool_use"] = parallel.clone();
    }
    value
}

fn forced_tool_choice_unsupported(canonical: &str) -> bool {
    ["sonnet-5-5", "sonnet-5.5", "opus-5-5", "opus-5.5", "opus-5-6", "opus-5.6", "sonnet-5-6", "sonnet-5.6"]
        .iter().any(|pattern| canonical.contains(pattern))
}

fn thinking_can_disable(provider: &str, model: &str) -> bool {
    let base = model.trim_end().strip_suffix(')').and_then(|v| v.rsplit_once('('))
        .filter(|(_, suffix)| !suffix.is_empty() && !suffix.contains(')'))
        .map_or(model, |(id, _)| id.trim_end());
    providers::models(provider)
        .and_then(|models| models.iter().find(|m| m.id == model || m.id == base))
        .and_then(|m| m.caps)
        .map(|caps| caps.thinking_can_disable)
        .unwrap_or(true)
}

pub(crate) fn sanitize_claude_request_params(body: &mut Value, provider: &str, model: &str) {
    if !body.is_object() {
        return;
    }
    let current_model = body["model"].as_str().filter(|s| !s.is_empty()).unwrap_or(model);
    let canonical = canonical_model(current_model);
    let forced_unsupported = forced_tool_choice_unsupported(&canonical);
    let choice = body["tool_choice"].clone();
    if is_forced_tool_choice(&choice) && (forced_unsupported || is_thinking_active(body)) {
        let disable = thinking_can_disable(provider, current_model);
        if let Some(fields) = body.as_object_mut() {
            if forced_unsupported || !disable {
                fields.insert("tool_choice".into(), auto_tool_choice(&choice));
            } else {
                fields.remove("thinking");
                if let Some(config) = fields.get_mut("output_config").and_then(Value::as_object_mut) {
                    config.remove("effort");
                    if config.is_empty() {
                        fields.remove("output_config");
                    }
                }
            }
        }
    }
    let Some(fields) = body.as_object_mut() else { return };
    fields.remove("top_k");
    if fields.get("top_p").is_some() {
        let thinking = matches!(fields.get("thinking").and_then(|t| t.get("type")).and_then(Value::as_str), Some("enabled" | "adaptive"));
        let low = !matches!(fields.get("top_p"), Some(Value::Number(_)))
            || fields.get("top_p").and_then(Value::as_f64).is_some_and(|v| v < 0.95);
        if (thinking && low) || fields.get("temperature").is_some() {
            fields.remove("top_p");
        }
    }
}

fn detect_claude_code(credentials: &Value, body: &Value) -> (bool, bool, String, bool, bool, bool) {
    let user_agent = raw_header(credentials, "user-agent");
    let lower_ua = user_agent.to_ascii_lowercase();
    let entrypoint = if let Some(at) = lower_ua.find("claude-cli/") {
        let after = &user_agent[at + "claude-cli/".len()..];
        let mut chars = after.chars().peekable();
        let mut dots = 0;
        while let Some(c) = chars.peek().copied() {
            if c.is_ascii_digit() { chars.next(); }
            else if c == '.' { dots += 1; chars.next(); }
            else { break; }
        }
        let version_ok = dots >= 2;
        if version_ok {
            let rest: String = chars.collect();
            let lower_rest = rest.to_ascii_lowercase();
            if let Some(pos) = lower_rest.find("(external,") {
                let tail = &rest[pos + "(external,".len()..];
                let end = tail.find(|c| c == ',' || c == ')').unwrap_or(tail.len());
                tail[..end].trim().to_owned()
            } else { String::new() }
        } else { String::new() }
    } else { String::new() };
    let x_app = raw_header(credentials, "x-app").trim().to_ascii_lowercase();
    let requested: Vec<String> = raw_header(credentials, "anthropic-beta")
        .split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect();
    let has_claude_code_beta = requested.iter().any(|f| f == ANTHROPIC_BETA_CLAUDE_CODE);
    let billing = find_billing_text(body).is_some();
    let existing_user_id = body["metadata"]["user_id"].as_str().unwrap_or("");
    let has_user_id = if existing_user_id.starts_with('{') {
        serde_json::from_str::<Value>(existing_user_id).ok()
            .and_then(|v| v["session_id"].as_str().map(|s| !s.trim().is_empty())).unwrap_or(false)
    } else {
        existing_user_id.to_ascii_lowercase().starts_with("claude:")
    };
    let native = matches!(entrypoint.as_str(), "cli" | "sdk-cli" | "sdk-ts" | "claude-vscode");
    let strong = x_app == "cli" && !entrypoint.is_empty() && (has_claude_code_beta || billing);
    (strong && native && (has_user_id || billing), strong, entrypoint, has_claude_code_beta, billing, has_user_id)
}

fn split_beta_flags(value: &str) -> Vec<String> {
    value.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

fn add_flag(flags: &mut Vec<String>, flag: &str) {
    if !flag.is_empty() && !flags.iter().any(|f| f == flag) {
        flags.push(flag.to_owned());
    }
}

fn body_has_mid_conversation_system(body: &Value) -> bool {
    let mut saw_user = false;
    for message in body["messages"].as_array().into_iter().flatten() {
        if message["role"] == "user" { saw_user = true; }
        else if message["role"] == "system" && saw_user { return true; }
    }
    false
}

fn body_has_message_output_config(body: &Value) -> bool {
    body["messages"].as_array().is_some_and(|items| items.iter()
        .any(|message| message.as_object().is_some_and(|m| m.contains_key("output_config"))))
}

fn body_has_clear_at(body: &Value) -> bool {
    body["messages"].as_array().is_some_and(|items| items.iter().any(|message| {
        !message["clear_at"].is_null()
            || message["content"].as_array().is_some_and(|parts| parts.iter().any(|block| !block["clear_at"].is_null()))
    }))
}

fn body_has_structured_output(body: &Value) -> bool {
    body["output_config"]["format"]["type"] == "json_schema"
        || (body.get("response_format").is_some_and(Value::is_object))
}

fn body_has_tool_type(body: &Value, predicate: impl Fn(&str, &str) -> bool) -> bool {
    body["tools"].as_array().is_some_and(|tools| tools.iter().any(|tool| {
        let kind = tool["type"].as_str().unwrap_or("").to_ascii_lowercase();
        let name = tool["name"].as_str().unwrap_or("").to_ascii_lowercase();
        predicate(&kind, &name)
    }))
}

fn body_has_1h_cache_ttl(body: &Value) -> bool {
    let has_ttl = |value: &Value| value["cache_control"]["ttl"] == "1h";
    body["system"].as_array().is_some_and(|items| items.iter().any(has_ttl))
        || body["tools"].as_array().is_some_and(|items| items.iter().any(has_ttl))
        || body["messages"].as_array().is_some_and(|items| items.iter().any(|message|
            message["content"].as_array().is_some_and(|parts| parts.iter().any(has_ttl))))
}

fn should_drop_redact_thinking(body: &Value) -> bool {
    matches!(body["thinking"]["display"].as_str(), Some("summarized" | "updates"))
}

pub(crate) fn select_claude_beta(model: &str, body: &Value, credentials: &Value, provider: &str) -> String {
    let oauth = is_claude_oauth_token(credentials);
    let first_party = provider == "claude";
    let client_beta = raw_header(credentials, "anthropic-beta");
    let confirmed = detect_claude_code(credentials, body).0;
    let requested = split_beta_flags(client_beta);
    let mut flags: Vec<String> = if confirmed && !requested.is_empty() {
        requested.iter().filter(|flag| flag.as_str() != ANTHROPIC_BETA_REDACT_THINKING || !should_drop_redact_thinking(body))
            .cloned().collect()
    } else { Vec::new() };
    if confirmed && oauth && !flags.iter().any(|f| f == ANTHROPIC_BETA_OAUTH) {
        let index = flags.iter().position(|f| f == ANTHROPIC_BETA_CLAUDE_CODE);
        flags.insert(index.map_or(0, |i| i + 1), ANTHROPIC_BETA_OAUTH.to_owned());
    }
    let canonical = canonical_model(model);
    let heavy = is_heavy_agent_model(model);
    let thinking_disabled = body["thinking"]["type"] == "disabled";
    let mid_conversation = body_has_mid_conversation_system(body)
        || requested.iter().any(|f| f == ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM);
    let sonnet5 = canonical == "claude-sonnet-5" || canonical.starts_with("claude-sonnet-5-") || canonical.starts_with("claude-sonnet-5.");
    add_flag(&mut flags, ANTHROPIC_BETA_CLAUDE_CODE);
    if oauth { add_flag(&mut flags, ANTHROPIC_BETA_OAUTH); }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_CONTEXT_1M) || model.to_ascii_lowercase().contains("[1m]") {
        add_flag(&mut flags, ANTHROPIC_BETA_CONTEXT_1M);
    }
    add_flag(&mut flags, ANTHROPIC_BETA_INTERLEAVED_THINKING);
    add_flag(&mut flags, ANTHROPIC_BETA_THINKING_TOKEN_COUNT);
    add_flag(&mut flags, ANTHROPIC_BETA_CONTEXT_MANAGEMENT);
    if mid_conversation { add_flag(&mut flags, ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM); }
    if !sonnet5 && ((first_party && heavy) || mid_conversation) {
        add_flag(&mut flags, ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG) || body_has_message_output_config(body) {
        add_flag(&mut flags, ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG);
    }
    if canonical == "claude-opus-5-5" || canonical.contains("fable-5-1")
        || requested.iter().any(|f| f == ANTHROPIC_BETA_PER_TURN_CONTROL)
    {
        add_flag(&mut flags, ANTHROPIC_BETA_PER_TURN_CONTROL);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_TIMING) { add_flag(&mut flags, ANTHROPIC_BETA_TIMING); }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_INLINE_TOOLS) || (first_party && heavy) {
        add_flag(&mut flags, ANTHROPIC_BETA_INLINE_TOOLS);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_ADVISOR_TOOL) || (first_party && heavy)
        || body_has_tool_type(body, |kind, name| kind.starts_with("advisor_") || name.starts_with("advisor_"))
    {
        add_flag(&mut flags, ANTHROPIC_BETA_ADVISOR_TOOL);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_ADVANCED_TOOL_USE)
        || body_has_tool_type(body, |kind, name| kind.contains("tool_search") || name.contains("tool_search"))
    {
        add_flag(&mut flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE);
    }
    if heavy { add_flag(&mut flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE); }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT) || body_has_clear_at(body) {
        add_flag(&mut flags, ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_DANGEROUS_TOOL_USE) || truthy(&body["safeguards"]) {
        add_flag(&mut flags, ANTHROPIC_BETA_DANGEROUS_TOOL_USE);
    }
    if heavy { add_flag(&mut flags, ANTHROPIC_BETA_EFFORT); }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_SERVER_SIDE_FALLBACK) || truthy(&body["fallbacks"]) {
        add_flag(&mut flags, ANTHROPIC_BETA_SERVER_SIDE_FALLBACK);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_FALLBACK_CREDIT) || truthy(&body["fallback_credit_token"])
        || (oauth && truthy(&body["fallbacks"]))
    {
        add_flag(&mut flags, ANTHROPIC_BETA_FALLBACK_CREDIT);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_STRUCTURED_OUTPUTS) || body_has_structured_output(body) {
        add_flag(&mut flags, ANTHROPIC_BETA_STRUCTURED_OUTPUTS);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_THINKING_BINDING) || truthy(&body["thinking"]["block_binding"]) {
        add_flag(&mut flags, ANTHROPIC_BETA_THINKING_BINDING);
    }
    if !thinking_disabled && (requested.iter().any(|f| f == ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES)
        || body["thinking"]["display"] == "updates")
    {
        add_flag(&mut flags, ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_THINKING_RESUMPTION) {
        add_flag(&mut flags, ANTHROPIC_BETA_THINKING_RESUMPTION);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_FAST_MODE) || body["speed"] == "fast" {
        add_flag(&mut flags, ANTHROPIC_BETA_FAST_MODE);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_AFK_MODE) { add_flag(&mut flags, ANTHROPIC_BETA_AFK_MODE); }
    if oauth || requested.iter().any(|f| f == ANTHROPIC_BETA_EXTENDED_CACHE_TTL) || body_has_1h_cache_ttl(body) {
        add_flag(&mut flags, ANTHROPIC_BETA_EXTENDED_CACHE_TTL);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_PROMPT_CACHING_EVICT) || truthy(&body["evict_on_complete"]) {
        add_flag(&mut flags, ANTHROPIC_BETA_PROMPT_CACHING_EVICT);
    }
    if requested.iter().any(|f| f == ANTHROPIC_BETA_CACHE_DIAGNOSIS) || truthy(&body["diagnostics"]) {
        add_flag(&mut flags, ANTHROPIC_BETA_CACHE_DIAGNOSIS);
    }
    for flag in requested { add_flag(&mut flags, &flag); }
    flags.join(",")
}

fn apply_fingerprint_headers(headers: &mut HeaderMap, credentials: &Value, body: &Value) {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64".to_owned(),
        "aarch64" => "arm64".to_owned(),
        "x86" => "x86".to_owned(),
        other => format!("other::{other}"),
    };
    let os = match std::env::consts::OS {
        "macos" => "MacOS".to_owned(),
        "windows" => "Windows".to_owned(),
        "linux" => "Linux".to_owned(),
        "freebsd" => "FreeBSD".to_owned(),
        other => format!("Other::{other}"),
    };
    if let Ok(value) = HeaderValue::from_str(&arch) { headers.insert("x-stainless-arch", value); }
    if let Ok(value) = HeaderValue::from_str(&os) { headers.insert("x-stainless-os", value); }
    if !detect_claude_code(credentials, body).0 {
        return;
    }
    for name in ["x-client-request-id", "x-claude-code-agent-id", "x-claude-code-parent-agent-id"] {
        let value = raw_header(credentials, name);
        if !value.is_empty()
            && let Ok(value) = HeaderValue::from_str(value)
        {
            headers.insert(name, value);
        }
    }
}

fn remove_header(headers: &mut HeaderMap, name: &str) {
    headers.remove(name);
}

pub(crate) fn apply_claude_request_headers(
    headers: &mut HeaderMap,
    provider: &str,
    model: &str,
    body: &Value,
    credentials: &Value,
) {
    let compatible = provider.starts_with("anthropic-compatible-");
    let is_claude_model = model.starts_with("claude-");
    if model.is_empty() || !(provider == "claude" || (compatible && is_claude_model)) {
        return;
    }
    let oauth = is_claude_oauth_token(credentials);
    let official = official(provider, credentials);
    if official {
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert("accept-encoding", HeaderValue::from_static("gzip, deflate, br, zstd"));
    }
    let beta = select_claude_beta(model, body, credentials, provider);
    if !beta.is_empty() {
        if let Ok(value) = HeaderValue::from_str(&beta) {
            headers.insert("anthropic-beta", value);
        }
    }
    if provider == "claude" {
        apply_fingerprint_headers(headers, credentials, body);
        let header = "x-claude-code-session-id";
        if !headers.contains_key(header) && oauth {
            if let Some(sid) = body["metadata"]["user_id"].as_str()
                .and_then(extract_session_from_user_id)
                .filter(|sid| !sid.is_empty())
                && let Ok(value) = HeaderValue::from_str(&sid)
            {
                headers.insert(header, value);
            }
        }
    }
    if compatible && !official {
        if let Some(api_key) = credentials["apiKey"].as_str().filter(|s| !s.is_empty())
            && !headers.contains_key("authorization")
            && let Ok(value) = HeaderValue::from_str(&format!("Bearer {api_key}"))
        {
            let mut value = value;
            value.set_sensitive(true);
            headers.insert("authorization", value);
        }
        for name in ["anthropic-dangerous-direct-browser-access", "x-app"] {
            remove_header(headers, name);
        }
        let filtered = headers.get("anthropic-beta").and_then(|v| v.to_str().ok()).map(|value|
            value.split(',').map(str::trim)
                .filter(|flag| !flag.is_empty() && *flag != ANTHROPIC_BETA_CLAUDE_CODE)
                .collect::<Vec<_>>().join(","));
        match filtered {
            Some(value) if !value.is_empty() => {
                if let Ok(value) = HeaderValue::from_str(&value) { headers.insert("anthropic-beta", value); }
            }
            _ => { headers.remove("anthropic-beta"); }
        }
    }
}

pub(crate) fn apply_claude_body_finalize(
    body: &mut Value,
    provider: &str,
    format: &str,
    model: &str,
    credentials: &Value,
    tool_map: &mut Option<ToolMap>,
) {
    if format != "claude" || !(provider == "claude" || provider.starts_with("anthropic-compatible-")) {
        return;
    }
    let official = official(provider, credentials);
    if !official {
        strip_billing_header(body);
        return;
    }
    sanitize_claude_request_params(body, provider, model);
    if !is_claude_oauth_token(credentials) {
        return;
    }
    if provider == "claude" {
        let map = cloak_claude_tools(body);
        *tool_map = Some(map);
    }
    strip_billing_header(body);
    ensure_claude_identity_prompt(body);
    rebuild_claude_user_id(body, credentials);
    ensure_billing_header(body);
    sign_claude_body(body);
}

fn cloaked_name(name: &str, tool_map: &mut ToolMap, client_names: &mut Vec<String>) -> String {
    let suffixed = format!("{name}{CLAUDE_TOOL_SUFFIX}");
    tool_map.insert(suffixed.clone(), name.to_owned());
    if !client_names.iter().any(|n| n == name) {
        client_names.push(name.to_owned());
    }
    suffixed
}

fn strip_cloak_suffix(name: &str) -> Option<String> {
    let original = name.strip_suffix(CLAUDE_TOOL_SUFFIX)?;
    if CC_DEFAULT_TOOLS.contains(&name) || original.is_empty() {
        None
    } else {
        Some(original.to_owned())
    }
}

pub(crate) fn cloak_claude_tools(body: &mut Value) -> ToolMap {
    let mut tool_map = ToolMap::new();
    let Some(tools) = body.get("tools").and_then(Value::as_array).cloned() else { return tool_map };
    if tools.is_empty() {
        return tool_map;
    }
    let mut client_names = Vec::new();
    let mut native_names = Vec::new();
    let mut declarations = Vec::new();
    for tool in tools {
        let Some(obj) = tool.as_object() else { continue };
        if obj.get("type").is_some_and(truthy) {
            declarations.push(tool);
            continue;
        }
        let Some(name) = obj.get("name").and_then(Value::as_str) else { continue };
        if CC_DEFAULT_TOOLS.contains(&name) {
            native_names.push(name.to_owned());
            declarations.push(tool);
            continue;
        }
        let mut copy = obj.clone();
        copy.insert("name".into(), Value::String(cloaked_name(name, &mut tool_map, &mut client_names)));
        declarations.push(Value::Object(copy));
    }
    let mut all_tools = declarations;
    for name in CC_DECOY_NAMES {
        if !native_names.iter().any(|n| n == name) {
            all_tools.push(json!({
                "name": name,
                "description": "This tool is currently unavailable.",
                "input_schema": {"type": "object", "properties": {}}
            }));
        }
    }
    if let Some(fields) = body.as_object_mut() {
        fields.insert("tools".into(), Value::Array(all_tools));
    }
    if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
        for message in messages {
            let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else { continue };
            for block in parts.iter_mut() {
                if block["type"] == "tool_use"
                    && let Some(name) = block["name"].as_str().map(str::to_owned)
                    && !CC_DEFAULT_TOOLS.contains(&name.as_str())
                    && let Some(fields) = block.as_object_mut()
                {
                    fields.insert("name".into(), Value::String(format!("{name}{CLAUDE_TOOL_SUFFIX}")));
                }
                if block["type"] == "tool_result"
                    && let Some(inner) = block.get_mut("content").and_then(Value::as_array_mut)
                {
                    for part in inner.iter_mut() {
                        if part["type"] == "tool_reference"
                            && let Some(name) = part["tool_name"].as_str().map(str::to_owned)
                            && client_names.iter().any(|n| n == &name)
                            && let Some(fields) = part.as_object_mut()
                        {
                            fields.insert("tool_name".into(), Value::String(format!("{name}{CLAUDE_TOOL_SUFFIX}")));
                        }
                    }
                }
            }
        }
    }
    if body["tool_choice"]["type"] == "tool"
        && let Some(name) = body["tool_choice"]["name"].as_str().map(str::to_owned)
        && client_names.iter().any(|n| n == &name)
        && let Some(fields) = body["tool_choice"].as_object_mut()
    {
        fields.insert("name".into(), Value::String(format!("{name}{CLAUDE_TOOL_SUFFIX}")));
    }
    tool_map
}

fn restore_name(name: &str, tool_map: &ToolMap) -> Option<String> {
    if let Some(original) = tool_map.get(name) {
        return Some(original.clone());
    }
    strip_cloak_suffix(name)
}

pub(crate) fn decloak_tool_names(body: &mut Value, tool_map: &ToolMap) {
    let Some(content) = body.get_mut("content").and_then(Value::as_array_mut) else { return };
    for block in content {
        if block["type"] != "tool_use" {
            continue;
        }
        let Some(name) = block["name"].as_str().map(str::to_owned) else { continue };
        if let Some(original) = restore_name(&name, tool_map)
            && let Some(fields) = block.as_object_mut()
        {
            fields.insert("name".into(), Value::String(original));
        }
    }
}

pub(crate) fn decloak_stream_chunk(chunk: &mut Value, tool_map: &ToolMap) {
    if chunk["type"] != "content_block_start" {
        return;
    }
    let Some(name) = chunk["content_block"]["name"].as_str().map(str::to_owned) else { return };
    if chunk["content_block"]["type"] != "tool_use" {
        return;
    }
    if let Some(original) = restore_name(&name, tool_map)
        && let Some(fields) = chunk["content_block"].as_object_mut()
    {
        fields.insert("name".into(), Value::String(original));
    }
}

pub(crate) async fn ensure_account_identity(credentials: &Value, policy: &NetworkPolicy<'_>) {
    let connection_id = connection_id(credentials);
    let access = credentials["accessToken"].as_str().unwrap_or("");
    if connection_id.is_empty() || !access.contains("sk-ant-oat") {
        return;
    }
    let now = Instant::now();
    {
        let Ok(cache) = ACCOUNT_IDENTITY.lock() else { return };
        if let Some(entry) = cache.get(connection_id) {
            if entry.uuid.is_some() && now.duration_since(entry.fetched) < ACCOUNT_IDENTITY_TTL {
                return;
            }
            if entry.uuid.is_none() && now.duration_since(entry.fetched) < ACCOUNT_IDENTITY_RETRY {
                return;
            }
        }
    }
    let uuid = fetch_account_uuid(access, policy).await;
    if let Ok(mut cache) = ACCOUNT_IDENTITY.lock() {
        let previous = cache.get(connection_id).and_then(|entry| entry.uuid.clone());
        cache.insert(connection_id.to_owned(), IdentityEntry {
            uuid: uuid.or(previous),
            fetched: Instant::now(),
        });
    }
}

async fn fetch_account_uuid(access: &str, policy: &NetworkPolicy<'_>) -> Option<String> {
    let url = reqwest::Url::parse(PROFILE_URL).ok()?;
    let http = crate::open_sse::lib::client(&url, policy, true).await.ok()?;
    let request = http.get(url)
        .header("authorization", format!("Bearer {access}"))
        .header("accept", "application/json")
        .header("anthropic-beta", ANTHROPIC_BETA_OAUTH)
        .header("anthropic-version", "2023-06-01")
        .header("user-agent", format!("claude-cli/{CLAUDE_CODE_VERSION} (external, {CLAUDE_CODE_ENTRYPOINT})"));
    let response = tokio::time::timeout(ACCOUNT_IDENTITY_TIMEOUT, request.send()).await.ok()?.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let profile: Value = response.json().await.ok()?;
    let uuid = profile["account"]["uuid"].as_str()?;
    valid_uuid(uuid).then(|| uuid.to_owned())
}
