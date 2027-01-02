// ChatGPT Web image adapter — plain-HTTP picture_v2 flow.
//
// Ported from open-sse/executors/chatgpt-web/imageGenHttp.js and sentinel.js:
// storage-state normalization → /api/auth/session token → Sentinel
// prepare/requirements (+ proof of work) → /backend-api/f/conversation/prepare
// → conversation SSE → conversation polling → file/attachment download.

use super::common::*;
use crate::open_sse::executors::NetworkPolicy;
use reqwest::{Method, header::HeaderMap};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use uuid::Uuid;

const CHATGPT_WEB_URL: &str = "https://chatgpt.com";
const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const MAX_SSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONVERSATION_BYTES: usize = 32 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES: usize = 128 * 1024 * 1024;
const SSE_DEADLINE_MS: u64 = 90000;
const POLL_INITIAL_WAIT_MS: u64 = 5000;
const POLL_INTERVAL_MS: u64 = 5000;
const POLL_TIMEOUT_MS: u64 = 240000;
const DOWNLOAD_TIMEOUT_MS: u64 = 90000;
const DEFAULT_TIMEZONE: &str = "UTC";
const DEFAULT_TZ_OFFSET_MIN: i64 = 0;

const PREPARE_PREFIX: &str = "gAAAAAC";
const PROOF_PREFIX: &str = "gAAAAAB";
const PROOF_SUFFIX: &str = "~S";
const MAX_POW_ITERATIONS: u64 = 500000;

const SENTINEL_PREPARE: &str = "OpenAI-Sentinel-Chat-Requirements-Prepare-Token";
const SENTINEL_REQUIREMENTS: &str = "OpenAI-Sentinel-Chat-Requirements-Token";
const SENTINEL_PROOF: &str = "OpenAI-Sentinel-Proof-Token";

struct Cookie {
    name: String,
    value: String,
}

struct StorageState {
    cookies: Vec<Cookie>,
    origins: Vec<Value>,
}

struct Ctx {
    base_url: String,
    access_token: String,
    cookie: String,
    user_agent: String,
    sentinel: Vec<(String, String)>,
}

#[derive(Clone)]
struct Initial {
    conversation_id: String,
    file_ids: Vec<String>,
    sediment_ids: Vec<String>,
}

struct Ids {
    file_ids: Vec<String>,
    sediment_ids: Vec<String>,
}

fn first_party_host(host: &str) -> bool {
    let low = host.to_ascii_lowercase();
    let bare = low.strip_prefix('.').unwrap_or(&low);
    ["chatgpt.com", "openai.com"]
        .iter()
        .any(|allowed| bare == *allowed || bare.ends_with(&format!(".{allowed}")))
}

fn validate_cookie(value: &Value) -> WebResult<()> {
    let invalid = || err(502, "ChatGPT Web browser storage state contains an invalid cookie");
    let Some(object) = value.as_object() else {
        return invalid();
    };
    let name_ok = object.get("name").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let value_ok = object.get("value").and_then(Value::as_str).is_some();
    let domain_ok = object.get("domain").and_then(Value::as_str).is_some();
    let path_ok = object
        .get("path")
        .and_then(Value::as_str)
        .is_some_and(|s| s.starts_with('/'));
    let expires_ok = object
        .get("expires")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite);
    let http_only_ok = object.get("httpOnly").and_then(Value::as_bool).is_some();
    let secure_ok = object.get("secure").and_then(Value::as_bool).is_some();
    let same_site_ok = object
        .get("sameSite")
        .and_then(Value::as_str)
        .is_some_and(|s| matches!(s, "Strict" | "Lax" | "None"));
    if !(name_ok && value_ok && domain_ok && path_ok && expires_ok && http_only_ok && secure_ok && same_site_ok) {
        return invalid();
    }
    let domain = object.get("domain").and_then(Value::as_str).unwrap_or_default();
    if !first_party_host(domain) {
        return err(502, "ChatGPT Web browser storage state contains a foreign cookie domain");
    }
    Ok(())
}

fn validate_origin(value: &Value) -> WebResult<()> {
    let invalid = || err(502, "ChatGPT Web browser storage state contains an invalid origin");
    let Some(object) = value.as_object() else {
        return invalid();
    };
    let Some(origin) = object.get("origin").and_then(Value::as_str) else {
        return invalid();
    };
    let Some(storage) = object.get("localStorage").and_then(Value::as_array) else {
        return invalid();
    };
    let Ok(parsed) = url::Url::parse(origin) else {
        return invalid();
    };
    if parsed.scheme() != "https" {
        return invalid();
    }
    let Some(host) = parsed.host_str() else {
        return invalid();
    };
    if !first_party_host(host) {
        return err(502, "ChatGPT Web browser storage state contains a foreign origin");
    }
    for entry in storage {
        let entry_ok = entry
            .as_object()
            .is_some_and(|item| item.get("name").and_then(Value::as_str).is_some() && item.get("value").and_then(Value::as_str).is_some());
        if !entry_ok {
            return err(502, "ChatGPT Web browser storage state contains invalid local storage");
        }
    }
    Ok(())
}

