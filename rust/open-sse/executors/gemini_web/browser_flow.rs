// Gemini Web chat over a real Chrome page (port of gemini-web.js execute()).
//
// The request validation lives in the parent module; this file owns the browser
// steps: open the app, verify the requested UI mode, type the prompt, and stream
// the reply out of the DOM.

use super::dom_capture::{ReplyState, WaitForReply, wait_for_gemini_reply};
use super::mode_selection::{self, GEMINI_WEB_EXTENDED_THINKING_MODE, GeminiUiMode};
use crate::open_sse::browser::{self, Browser, BrowserError, Page};
use bytes::Bytes;
use reqwest::Response;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const COMPOSER: &str = ".ql-editor, [contenteditable='true']";
const OPEN_TIMEOUT_MS: u64 = 20_000;
const COMPOSER_TIMEOUT_MS: u64 = 10_000;
const MODE_TIMEOUT_MS: u64 = 5_000;
const POLL_MS: u64 = 400;
const SSE_DONE: &[u8] = b"data: [DONE]\n\n";

pub(super) const QUOTA_MESSAGE: &str =
    "Gemini says this account is out of quota: \"You've used all of your requests for this feature\" — wait for the reset, or add another account";
const REFUSED_MESSAGE: &str =
    "Gemini refused the request (\"Something went wrong\") — the Google account cannot open Gemini. Sign in again, or enable Gemini Apps Activity for the account";
const REFUSED_SESSION_MESSAGE: &str =
    "Gemini did not open a chat session — open dashboard/providers/gemini-web, click Login via Browser and sign in to Google again (the account may also need Gemini Apps Activity enabled)";
const MISSING_BROWSER_MESSAGE: &str =
    "Gemini Web needs a Chrome/Chromium binary. Install Google Chrome, set NINEROUTER_BROWSER_BIN or CHROME_PATH to an existing Chrome, or run `npx playwright-core install chromium`.";

const QUOTA_WATCH_SCRIPT: &str = r#"(() => {
  const text = "Gemini says this account is out of quota: \"You've used all of your requests for this feature\" — wait for the reset, or add another account";
  const patterns = [/used all of your requests/i, /quota will reset/i, /quota exceeded/i, /reached your limit/i];
  const record = (body) => {
    try {
      if (typeof body === "string" && patterns.some((pattern) => pattern.test(body))) window.__geminiQuota = text;
    } catch {}
  };
  const xhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(...args) {
    this.addEventListener("load", () => {
      try {
        const url = String(args[0] || this.responseURL || "");
        if (url.includes("/BardChatUi/data/batchexecute")) {
          const body = this.responseType === "" || this.responseType === "text" ? this.responseText : "";
          record(body);
        }
      } catch {}
    });
    return xhrOpen.apply(this, args);
  };
  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = String(typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "");
      if (url.includes("/BardChatUi/data/batchexecute")) record(await response.clone().text());
    } catch {}
    return response;
  };
})()"#;

pub(super) struct Failure {
    pub(super) status: u16,
    pub(super) message: String,
}

fn failure(status: u16, message: impl Into<String>) -> Failure {
    Failure {
        status,
        message: message.into(),
    }
}

