// ChatGPT Web image generation through the logged-in page (port of
// chatgpt-web/imageGen.js). The first-party bridge solves Sentinel/PoW in-page;
// picture_v2 prepare + conversation run in the page, the conversation document
// is polled until the image_gen record lands, and the file downloads in-page.

use super::first_party::{FIRST_PARTY_BRIDGE_KEY, ensure_first_party_bridge};
use crate::open_sse::browser::{self as cdp, Browser, Context, Cookie, Page};
use crate::open_sse::lib::NetworkPolicy;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const CHATGPT_WEB_PAGE_URL: &str = "https://chatgpt.com/?temporary-chat=true";
const PAGE_OPEN_TIMEOUT_MS: u64 = 30_000;
const POLL_INITIAL_WAIT: Duration = Duration::from_millis(8_000);
const POLL_INTERVAL: Duration = Duration::from_millis(5_000);
const POLL_TIMEOUT: Duration = Duration::from_millis(240_000);
const MAX_SSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONVERSATION_BYTES: usize = 32 * 1024 * 1024;
const EVAL_TIMEOUT: Duration = Duration::from_secs(180);
const CHATGPT_WEB_ORIGIN: &str = "https://chatgpt.com";

/// Public entry used by the image handler: cookie jar → page turn.
pub struct ImageSession<'a> {
    pub cookie: &'a str,
    /// Init script seeding localStorage before the app boots (storage-state origins).
    pub storage_init: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub chrome_path: Option<&'a str>,
    pub policy: &'a NetworkPolicy<'a>,
    pub prompt: &'a str,
    pub size_hint: Option<&'a str>,
    pub cancel: Option<&'a CancellationToken>,
}

pub struct ImageMedia {
    pub b64: String,
    pub mime: String,
}

pub enum ImageError {
    MissingBrowser,
    Failed { status: u16, message: String },
}

pub async fn generate(session: ImageSession<'_>) -> Result<ImageMedia, ImageError> {
    match generate_image(
        session.policy,
        session.cookie,
        session.storage_init,
        session.user_agent,
        session.chrome_path,
        session.prompt,
        session.size_hint,
        session.cancel,
    )
    .await
    {
        Ok((b64, mime)) => Ok(ImageMedia { b64, mime }),
        Err(error) => {
            if cdp::is_missing_executable(&error.message) {
                return Err(ImageError::MissingBrowser);
            }
            Err(ImageError::Failed {
                status: error.status,
                message: error.message,
            })
        }
    }
}

fn require_first_party_url(value: &str) -> Result<(), String> {
    let url = url::Url::parse(value)
        .map_err(|_| "ChatGPT Web browser session requires a valid URL".to_string())?;
    if url.origin().ascii_serialization() != CHATGPT_WEB_ORIGIN {
        return Err(
            "ChatGPT Web browser session requires the first-party chatgpt.com origin".into(),
        );
    }
    Ok(())
}

pub(super) struct ImageFailure {
    pub(super) status: u16,
    pub(super) message: String,
}

impl ImageFailure {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn upstream(message: impl Into<String>) -> Self {
        Self::new(502, message)
    }
}

fn content_policy_marker() -> [&'static str; 11] {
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
}

fn has_content_policy(text: &str) -> bool {
    let low = text.to_lowercase();
    content_policy_marker().iter().any(|needle| low.contains(*needle))
}