fn normalize_storage_state(value: &Value) -> WebResult<StorageState> {
    let invalid = || err(502, "ChatGPT Web browser storage state is invalid");
    let Some(object) = value.as_object() else {
        return invalid();
    };
    let Some(cookies) = object.get("cookies").and_then(Value::as_array) else {
        return invalid();
    };
    let Some(origins) = object.get("origins").and_then(Value::as_array) else {
        return invalid();
    };
    for cookie in cookies {
        validate_cookie(cookie)?;
    }
    for origin in origins {
        validate_origin(origin)?;
    }
    let mut result = Vec::new();
    for cookie in cookies {
        let name = cookie["name"].as_str().unwrap_or_default().to_owned();
        let value = cookie["value"].as_str().unwrap_or_default().to_owned();
        result.push(Cookie { name, value });
    }
    Ok(StorageState {
        cookies: result,
        origins: origins.to_vec(),
    })
}

fn strip_cookie_prefix(header: &str) -> &str {
    if header.as_bytes().get(..7).is_some_and(|b| b.eq_ignore_ascii_case(b"cookie:")) {
        header[7..].trim_start()
    } else {
        header
    }
}

fn storage_state_from_cookie_header(raw: &str) -> WebResult<StorageState> {
    let header = strip_cookie_prefix(raw.trim());
    if header.is_empty() {
        return err(502, "ChatGPT Web Cookie header is empty");
    }
    if !header.contains('=') {
        return normalize_storage_state(&json!({
            "cookies": [{
                "name": "__Secure-next-auth.session-token",
                "value": header,
                "domain": ".chatgpt.com",
                "path": "/",
                "expires": -1,
                "httpOnly": true,
                "secure": true,
                "sameSite": "Lax"
            }],
            "origins": []
        }));
    }
    let mut parts: Vec<&str> = Vec::new();
    for (index, part) in header.split(';').enumerate() {
        parts.push(if index == 0 { part } else { part.trim_start() });
    }
    let mut cookies: Vec<(String, String)> = Vec::new();
    for part in parts {
        let Some(separator) = part.find('=') else {
            return err(502, "ChatGPT Web Cookie header contains an invalid cookie");
        };
        if separator == 0 {
            return err(502, "ChatGPT Web Cookie header contains an invalid cookie");
        }
        cookies.push((part[..separator].trim().to_owned(), part[separator + 1..].to_owned()));
    }
    let has_session = cookies.iter().any(|(name, _)| {
        let prefix = "__Secure-next-auth.session-token";
        name.as_str() == prefix
            || name
                .strip_prefix(prefix)
                .and_then(|rest| rest.strip_prefix('.'))
                .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
    });
    if !has_session {
        return err(502, "ChatGPT Web Cookie header is missing __Secure-next-auth.session-token");
    }
    let normalized: Vec<Value> = cookies
        .into_iter()
        .map(|(name, value)| {
            let http_only = name.starts_with("__Secure-") || name.starts_with("__Host-");
            json!({
                "name": name,
                "value": value,
                "domain": ".chatgpt.com",
                "path": "/",
                "expires": -1,
                "httpOnly": http_only,
                "secure": true,
                "sameSite": "Lax"
            })
        })
        .collect();
    normalize_storage_state(&json!({"cookies": normalized, "origins": []}))
}

fn read_storage_state(account: &Value) -> WebResult<StorageState> {
    let provider_data = &account["providerSpecificData"];
    let storage = provider_data
        .as_object()
        .and_then(|data| data.get("storageState"))
        .filter(|value| !value.is_null());
    let raw = storage.unwrap_or(&account["apiKey"]);
    if let Some(text) = raw.as_str() {
        let trimmed = text.trim();
        if trimmed.starts_with('{') {
            let parsed: Value = serde_json::from_str(trimmed)
                .map_err(|_| super::common::WebErr {
                    status: 502,
                    message: "ChatGPT Web browser storage state JSON is invalid".into(),
                })?;
            return normalize_storage_state(&parsed).map_err(|_| super::common::WebErr {
                status: 502,
                message: "ChatGPT Web browser storage state JSON is invalid".into(),
            });
        }
        return storage_state_from_cookie_header(trimmed);
    }
    normalize_storage_state(raw)
}

fn cookie_header(state: &StorageState) -> String {
    state
        .cookies
        .iter()
        .map(|cookie| format!("{}={}", cookie.name, cookie.value))
        .collect::<Vec<_>>()
        .join("; ")
}

