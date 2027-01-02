// Muse Web chat over a real Chrome page (port of muse-web.js execute()).
//
// Session renewal stays on plain HTTP; the browser only renders the thread page,
// types the prompt, and polls the agent bubble for the reply.

use super::dom;
use super::session::{self, RenewError, MUSE_USER_AGENT, NEW_THREAD_URL};
use crate::open_sse::browser::{self, Browser, BrowserError, Context, Page};
use crate::open_sse::lib::NetworkPolicy;
use bytes::Bytes;
use reqwest::Response;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PAGE_READY_TIMEOUT_MS: u64 = 45_000;
const PAGE_POLL_MS: u64 = 250;
const POLL_INTERVAL_MS: u64 = 300;
const STABLE_POLLS_DONE: usize = 4;
const STABLE_POLLS_FORCE: usize = 12;
const STALL_AFTER_MS: u64 = 15_000;
const FIRST_TOKEN_TIMEOUT_MS: u64 = 45_000;
const CHAT_TIMEOUT_MS: u64 = 300_000;
const SEND_CLICK_POLL_MS: u64 = 100;
const SEND_CLICK_DEADLINE_MS: u64 = 5_000;
const SEND_ENTER_SETTLE_MS: u64 = 500;
const SSE_DONE: &[u8] = b"data: [DONE]\n\n";

const MISSING_BROWSER_MESSAGE: &str =
    "Muse Web needs a Chrome/Chromium binary. Install Google Chrome, set NINEROUTER_BROWSER_BIN or CHROME_PATH to an existing Chrome, or run `npx playwright-core install chromium`.";

pub(super) struct Failure {
    pub(super) status: u16,
    pub(super) message: String,
}

fn failure(status: u16, message: impl Into<String>) -> Failure {
    Failure { status, message: message.into() }
}

impl From<BrowserError> for Failure {
    fn from(error: BrowserError) -> Self {
        if browser::is_missing_executable(&error.message) {
            return failure(503, MISSING_BROWSER_MESSAGE);
        }
        let text = &error.message;
        let terminal = text.contains("waitForSelector") || text.contains("actionability");
        failure(if terminal { 400 } else { 500 }, error.message)
    }
}

impl From<session::MuseWebError> for Failure {
    fn from(error: session::MuseWebError) -> Self {
        Failure {
            status: error.status(),
            message: error.message().to_owned(),
        }
    }
}

impl From<RenewError> for Failure {
    fn from(error: RenewError) -> Self {
        match error {
            RenewError::Muse(error) => error.into(),
            RenewError::Transport(_) => failure(502, "muse.ai session renewal failed"),
        }
    }
}

#[allow(dead_code)]
fn error_response(status: u16, error: Value) -> Response {
    let body = json!({"error": error});
    let mut response = http::Response::new(reqwest::Body::from(body.to_string()));
    *response.status_mut() =
        http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::header::HeaderValue::from_static("application/json"),
    );
    Response::from(response)
}

pub(super) fn json_response(value: Value) -> Response {
    let mut response = http::Response::new(reqwest::Body::from(value.to_string()));
    *response.status_mut() = http::StatusCode::OK;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::header::HeaderValue::from_static("application/json"),
    );
    Response::from(response)
}

fn frame(bytes: Bytes) -> Result<Bytes, std::io::Error> {
    Ok(bytes)
}

fn sse_response(body: reqwest::Body) -> Response {
    let mut response = http::Response::new(body);
    *response.status_mut() = http::StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        http::header::CONTENT_TYPE,
        http::header::HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(
        http::header::CACHE_CONTROL,
        http::header::HeaderValue::from_static("no-cache"),
    );
    headers.insert("x-accel-buffering", http::header::HeaderValue::from_static("no"));
    Response::from(response)
}

#[derive(Default)]
#[allow(dead_code)]
struct Attachment {
    kind: String,
    src: String,
}

struct ChatState {
    agent_count: u64,
    last_text: String,
    generating: bool,
    approval: bool,
    #[allow(dead_code)]
    attachments: Vec<Attachment>,
    tail: String,
}

