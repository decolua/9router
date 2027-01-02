// Muse Web (muse.ai Hatch) image adapter.
//
// Ported from open-sse/executors/muse-web.js generateMedia + muse-web/{session,dom,prompt}.js:
// /api/session cookie renewal (and optional VM wake) → seeded browser context →
// /thread/new DOM prompt → attachment polling → in-page base64 download.

use super::browser::{self, Browser, Context, Cookie as BrowserCookie, Page};
use super::common::*;
use crate::open_sse::executors::NetworkPolicy;
use reqwest::Method;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

const SITE: &str = "https://muse.ai";
const NEW_THREAD_URL: &str = "https://muse.ai/thread/new";
const SESSION_API: &str = "https://muse.ai/api/session";
const VM_WAKE_API: &str = "https://muse.ai/api/hatch/vm/wake";
const MUSE_USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const PAGE_READY_TIMEOUT_MS: u64 = 45000;
#[allow(dead_code)]
const CHAT_TIMEOUT_MS: u64 = 300000;
#[allow(dead_code)]
const FIRST_TOKEN_TIMEOUT_MS: u64 = 45000;
#[allow(dead_code)]
const STALL_AFTER_MS: u64 = 15000;
const MEDIA_POLL_MS: u64 = 600;
const IMAGE_TIMEOUT_MS: u64 = 240000;
const IMAGE_GRACE_MS: u64 = 8000;
const OVERRUN_FACTOR: f64 = 2.5;
const MAX_CHAT_IMAGES: usize = 8;

const LOGIN_HINTS: [&str; 4] = ["log in", "sign in", "create an account", "use another account"];
const QUOTA_HINTS: [&str; 4] = ["out of credits", "usage limit", "limit reached", "token limit"];
const STALL_HINTS: [&str; 2] = ["Still sending", "Connecting..."];
const VIDEO_EXT: [&str; 4] = [".mp4", ".webm", ".mov", ".m4v"];
const IMAGE_EXT: [&str; 6] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"];
const MEDIA_HOSTS: [&str; 9] = [
    "videodelivery.net",
    "cloudflarestream.com",
    "cloudflarestorage.com",
    "amazonaws.com",
    "storage.googleapis.com",
    "blob.core.windows.net",
    "musecdn",
    "cdn.muse",
    "muse-cdn",
];
const MEDIA_PATHS: [&str; 6] = ["/media/", "/download", "/dl/", "/video", "/attachment", "/files/"];

const IMAGE_REF_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const PAGE_STATE: &str = r#"(() => {
  const body = document.body ? document.body.innerText : '';
  const hydration = document.querySelector('[data-hatch-shell-hydration-state]');
  return {
    ready: document.readyState === 'complete' && !!document.querySelector("textarea")
           && (!hydration || hydration.getAttribute('data-hatch-shell-hydration-state') === 'hydrated')
           && !body.includes('Connecting...'),
    hasInput: !!document.querySelector("textarea"),
    path: location.pathname,
    head: body.slice(0, 800),
  };
})()"#;

const CHAT_STATE: &str = r#"(() => {
  const scrollers = [...document.querySelectorAll('*')].filter(e => {
    const s = getComputedStyle(e);
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 50;
  });
  scrollers.forEach(e => { e.scrollTop = e.scrollHeight; });
  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')];
  const last = bubbles.length ? (bubbles[bubbles.length - 1].innerText || '').trim() : '';
  const atts = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')].map(a => {
    const v = a.querySelector('video'), i = a.querySelector('img');
    const m = v || i;
    return {
      tid: a.getAttribute('data-testid') || '',
      kind: v ? 'video' : (i ? 'image' : 'unknown'),
      src: m ? (m.currentSrc || m.src || '') : '',
      w: m ? (m.videoWidth || m.naturalWidth || 0) : 0,
      h: m ? (m.videoHeight || m.naturalHeight || 0) : 0,
    };
  });
  const tail = document.body ? document.body.innerText.slice(-600) : '';
  return { agentCount: bubbles.length, lastText: last,
            generating: !!document.querySelector('button[aria-label*="Stop" i]'),
            approval: !!document.querySelector('[data-testid="hatch-inline-approval-card"]'),
            attachments: atts, tail };
})()"#;