fn user_agent(account: &Value) -> String {
    account["providerSpecificData"]["customUserAgent"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_USER_AGENT)
        .to_owned()
}

async fn fetch_access_token(policy: &NetworkPolicy<'_>, user_agent: &str, cookie: &str) -> WebResult<String> {
    let mut pairs = vec![
        ("User-Agent", user_agent.to_owned()),
        ("Accept", "application/json".to_owned()),
    ];
    if !cookie.is_empty() {
        pairs.push(("Cookie", cookie.to_owned()));
    }
    let request_headers = headers(&pairs)?;
    let response = send(
        Method::GET,
        &format!("{CHATGPT_WEB_URL}/api/auth/session"),
        request_headers,
        None,
        policy,
        Duration::from_secs(120),
    )
    .await?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return err(
            if status == 403 { 401 } else { status },
            format!("ChatGPT session unavailable (HTTP {status})"),
        );
    }
    let bytes = read_limited(response, 4 * 1024 * 1024).await.unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    match body["accessToken"].as_str().filter(|token| !token.is_empty()) {
        Some(token) => Ok(token.to_owned()),
        None => err(401, "ChatGPT session is not signed in"),
    }
}

// ─── Sentinel (pure-Node fingerprint + proof of work) ───────────────────────

fn random_index(len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    (u128::from_be_bytes(Uuid::new_v4().into_bytes()) % len as u128) as usize
}

fn build_fingerprint(user_agent: &str) -> Vec<Value> {
    const SCRIPT_CANDIDATES: [&str; 2] = [
        "https://chatgpt.com/cdn/assets/685809.dec86dcdc1.js",
        "https://chatgpt.com/cdn/assets/399565.a1117ca8b4.js",
    ];
    const DOCUMENT_KEYS: [&str; 7] = ["cookie", "domain", "readyState", "title", "URL", "charset", "location"];
    const WINDOW_KEYS: [&str; 6] = ["caches", "crypto", "fetch", "indexedDB", "localStorage", "origin"];
    const NAV_PROTOTYPE: [&str; 3] = ["userAgent", "language", "hardwareConcurrency"];

    let nav_key = NAV_PROTOTYPE[random_index(NAV_PROTOTYPE.len())];
    let script = SCRIPT_CANDIDATES[random_index(SCRIPT_CANDIDATES.len())];
    let document = DOCUMENT_KEYS[random_index(DOCUMENT_KEYS.len())];
    let window = WINDOW_KEYS[random_index(WINDOW_KEYS.len())];
    let date_text = chrono::Local::now()
        .format("%a %b %d %Y %H:%M:%S GMT%z (%Z)")
        .to_string();
    vec![
        json!(1280 + 800),
        json!(date_text),
        Value::Null,
        json!(0),
        json!(user_agent),
        json!(script),
        Value::Null,
        json!("en-US"),
        json!("en-US,en"),
        json!(0),
        json!(format!("{nav_key}\u{2212}{user_agent}")),
        json!(document),
        json!(window),
        json!(0),
        json!(Uuid::new_v4().to_string()),
        json!(""),
        json!(8),
        json!(0),
        json!(0),
        json!(0),
        json!(0),
        json!(0),
        json!(0),
        json!(0),
    ]
}

fn encode_fingerprint(slots: &[Value]) -> String {
    let text = serde_json::to_string(&Value::Array(slots.to_vec())).unwrap_or_else(|_| "[]".into());
    encode_base64(text.as_bytes())
}

// 32-bit FNV-1a with three avalanche rounds, matching sentinel.js:28-40.
fn sentinel_hash(input: &str) -> String {
    let mut h: u32 = 0x811c9dc5;
    for unit in input.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x01000193);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85ebca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2ae35);
    h ^= h >> 16;
    format!("{h:08x}")
}

fn build_prepare_token(user_agent: &str) -> String {
    let mut slots = build_fingerprint(user_agent);
    slots[3] = json!(1);
    slots[9] = json!(0);
    format!("{PREPARE_PREFIX}{}", encode_fingerprint(&slots))
}

fn solve_proof_of_work(seed: &str, difficulty: &str, user_agent: &str) -> WebResult<String> {
    if seed.is_empty() || difficulty.is_empty() {
        return fail("ChatGPT sentinel asked for proof of work without seed/difficulty");
    }
    let started = Instant::now();
    let base = build_fingerprint(user_agent);
    let prefix_len = difficulty.chars().count();
    for counter in 0..MAX_POW_ITERATIONS {
        let mut slots = base.clone();
        slots[3] = json!(counter);
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        slots[9] = json!(elapsed.round() as i64);
        let encoded = encode_fingerprint(&slots);
        let hash = sentinel_hash(&format!("{seed}{encoded}"));
        let prefix: String = hash.chars().take(prefix_len).collect();
        if prefix.as_str() <= difficulty {
            return Ok(format!("{PROOF_PREFIX}{encoded}{PROOF_SUFFIX}"));
        }
    }
    fail("ChatGPT sentinel proof of work exhausted its iteration budget")
}