fn json_literal(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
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

fn context_cookies(cookie: &str) -> Vec<Cookie> {
    cdp::playwright_cookies(cookie, ".chatgpt.com")
        .into_iter()
        .map(Into::into)
        .collect()
}

async fn page_eval(page: &Page, script: String, timeout: Duration) -> Result<Value, ImageFailure> {
    page.evaluate(&script, timeout)
        .await
        .map_err(|error| ImageFailure::upstream(error.message.lines().next().unwrap_or("browser script failed")))
}

/// Mirrors sentinelHeaders(): challenge headers from the page's own solver.
fn sentinel_headers_script() -> String {
    format!(
        r#"(async () => {{
  const root = globalThis;
  const bridge = root[{bridge_key}];
  const legacyReady = [
    bridge?.finalizeRequirements,
    bridge?.proofManager?.getEnforcementToken,
    bridge?.turnstileManager?.getEnforcementToken,
    bridge?.buildSentinelHeaders,
  ].every((member) => typeof member === "function");
  const resolverReady = typeof bridge?.resolveIntegrity === "function" && typeof bridge?.requestClient?.safePost === "function";
  if (!legacyReady && !resolverReady) {{
    throw new Error("ChatGPT Web first-party challenge bridge is incomplete");
  }}
  if (resolverReady) {{
    const integrity = await bridge.resolveIntegrity(async (proof) =>
      bridge.requestClient.safePost("/sentinel/chat-requirements/prepare", {{ requestBody: {{ p: proof }} }})
    );
    return {{ ...(integrity?.headers ?? {{}}) }};
  }}
  const requirements = await bridge.finalizeRequirements(false, "none");
  const [proof, turnstile] = await Promise.all([
    bridge.proofManager.getEnforcementToken(requirements, {{ forceSync: true }}),
    bridge.turnstileManager.getEnforcementToken(requirements),
  ]);
  return bridge.buildSentinelHeaders(requirements, turnstile, proof, null, null, null);
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
    )
}

fn page_access_token_script() -> &'static str {
    r#"(async () => {
  const response = await fetch("/api/auth/session", { credentials: "include" });
  if (!response.ok) throw new Error("ChatGPT Web browser session is unavailable");
  const session = await response.json();
  if (typeof session?.accessToken !== "string" || !session.accessToken) {
    throw new Error("ChatGPT Web browser session has no access token");
  }
  return session.accessToken;
})()"#
}

struct Initial {
    conversation_id: String,
    file_ids: Vec<String>,
    sediment_ids: Vec<String>,
}

