use super::browser::{BrowserOptions, BrowserPage, GotoOptions};
use super::common::{
    self, Cancel, HttpRequest, MAX_RESPONSE_BYTES, js_slice, js_string, js_truthy,
};
use super::muse_dom as dom;
use super::muse_session::{
    NEW_THREAD_URL, renew_session, resolve_muse_cookie, resolve_system_chrome_executable,
    to_muse_cookies,
};
use super::{ErrorKind, Media, MediaRequest, MediaResult, WebError, WebTransport, cancel_of};
use crate::open_sse::lib::NetworkPolicy;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, Url};
use serde_json::Value;
use std::time::{Duration, Instant};

const PAGE_READY_TIMEOUT_MS: u64 = 45_000;
const PAGE_POLL_INTERVAL_MS: u64 = 250;
const MEDIA_GRACE_VIDEO_MS: u64 = 90_000;
const OVERRUN_FACTOR: f64 = 2.5;
const MEDIA_POLL_MS: u64 = 600;
const VIDEO_TIMEOUT_MS: u64 = 600_000;
const MAX_CHAT_IMAGES: usize = 8;
const MAX_FETCH_REDIRECTS: usize = 20;
const AT_START_WAIT_MS: u64 = 5_000;
const ATTACH_SETTLE_MS: u64 = 1_000;
const SEND_CLICK_POLL_MS: u64 = 100;
const SEND_ENTER_SETTLE_MS: u64 = 500;
const UA_IMAGE_FETCH: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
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

static NULL: Value = Value::Null;

fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&NULL)
}

fn object_or_empty(value: Value) -> Value {
    if js_truthy(&value) {
        value
    } else {
        Value::Object(serde_json::Map::new())
    }
}

fn res_error(res: &Value, key: &str) -> String {
    res.get(key)
        .map(js_string)
        .unwrap_or_else(|| "undefined".to_owned())
}

fn new_thread_error() -> WebError {
    WebError::new(
        ErrorKind::Upstream,
        "browserPool: no browser driver is attached to this request",
    )
}

struct PageGuard(Option<Box<dyn BrowserPage>>);

impl PageGuard {
    fn new(page: Box<dyn BrowserPage>) -> Self {
        Self(Some(page))
    }

    fn page(&self) -> &dyn BrowserPage {
        self.0
            .as_deref()
            .expect("page is open until the guard is closed")
    }

    async fn close(mut self) {
        // Keep the page in the guard until close finishes so a dropped future
        // still enters Drop and schedules cleanup (close must be idempotent).
        if let Some(page) = self.0.as_deref() {
            let _ = page.close().await;
        }
        self.0 = None;
    }
}

impl Drop for PageGuard {
    fn drop(&mut self) {
        if let Some(page) = self.0.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = page.close().await;
                });
            }
        }
    }
}

struct OpenedThread {
    guard: PageGuard,
    _context: Box<dyn super::BrowserContext>,
}

#[derive(Clone, Debug, Default)]
struct Attachment {
    tid: String,
    kind: String,
    src: String,
    w: u64,
    h: u64,
}

#[derive(Clone, Debug, Default)]
struct ChatState {
    agent_count: usize,
    last_text: String,
    generating: bool,
    approval: bool,
    attachments: Vec<Attachment>,
    tail: String,
}

fn parse_attachment(value: &Value) -> Option<Attachment> {
    if !value.is_object() {
        return None;
    }
    Some(Attachment {
        tid: field(value, "tid").as_str().unwrap_or_default().to_owned(),
        kind: field(value, "kind").as_str().unwrap_or_default().to_owned(),
        src: field(value, "src").as_str().unwrap_or_default().to_owned(),
        w: field(value, "w").as_u64().unwrap_or(0),
        h: field(value, "h").as_u64().unwrap_or(0),
    })
}

fn parse_chat_state(value: &Value) -> ChatState {
    ChatState {
        agent_count: value
            .get("agentCount")
            .and_then(Value::as_u64)
            .map_or(0, |count| count as usize),
        last_text: value
            .get("lastText")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        generating: value.get("generating").is_some_and(js_truthy),
        approval: value.get("approval").is_some_and(js_truthy),
        attachments: value
            .get("attachments")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(parse_attachment).collect())
            .unwrap_or_default(),
        tail: value
            .get("tail")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    }
}