fn read_state(value: &Value) -> ChatState {
    ChatState {
        agent_count: value["agentCount"].as_u64().unwrap_or(0),
        last_text: value["lastText"].as_str().unwrap_or_default().to_owned(),
        generating: value["generating"] == Value::Bool(true),
        approval: value["approval"] == Value::Bool(true),
        attachments: value["attachments"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| Attachment {
                        kind: item["kind"].as_str().unwrap_or_default().to_owned(),
                        src: item["src"].as_str().unwrap_or_default().to_owned(),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        tail: value["tail"].as_str().unwrap_or_default().to_owned(),
    }
}

async fn read_chat_state(page: &Page) -> Result<ChatState, Failure> {
    let value = page.eval(&dom::chat_state()).await.map_err(Failure::from)?;
    let state = read_state(&value);
    let low_tail = state.tail.to_lowercase();
    if let Some(hit) = dom::QUOTA_HINTS.iter().find(|hint| low_tail.contains(*hint)) {
        let index = low_tail.find(hit).unwrap_or(0);
        let start = index.saturating_sub(120);
        let end = (index + 120).min(state.tail.len());
        let snippet = state.tail[start..end].trim().split_whitespace().collect::<Vec<_>>().join(" ");
        // Only a finished agent reply that says so counts.
        if !state.generating && state.last_text.to_lowercase().contains(*hit) {
            return Err(failure(429, format!("muse.ai reports the account is out of quota: …{snippet}…")));
        }
    }
    Ok(state)
}

async fn wait_for_thread_ready(page: &Page) -> Result<(), Failure> {
    let deadline = Instant::now() + Duration::from_millis(PAGE_READY_TIMEOUT_MS);
    let mut head = String::new();
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(PAGE_POLL_MS)).await;
        // A busy page can leave evaluate unanswered while it loads; poll again.
        if let Ok(value) = page.eval(&dom::page_state()).await {
            head = value["head"].as_str().unwrap_or_default().to_lowercase();
            if value["ready"] == Value::Bool(true) {
                return Ok(());
            }
        }
    }
    if dom::LOGIN_HINTS.iter().any(|hint| head.contains(hint)) {
        return Err(failure(401, "muse.ai redirected to login; cookies are no longer valid"));
    }
    Err(failure(504, "muse.ai page did not become ready"))
}

async fn send_prompt(page: &Page, prompt: &str) -> Result<(), Failure> {
    let filled = page.eval(&dom::fill_input_script(prompt)).await.map_err(Failure::from)?;
    if filled["ok"] != Value::Bool(true) {
        let detail = filled["err"].as_str().unwrap_or("undefined");
        return Err(failure(502, format!("cannot fill muse.ai chat input: {detail}")));
    }
    let deadline = Instant::now() + Duration::from_millis(SEND_CLICK_DEADLINE_MS);
    while Instant::now() < deadline {
        if page.eval(&dom::click_send()).await.ok().and_then(|v| v.as_str().map(str::to_owned)).as_deref()
            == Some("clicked")
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(SEND_CLICK_POLL_MS)).await;
    }
    page.press_enter().await.map_err(Failure::from)?;
    tokio::time::sleep(Duration::from_millis(SEND_ENTER_SETTLE_MS)).await;
    if page.eval(&dom::input_empty()).await.ok() != Some(Value::Bool(true)) {
        return Err(failure(502, "send button not found and Enter did not submit"));
    }
    Ok(())
}

/// Polls the agent bubble until the reply is stable, forwarding deltas.
async fn poll_chat<F: FnMut(&str)>(
    page: &Page,
    base: &ChatState,
    on_delta: &mut F,
) -> Result<String, Failure> {
    let base_count = base.agent_count;
    let base_text = &base.last_text;
    let started = Instant::now();
    let mut emitted = String::new();
    let mut last: Option<String> = None;
    let mut stable = 0usize;
    let mut got_first = false;
    loop {
        let elapsed = started.elapsed().as_millis() as u64;
        if elapsed > CHAT_TIMEOUT_MS {
            return Err(failure(504, "assistant reply timed out"));
        }
        if !got_first && elapsed > FIRST_TOKEN_TIMEOUT_MS {
            return Err(failure(504, "no first token from assistant"));
        }
        tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        let state = read_chat_state(page).await?;
        if state.approval {
            let _ = page.eval(&dom::deny_approvals()).await;
            continue;
        }
        let text = state.last_text.clone();
        let is_new = state.agent_count > base_count || (!text.is_empty() && &text != base_text);
        if !is_new || text.is_empty() {
            if elapsed > STALL_AFTER_MS && dom::STALL_HINTS.iter().any(|hint| state.tail.contains(hint)) {
                return Err(failure(504, "upstream workspace is stuck connecting"));
            }
            continue;
        }
        got_first = true;
        if last.as_deref() != Some(text.as_str()) {
            let delta = if text.starts_with(&emitted) { &text[emitted.len()..] } else { text.as_str() };
            if !delta.is_empty() {
                emitted = text.clone();
                on_delta(delta);
            }
            last = Some(text);
            stable = 0;
        } else {
            stable += 1;
            if (!state.generating && stable >= STABLE_POLLS_DONE) || stable >= STABLE_POLLS_FORCE {
                return Ok(emitted);
            }
        }
    }
}