fn run_image_conversation_script(
    access_token: &str,
    headers: &Value,
    prompt: &str,
    size_hint: Option<&str>,
) -> String {
    format!(
        r#"(async () => {{
  const accessToken = {access_token};
  const headers = {headers};
  const prompt = {prompt};
  const sizeHint = {size_hint};
  const maxBytes = {max_bytes};
  const authHeaders = {{ ...headers, Authorization: `Bearer ${{accessToken}}` }};
  const readBody = async (response, limit) => {{
    const reader = response.body?.getReader();
    if (!reader) return "";
    const decoder = new TextDecoder();
    const chunks = [];
    let total = 0;
    try {{
      for (;;) {{
        const {{ done, value }} = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > limit) {{
          await reader.cancel().catch(() => {{}});
          throw new Error(`response exceeded ${{limit}} bytes`);
        }}
        chunks.push(decoder.decode(value, {{ stream: true }}));
      }}
      chunks.push(decoder.decode());
    }} finally {{
      try {{ reader.releaseLock(); }} catch {{}}
    }}
    return chunks.join("");
  }};
  const fetchWithTimeout = async (url, options, timeoutMs) => {{
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {{
      return await fetch(url, {{ ...options, signal: controller.signal }});
    }} finally {{
      clearTimeout(timer);
    }}
  }};
  const prepareResponse = await fetchWithTimeout("/backend-api/f/conversation/prepare", {{
    method: "POST",
    credentials: "include",
    headers: {{ ...authHeaders, "Content-Type": "application/json", Accept: "application/json" }},
    body: JSON.stringify({{ action: "next", fork_from_shared_post: false, parent_message_id: crypto.randomUUID(), model: "auto", client_prepare_state: "success", timezone_offset_min: new Date().getTimezoneOffset(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, conversation_mode: {{ kind: "primary_assistant" }}, system_hints: ["picture_v2"], partial_query: {{ id: crypto.randomUUID(), author: {{ role: "user" }}, content: {{ content_type: "text", parts: [prompt] }} }}, supports_buffering: true, supported_encodings: ["v1"], client_contextual_info: {{ app_name: "chatgpt.com" }} }}),
  }}, 60000);
  if (!prepareResponse.ok) {{
    throw new Error(`prepare failed with status ${{prepareResponse.status}}`);
  }}
  const prepareJson = await prepareResponse.json();
  const conduitToken = prepareJson.conduit_token || "";
  const sseController = new AbortController();
  const sseTimer = setTimeout(() => sseController.abort(), 90000);
  const text = sizeHint ? `${{prompt}} (aspect ratio ${{sizeHint}})` : prompt;
  let sseText = "";
  try {{
    const conversationResponse = await fetch("/backend-api/f/conversation", {{
      method: "POST",
      credentials: "include",
      signal: sseController.signal,
      headers: {{
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-Conduit-Token": conduitToken,
        "X-Oai-Turn-Trace-Id": crypto.randomUUID(),
      }},
      body: JSON.stringify({{ action: "next", messages: [{{ id: crypto.randomUUID(), author: {{ role: "user" }}, create_time: Date.now() / 1000, content: {{ content_type: "text", parts: [text] }}, metadata: {{ developer_mode_connector_ids: [], selected_github_repos: [], selected_all_github_repos: false, system_hints: ["picture_v2"], serialization_metadata: {{ custom_symbol_offsets: [] }} }} }}], parent_message_id: crypto.randomUUID(), model: "auto", client_prepare_state: "sent", timezone_offset_min: new Date().getTimezoneOffset(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, conversation_mode: {{ kind: "primary_assistant" }}, enable_message_followups: true, system_hints: ["picture_v2"], supports_buffering: true, supported_encodings: ["v1"], client_contextual_info: {{ is_dark_mode: false, time_since_loaded: 1200, page_height: 1072, page_width: 1724, pixel_ratio: 1.2, screen_height: 1440, screen_width: 2560, app_name: "chatgpt.com" }}, paragen_cot_summary_display_override: "allow", force_parallel_switch: "auto" }}),
    }});
    if (!conversationResponse.ok) {{
      const status = conversationResponse.status;
      await conversationResponse.body?.cancel().catch(() => {{}});
      throw new Error(`conversation failed with status ${{status}}`);
    }}
    try {{
      sseText = await readBody(conversationResponse, maxBytes);
    }} catch (error) {{
      if (!sseController.signal.aborted && !/exceeded/.test(String(error?.message || ""))) {{
        throw error;
      }}
    }}
  }} finally {{
    clearTimeout(sseTimer);
    sseController.abort();
  }}
  const conversationId = (sseText.match(/"conversation_id"\s*:\s*"([0-9a-f-]{{36}})"/) || [])[1] || "";
  const fileIds = [];
  const sedimentIds = [];
  const addUnique = (list, value) => {{ if (value && !list.includes(value)) list.push(value); }};
  for (const match of sseText.matchAll(/file-service:\/\/([A-Za-z0-9_-]+)/g)) addUnique(fileIds, match[1]);
  for (const match of sseText.matchAll(/\bfile_00000000[a-f0-9]{{24}}\b/g)) addUnique(fileIds, match[0]);
  for (const match of sseText.matchAll(/sediment:\/\/([A-Za-z0-9_-]+)/g)) addUnique(sedimentIds, match[1]);
  return {{ conversationId, fileIds, sedimentIds }};
}})()"#,
        access_token = json_literal(access_token),
        headers = headers,
        prompt = json_literal(prompt),
        size_hint = match size_hint {
            Some(hint) => json_literal(hint),
            None => "null".into(),
        },
        max_bytes = MAX_SSE_BYTES,
    )
}