async fn wait_for_thread_ready(
    page: &dyn BrowserPage,
    cancel: &Cancel,
) -> Result<Value, WebError> {
    let deadline = Instant::now() + Duration::from_millis(PAGE_READY_TIMEOUT_MS);
    let mut state = Value::Object(serde_json::Map::new());
    while Instant::now() < deadline {
        if !cancel.sleep(PAGE_POLL_INTERVAL_MS).await {
            return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
        }
        let script = dom::page_state();
        if let Ok(value) = page.evaluate(&script).await {
            if js_truthy(&value) {
                state = value;
            } else {
                state = Value::Object(serde_json::Map::new());
            }
            if js_truthy(field(&state, "ready")) {
                return Ok(state.clone());
            }
        }
    }
    let head = field(&state, "head")
        .as_str()
        .unwrap_or_default()
        .to_lowercase();
    if dom::LOGIN_HINTS.iter().any(|hint| head.contains(hint)) {
        return Err(WebError::new(
            ErrorKind::Auth,
            "muse.ai redirected to login; cookies are no longer valid",
        ));
    }
    Err(WebError::new(
        ErrorKind::Timeout,
        "muse.ai page did not become ready",
    ))
}

fn utf16_slice(text: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let start = start.min(units.len());
    let end = end.min(units.len()).max(start);
    String::from_utf16_lossy(&units[start..end])
}

async fn read_chat_state(page: &dyn BrowserPage, _cancel: &Cancel) -> Result<ChatState, WebError> {
    let script = dom::chat_state();
    let value = object_or_empty(page.evaluate(&script).await?);
    let state = parse_chat_state(&value);
    let low = state.tail.to_ascii_lowercase();
    if let Some(hit) = dom::QUOTA_HINTS.iter().find(|hint| low.contains(**hint)) {
        let byte_index = low.find(*hit).unwrap_or(0);
        let prefix_units = state.tail.get(..byte_index)
            .map(|prefix| prefix.encode_utf16().count())
            .unwrap_or(0);
        let start = prefix_units.saturating_sub(120);
        let end = prefix_units.saturating_add(120);
        let snippet = utf16_slice(&state.tail, start, end)
            .trim()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if !state.generating && state.last_text.to_ascii_lowercase().contains(*hit) {
            return Err(WebError::new(
                ErrorKind::Quota,
                format!("muse.ai reports the account is out of quota: …{snippet}…"),
            ));
        }
    }
    Ok(state)
}

async fn deny_approvals(page: &dyn BrowserPage) -> Result<(), WebError> {
    let script = dom::deny_approvals();
    let _ = page.evaluate(&script).await?;
    Ok(())
}

async fn send_prompt(
    page: &dyn BrowserPage,
    prompt: &str,
    cancel: &Cancel,
) -> Result<(), WebError> {
    let script = dom::fill_input_script(prompt);
    let res = object_or_empty(page.evaluate(&script).await?);
    if !js_truthy(field(&res, "ok")) {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!("cannot fill muse.ai chat input: {}", res_error(&res, "err")),
        ));
    }
    let deadline = Instant::now() + Duration::from_millis(AT_START_WAIT_MS);
    while Instant::now() < deadline {
        let script = dom::click_send();
        let clicked = page.evaluate(script).await?;
        if clicked.as_str() == Some("clicked") {
            return Ok(());
        }
        if !cancel.sleep(SEND_CLICK_POLL_MS).await {
            return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
        }
    }
    page.press("Enter").await?;
    if !cancel.sleep(SEND_ENTER_SETTLE_MS).await {
        return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
    }
    let script = dom::input_empty();
    let empty = page.evaluate(&script).await?;
    if !js_truthy(&empty) {
        return Err(WebError::new(
            ErrorKind::Upstream,
            "send button not found and Enter did not submit",
        ));
    }
    Ok(())
}

struct InputImage {
    b64: String,
    mime: String,
}

fn parse_data_image(reference: &str) -> Option<InputImage> {
    let rest = reference.strip_prefix("data:")?;
    let semicolon = rest.find(';')?;
    let mime = &rest[..semicolon];
    if !mime.starts_with("image/") || mime.len() <= "image/".len() {
        return None;
    }
    let data = rest[semicolon + 1..].strip_prefix("base64,")?;
    if data.is_empty()
        || data.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
    {
        return None;
    }
    Some(InputImage {
        b64: data.to_owned(),
        mime: mime.to_owned(),
    })
}