const DENY_APPROVALS: &str = r#"(() => {
  const denied = [];
  for (const card of document.querySelectorAll('[data-testid="hatch-inline-approval-card"]')) {
    const btn = [...card.querySelectorAll('button,[role=button]')]
      .find(b => /^(deny|decline|reject|don.t allow)$/i.test((b.innerText || '').trim()));
    if (btn && !btn.disabled) {
      btn.click();
      denied.push(card.getAttribute('aria-label') || 'approval request');
    }
  }
  return denied;
})()"#;

const LAST_BUBBLE_MEDIA: &str = r#"(() => {
  const bubbles = [...document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]')];
  const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
  if (!b) return { links: [], html: '' };
  const urls = [];
  const push = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  b.querySelectorAll('video, source').forEach(m => push(m.currentSrc || m.src || ''));
  b.querySelectorAll('a[href]').forEach(a => push(a.href || ''));
  b.querySelectorAll('img').forEach(m => push(m.currentSrc || m.src || ''));
  const text = b.innerText || '';
  const re = /https?:\/\/[^\s)<>"']+/g;
  let mm; while ((mm = re.exec(text))) push(mm[0]);
  return { links: urls, html: (b.outerHTML || '').slice(0, 2000) };
})()"#;

const CLICK_SEND: &str = r#"(() => {
  const btn = [...document.querySelectorAll('button,[role=button]')]
    .filter(b => b.offsetParent !== null)
    .find(b => /send|发送/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '')));
  if (!btn) return 'missing';
  if (btn.disabled) return 'disabled';
  btn.click();
  return 'clicked';
})()"#;

const INPUT_EMPTY: &str = "!(document.querySelector(\"textarea\") || { value: '' }).value";

fn strip_cookie_input_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_bearer = if trimmed.as_bytes().get(..6).is_some_and(|b| b.eq_ignore_ascii_case(b"bearer"))
        && trimmed[6..].chars().next().is_some_and(char::is_whitespace)
    {
        trimmed[6..].trim_start()
    } else {
        trimmed
    };
    let without_cookie = if without_bearer.as_bytes().get(..7).is_some_and(|b| b.eq_ignore_ascii_case(b"cookie:")) {
        &without_bearer[7..]
    } else {
        without_bearer
    };
    without_cookie.trim().to_owned()
}

fn normalize_cookie_header_input(raw: &str) -> WebResult<String> {
    let stripped = strip_cookie_input_prefix(raw);
    if stripped.starts_with('[') || stripped.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<Value>(&stripped) {
            let cookies = if parsed.is_array() {
                Some(&parsed)
            } else {
                parsed.get("cookies").filter(|value| value.is_array())
            };
            if let Some(cookies) = cookies {
                let items = cookies.as_array().map(Vec::as_slice).unwrap_or_default();
                if items.is_empty() {
                    return Ok(String::new());
                }
                let mut parts = Vec::new();
                for (index, entry) in items.iter().enumerate() {
                    let Some(object) = entry.as_object() else {
                        return fail(format!("Invalid cookie JSON at index {index}: expected an object"));
                    };
                    let name = object
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                        .ok_or_else(|| super::common::WebErr {
                            status: 502,
                            message: format!("Invalid cookie JSON at index {index}: missing required field 'name'"),
                        })?;
                    let value = object
                        .get("value")
                        .and_then(Value::as_str)
                        .ok_or_else(|| super::common::WebErr {
                            status: 502,
                            message: format!("Invalid cookie JSON at index {index}: missing required field 'value'"),
                        })?;
                    parts.push(format!("{name}={value}"));
                }
                return Ok(parts.join("; "));
            }
        }
        return fail("Invalid cookie JSON: expected an array of cookie objects or an object with a cookies array");
    }
    Ok(stripped)
}