async fn read_text_lossy_lenient(mut response: reqwest::Response, limit: usize) -> String {
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len() + chunk.len() > limit {
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
            Err(_) => return String::new(),
            Ok(None) => break,
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

async fn post_json(path: &str, request_headers: HeaderMap, policy: &NetworkPolicy<'_>) -> WebResult<Value> {
    let url = format!("{CHATGPT_WEB_URL}{path}");
    let mut request_headers = request_headers;
    add_header(&mut request_headers, "Content-Type", "application/json")?;
    add_header(&mut request_headers, "Accept", "application/json")?;
    let response = send(
        Method::POST,
        &url,
        request_headers,
        Some("{}".into()),
        policy,
        Duration::from_secs(60),
    )
    .await?;
    let status = response.status().as_u16();
    let text = read_text_lossy_lenient(response, 4 * 1024 * 1024).await;
    if !(200..300).contains(&status) {
        return err(
            status,
            format!("ChatGPT {path} failed (HTTP {status}) {}", truncate_chars(&text, 200)),
        );
    }
    serde_json::from_str::<Value>(&text)
        .map_err(|_| super::common::WebErr {
            status: 502,
            message: format!("ChatGPT {path} returned invalid JSON"),
        })
}

async fn fetch_sentinel_headers(
    policy: &NetworkPolicy<'_>,
    access_token: &str,
    user_agent: &str,
) -> WebResult<Vec<(String, String)>> {
    let base_pairs = || {
        vec![
            ("Authorization", format!("Bearer {access_token}")),
            ("User-Agent", user_agent.to_owned()),
        ]
    };
    let mut prepare_pairs = base_pairs();
    prepare_pairs.push((SENTINEL_PREPARE, build_prepare_token(user_agent)));
    let prepared = post_json(
        "/backend-api/sentinel/chat-requirements/prepare",
        headers(&prepare_pairs)?,
        policy,
    )
    .await?;
    let prepare_token = prepared["prepare_token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| super::common::WebErr {
            status: 502,
            message: "ChatGPT sentinel prepare returned no prepare_token".into(),
        })?
        .to_owned();
    let mut requirement_pairs = base_pairs();
    requirement_pairs.push((SENTINEL_PREPARE, prepare_token));
    let requirements = post_json(
        "/backend-api/sentinel/chat-requirements",
        headers(&requirement_pairs)?,
        policy,
    )
    .await?;
    let mut tokens: Vec<(String, String)> = Vec::new();
    if js_truthy(&requirements["token"]) {
        tokens.push((SENTINEL_REQUIREMENTS.to_owned(), js_string(&requirements["token"])));
    }
    if js_truthy(&requirements["proofofwork"]["required"]) {
        let seed = requirements["proofofwork"]["seed"].as_str().unwrap_or_default();
        let difficulty = requirements["proofofwork"]["difficulty"].as_str().unwrap_or_default();
        let proof = solve_proof_of_work(seed, difficulty, user_agent)?;
        tokens.push((SENTINEL_PROOF.to_owned(), proof));
    }
    Ok(tokens)
}

// ─── picture_v2 HTTP flow ───────────────────────────────────────────────────

fn auth_headers(ctx: &Ctx) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = ctx.sentinel.clone();
    pairs.push(("Authorization".into(), format!("Bearer {}", ctx.access_token)));
    pairs.push(("User-Agent".into(), ctx.user_agent.clone()));
    if !ctx.cookie.is_empty() {
        pairs.push(("Cookie".into(), ctx.cookie.clone()));
    }
    pairs
}

async fn read_sse(mut response: reqwest::Response, limit: usize, deadline_ms: u64) -> String {
    let deadline = Instant::now() + Duration::from_millis(deadline_ms);
    let mut text = String::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, response.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                text.push_str(&String::from_utf8_lossy(&chunk));
                if text.len() > limit {
                    break;
                }
            }
            _ => break,
        }
    }
    text
}

fn add_unique(list: &mut Vec<String>, value: &str) {
    if !value.is_empty() && !list.iter().any(|item| item.as_str() == value) {
        list.push(value.to_owned());
    }
}

fn scan_prefixed(text: &str, prefix: &str, out: &mut Vec<String>) {
    let mut search_from = 0usize;
    while search_from < text.len() {
        let Some(relative) = text[search_from..].find(prefix) else {
            break;
        };
        let start = search_from + relative;
        let after = start + prefix.len();
        let mut end = after;
        for (offset, ch) in text[after..].char_indices() {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                end = after + offset + ch.len_utf8();
            } else {
                break;
            }
        }
        if end > after {
            add_unique(out, &text[after..end]);
            search_from = end;
        } else {
            search_from = start + 1;
        }
    }
}