async fn resolve_image_ref(
    reference: &str,
    policy: &NetworkPolicy<'_>,
    cancel: &Cancel,
) -> Result<Option<InputImage>, WebError> {
    if let Some(image) = parse_data_image(reference) {
        return Ok(Some(image));
    }
    if !common::is_http_url(reference) {
        return Ok(None);
    }
    let url = match Url::parse(reference) {
        Ok(url) => url,
        Err(_) => return Ok(None),
    };
    let headers = vec![
        ("User-Agent".to_owned(), UA_IMAGE_FETCH.to_owned()),
        ("Accept".to_owned(), "image/*".to_owned()),
    ];
    let response = match common::send(HttpRequest {
        method: Method::GET,
        url,
        headers,
        body: None,
        policy,
        cancel: Some(cancel),
        timeout: None,
        redirects: Some(MAX_FETCH_REDIRECTS),
    })
    .await
    {
        Ok(response) => response,
        Err(error) if error.kind() == ErrorKind::Aborted => return Err(error),
        Err(_) => return Ok(None),
    };
    if !(200..300).contains(&response.status().as_u16()) {
        return Ok(None);
    }
    let mime = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_owned();
    let mime = if mime.is_empty() {
        "image/png".to_owned()
    } else {
        mime
    };
    if !mime.starts_with("image/") {
        return Ok(None);
    }
    let bytes = match common::read_bytes(
        response,
        MAX_RESPONSE_BYTES,
        "input image too large",
        Some(cancel),
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    Ok(Some(InputImage {
        b64: STANDARD.encode(bytes),
        mime,
    }))
}

async fn attach_images(
    page: &dyn BrowserPage,
    images: &[String],
    policy: &NetworkPolicy<'_>,
    cancel: &Cancel,
) -> Result<usize, WebError> {
    if images.is_empty() {
        return Ok(0);
    }
    let mut attached = 0usize;
    let mut failed = 0usize;
    for (index, reference) in images.iter().take(MAX_CHAT_IMAGES).enumerate() {
        let image = match resolve_image_ref(reference, policy, cancel).await {
            Ok(Some(image)) => image,
            Err(error) if error.kind() == ErrorKind::Aborted => return Err(error),
            _ => {
                failed += 1;
                continue;
            }
        };
        let ext = image
            .mime
            .split('/')
            .nth(1)
            .filter(|part| !part.is_empty())
            .unwrap_or("png")
            .replace("jpeg", "jpg");
        let filename = format!("input_{index}.{ext}");
        let script = dom::attach_file_script(&image.b64, &image.mime, &filename);
        let res = object_or_empty(page.evaluate(&script).await?);
        if !js_truthy(field(&res, "ok")) {
            return Err(WebError::new(
                ErrorKind::Upstream,
                format!("failed to attach image: {}", res_error(&res, "err")),
            ));
        }
        attached += 1;
    }
    if attached == 0 && failed > 0 {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!("could not download any input image ({failed} failed — check the URLs)"),
        ));
    }
    if attached > 0 && !cancel.sleep(ATTACH_SETTLE_MS).await {
        return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
    }
    Ok(attached)
}