fn parse_cookie_pairs(raw: &str) -> Vec<(String, String)> {
    const ATTRS: [&str; 7] = ["path", "domain", "expires", "max-age", "secure", "httponly", "samesite"];
    let mut pairs = Vec::new();
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(eq) = trimmed.find('=') else {
            continue;
        };
        let name = trimmed[..eq].trim();
        let value = trimmed[eq + 1..].trim();
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if ATTRS.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        pairs.push((name.to_owned(), value.to_owned()));
    }
    pairs
}

struct Jar {
    entries: Vec<(String, String)>,
}

impl Jar {
    fn from_header(raw: &str) -> Self {
        Self {
            entries: parse_cookie_pairs(raw),
        }
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(key, _)| key.as_str() == name)
            .map(|(_, value)| value.as_str())
    }

    fn set(&mut self, name: String, value: String) {
        if let Some(entry) = self.entries.iter_mut().find(|(key, _)| key.as_str() == name.as_str()) {
            entry.1 = value;
        } else {
            self.entries.push((name, value));
        }
    }

    fn header(&self) -> String {
        self.entries
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

fn nullable_trimmed(value: &Value) -> String {
    if value.is_null() {
        String::new()
    } else {
        js_string(value).trim().to_owned()
    }
}

fn resolve_muse_cookie(account: &Value) -> WebResult<String> {
    let api_key = nullable_trimmed(&account["apiKey"]);
    let cookie = nullable_trimmed(&account["cookie"]);
    let direct = if api_key.is_empty() { cookie } else { api_key };
    let fallback = if account["providerSpecificData"].is_object() {
        nullable_trimmed(&account["providerSpecificData"]["cookie"])
    } else {
        String::new()
    };
    let raw = if direct.is_empty() { fallback } else { direct };
    normalize_cookie_header_input(&raw)
}

fn muse_cookies(header: &str) -> Vec<BrowserCookie> {
    parse_cookie_pairs(header)
        .into_iter()
        .map(|(name, value)| {
            let domain = if name.starts_with("__Host-") {
                "muse.ai"
            } else {
                ".muse.ai"
            };
            BrowserCookie {
                name,
                value,
                domain: domain.to_owned(),
                path: "/".into(),
                secure: true,
                http_only: false,
                same_site: Some("Lax".into()),
            }
        })
        .collect()
}

async fn renew_session(raw_header: &str, policy: &NetworkPolicy<'_>) -> WebResult<String> {
    let mut jar = Jar::from_header(raw_header);
    let session_headers = headers(&[
        ("User-Agent", MUSE_USER_AGENT.into()),
        ("Origin", SITE.into()),
        ("Referer", NEW_THREAD_URL.into()),
        ("Accept", "application/json".into()),
        ("Cookie", jar.header()),
    ])?;
    let response = send(
        Method::GET,
        SESSION_API,
        session_headers,
        None,
        policy,
        Duration::from_secs(60),
    )
    .await
    .map_err(|error| super::common::WebErr {
        status: 502,
        message: format!("muse.ai session endpoint unreachable: {}", error.message),
    })?;
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return fail(format!(
            "muse.ai session rejected (HTTP {status}); cookies are no longer valid"
        ));
    }
    if status >= 400 {
        return fail(format!("muse.ai session endpoint returned HTTP {status}"));
    }
    for line in set_cookies(&response) {
        let first_pair = line.split(';').next().unwrap_or("").trim();
        if let Some(eq) = first_pair.find('=')
            && eq > 0
        {
            let name = first_pair[..eq].trim().to_owned();
            let value = first_pair[eq + 1..].trim().to_owned();
            if !value.is_empty() {
                jar.set(name, value);
            }
        }
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let mut body = Value::Null;
    if content_type.starts_with("application/json") {
        let bytes = read_limited(response, 4 * 1024 * 1024).await.unwrap_or_default();
        body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    }
    let vm_id = body["vm_id"].clone();
    let vm_state = body["vm_state"].clone();
    if js_truthy(&vm_id) && vm_state.as_str() != Some("DISABLED") {
        if let Ok(wake_headers) = headers(&[
            ("User-Agent", MUSE_USER_AGENT.into()),
            ("Origin", SITE.into()),
            ("Referer", NEW_THREAD_URL.into()),
            ("Content-Type", "application/json".into()),
            ("Cookie", jar.header()),
        ]) {
            let wake_body = json!({
                "vm_id": vm_id,
                "retry_count": 0,
                "connect_attempt_id": Uuid::new_v4().to_string(),
            });
            let _ = send(
                Method::POST,
                VM_WAKE_API,
                wake_headers,
                Some(wake_body.to_string()),
                policy,
                Duration::from_secs(60),
            )
            .await;
        }
    }
    Ok(jar.header())
}

// ─── DOM helpers ────────────────────────────────────────────────────────────

#[derive(Clone)]
struct Attachment {
    tid: String,
    kind: String,
    src: String,
    w: u64,
    h: u64,
}

struct ChatState {
    agent_count: u64,
    last_text: String,
    generating: bool,
    approval: bool,
    attachments: Vec<Attachment>,
    tail: String,
}

struct MediaTarget {
    src: String,
    w: u64,
    h: u64,
}

fn snippet_around(low_tail: &str, tail: &str, byte_index: usize) -> String {
    let char_index = low_tail[..byte_index].chars().count();
    let start = char_index.saturating_sub(120);
    let end = char_index + 120;
    let slice: String = tail.chars().skip(start).take(end - start).collect();
    slice.split_whitespace().collect::<Vec<_>>().join(" ")
}

async fn read_chat_state(page: &Page) -> WebResult<ChatState> {
    let value = page.eval(CHAT_STATE).await?;
    let attachments = value["attachments"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|item| Attachment {
                    tid: item["tid"].as_str().unwrap_or_default().to_owned(),
                    kind: item["kind"].as_str().unwrap_or("unknown").to_owned(),
                    src: item["src"].as_str().unwrap_or_default().to_owned(),
                    w: item["w"].as_u64().unwrap_or(0),
                    h: item["h"].as_u64().unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();
    let state = ChatState {
        agent_count: value["agentCount"].as_u64().unwrap_or(0),
        last_text: value["lastText"].as_str().unwrap_or_default().to_owned(),
        generating: value["generating"].as_bool().unwrap_or(false),
        approval: value["approval"].as_bool().unwrap_or(false),
        attachments,
        tail: value["tail"].as_str().unwrap_or_default().to_owned(),
    };
    let low = state.tail.to_lowercase();
    if let Some(hit) = QUOTA_HINTS.iter().find(|hint| low.contains(**hint)) {
        let reply = state.last_text.to_lowercase();
        if !state.generating && reply.contains(*hit) {
            let byte_index = low.find(*hit).unwrap_or(0);
            let snippet = snippet_around(&low, &state.tail, byte_index);
            return fail(format!(
                "muse.ai reports the account is out of quota: …{snippet}…"
            ));
        }
    }
    Ok(state)
}

async fn deny_approvals(page: &Page) -> WebResult<()> {
    page.eval(DENY_APPROVALS).await?;
    Ok(())
}

fn fill_input_script(text: &str) -> String {
    format!(
        r#"(() => {{
  const ta = document.querySelector("textarea");
  if (!ta) return {{ ok: false, err: 'no-input' }};
  ta.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, {});
  ta.dispatchEvent(new Event('input', {{ bubbles: true }}));
  return {{ ok: true, len: ta.value.length }};
}})()"#,
        js_str(text)
    )
}