fn scan_file_tokens(text: &str, out: &mut Vec<String>) {
    const PREFIX: &str = "file_00000000";
    let mut search_from = 0usize;
    while search_from < text.len() {
        let Some(relative) = text[search_from..].find(PREFIX) else {
            break;
        };
        let start = search_from + relative;
        if let Some(previous) = text[..start].chars().next_back()
            && (previous.is_ascii_alphanumeric() || previous == '_')
        {
            search_from = start + 1;
            continue;
        }
        let after = start + PREFIX.len();
        let mut chars = text[after..].chars();
        let mut taken = String::new();
        let mut complete = true;
        for _ in 0..24 {
            match chars.next() {
                Some(ch) if ch.is_ascii_digit() || ('a'..='f').contains(&ch) => taken.push(ch),
                _ => {
                    complete = false;
                    break;
                }
            }
        }
        if complete {
            let boundary_ok = chars
                .next()
                .is_none_or(|ch| !(ch.is_ascii_alphanumeric() || ch == '_'));
            if boundary_ok {
                add_unique(out, &format!("{PREFIX}{taken}"));
                search_from = after + 24;
                continue;
            }
        }
        search_from = start + 1;
    }
}

fn collect_ids(text: &str, file_ids: &mut Vec<String>, sediment_ids: &mut Vec<String>) {
    scan_prefixed(text, "file-service://", file_ids);
    scan_file_tokens(text, file_ids);
    scan_prefixed(text, "sediment://", sediment_ids);
}

fn find_conversation_id(text: &str) -> String {
    const NEEDLE: &str = "\"conversation_id\"";
    let mut search = 0usize;
    while search < text.len() {
        let Some(relative) = text[search..].find(NEEDLE) else {
            break;
        };
        let start = search + relative;
        let mut rest = &text[start + NEEDLE.len()..];
        rest = rest.trim_start_matches(|c: char| c.is_whitespace());
        if let Some(after_colon) = rest.strip_prefix(':') {
            let trimmed = after_colon.trim_start_matches(|c: char| c.is_whitespace());
            if let Some(after_quote) = trimmed.strip_prefix('"') {
                let mut id = String::new();
                let mut ok = true;
                let mut chars = after_quote.chars();
                for _ in 0..36 {
                    match chars.next() {
                        Some(ch) if ch.is_ascii_digit() || ('a'..='f').contains(&ch) || ch == '-' => id.push(ch),
                        _ => {
                            ok = false;
                            break;
                        }
                    }
                }
                if ok && chars.next() == Some('"') {
                    return id;
                }
            }
        }
        search = start + 1;
    }
    String::new()
}

fn content_policy(text: &str) -> bool {
    let low = text.to_lowercase();
    [
        "content policy",
        "violates",
        "violated",
        "violation",
        "can't create",
        "cannot create",
        "i can't generate",
        "i cannot generate",
        "not able to create",
        "unable to create",
        "safety",
    ]
    .iter()
    .any(|needle| low.contains(*needle))
}

fn has_is_error_true(text: &str) -> bool {
    const NEEDLE: &str = "\"is_error\"";
    let mut search = 0usize;
    while search < text.len() {
        let Some(relative) = text[search..].find(NEEDLE) else {
            break;
        };
        let start = search + relative;
        let mut rest = &text[start + NEEDLE.len()..];
        rest = rest.trim_start_matches(|c: char| c.is_whitespace());
        if let Some(after_colon) = rest.strip_prefix(':') {
            let trimmed = after_colon.trim_start_matches(|c: char| c.is_whitespace());
            if trimmed.starts_with("true") {
                return true;
            }
        }
        search = start + 1;
    }
    false
}

