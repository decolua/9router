// Gemini Web image adapter — browser DOM capture (gemini-web/imageGen.js).
//
// Opens https://gemini.google.com/app with the stored cookies, types the image
// prompt into the composer, waits for the rendered reply image, and downloads
// it in-page as base64.

use super::browser::{self, Cookie as BrowserCookie, Page};
use super::common::*;
use crate::open_sse::executors::NetworkPolicy;
use serde_json::Value;
use std::time::{Duration, Instant};

const GEMINI_URL: &str = "https://gemini.google.com/app";
const GEMINI_USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const POLL_INTERVAL_MS: u64 = 1000;
const IMAGE_TIMEOUT_MS: u64 = 120000;
const FIRST_TOKEN_TIMEOUT_MS: u64 = 30000;
const MIN_IMAGE_EDGE: u64 = 100;
const QUOTA_MESSAGE: &str = "Gemini says this account is out of quota: \"You've used all your requests for this feature\" — wait for the reset, or add another account";

const READ_IMAGE_STATE: &str = r#"(() => {
  const msgs = [...document.querySelectorAll('model-response, message-content')];
  const last = msgs.length ? msgs[msgs.length - 1] : null;
  const imgs = last
    ? [...last.querySelectorAll('img')].map((i) => ({
        src: i.currentSrc || i.src || '',
        w: i.naturalWidth || 0,
        h: i.naturalHeight || 0,
      }))
    : [];
  return {
    count: msgs.length,
    generating: !!document.querySelector('[data-test-id="thinking-overlay-content"], button[aria-label*="Stop" i]'),
    images: imgs.filter((i) => i.src && !i.src.includes('gstatic') && i.w > 0),
  };
})()"#;

// Captures the Gemini quota rejection RPC that the Node executor watches via
// page.on("response") without needing CDP network events.
const QUOTA_WATCH_SCRIPT: &str = r#"(() => {
  const text = "Gemini says this account is out of quota: \"You've used all your requests for this feature\" — wait for the reset, or add another account";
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
      const url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
      if (String(url).includes("/BardChatUi/data/batchexecute")) {
        const body = await response.clone().text();
        record(body);
      }
    } catch {}
    return response;
  };
})();"#;

fn read_credential_string(value: &Value) -> String {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or_default()
        .to_owned()
}

fn normalize_cookie_input(raw: &str, cookie_name: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('{')
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        let cookies = if parsed.get("cookies").is_some_and(Value::is_object) {
            &parsed["cookies"]
        } else {
            &parsed
        };
        if let Some(object) = cookies.as_object() {
            let pairs: Vec<String> = object
                .iter()
                .filter_map(|(name, value)| {
                    value
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(|value| format!("{name}={value}"))
                })
                .collect();
            if !pairs.is_empty() {
                return pairs.join("; ");
            }
        }
    }
    if trimmed.contains('=') {
        trimmed.to_owned()
    } else {
        format!("{cookie_name}={trimmed}")
    }
}

fn resolve_cookie(account: &Value) -> String {
    let mut direct = read_credential_string(&account["apiKey"]);
    if direct.is_empty() {
        direct = read_credential_string(&account["cookie"]);
    }
    if !direct.is_empty() {
        return normalize_cookie_input(&direct, "__Secure-1PSID");
    }
    let provider_data = &account["providerSpecificData"];
    if provider_data.is_object() {
        let cookie = read_credential_string(&provider_data["cookie"]);
        if !cookie.is_empty() {
            return normalize_cookie_input(&cookie, "__Secure-1PSID");
        }
        let psid = read_credential_string(&provider_data["__Secure-1PSID"]);
        let psidts = read_credential_string(&provider_data["__Secure-1PSIDTS"]);
        let parts = [
            if psid.is_empty() {
                String::new()
            } else {
                normalize_cookie_input(&psid, "__Secure-1PSID")
            },
            if psidts.is_empty() {
                String::new()
            } else {
                normalize_cookie_input(&psidts, "__Secure-1PSIDTS")
            },
        ];
        return parts
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("; ");
    }
    String::new()
}

fn playwright_cookies(raw: &str, default_domain: &str) -> Vec<BrowserCookie> {
    const ATTRS: [&str; 7] = ["path", "domain", "expires", "max-age", "secure", "httponly", "samesite"];
    let mut entries = Vec::new();
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(eq) = trimmed.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let name = trimmed[..eq].trim();
        let value = trimmed[eq + 1..].trim();
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if ATTRS.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        let bare_domain = default_domain.strip_prefix('.').unwrap_or(default_domain);
        let domain = if name.starts_with("__Host-") {
            bare_domain
        } else {
            default_domain
        };
        entries.push(BrowserCookie {
            name: name.to_owned(),
            value: value.to_owned(),
            domain: domain.to_owned(),
            path: "/".into(),
            secure: true,
            http_only: false,
            same_site: None,
        });
    }
    entries
}