fn build_media_prompt(
    prompt: &str,
    size: Option<&Value>,
    duration: Option<&Value>,
    has_image: bool,
) -> String {
    let mut hints = Vec::new();
    if let Some(size) = size.filter(|value| js_truthy(value)) {
        hints.push(format!("aspect ratio {}", js_string(size)));
    }
    if let Some(duration) = duration.filter(|value| js_truthy(value)) {
        hints.push(format!("{} seconds long", js_string(duration)));
    }
    let verb = if has_image {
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

fn media_score(url: &str, kind: &str) -> u8 {
    let low = url.to_lowercase();
    let path = low
        .split('?')
        .next()
        .unwrap_or_default()
        .split('#')
        .next()
        .unwrap_or_default();
    let exts: &[&str] = if kind == "video" {
        VIDEO_EXT.as_slice()
    } else {
        IMAGE_EXT.as_slice()
    };
    if url.starts_with("blob:") || exts.iter().any(|ext| path.ends_with(ext)) {
        return 3;
    }
    if MEDIA_HOSTS.iter().any(|host| low.contains(host)) {
        return 2;
    }
    if MEDIA_PATHS.iter().any(|segment| low.contains(segment)) {
        return 1;
    }
    0
}

fn pick_media_url(links: &[Value], kind: &str) -> Option<String> {
    let mut candidates: Vec<String> = links
        .iter()
        .filter_map(Value::as_str)
        .filter(|url| {
            !url.is_empty() && !url.starts_with("mailto:") && !url.starts_with("javascript:")
        })
        .map(str::to_owned)
        .collect();
    candidates.sort_by_key(|url| std::cmp::Reverse(media_score(url, kind)));
    let best = candidates.into_iter().next()?;
    (media_score(&best, kind) > 0).then_some(best)
}

async fn wait_for_media(
    page: &dyn BrowserPage,
    base: &ChatState,
    timeout_ms: u64,
    cancel: &Cancel,
) -> Result<Attachment, WebError> {
    let base_atts = base.attachments.len();
    let mut base_count = base.agent_count;
    let grace = MEDIA_GRACE_VIDEO_MS;
    let started = Instant::now();
    let mut text_done_at: Option<Instant> = None;
    let mut denied = false;
    let mut asked_to_attach = false;
    let mut busy = false;
    loop {
        let elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let overrun = timeout_ms as f64 * OVERRUN_FACTOR;
        if elapsed_ms >= timeout_ms && !(busy && (elapsed_ms as f64) < overrun) {
            break;
        }
        if cancel.is_cancelled() {
            return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
        }
        if !cancel.sleep(MEDIA_POLL_MS).await {
            return Err(WebError::new(ErrorKind::Aborted, "Request aborted"));
        }
        let state = read_chat_state(page, cancel).await?;
        if state.approval {
            deny_approvals(page).await?;
            denied = true;
            text_done_at = None;
            continue;
        }
        let new_atts: &[Attachment] = state.attachments.get(base_atts..).unwrap_or(&[]);
        if let Some(fresh) = new_atts
            .iter()
            .filter(|attachment| !attachment.src.is_empty() && attachment.kind.as_str() == "video")
            .last()
        {
            return Ok(fresh.clone());
        }
        busy = state.generating
            || new_atts
                .iter()
                .any(|attachment: &Attachment| attachment.tid.contains("video"));
        if new_atts
            .iter()
            .any(|attachment| attachment.tid.contains("video"))
        {
            text_done_at = None;
            continue;
        }
        let text = state.last_text.as_str();
        if state.agent_count > base_count && !text.is_empty() && !state.generating {
            match text_done_at {
                None => text_done_at = Some(Instant::now()),
                Some(done_at) if done_at.elapsed() >= Duration::from_millis(grace) => {
                    if !asked_to_attach {
                        tracing::info!(
                            "MUSE-WEB video not attached ({}); asking for it in chat",
                            if denied {
                                "denied approval"
                            } else {
                                "text-only reply"
                            }
                        );
                        let ask = format!(
                            "Please attach the final video file here in the chat{}",
                            if denied {
                                " instead of uploading it."
                            } else {
                                ", as a single attachment."
                            }
                        );
                        send_prompt(page, &ask, cancel).await?;
                        asked_to_attach = true;
                        text_done_at = None;
                        base_count = state.agent_count;
                        continue;
                    }
                    let script = dom::last_bubble_media();
                    let probe = object_or_empty(page.evaluate(&script).await.ok().unwrap_or(Value::Null));
                    let links = probe
                        .get("links")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    if let Some(url) = pick_media_url(&links, "video") {
                        tracing::info!("MUSE-WEB video delivered as link in text bubble");
                        return Ok(Attachment {
                            tid: String::new(),
                            kind: "video".to_owned(),
                            src: url,
                            w: 0,
                            h: 0,
                        });
                    }
                    return Err(WebError::new(
                        ErrorKind::Upstream,
                        format!("muse.ai replied with text only: {}", js_slice(text, 200)),
                    ));
                }
                Some(_) => {}
            }
        } else {
            text_done_at = None;
        }
    }
    if busy {
        let elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        tracing::warn!(
            "MUSE-WEB video still generating after {}s; giving up",
            (elapsed_ms as f64 / 1000.0).round() as u64
        );
    }
    Err(WebError::new(
        ErrorKind::Timeout,
        "video generation timed out",
    ))
}

async fn download_media(
    page: &dyn BrowserPage,
    attachment: &Attachment,
) -> Result<Media, WebError> {
    let script = dom::fetch_as_base64_script(&attachment.src);
    let res = object_or_empty(page.evaluate(&script).await?);
    if !js_truthy(field(&res, "ok")) {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!(
                "failed to download generated video: {}",
                res_error(&res, "err")
            ),
        ));
    }
    let b64 = field(&res, "b64")
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mime = field(&res, "mime")
        .as_str()
        .filter(|mime| !mime.is_empty())
        .unwrap_or("video/mp4")
        .to_owned();
    Ok(Media {
        b64,
        mime,
        width: (attachment.w > 0).then_some(attachment.w),
        height: (attachment.h > 0).then_some(attachment.h),
    })
}