async fn send_prompt(page: &Page, prompt: &str) -> WebResult<()> {
    let result = page.eval(&fill_input_script(prompt)).await?;
    if result["ok"] != Value::Bool(true) {
        let detail = result["err"].as_str().unwrap_or("undefined");
        return fail(format!("cannot fill muse.ai chat input: {detail}"));
    }
    let deadline = Instant::now() + Duration::from_millis(5000);
    let mut clicked = false;
    while Instant::now() < deadline {
        let state = page.eval(CLICK_SEND).await?;
        if state.as_str() == Some("clicked") {
            clicked = true;
            break;
        }
        sleep_ms(100).await;
    }
    if !clicked {
        page.press_enter().await?;
        sleep_ms(500).await;
        let empty = page.eval(INPUT_EMPTY).await?;
        if !js_truthy(&empty) {
            return fail("send button not found and Enter did not submit");
        }
    }
    Ok(())
}

async fn wait_for_thread_ready(page: &Page) -> WebResult<()> {
    let deadline = Instant::now() + Duration::from_millis(PAGE_READY_TIMEOUT_MS);
    let mut state = Value::Object(serde_json::Map::new());
    while Instant::now() < deadline {
        sleep_ms(250).await;
        if let Ok(value) = page.eval(PAGE_STATE).await
            && value.is_object()
        {
            state = value;
            if js_truthy(&state["ready"]) {
                return Ok(());
            }
        }
    }
    let head = state["head"].as_str().unwrap_or_default().to_lowercase();
    if LOGIN_HINTS.iter().any(|hint| head.contains(*hint)) {
        return fail("muse.ai redirected to login; cookies are no longer valid");
    }
    fail("muse.ai page did not become ready")
}