struct Opened {
    browser: Arc<Browser>,
    context: Context,
    page: Page,
}

impl Opened {
    async fn close(self) {
        self.page.close().await;
        self.context.close().await;
        self.browser.close().await;
    }
}

async fn open_thread_page(raw_cookie: &str, policy: &NetworkPolicy<'_>) -> Result<Opened, Failure> {
    let renewed = session::renew_session(raw_cookie, true, policy)
        .await
        .map_err(Failure::from)?;
    let browser = browser::launch(true).await.map_err(Failure::from)?;
    let context = match browser.new_context(Some(MUSE_USER_AGENT)).await {
        Ok(context) => context,
        Err(error) => {
            browser.close().await;
            return Err(error.into());
        }
    };
    let cookies: Vec<browser::Cookie> = browser::playwright_cookies(&renewed.cookie_header, ".muse.ai")
        .into_iter()
        .map(Into::into)
        .collect();
    let page = context.new_page();
    let prepared: Result<(), Failure> = async {
        context.add_cookies(&cookies).await.map_err(Failure::from)?;
        page.navigate(NEW_THREAD_URL, PAGE_READY_TIMEOUT_MS).await.map_err(Failure::from)?;
        wait_for_thread_ready(&page).await
    }
    .await;
    match prepared {
        Ok(()) => Ok(Opened { browser, context, page }),
        Err(error) => {
            page.close().await;
            context.close().await;
            browser.close().await;
            Err(error)
        }
    }
}

fn chat_completion(content: &str, model: &str) -> Value {
    json!({
        "id": format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis()),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": content},
            "finish_reason": "stop",
            "logprobs": Value::Null,
        }],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    })
}

fn stream_chunk(content: &str, model: &str, finish_reason: Option<&str>) -> Bytes {
    let delta = if content.is_empty() { json!({}) } else { json!({"content": content}) };
    let payload = json!({
        "id": format!("chatcmpl-{}", chrono::Utc::now().timestamp_millis()),
        "object": "chat.completion.chunk",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish_reason.map(|v| json!(v)).unwrap_or(Value::Null),
        }],
    });
    Bytes::from(format!("data: {payload}\n\n"))
}

pub(super) async fn run(
    model: &str,
    prompt: &str,
    raw_cookie: &str,
    stream: bool,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, Failure> {
    let Opened { browser, context, page } = open_thread_page(raw_cookie, policy).await?;
    let base = read_chat_state(&page).await?;
    let sent = send_prompt(&page, prompt).await;
    if let Err(error) = sent {
        Opened { browser, context, page }.close().await;
        return Err(error);
    }
    if !stream {
        let mut ignored = |_: &str| {};
        let text = poll_chat(&page, &base, &mut ignored).await;
        Opened { browser, context, page }.close().await;
        return Ok(json_response(chat_completion(&text?, model)));
    }

    let model = model.to_owned();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let worker = tokio::spawn(async move {
        let result = {
            let mut send = |delta: &str| {
                let _ = tx.send(delta.to_owned());
            };
            poll_chat(&page, &base, &mut send).await
        };
        drop(tx);
        Opened { browser, context, page }.close().await;
        result
    });
    let output = async_stream::stream! {
        while let Some(delta) = rx.recv().await {
            yield frame(stream_chunk(&delta, &model, None));
        }
        match worker.await {
            Ok(Ok(_)) => yield frame(stream_chunk("", &model, Some("stop"))),
            Ok(Err(error)) => {
                let payload = json!({"error": {"message": error.message}});
                yield frame(Bytes::from(format!("data: {payload}\n\n")));
            }
            Err(_) => {
                let payload = json!({"error": {"message": "muse-web stream failed"}});
                yield frame(Bytes::from(format!("data: {payload}\n\n")));
            }
        }
        yield frame(Bytes::from_static(SSE_DONE));
    };
    Ok(sse_response(reqwest::Body::wrap_stream(output)))
}