async fn open_thread_page(
    credentials: Option<&Value>,
    transport: &WebTransport<'_>,
    policy: &NetworkPolicy<'_>,
    cancel: &Cancel,
) -> Result<OpenedThread, WebError> {
    let raw_cookie = resolve_muse_cookie(credentials)?;
    if raw_cookie.is_empty() {
        return Err(WebError::new(ErrorKind::Auth, "Missing muse.ai cookies"));
    }
    let session = renew_session(&raw_cookie, policy, cancel).await?;
    tracing::debug!("MUSE-WEB session renewed");
    let Some(driver) = transport.browser else {
        return Err(new_thread_error());
    };
    let digest = ring::digest::digest(&ring::digest::SHA256, raw_cookie.as_bytes());
    let key = format!(
        "muse-web:{}",
        digest
            .as_ref()
            .iter()
            .take(8)
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    let executable_path = resolve_system_chrome_executable();
    let acquire_options = BrowserOptions {
        cookie_domain: ".muse.ai".to_owned(),
        cookie_string: session.cookie_header.clone(),
        executable_path,
        proxy: transport.proxy.map(str::to_owned),
    };
    let mut context = driver.acquire(&key, acquire_options.clone()).await?;
    let cookies = to_muse_cookies(&session.cookie_header);
    if context.add_cookies(cookies).await.is_err() {
        driver.release(&key).await;
        context = driver.acquire(&key, acquire_options).await?;
    }
    let page = context.new_page().await?;
    let guard = PageGuard::new(page);
    guard
        .page()
        .goto(
            NEW_THREAD_URL,
            GotoOptions {
                wait_until: "domcontentloaded",
                timeout_ms: PAGE_READY_TIMEOUT_MS,
            },
        )
        .await?;
    wait_for_thread_ready(guard.page(), cancel).await?;
    Ok(OpenedThread {
        guard,
        _context: context,
    })
}

pub(super) async fn generate_media(
    request: &MediaRequest<'_>,
    transport: &WebTransport<'_>,
) -> Result<MediaResult, WebError> {
    if !js_truthy(request.prompt) {
        return Err(WebError::new(
            ErrorKind::Upstream,
            "prompt is required for media generation",
        ));
    }
    let prompt_text = js_string(request.prompt);
    let media_prompt = build_media_prompt(
        &prompt_text,
        request.size,
        request.duration,
        !request.images.is_empty(),
    );
    let timeout_ms = VIDEO_TIMEOUT_MS;
    let policy = NetworkPolicy {
        proxy: transport.proxy,
        ..Default::default()
    };
    let cancel = cancel_of(transport);
    let mut media = Vec::new();
    for _ in 0..request.n.max(1) {
        let thread = open_thread_page(request.credentials, transport, &policy, &cancel).await?;
        let OpenedThread { guard, _context } = thread;
        let page = guard.page();
        let result = async {
            let base = read_chat_state(page, &cancel).await?;
            if !request.images.is_empty() {
                attach_images(page, request.images, &policy, &cancel).await?;
            }
            send_prompt(page, &media_prompt, &cancel).await?;
            let attachment = wait_for_media(page, &base, timeout_ms, &cancel).await?;
            download_media(page, &attachment).await
        }
        .await;
        guard.close().await;
        media.push(result?);
    }
    if let Some(driver) = transport.browser
        && let Ok(raw_cookie) = resolve_muse_cookie(request.credentials)
    {
        // One Chrome per account cookie: close it once the batch is done.
        let digest = ring::digest::digest(&ring::digest::SHA256, raw_cookie.as_bytes());
        let key = format!(
            "muse-web:{}",
            digest.as_ref().iter().take(8).map(|byte| format!("{byte:02x}")).collect::<String>()
        );
        driver.release(&key).await;
    }
    Ok(MediaResult {
        media,
        updated_api_key: None,
    })
}