fn attach_file_script(b64: &str, mime: &str, filename: &str) -> String {
    format!(
        r#"(() => {{
  try {{
    const input = document.querySelector('input[type="file"]');
    if (!input) return {{ ok: false, err: 'no-file-input' }};
    const bin = atob({});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], {}, {{ type: {} }}));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', {{ bubbles: true }}));
    return {{ ok: true }};
  }} catch (e) {{ return {{ ok: false, err: String(e) }}; }}
}})()"#,
        js_str(b64),
        js_str(filename),
        js_str(mime)
    )
}

fn fetch_as_base64_script(url: &str) -> String {
    format!(
        r#"(async () => {{
  try {{
    const r = await fetch({});
    const b = await r.blob();
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return {{ ok: true, mime: b.type || '', b64: btoa(s) }};
  }} catch (e) {{ return {{ ok: false, err: String(e) }}; }}
}})()"#,
        js_str(url)
    )
}

async fn resolve_image_ref(reference: &str, policy: &NetworkPolicy<'_>) -> Option<(String, String)> {
    if let Some(rest) = reference.strip_prefix("data:")
        && rest.starts_with("image/")
        && let Some(semicolon) = rest.find(';')
    {
        let mime = &rest[..semicolon];
        if mime.len() > "image/".len() {
            let after = &rest[semicolon + 1..];
            if let Some(b64) = after.strip_prefix("base64,")
                && !b64.is_empty()
                && !b64.contains('\n')
            {
                return Some((b64.to_owned(), mime.to_owned()));
            }
        }
        return None;
    }
    let low = reference.to_ascii_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") {
        let request_headers = headers(&[
            ("User-Agent", IMAGE_REF_USER_AGENT.into()),
            ("Accept", "image/*".into()),
        ])
        .ok()?;
        let response = follow(
            Method::GET,
            reference,
            request_headers,
            policy,
            Duration::from_secs(60),
        )
        .await
        .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let trimmed = content_type.split(';').next().unwrap_or("").trim();
        let mime = if trimmed.is_empty() { "image/png" } else { trimmed };
        if !mime.starts_with("image/") {
            return None;
        }
        let bytes = read_limited(response, 64 * 1024 * 1024).await.ok()?;
        return Some((encode_base64(&bytes), mime.to_owned()));
    }
    None
}

async fn attach_images(page: &Page, images: &[String], policy: &NetworkPolicy<'_>) -> WebResult<usize> {
    if images.is_empty() {
        return Ok(0);
    }
    let mut attached = 0usize;
    let mut failed = 0usize;
    for (index, reference) in images.iter().take(MAX_CHAT_IMAGES).enumerate() {
        let Some((b64, mime)) = resolve_image_ref(reference, policy).await else {
            failed += 1;
            continue;
        };
        let ext = mime
            .split('/')
            .nth(1)
            .filter(|part| !part.is_empty())
            .unwrap_or("png")
            .replace("jpeg", "jpg");
        let filename = format!("input_{index}.{ext}");
        let result = page
            .eval(&attach_file_script(&b64, &mime, &filename))
            .await?;
        if result["ok"] != Value::Bool(true) {
            let detail = result["err"].as_str().unwrap_or("undefined");
            return fail(format!("failed to attach image: {detail}"));
        }
        attached += 1;
    }
    if attached == 0 && failed > 0 {
        return fail(format!(
            "could not download any input image ({failed} failed — check the URLs)"
        ));
    }
    if attached > 0 {
        sleep_ms(1000).await;
    }
    Ok(attached)
}