fn build_image_prompt(prompt: &str, size: &str) -> String {
    let hints = if size.is_empty() {
        String::new()
    } else {
        format!(" (aspect ratio {size})")
    };
    format!("Generate an image{hints}: {prompt}")
}

struct ImageState {
    count: u64,
    generating: bool,
    images: Vec<(String, u64, u64)>,
}

impl Default for ImageState {
    fn default() -> Self {
        Self {
            count: 0,
            generating: false,
            images: Vec::new(),
        }
    }
}

async fn read_image_state(page: &Page) -> ImageState {
    let Ok(value) = page.evaluate(READ_IMAGE_STATE, Duration::from_secs(30)).await else {
        return ImageState::default();
    };
    if !value.is_object() {
        return ImageState::default();
    }
    let images = value["images"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let src = item["src"].as_str().filter(|src| !src.is_empty())?;
                    Some((
                        src.to_owned(),
                        item["w"].as_u64().unwrap_or(0),
                        item["h"].as_u64().unwrap_or(0),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    ImageState {
        count: value["count"].as_u64().unwrap_or(0),
        generating: value["generating"].as_bool().unwrap_or(false),
        images,
    }
}

async fn read_quota(page: &Page) -> Option<String> {
    let value = page
        .evaluate("window.__geminiQuota || null", Duration::from_secs(10))
        .await
        .ok()?;
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(|_| QUOTA_MESSAGE.to_owned())
}

fn url_on_app(url: &str) -> bool {
    let mut search = 0usize;
    while let Some(relative) = url[search..].find("/app") {
        let end = search + relative + 4;
        let ok = match url[end..].chars().next() {
            None => true,
            Some('/' | '?') => true,
            _ => false,
        };
        if ok {
            return true;
        }
        search += relative + 1;
    }
    false
}

async fn app_blocker(page: &Page) -> WebResult<Option<String>> {
    let composer = page
        .evaluate("document.querySelectorAll('.ql-editor, [contenteditable=\"true\"]').length", Duration::from_secs(10))
        .await
        .ok()
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    if composer > 0 {
        return Ok(None);
    }
    if let Some(quota) = read_quota(page).await {
        return Ok(Some(quota));
    }
    let text = page
        .evaluate(
            "document.body ? document.body.innerText.slice(0, 2000) : \"\"",
            Duration::from_secs(10),
        )
        .await
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default();
    let low = text.to_lowercase();
    if ["something went wrong", "try again later", "unusual traffic", "verify you are human"]
        .iter()
        .any(|needle| low.contains(*needle))
    {
        return Ok(Some(
            "Gemini refused the request (\"Something went wrong\") — the Google account cannot open Gemini. Sign in again, or enable Gemini Apps Activity for the account".into(),
        ));
    }
    let url = page.url().await;
    let marketing = low.contains("chat with gemini") || !url_on_app(&url);
    if marketing {
        for _ in 0..12 {
            if let Some(quota) = read_quota(page).await {
                return Ok(Some(quota));
            }
            sleep_ms(400).await;
        }
        return Ok(Some(
            "Gemini did not open a chat session — open dashboard/providers/gemini-web, click Login via Browser and sign in to Google again (the account may also need Gemini Apps Activity enabled)".into(),
        ));
    }
    Ok(None)
}

async fn wait_for_composer(page: &Page, timeout_ms: u64) -> WebResult<()> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    while Instant::now() < deadline {
        let composer = page
            .evaluate("document.querySelectorAll('.ql-editor, [contenteditable=\"true\"]').length", Duration::from_secs(10))
            .await
            .ok()
            .and_then(|value| value.as_u64())
            .unwrap_or(0);
        if composer > 0 {
            return Ok(());
        }
        if let Some(blocker) = app_blocker(page).await? {
            return fail(blocker);
        }
        sleep_ms(400).await;
    }
    if let Some(quota) = read_quota(page).await {
        return fail(quota);
    }
    let url = page.url().await;
    fail(format!(
        "Gemini composer did not appear within {}s (final URL: {url})",
        timeout_ms / 1000
    ))
}

fn fetch_image_script(src: &str) -> String {
    let url = js_str(src);
    format!(
        r#"(async () => {{
  const url = {url};
  if (url.startsWith("data:")) {{
    const r = await fetch(url);
    const blob = await r.blob();
    return {{ ok: true, mime: blob.type || "image/png", b64: url.slice(url.indexOf(",") + 1) }};
  }}
  try {{
    const img = await new Promise((resolve, reject) => {{
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("img load failed"));
      el.src = url;
    }});
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL("image/png");
    return {{ ok: true, mime: "image/png", b64: dataUrl.slice(dataUrl.indexOf(",") + 1) }};
  }} catch {{}}
  try {{
    const response = await fetch(url);
    if (!response.ok) return {{ ok: false, err: "status " + response.status }};
    const blob = await response.blob();
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) {{
      s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }}
    return {{ ok: true, mime: blob.type || "image/png", b64: btoa(s) }};
  }} catch (e) {{
    return {{ ok: false, err: String(e) }};
  }}
}})()"#
    )
}