async fn run_image_conversation(
    policy: &NetworkPolicy<'_>,
    ctx: &Ctx,
    prompt: &str,
    size_hint: Option<&str>,
) -> WebResult<Initial> {
    let mut prepare_pairs = auth_headers(ctx);
    prepare_pairs.push(("Content-Type".into(), "application/json".into()));
    prepare_pairs.push(("Accept".into(), "application/json".into()));
    let prepare_body = json!({
        "action": "next",
        "fork_from_shared_post": false,
        "parent_message_id": Uuid::new_v4().to_string(),
        "model": "auto",
        "client_prepare_state": "success",
        "timezone_offset_min": DEFAULT_TZ_OFFSET_MIN,
        "timezone": DEFAULT_TIMEZONE,
        "conversation_mode": {"kind": "primary_assistant"},
        "system_hints": ["picture_v2"],
        "partial_query": {
            "id": Uuid::new_v4().to_string(),
            "author": {"role": "user"},
            "content": {"content_type": "text", "parts": [prompt]},
        },
        "supports_buffering": true,
        "supported_encodings": ["v1"],
        "client_contextual_info": {"app_name": "chatgpt.com"},
    });
    let prepare = send(
        Method::POST,
        &format!("{}/backend-api/f/conversation/prepare", ctx.base_url),
        headers(&prepare_pairs)?,
        Some(prepare_body.to_string()),
        policy,
        Duration::from_secs(60),
    )
    .await?;
    let prepare_status = prepare.status().as_u16();
    if !prepare.status().is_success() {
        return err(prepare_status, format!("ChatGPT prepare failed (HTTP {prepare_status})"));
    }
    let prepare_bytes = read_limited(prepare, 4 * 1024 * 1024).await.unwrap_or_default();
    let prepare_json: Value = serde_json::from_slice(&prepare_bytes).unwrap_or(Value::Null);
    let conduit_token = prepare_json["conduit_token"].as_str().unwrap_or_default().to_owned();

    let text = match size_hint {
        Some(size) if !size.is_empty() => format!("{prompt} (aspect ratio {size})"),
        _ => prompt.to_owned(),
    };
    let mut conversation_pairs = auth_headers(ctx);
    conversation_pairs.push(("Content-Type".into(), "application/json".into()));
    conversation_pairs.push(("Accept".into(), "text/event-stream".into()));
    conversation_pairs.push(("X-Conduit-Token".into(), conduit_token));
    conversation_pairs.push(("X-Oai-Turn-Trace-Id".into(), Uuid::new_v4().to_string()));
    let create_time = now_ms() as f64 / 1000.0;
    let conversation_body = json!({
        "action": "next",
        "messages": [{
            "id": Uuid::new_v4().to_string(),
            "author": {"role": "user"},
            "create_time": create_time,
            "content": {"content_type": "text", "parts": [text]},
            "metadata": {
                "developer_mode_connector_ids": [],
                "selected_github_repos": [],
                "selected_all_github_repos": false,
                "system_hints": ["picture_v2"],
                "serialization_metadata": {"custom_symbol_offsets": []},
            },
        }],
        "parent_message_id": Uuid::new_v4().to_string(),
        "model": "auto",
        "client_prepare_state": "sent",
        "timezone_offset_min": DEFAULT_TZ_OFFSET_MIN,
        "timezone": DEFAULT_TIMEZONE,
        "conversation_mode": {"kind": "primary_assistant"},
        "enable_message_followups": true,
        "system_hints": ["picture_v2"],
        "supports_buffering": true,
        "supported_encodings": ["v1"],
        "client_contextual_info": {
            "is_dark_mode": false,
            "time_since_loaded": 1200,
            "page_height": 1072,
            "page_width": 1724,
            "pixel_ratio": 1.2,
            "screen_height": 1440,
            "screen_width": 2560,
            "app_name": "chatgpt.com",
        },
        "paragen_cot_summary_display_override": "allow",
        "force_parallel_switch": "auto",
    });
    let conversation = send(
        Method::POST,
        &format!("{}/backend-api/f/conversation", ctx.base_url),
        headers(&conversation_pairs)?,
        Some(conversation_body.to_string()),
        policy,
        Duration::from_millis(SSE_DEADLINE_MS + 15000),
    )
    .await?;
    let conversation_status = conversation.status().as_u16();
    if !conversation.status().is_success() {
        return err(
            conversation_status,
            format!("ChatGPT conversation failed (HTTP {conversation_status})"),
        );
    }
    let sse_text = read_sse(conversation, MAX_SSE_BYTES, SSE_DEADLINE_MS).await;
    let conversation_id = find_conversation_id(&sse_text);
    let mut file_ids = Vec::new();
    let mut sediment_ids = Vec::new();
    collect_ids(&sse_text, &mut file_ids, &mut sediment_ids);
    Ok(Initial {
        conversation_id,
        file_ids,
        sediment_ids,
    })
}

async fn read_conversation_document(mut response: reqwest::Response) -> WebResult<String> {
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > 128 * 1024 * 1024 {
                    return fail("ChatGPT conversation document is unexpectedly large");
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Ok(String::new()),
        }
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if utf16_len(&text) > MAX_CONVERSATION_BYTES {
        return fail("ChatGPT conversation document is unexpectedly large");
    }
    Ok(text)
}