fn poll_conversation_script(access_token: &str, conversation_id: &str) -> String {
    format!(
        r#"(async () => {{
  const accessToken = {access_token};
  const conversationId = {conversation_id};
  const maxBytes = {max_bytes};
  const fetchWithTimeout = async (url, options, timeoutMs) => {{
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {{
      return await fetch(url, {{ ...options, signal: controller.signal }});
    }} finally {{
      clearTimeout(timer);
    }}
  }};
  const response = await fetchWithTimeout(`/backend-api/conversation/${{conversationId}}`, {{
    credentials: "include",
    headers: {{ Authorization: `Bearer ${{accessToken}}`, Accept: "application/json" }},
  }}, 30000);
  if (!response.ok) return {{ status: response.status }};
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return {{ status: 413 }};
  const text = await response.text();
  if (text.length > maxBytes) return {{ status: 413 }};
  let data;
  try {{ data = JSON.parse(text); }} catch {{ return {{ status: 502 }}; }}
  const fileIds = [];
  const sedimentIds = [];
  const addUnique = (list, value) => {{ if (value && !list.includes(value)) list.push(value); }};
  const hasAssetPointer = (value) => {{
    if (Array.isArray(value)) return value.some(hasAssetPointer);
    if (value && typeof value === "object") {{
      if (String(value.content_type || "") === "image_asset_pointer") return true;
      const pointer = String(value.asset_pointer || "");
      if (pointer.startsWith("file-service://") || pointer.startsWith("sediment://")) return true;
      return Object.values(value).some(hasAssetPointer);
    }}
    return false;
  }};
  const collectIds = (value) => {{
    if (typeof value === "string") {{
      for (const match of value.matchAll(/file-service:\/\/([A-Za-z0-9_-]+)/g)) addUnique(fileIds, match[1]);
      for (const match of value.matchAll(/\bfile_00000000[a-f0-9]{{24}}\b/g)) addUnique(fileIds, match[0]);
      for (const match of value.matchAll(/sediment:\/\/([A-Za-z0-9_-]+)/g)) addUnique(sedimentIds, match[1]);
      return;
    }}
    if (Array.isArray(value)) {{ value.forEach(collectIds); return; }}
    if (value && typeof value === "object") Object.values(value).forEach(collectIds);
  }};
  let errorText = "";
  const mapping = data.mapping || {{}};
  for (const node of Object.values(mapping)) {{
    const message = (node || {{}}).message || {{}};
    const role = String(message.author?.role || "").toLowerCase();
    if (role !== "tool" && role !== "assistant") continue;
    const metadata = message.metadata || {{}};
    const isImageGen = metadata.async_task_type === "image_gen";
    const hasPointer = hasAssetPointer(message.content) || hasAssetPointer(metadata);
    if (role === "assistant" && !isImageGen && !hasPointer) continue;
    collectIds({{ content: message.content, metadata }});
    if (role === "assistant" && metadata.is_error && message.content?.content_type === "text") {{
      const parts = Array.isArray(message.content.parts) ? message.content.parts : [];
      const joined = parts.filter((p) => typeof p === "string").join("");
      if (joined) errorText = joined.slice(0, 300);
    }}
  }}
  return {{ status: 200, fileIds, sedimentIds, errorText }};
}})()"#,
        access_token = json_literal(access_token),
        conversation_id = json_literal(conversation_id),
        max_bytes = MAX_CONVERSATION_BYTES,
    )
}

fn download_script(access_token: &str, conversation_id: &str, file_id: Option<&str>, sediment_id: Option<&str>) -> String {
    let url_expression = match (file_id, sediment_id) {
        (Some(file_id), _) => format!(
            "`/backend-api/files/${{{file_id}}}/download`",
            file_id = json_literal(file_id)
        ),
        (None, Some(sediment_id)) => format!(
            "`/backend-api/conversation/${{conversationId}}/attachment/${{{sediment_id}}}/download`",
            sediment_id = json_literal(sediment_id)
        ),
        (None, None) => "\"\"".into(),
    };
    format!(
        r#"(async () => {{
  const accessToken = {access_token};
  const conversationId = {conversation_id};
  const fetchWithTimeout = async (url, options, timeoutMs) => {{
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {{
      return await fetch(url, {{ ...options, signal: controller.signal }});
    }} finally {{
      clearTimeout(timer);
    }}
  }};
  const response = await fetchWithTimeout({url_expression}, {{
    credentials: "include",
    headers: {{ Authorization: `Bearer ${{accessToken}}`, Accept: "application/json" }},
  }}, 60000);
  if (!response.ok) return {{ status: response.status }};
  const data = await response.json();
  const url = data.download_url || data.url || "";
  if (!url) return {{ status: 404 }};
  const binary = await fetchWithTimeout(url, {{}}, 90000);
  if (!binary.ok) return {{ status: binary.status }};
  const blob = await binary.blob();
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) {{
    s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }}
  return {{ status: 200, mime: blob.type || "image/png", b64: btoa(s) }};
}})()"#,
        access_token = json_literal(access_token),
        conversation_id = json_literal(conversation_id),
    )
}