fn pick_media_url(links: &[String], kind: &str) -> Option<String> {
    let extensions: &[&str] = if kind == "video" { &VIDEO_EXT } else { &IMAGE_EXT };
    let score = |url: &str| -> u8 {
        let low = url.to_lowercase();
        let path = low.split('?').next().unwrap_or("").split('#').next().unwrap_or("");
        if low.starts_with("blob:") || extensions.iter().any(|ext| path.ends_with(*ext)) {
            return 3;
        }
        if MEDIA_HOSTS.iter().any(|host| low.contains(*host)) {
            return 2;
        }
        if MEDIA_PATHS.iter().any(|segment| low.contains(*segment)) {
            return 1;
        }
        0
    };
    let mut candidates: Vec<(&String, u8)> = links
        .iter()
        .filter(|url| {
            !url.is_empty() && !url.starts_with("mailto:") && !url.starts_with("javascript:")
        })
        .map(|url| (url, score(url)))
        .collect();
    candidates.sort_by(|a, b| b.1.cmp(&a.1));
    let (top, top_score) = candidates.first()?;
    (*top_score > 0).then(|| (*top).to_owned())
}

async fn wait_for_media(
    page: &Page,
    base: &ChatState,
    timeout_ms: u64,
) -> WebResult<MediaTarget> {
    let base_attachments = base.attachments.len();
    let mut base_count = base.agent_count;
    let started = Instant::now();
    let mut text_done_at: Option<Instant> = None;
    let mut denied = false;
    let mut asked = false;
    let mut busy = false;
    loop {
        let elapsed = started.elapsed().as_millis() as f64;
        if elapsed >= timeout_ms as f64 && !(busy && elapsed < timeout_ms as f64 * OVERRUN_FACTOR) {
            break;
        }
        sleep_ms(MEDIA_POLL_MS).await;
        let state = read_chat_state(page).await?;
        if state.approval {
            deny_approvals(page).await?;
            denied = true;
            text_done_at = None;
            continue;
        }
        let new_atts: Vec<Attachment> = state.attachments.iter().skip(base_attachments).cloned().collect();
        if let Some(fresh) = new_atts
            .iter()
            .filter(|att| !att.src.is_empty() && att.kind == "image")
            .last()
        {
            return Ok(MediaTarget {
                src: fresh.src.clone(),
                w: fresh.w,
                h: fresh.h,
            });
        }
        busy = state.generating || new_atts.iter().any(|att| att.tid.contains("image"));
        if new_atts.iter().any(|att| att.tid.contains("image")) {
            text_done_at = None;
            continue;
        }
        let text = state.last_text.clone();
        if state.agent_count > base_count && !text.is_empty() && !state.generating {
            match text_done_at {
                None => text_done_at = Some(Instant::now()),
                Some(done) if done.elapsed().as_millis() as u64 >= IMAGE_GRACE_MS => {
                    if !asked {
                        let follow = if denied {
                            "Please attach the final image file here in the chat instead of uploading it."
                        } else {
                            "Please attach the final image file here in the chat, as a single attachment."
                        };
                        send_prompt(page, follow).await?;
                        asked = true;
                        text_done_at = None;
                        base_count = state.agent_count;
                        continue;
                    }
                    let probe = page.eval(LAST_BUBBLE_MEDIA).await.unwrap_or(Value::Null);
                    let links: Vec<String> = probe["links"]
                        .as_array()
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| item.as_str().map(str::to_owned))
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(url) = pick_media_url(&links, "image") {
                        return Ok(MediaTarget {
                            src: url,
                            w: 0,
                            h: 0,
                        });
                    }
                    return fail(format!(
                        "muse.ai replied with text only: {}",
                        truncate_chars(&text, 200)
                    ));
                }
                Some(_) => {}
            }
        } else {
            text_done_at = None;
        }
    }
    if busy {
        // Node logs a warning before surfacing the timeout.
        let _ = STALL_HINTS;
    }
    fail("image generation timed out")
}