impl From<BrowserError> for Failure {
    fn from(error: BrowserError) -> Self {
        // A missing Chrome is a host problem, not a transient upstream fault.
        if browser::is_missing_executable(&error.message) {
            return failure(503, MISSING_BROWSER_MESSAGE);
        }
        let text = &error.message;
        let terminal = text.contains("waitForSelector")
            || text.contains("Timeout")
            || text.contains("actionability")
            || text.contains("interception");
        failure(if terminal { 400 } else { 500 }, error.message)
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

async fn read_quota(page: &Page) -> Option<String> {
    page.evaluate("window.__geminiQuota || null", Duration::from_secs(10))
        .await
        .ok()
        .and_then(|value| value.as_str().filter(|text| !text.is_empty()).map(|_| QUOTA_MESSAGE.to_owned()))
}

fn url_on_app(url: &str) -> bool {
    let mut search = 0usize;
    while let Some(relative) = url[search..].find("/app") {
        let end = search + relative + 4;
        let ok = matches!(url[end..].chars().next(), None | Some('/' | '?'));
        if ok {
            return true;
        }
        search += relative + 1;
    }
    false
}

async fn app_blocker(page: &Page) -> Option<String> {
    if page.count(COMPOSER).await > 0 {
        return None;
    }
    if let Some(quota) = read_quota(page).await {
        return Some(quota);
    }
    let text = page.body_text(2000).await.to_lowercase();
    if ["something went wrong", "try again later", "unusual traffic", "verify you are human"]
        .iter()
        .any(|needle| text.contains(*needle))
    {
        return Some(REFUSED_MESSAGE.to_owned());
    }
    let url = page.url().await;
    if text.contains("chat with gemini") || !url_on_app(&url) {
        // The quota RPC lands just after the bounce, so give it a moment first.
        for _ in 0..12 {
            if let Some(quota) = read_quota(page).await {
                return Some(quota);
            }
            tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
        }
        return Some(REFUSED_SESSION_MESSAGE.to_owned());
    }
    None
}

async fn wait_for_composer(page: &Page, timeout_ms: u64) -> Result<(), Failure> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    while tokio::time::Instant::now() < deadline {
        if page.count(COMPOSER).await > 0 {
            return page
                .wait_for_selector(COMPOSER, MODE_TIMEOUT_MS)
                .await
                .map_err(Failure::from);
        }
        if let Some(blocker) = app_blocker(page).await {
            return Err(failure(400, blocker));
        }
        tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
    }
    if let Some(quota) = read_quota(page).await {
        return Err(failure(400, quota));
    }
    let url = page.url().await;
    Err(failure(
        400,
        format!("Gemini composer did not appear within {}s (final URL: {url})", timeout_ms / 1000),
    ))
}

/// Selects `mode` and reads the active-mode indicator back; a click alone is
/// never treated as success.
async fn select_mode(page: &Page, mode: &'static GeminiUiMode) -> Result<bool, Failure> {
    if mode.is_default {
        return Ok(true);
    }
    if mode.toggle_selector.is_empty() || mode.active_indicator_selector.is_empty() {
        return Ok(false);
    }
    if page
        .wait_for_selector(mode.toggle_selector, MODE_TIMEOUT_MS)
        .await
        .is_err()
    {
        return Ok(false);
    }
    if !page.click(mode.toggle_selector).await {
        return Ok(false);
    }
    if page
        .wait_for_selector(mode.active_indicator_selector, MODE_TIMEOUT_MS)
        .await
        .is_err()
    {
        return Ok(false);
    }
    let Some(text) = page.text_content(mode.active_indicator_selector).await else {
        return Ok(false);
    };
    Ok(mode_selection::indicator_matches(mode.pattern, &text))
}

async fn read_reply_state(page: &Page) -> ReplyState {
    let Ok(value) = page
        .evaluate(super::dom_capture::READ_REPLY_STATE, Duration::from_secs(10))
        .await
    else {
        // Page navigating mid-poll — treat as "no change yet".
        return ReplyState::default();
    };
    ReplyState {
        count: value["count"].as_u64().unwrap_or(0) as usize,
        last_text: value["lastText"].as_str().unwrap_or_default().to_owned(),
        generating: value["generating"] == Value::Bool(true),
    }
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

struct Opened {
    browser: Arc<Browser>,
    context: crate::open_sse::browser::Context,
    page: Page,
}

impl Opened {
    async fn close(self) {
        self.page.close().await;
        self.context.close().await;
        self.browser.close().await;
    }
}

async fn open(model_id: &str, prompt: &str, cookie: &str, thinking: bool) -> Result<Opened, Failure> {
    let browser = browser::launch(true).await.map_err(Failure::from)?;
    let context = match browser.new_context(Some(super::GEMINI_USER_AGENT)).await {
        Ok(context) => context,
        Err(error) => {
            browser.close().await;
            return Err(error.into());
        }
    };
    let cookies: Vec<browser::Cookie> = browser::playwright_cookies(cookie, ".google.com")
        .into_iter()
        .map(Into::into)
        .collect();
    let page = context.new_page();
    let prepared: Result<(), Failure> = async {
        context.add_cookies(&cookies).await.map_err(Failure::from)?;
        page.add_init_script(QUOTA_WATCH_SCRIPT).await.map_err(Failure::from)?;
        page.navigate(super::GEMINI_URL, OPEN_TIMEOUT_MS)
            .await
            .map_err(Failure::from)?;
        wait_for_composer(&page, COMPOSER_TIMEOUT_MS).await?;
        if let Some(mode) = super::resolve_gemini_model_mode(model_id)
            && !mode.is_default
            && !select_mode(&page, mode).await?
        {
            return Err(failure(
                400,
                super::describe_mode_selection_failure(model_id, Some("indicator_mismatch")),
            ));
        }
        if thinking && !select_mode(&page, &GEMINI_WEB_EXTENDED_THINKING_MODE).await? {
            return Err(failure(
                400,
                super::describe_mode_selection_failure("Extended Thinking", Some("indicator_mismatch")),
            ));
        }
        let focused = page
            .evaluate(
                "(() => { const el = document.querySelector('.ql-editor, [contenteditable=\"true\"]'); if (el) { el.focus(); el.click(); } return !!el; })()",
                Duration::from_secs(10),
            )
            .await
            .map_err(Failure::from)?;
        if focused != Value::Bool(true) {
            return Err(failure(400, "Element is not attached to the DOM"));
        }
        page.insert_text(prompt).await.map_err(Failure::from)?;
        tokio::time::sleep(Duration::from_millis(300)).await;
        page.press_enter().await.map_err(Failure::from)?;
        Ok(())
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

/// Tool mode: the reply carries `<tool>` blocks the Node executor turns into
/// OpenAI tool_calls; the caller re-encodes it with the shared builder.
pub(super) async fn run(
    model_id: &str,
    prompt: &str,
    cookie: &str,
    wants_extended_thinking: bool,
    stream: bool,
) -> Result<Response, Failure> {
    let Opened { browser, context, page } = open(model_id, prompt, cookie, wants_extended_thinking).await?;
    let base = read_reply_state(&page).await;
    let wait = WaitForReply {
        base_count: base.count,
        base_text: base.last_text,
        ..Default::default()
    };
    if !stream {
        let text = wait_for_gemini_reply(
            || {
                let page = &page;
                async move { read_reply_state(page).await }
            },
            wait,
            None,
            |_| {},
        )
        .await;
        Opened { browser, context, page }.close().await;
        let text = text.map_err(|message| failure(400, message))?;
        return Ok(json_response(chat_completion(&text, model_id)));
    }

    let model = model_id.to_owned();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let worker = tokio::spawn(async move {
        let result = wait_for_gemini_reply(
            || {
                let page = &page;
                async move { read_reply_state(page).await }
            },
            wait,
            None,
            |delta| {
                let _ = tx.send(delta.to_owned());
            },
        )
        .await;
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
            Ok(Err(message)) => {
                let payload = json!({"error": {"message": message}});
                yield frame(Bytes::from(format!("data: {payload}\n\n")));
            }
            Err(_) => {
                let payload = json!({"error": {"message": "gemini-web stream failed"}});
                yield frame(Bytes::from(format!("data: {payload}\n\n")));
            }
        }
        yield frame(Bytes::from_static(SSE_DONE));
    };
    Ok(sse_response(reqwest::Body::wrap_stream(output)))
}