fn strings_of(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn add_unique(list: &mut Vec<String>, value: &str) {
    if !value.is_empty() && !list.iter().any(|item| item == value) {
        list.push(value.to_string());
    }
}

async fn run_image_conversation(
    page: &Page,
    prompt: &str,
    size_hint: Option<&str>,
) -> Result<Initial, ImageFailure> {
    let headers = page_eval(page, sentinel_headers_script(), EVAL_TIMEOUT).await?;
    if !headers.is_object() {
        return Err(ImageFailure::upstream(
            "ChatGPT Web first-party challenge bridge is incomplete",
        ));
    }
    let token_value = page_eval(page, page_access_token_script().into(), EVAL_TIMEOUT).await?;
    let access_token = token_value
        .as_str()
        .filter(|token| !token.is_empty())
        .ok_or_else(|| ImageFailure::upstream("ChatGPT Web browser session has no access token"))?;
    let value = page_eval(
        page,
        run_image_conversation_script(access_token, &headers, prompt, size_hint),
        EVAL_TIMEOUT,
    )
    .await?;
    Ok(Initial {
        conversation_id: value["conversationId"].as_str().unwrap_or_default().to_string(),
        file_ids: strings_of(&value, "fileIds"),
        sediment_ids: strings_of(&value, "sedimentIds"),
    })
}

async fn poll_conversation_images(
    page: &Page,
    access_token: &str,
    conversation_id: &str,
    initial: &Initial,
    cancel: Option<&CancellationToken>,
) -> Result<(Vec<String>, Vec<String>), ImageFailure> {
    let started = Instant::now();
    let mut file_ids = initial.file_ids.clone();
    let mut sediment_ids = initial.sediment_ids.clone();
    tokio::time::sleep(POLL_INITIAL_WAIT).await;
    loop {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(ImageFailure::upstream("Request aborted"));
        }
        if started.elapsed() > POLL_TIMEOUT {
            return Err(ImageFailure::new(504, "ChatGPT image generation timed out"));
        }
        let polled = page_eval(
            page,
            poll_conversation_script(access_token, conversation_id),
            EVAL_TIMEOUT,
        )
        .await?;
        if polled["status"].as_u64() == Some(200) {
            for id in strings_of(&polled, "fileIds") {
                add_unique(&mut file_ids, &id);
            }
            for id in strings_of(&polled, "sedimentIds") {
                add_unique(&mut sediment_ids, &id);
            }
            if !file_ids.is_empty() || !sediment_ids.is_empty() {
                let filtered = file_ids
                    .iter()
                    .filter(|id| id.as_str() != "file_upload")
                    .cloned()
                    .collect();
                return Ok((filtered, sediment_ids));
            }
            let error_text = polled["errorText"].as_str().unwrap_or_default();
            if !error_text.is_empty() && has_content_policy(error_text) {
                return Err(ImageFailure::new(
                    400,
                    format!("ChatGPT refused the image request: {error_text}"),
                ));
            }
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

async fn download_generated_image(
    page: &Page,
    access_token: &str,
    conversation_id: &str,
    file_ids: &[String],
    sediment_ids: &[String],
) -> Result<(String, String), ImageFailure> {
    for file_id in file_ids {
        let value = page_eval(
            page,
            download_script(access_token, conversation_id, Some(file_id), None),
            EVAL_TIMEOUT,
        )
        .await?;
        if value["status"].as_u64() == Some(200)
            && let Some(b64) = value["b64"].as_str().filter(|text| !text.is_empty())
        {
            let mime = value["mime"].as_str().unwrap_or("image/png").to_string();
            return Ok((b64.to_string(), mime));
        }
    }
    for sediment_id in sediment_ids {
        let value = page_eval(
            page,
            download_script(access_token, conversation_id, None, Some(sediment_id)),
            EVAL_TIMEOUT,
        )
        .await?;
        if value["status"].as_u64() == Some(200)
            && let Some(b64) = value["b64"].as_str().filter(|text| !text.is_empty())
        {
            let mime = value["mime"].as_str().unwrap_or("image/png").to_string();
            return Ok((b64.to_string(), mime));
        }
    }
    Err(ImageFailure::upstream(
        "ChatGPT image generation produced no downloadable file",
    ))
}

async fn open_page(
    cookie: &str,
    storage_init: Option<&str>,
    user_agent: Option<&str>,
    chrome_path: Option<&str>,
) -> Result<Opened, ImageFailure> {
    let browser = cdp::launch_exec(true, chrome_path, &[])
        .await
        .map_err(|error| ImageFailure::upstream(error.message.lines().next().unwrap_or("browser script failed")))?;
    let context = match browser.new_context(user_agent).await {
        Ok(context) => context,
        Err(error) => {
            browser.close().await;
            return Err(ImageFailure::upstream(error.message));
        }
    };
    let page = context.new_page();
    let prepared: Result<(), ImageFailure> = async {
        context
            .add_cookies(&context_cookies(cookie))
            .await
            .map_err(|error| ImageFailure::upstream(error.message.lines().next().unwrap_or("browser script failed")))?;
        if let Some(script) = storage_init {
            page.add_init_script(script)
                .await
                .map_err(|error| ImageFailure::upstream(error.message.lines().next().unwrap_or("browser script failed")))?;
        }
        page.navigate(CHATGPT_WEB_PAGE_URL, PAGE_OPEN_TIMEOUT_MS)
            .await
            .map_err(|error| ImageFailure::upstream(error.message.lines().next().unwrap_or("browser script failed")))?;
        let current = page.url().await;
        require_first_party_url(&current).map_err(ImageFailure::upstream)?;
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

/// Port of generateChatGptWebImage: one image via the logged-in page.
pub(super) async fn generate_image(
    policy: &NetworkPolicy<'_>,
    cookie: &str,
    storage_init: Option<&str>,
    user_agent: Option<&str>,
    chrome_path: Option<&str>,
    prompt: &str,
    size_hint: Option<&str>,
    cancel: Option<&CancellationToken>,
) -> Result<(String, String), ImageFailure> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(ImageFailure::upstream("Request aborted"));
    }
    let opened = open_page(cookie, storage_init, user_agent, chrome_path).await?;
    let result = async {
        ensure_first_party_bridge(&opened.page, policy)
            .await
            .map_err(ImageFailure::upstream)?;
        let initial = run_image_conversation(&opened.page, prompt, size_hint).await?;
        if initial.conversation_id.is_empty() && initial.file_ids.is_empty() && initial.sediment_ids.is_empty() {
            return Err(ImageFailure::upstream(
                "ChatGPT image conversation produced no conversation id",
            ));
        }
        let token_value = page_eval(&opened.page, page_access_token_script().into(), EVAL_TIMEOUT).await?;
        let access_token = token_value
            .as_str()
            .filter(|token| !token.is_empty())
            .ok_or_else(|| ImageFailure::upstream("ChatGPT Web browser session has no access token"))?
            .to_string();
        let ids = if !initial.file_ids.is_empty() || !initial.sediment_ids.is_empty() {
            (initial.file_ids.clone(), initial.sediment_ids.clone())
        } else {
            poll_conversation_images(
                &opened.page,
                &access_token,
                &initial.conversation_id,
                &initial,
                cancel,
            )
            .await?
        };
        download_generated_image(
            &opened.page,
            &access_token,
            &initial.conversation_id,
            &ids.0,
            &ids.1,
        )
        .await
    }
    .await;
    opened.close().await;
    result
}