// ─── Executor entry ─────────────────────────────────────────────────────────

struct Opened {
    browser: Arc<Browser>,
    page: Page,
}

async fn open_thread_page(account: &Value, policy: &NetworkPolicy<'_>) -> WebResult<Opened> {
    let raw_cookie = resolve_muse_cookie(account)?;
    if raw_cookie.is_empty() {
        return fail("Missing muse.ai cookies");
    }
    let renewed = renew_session(&raw_cookie, policy).await?;
    let browser = browser::launch(true).await?;
    let context: Context = match browser.new_context(Some(MUSE_USER_AGENT)).await {
        Ok(context) => context,
        Err(error) => {
            browser.close().await;
            return Err(error.into());
        }
    };
    let outcome: WebResult<Page> = async {
        context.add_cookies(&muse_cookies(&renewed)).await?;
        let page = context.new_page();
        page.navigate(NEW_THREAD_URL, PAGE_READY_TIMEOUT_MS).await?;
        wait_for_thread_ready(&page).await?;
        Ok(page)
    }
    .await;
    let page = match outcome {
        Ok(page) => page,
        Err(error) => {
            context.close().await;
            browser.close().await;
            return Err(error);
        }
    };
    Ok(Opened { browser, page })
}

// Ported from muse-web.js buildMediaPrompt (image path).
fn build_media_prompt(prompt: &str, kind: &str, size: &str, duration: &str, has_image: bool) -> String {
    let mut hints = Vec::new();
    if !size.is_empty() {
        hints.push(format!("aspect ratio {size}"));
    }
    if !duration.is_empty() {
        hints.push(format!("{duration} seconds long"));
    }
    let verb = if kind == "image" {
        "Generate an image"
    } else if has_image {
        "Animate the attached image into a video"
    } else {
        "Generate a video"
    };
    let suffix = if hints.is_empty() {
        String::new()
    } else {
        format!(" ({})", hints.join(", "))
    };
    format!("{verb}{suffix}: {prompt}")
}

pub(super) async fn generate(
    policy: &NetworkPolicy<'_>,
    _model: &str,
    body: &Value,
    account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.is_empty() {
        return fail("prompt is required for media generation");
    }
    let size_value = &body["size"];
    let size = if js_truthy(size_value) {
        js_string(size_value)
    } else {
        String::new()
    };
    // The image adapter (imageProviders/muse-web.js) passes no reference
    // images to generateMedia; the executor's `images` hook is only used by
    // the video path. Keep attach_images available for that wiring, but do
    // not inject body.images here or the request would diverge from Node.
    let _ = attach_images;
    let media_prompt = build_media_prompt(prompt, "image", &size, "", false);
    let n = clamped_n(&body["n"], 4.0);
    let mut results = Vec::new();
    for _ in 0..iterations(n) {
        let opened = open_thread_page(account, policy).await?;
        let result: WebResult<Media> = async {
            let base = read_chat_state(&opened.page).await?;
            send_prompt(&opened.page, &media_prompt).await?;
            let target = wait_for_media(&opened.page, &base, IMAGE_TIMEOUT_MS).await?;
            let response = opened
                .page
                .evaluate(&fetch_as_base64_script(&target.src), Duration::from_secs(180))
                .await?;
            if response["ok"] != Value::Bool(true) {
                let detail = response["err"].as_str().unwrap_or("undefined");
                return fail(format!("failed to download generated image: {detail}"));
            }
            let b64 = response["b64"].as_str().unwrap_or_default().to_owned();
            let mime = response["mime"]
                .as_str()
                .filter(|mime| !mime.is_empty())
                .unwrap_or("image/png")
                .to_owned();
            let _ = (target.w, target.h); // adapter maps only b64_json/mime_type
            Ok(Media::b64(b64, Some(mime)))
        }
        .await;
        opened.page.close().await;
        opened.browser.close().await;
        results.push(result?);
    }
    Ok(results)
}