async fn fetch_image_as_base64(page: &Page, src: &str) -> WebResult<(String, Option<String>)> {
    let result = page
        .evaluate(&fetch_image_script(src), Duration::from_secs(180))
        .await?;
    if result["ok"] != Value::Bool(true) {
        let detail = result["err"].as_str().unwrap_or("undefined");
        return fail(format!("failed to download generated image: {detail}"));
    }
    let b64 = result["b64"].as_str().unwrap_or_default().to_owned();
    let mime = result["mime"]
        .as_str()
        .filter(|mime| !mime.is_empty())
        .map(str::to_owned);
    Ok((b64, mime))
}

async fn wait_for_image(page: &Page) -> WebResult<Media> {
    let started = Instant::now();
    let mut saw_activity = false;
    loop {
        if started.elapsed() > Duration::from_millis(IMAGE_TIMEOUT_MS) {
            return fail("Gemini image generation timed out");
        }
        sleep_ms(POLL_INTERVAL_MS).await;
        let state = read_image_state(page).await;
        if state.count > 0 || state.generating {
            saw_activity = true;
        }
        if !saw_activity && started.elapsed() > Duration::from_millis(FIRST_TOKEN_TIMEOUT_MS) {
            return fail("no first sign of activity from Gemini");
        }
        let mut ready: Option<&(String, u64, u64)> = None;
        for image in &state.images {
            if image.1 >= MIN_IMAGE_EDGE {
                ready = Some(image);
            }
        }
        if let Some(image) = ready
            && !state.generating
        {
            let (b64, mime) = fetch_image_as_base64(page, &image.0).await?;
            return Ok(Media::b64(b64, mime));
        }
    }
}

pub(super) async fn generate(
    _policy: &NetworkPolicy<'_>,
    _model: &str,
    body: &Value,
    account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.is_empty() {
        return fail("prompt is required for image generation");
    }
    let cookie = resolve_cookie(account);
    if cookie.is_empty() {
        return fail("Missing Gemini cookies");
    }
    let size_value = &body["size"];
    let size_hint = if js_truthy(size_value) {
        js_string(size_value)
    } else {
        String::new()
    };
    let image_prompt = build_image_prompt(prompt, &size_hint);
    let cookies = playwright_cookies(&cookie, ".google.com");
    let n = clamped_n(&body["n"], 4.0);
    let browser = browser::launch(true).await?;
    let mut results = Vec::new();
    for _ in 0..iterations(n) {
        let context = match browser.new_context(Some(GEMINI_USER_AGENT)).await {
            Ok(context) => context,
            Err(error) => {
                browser.close().await;
                return Err(error.into());
            }
        };
        let outcome: WebResult<Media> = async {
            context.add_cookies(&cookies).await?;
            let page = context.new_page();
            page.add_init_script(QUOTA_WATCH_SCRIPT).await?;
            page.navigate(GEMINI_URL, 20000).await?;
            wait_for_composer(&page, 10000).await?;
            let focused = page
                .evaluate(
                    "(() => { const el = document.querySelector('.ql-editor, [contenteditable=\"true\"]'); if (el) { el.focus(); el.click(); } return !!el; })()",
                    Duration::from_secs(10),
                )
                .await?;
            if !js_truthy(&focused) {
                return fail("Element is not attached to the DOM");
            }
            page.insert_text(&image_prompt).await?;
            sleep_ms(300).await;
            page.press_enter().await?;
            let media = wait_for_image(&page).await?;
            page.close().await;
            Ok(media)
        }
        .await;
        context.close().await;
        match outcome {
            Ok(media) => results.push(media),
            Err(error) => {
                browser.close().await;
                return Err(error);
            }
        }
    }
    browser.close().await;
    Ok(results)
}