async fn poll_conversation_images(
    policy: &NetworkPolicy<'_>,
    ctx: &Ctx,
    conversation_id: &str,
    initial: &Initial,
) -> WebResult<Ids> {
    let started = Instant::now();
    let mut file_ids = initial.file_ids.clone();
    let mut sediment_ids = initial.sediment_ids.clone();
    let mut pairs = auth_headers(ctx);
    pairs.push(("Accept".into(), "application/json".into()));
    let request_headers = headers(&pairs)?;
    sleep_ms(POLL_INITIAL_WAIT_MS).await;
    while started.elapsed() <= Duration::from_millis(POLL_TIMEOUT_MS) {
        let url = format!("{}/backend-api/conversation/{conversation_id}", ctx.base_url);
        let response = match send(
            Method::GET,
            &url,
            request_headers.clone(),
            None,
            policy,
            Duration::from_secs(30),
        )
        .await
        {
            Ok(response) => response,
            Err(_) => {
                sleep_ms(POLL_INTERVAL_MS).await;
                continue;
            }
        };
        if !response.status().is_success() {
            sleep_ms(POLL_INTERVAL_MS).await;
            continue;
        }
        let declared = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .map(|value| js_number(&Value::String(value.to_owned())))
            .unwrap_or(0.0);
        if declared > MAX_CONVERSATION_BYTES as f64 {
            return fail("ChatGPT conversation document is unexpectedly large");
        }
        let text = read_conversation_document(response).await?;
        collect_ids(&text, &mut file_ids, &mut sediment_ids);
        if !file_ids.is_empty() || !sediment_ids.is_empty() {
            return Ok(Ids {
                file_ids: file_ids.into_iter().filter(|id| id.as_str() != "file_upload").collect(),
                sediment_ids,
            });
        }
        if content_policy(&text) && has_is_error_true(&text) {
            return err(400, "ChatGPT refused the image request (content policy)");
        }
        let low = text.to_lowercase();
        if low.contains("chatgptagenttoolratelimitexception") || low.contains("free plan limit for image generation") {
            return err(
                429,
                "ChatGPT account has hit its image generation quota — add another account or wait for the reset",
            );
        }
        sleep_ms(POLL_INTERVAL_MS).await;
    }
    err(504, "ChatGPT image generation timed out")
}

