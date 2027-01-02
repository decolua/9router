// Pure-Rust Sentinel client for chatgpt.com (port of chatgpt-web/sentinel.js).
use super::{Error, bearer_header, secret_header, send_with_cancel};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, USER_AGENT};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub(super) const PREPARE_HEADER: &str = "OpenAI-Sentinel-Chat-Requirements-Prepare-Token";
pub(super) const REQUIREMENTS_HEADER: &str = "OpenAI-Sentinel-Chat-Requirements-Token";
const PROOF_HEADER: &str = "OpenAI-Sentinel-Proof-Token";

const PREPARE_PREFIX: &str = "gAAAAAC";
const PROOF_PREFIX: &str = "gAAAAAB";
const PROOF_SUFFIX: &str = "~S";
const MAX_POW_ITERATIONS: u64 = 500_000;
const SENTINEL_TIMEOUT: Duration = Duration::from_secs(60);

const SCRIPT_CANDIDATES: [&str; 2] = [
    "https://chatgpt.com/cdn/assets/685809.dec86dcdc1.js",
    "https://chatgpt.com/cdn/assets/399565.a1117ca8b4.js",
];
const DOCUMENT_KEYS: [&str; 7] = ["cookie", "domain", "readyState", "title", "URL", "charset", "location"];
const WINDOW_KEYS: [&str; 6] = ["caches", "crypto", "fetch", "indexedDB", "localStorage", "origin"];
const NAV_PROTOTYPE: [&str; 3] = ["userAgent", "language", "hardwareConcurrency"];

fn pick<'a, T>(list: &'a [T]) -> &'a T {
    let byte = Uuid::new_v4().as_bytes()[0] as usize;
    &list[byte % list.len()]
}

fn js_date_string() -> String {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    use chrono::{Datelike, Timelike};
    let now = chrono::Utc::now();
    let weekday = WEEKDAYS[now.weekday().num_days_from_sunday() as usize];
    let month = MONTHS[now.month0() as usize];
    format!(
        "{weekday} {month} {:02} {} {:02}:{:02}:{:02} GMT+0000 (Coordinated Universal Time)",
        now.day(),
        now.year(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

fn build_fingerprint(user_agent: &str) -> Vec<Value> {
    let nav_key = pick(&NAV_PROTOTYPE);
    let mut slots = vec![
        json!(1280 + 800),
        json!(js_date_string()),
        Value::Null,
        json!(0),
        json!(user_agent),
        json!(pick(&SCRIPT_CANDIDATES)),
        Value::Null,
        json!("en-US"),
        json!("en-US,en"),
        json!(0),
        json!(format!("{nav_key}\u{2212}{user_agent}")),
        json!(pick(&DOCUMENT_KEYS)),
        json!(pick(&WINDOW_KEYS)),
        json!(0),
        json!(Uuid::new_v4().to_string()),
        json!(""),
        json!(8),
        json!(0),
    ];
    // Node's array carries seven trailing feature probes (25 slots total).
    slots.extend((0..7).map(|_| json!(0)));
    slots
}

fn encode_fingerprint(slots: &[Value]) -> String {
    STANDARD.encode(serde_json::to_vec(slots).unwrap_or_default())
}

pub(super) fn sentinel_hash(input: &str) -> String {
    let mut h: u32 = 0x811c9dc5;
    for unit in input.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85ebca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2ae35);
    h ^= h >> 16;
    format!("{h:08x}")
}

pub(super) fn build_prepare_token(user_agent: &str) -> String {
    let mut slots = build_fingerprint(user_agent);
    slots[3] = json!(1);
    slots[9] = json!(0);
    format!("{PREPARE_PREFIX}{}", encode_fingerprint(&slots))
}

pub(super) fn solve_proof_of_work(
    seed: Option<&Value>,
    difficulty: Option<&Value>,
    user_agent: &str,
) -> Result<String, String> {
    let seed = seed
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "ChatGPT sentinel asked for proof of work without seed/difficulty".to_string())?;
    let difficulty = difficulty
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "ChatGPT sentinel asked for proof of work without seed/difficulty".to_string())?;
    let started = Instant::now();
    let mut slots = build_fingerprint(user_agent);
    for counter in 0..MAX_POW_ITERATIONS {
        slots[3] = json!(counter);
        slots[9] = json!((started.elapsed().as_secs_f64() * 1000.0).round() as i64);
        let encoded = encode_fingerprint(&slots);
        let hash = sentinel_hash(&format!("{seed}{encoded}"));
        let take = difficulty.len().min(hash.len());
        if &hash[..take] <= difficulty {
            return Ok(format!("{PROOF_PREFIX}{encoded}{PROOF_SUFFIX}"));
        }
    }
    Err("ChatGPT sentinel proof of work exhausted its iteration budget".into())
}

async fn post_json(
    http: &reqwest::Client,
    base: &str,
    path: &str,
    access_token: &str,
    user_agent: &str,
    extra: Option<(&'static str, &str)>,
    cancel: Option<&CancellationToken>,
) -> Result<Value, Error> {
    let url = url::Url::parse(&format!("{base}{path}")).map_err(|_| Error::Message("Invalid ChatGPT URL".into()))?;
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, bearer_header(access_token)?);
    headers.insert(USER_AGENT, secret_header(user_agent)?);
    if let Some((name, value)) = extra {
        headers.insert(name, secret_header(value)?);
    }
    headers.insert(CONTENT_TYPE, reqwest::header::HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT, reqwest::header::HeaderValue::from_static("application/json"));
    let request = http
        .post(url)
        .headers(headers)
        .timeout(SENTINEL_TIMEOUT)
        .body("{}");
    let response = send_with_cancel(request.send(), cancel).await?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let detail: String = text.chars().take(200).collect();
        return Err(Error::Message(format!("ChatGPT {path} failed (HTTP {}) {detail}", status.as_u16())));
    }
    serde_json::from_str(&text)
        .map_err(|_| Error::Message(format!("ChatGPT {path} returned invalid JSON")))
}

pub(super) async fn fetch_sentinel_headers(
    http: &reqwest::Client,
    base: &str,
    access_token: &str,
    user_agent: &str,
    cancel: Option<&CancellationToken>,
) -> Result<Vec<(&'static str, String)>, Error> {
    let prepare_token = build_prepare_token(user_agent);
    let prepared = post_json(
        http,
        base,
        "/backend-api/sentinel/chat-requirements/prepare",
        access_token,
        user_agent,
        Some((PREPARE_HEADER, prepare_token.as_str())),
        cancel,
    )
    .await?;
    let prepare_token = prepared["prepare_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::Message("ChatGPT sentinel prepare returned no prepare_token".into()))?;
    let requirements = post_json(
        http,
        base,
        "/backend-api/sentinel/chat-requirements",
        access_token,
        user_agent,
        Some((PREPARE_HEADER, prepare_token)),
        cancel,
    )
    .await?;

    let mut tokens = Vec::new();
    if let Some(token) = requirements["token"].as_str().filter(|s| !s.is_empty()) {
        tokens.push((REQUIREMENTS_HEADER, token.to_string()));
    }
    let work = &requirements["proofofwork"];
    let required = match &work["required"] {
        Value::Bool(value) => *value,
        Value::Null => false,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    };
    if required {
        let proof = solve_proof_of_work(work.get("seed"), work.get("difficulty"), user_agent)
            .map_err(Error::Message)?;
        tokens.push((PROOF_HEADER, proof));
    }
    Ok(tokens)
}