fn media_url(body: &Value) -> Option<String> {
    for key in ["download_url", "url"] {
        let value = &body[key];
        if js_truthy(value) {
            let text = js_string(value);
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

async fn download_url(
    url: &str,
    request_headers: HeaderMap,
    policy: &NetworkPolicy<'_>,
) -> WebResult<Option<(String, String)>> {
    let response = follow(
        Method::GET,
        url,
        request_headers,
        policy,
        Duration::from_millis(DOWNLOAD_TIMEOUT_MS),
    )
    .await?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .unwrap_or("image/png");
    let mime = content_type.split(';').next().unwrap_or(content_type).to_owned();
    let bytes = read_limited(response, MAX_DOWNLOAD_BYTES).await?;
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some((encode_base64(&bytes), mime)))
}

async fn download_generated_image(
    policy: &NetworkPolicy<'_>,
    ctx: &Ctx,
    conversation_id: &str,
    ids: &Ids,
) -> WebResult<Media> {
    let mut pairs = auth_headers(ctx);
    pairs.push(("Accept".into(), "application/json".into()));
    let json_headers = headers(&pairs)?;
    for file_id in &ids.file_ids {
        let url = format!("{}/backend-api/files/{file_id}/download", ctx.base_url);
        let response = match follow(
            Method::GET,
            &url,
            json_headers.clone(),
            policy,
            Duration::from_secs(60),
        )
        .await
        {
            Ok(response) => response,
            Err(_) => continue,
        };
        if !response.status().is_success() {
            continue;
        }
        let body = read_limited(response, 8 * 1024 * 1024)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or(Value::Null);
        let Some(media_url) = media_url(&body) else {
            continue;
        };
        if let Some((b64, mime)) = download_url(&media_url, json_headers.clone(), policy).await? {
            return Ok(Media::b64(b64, Some(mime)));
        }
    }
    for sediment_id in &ids.sediment_ids {
        let url = format!(
            "{}/backend-api/conversation/{conversation_id}/attachment/{sediment_id}/download",
            ctx.base_url
        );
        let response = match follow(
            Method::GET,
            &url,
            json_headers.clone(),
            policy,
            Duration::from_secs(60),
        )
        .await
        {
            Ok(response) => response,
            Err(_) => continue,
        };
        if !response.status().is_success() {
            continue;
        }
        let body = read_limited(response, 8 * 1024 * 1024)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or(Value::Null);
        let Some(media_url) = media_url(&body) else {
            continue;
        };
        if let Some((b64, mime)) = download_url(&media_url, json_headers.clone(), policy).await? {
            return Ok(Media::b64(b64, Some(mime)));
        }
    }
    fail("ChatGPT image generation produced no downloadable file")
}

async fn generate_one(
    policy: &NetworkPolicy<'_>,
    user_agent: &str,
    cookie: &str,
    prompt: &str,
    size_hint: Option<&str>,
) -> WebResult<Media> {
    let access_token = fetch_access_token(policy, user_agent, cookie).await?;
    let sentinel = fetch_sentinel_headers(policy, &access_token, user_agent).await?;
    let ctx = Ctx {
        base_url: CHATGPT_WEB_URL.to_owned(),
        access_token,
        cookie: cookie.to_owned(),
        user_agent: user_agent.to_owned(),
        sentinel,
    };
    let initial = run_image_conversation(policy, &ctx, prompt, size_hint).await?;
    if initial.conversation_id.is_empty() && initial.file_ids.is_empty() && initial.sediment_ids.is_empty() {
        return fail("ChatGPT image conversation produced no conversation id");
    }
    let ids = if !initial.file_ids.is_empty() || !initial.sediment_ids.is_empty() {
        Ids {
            file_ids: initial.file_ids.clone(),
            sediment_ids: initial.sediment_ids.clone(),
        }
    } else {
        poll_conversation_images(policy, &ctx, &initial.conversation_id, &initial).await?
    };
    download_generated_image(policy, &ctx, &initial.conversation_id, &ids).await
}



/// Seeds localStorage from the stored origins on first paint (Playwright
/// storageState parity for the fallback page).
fn storage_init_script(origins: &[Value]) -> Option<String> {
    let mut stores = Vec::new();
    for origin in origins {
        let Some(name) = origin["origin"].as_str() else { continue };
        let entries: Vec<Value> = origin["localStorage"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                Some(json!({
                    "name": entry["name"].as_str()?,
                    "value": entry["value"].as_str()?,
                }))
            })
            .collect();
        if entries.is_empty() {
            continue;
        }
        stores.push(json!({"origin": name, "entries": entries}));
    }
    if stores.is_empty() {
        return None;
    }
    Some(format!(
        "(() => {{ const stores = {}; const origin = location.origin; \
         for (const store of stores) {{ if (store.origin !== origin) continue; \
         for (const entry of store.entries) {{ try {{ const current = localStorage.getItem(entry.name); \
         if (current === null) localStorage.setItem(entry.name, entry.value); }} catch {{}} }} }} }})()",
        Value::Array(stores)
    ))
}

/// Turnstile fallback: the logged-in page's first-party bridge solves the
/// challenge, then picture_v2 runs in-page (port of chatgpt-web.js
/// #generateOneImage browser branch).
async fn generate_with_browser(
    policy: &NetworkPolicy<'_>,
    account: &Value,
    prompt: &str,
    size_hint: Option<&str>,
) -> WebResult<Media> {
    let connection = account["connectionId"]
        .as_str()
        .or_else(|| account["id"].as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if connection.is_none() {
        return fail("ChatGPT Web image generation requires a connection ID");
    }
    let state = read_storage_state(account)?;
    let cookie = cookie_header(&state);
    let storage_init = storage_init_script(&state.origins);
    let provider_data = &account["providerSpecificData"];
    let explicit_chrome = provider_data["chromeExecutablePath"]
        .as_str()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let chrome_path =
        crate::open_sse::executors::chatgpt_web::browser::resolve_chatgpt_web_chrome_executable(explicit_chrome);
    let custom_agent = provider_data["customUserAgent"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let session = crate::open_sse::executors::chatgpt_web::image_fallback::ImageSession {
        cookie: &cookie,
        storage_init: storage_init.as_deref(),
        user_agent: custom_agent,
        chrome_path: chrome_path.as_deref(),
        policy,
        prompt,
        size_hint,
        cancel: None,
    };
    match crate::open_sse::executors::chatgpt_web::image_fallback::generate(session).await {
        Ok(media) => Ok(Media::b64(media.b64, Some(media.mime))),
        Err(crate::open_sse::executors::chatgpt_web::image_fallback::ImageError::MissingBrowser) => err(
            503,
            "ChatGPT Web requires a Chrome/Chromium browser (headed). Install Google Chrome on the host (or set CHATGPT_WEB_CHROME_PATH), and run `npx playwright-core install chromium`.",
        ),
        Err(crate::open_sse::executors::chatgpt_web::image_fallback::ImageError::Failed { status, message }) => {
            err(status, message)
        }
    }
}

pub(super) async fn generate(
    policy: &NetworkPolicy<'_>,
    _model: &str,
    body: &Value,
    account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.is_empty() {
        return fail("prompt is required for image generation");
    }
    let state = read_storage_state(account)?;
    let cookie = cookie_header(&state);
    let agent = user_agent(account);
    let size_value = &body["size"];
    let size_hint = if js_truthy(size_value) {
        Some(js_string(size_value))
    } else {
        None
    };
    let n = clamped_n(&body["n"], 4.0);
    let mut results = Vec::new();
    for _ in 0..iterations(n) {
        match generate_one(policy, &agent, &cookie, prompt, size_hint.as_deref()).await {
            Ok(media) => results.push(media),
            Err(error) if error.message.to_lowercase().contains("turnstile") => {
                results.push(generate_with_browser(policy, account, prompt, size_hint.as_deref()).await?);
            }
            Err(error) => return Err(error),
        }
    }
    Ok(results)
}
