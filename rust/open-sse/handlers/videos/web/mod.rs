//! Executor-driven video providers (web sessions / browser automation).
//!
//! Mirrors `handleVideoProxyCore`'s executor branch plus `generateMedia` for
//! `veoaifree-web`, `uc-web`, `grok-web` and `muse-web`. A create request makes
//! exactly one upstream task, polls that same task, and returns a completed
//! `video.generation` JSON object embedding the MP4 as a base64 data URL.
//!
//! Integration:
//! - declare `pub(super) mod web;` in `open-sse/handlers/videos/mod.rs`.
//! - route the four provider ids to `web::execute(...)` from the video handler;
//!   nothing in the module touches the database, key auth, or account rotation.

mod browser;
mod common;
mod grok;
mod muse;
mod muse_dom;
mod muse_session;
mod uc;
mod veoaifree;

pub(crate) use browser::{BrowserContext, BrowserDriver, CdpBrowserDriver};

use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use common::{Cancel, js_truthy, sanitize_secrets};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ErrorKind {
    InvalidRequest,
    Auth,
    Quota,
    Upstream,
    Timeout,
    Aborted,
}

#[derive(Clone, Debug)]
pub(crate) struct WebError {
    status: Option<u16>,
    kind: ErrorKind,
    message: String,
}

impl WebError {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            status: None,
            kind,
            message: message.into(),
        }
    }

    pub(crate) fn with_status(
        status: u16,
        kind: ErrorKind,
        message: impl Into<String>,
    ) -> Self {
        Self {
            status: Some(status),
            kind,
            message: message.into(),
        }
    }

    pub(crate) fn http_status(&self) -> u16 {
        self.status.unwrap_or(502)
    }

    pub(crate) fn kind(&self) -> ErrorKind {
        self.kind
    }

    pub(crate) fn message(&self) -> &str {
        &self.message
    }

    pub(crate) fn into_message(self) -> String {
        self.message
    }

    fn at_boundary(self, provider: &str, credentials: Option<&Value>) -> Self {
        let raw = if self.message.is_empty() {
            "video generation failed"
        } else {
            self.message.as_str()
        };
        Self {
            status: Some(self.status.unwrap_or(502)),
            kind: self.kind,
            message: format!("[{provider}] {}", sanitize_secrets(raw, credentials)),
        }
    }
}

impl std::fmt::Display for WebError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for WebError {}

impl From<WebError> for crate::sse::Failure {
    fn from(error: WebError) -> Self {
        crate::sse::Failure(error.http_status(), error.message)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Media {
    pub b64: String,
    pub mime: String,
    pub width: Option<u64>,
    pub height: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct MediaResult {
    pub media: Vec<Media>,
    pub updated_api_key: Option<String>,
}

pub(crate) struct WebTransport<'a> {
    pub proxy: Option<&'a str>,
    pub relay: Option<&'a str>,
    pub no_proxy: Option<&'a str>,
    pub cancel: Option<&'a CancellationToken>,
    pub browser: Option<&'a dyn BrowserDriver>,
}

pub(crate) struct MediaRequest<'a> {
    pub provider: &'a str,
    pub prompt: &'a Value,
    pub size: Option<&'a Value>,
    pub model: Option<&'a Value>,
    pub duration: Option<&'a Value>,
    pub resolution: Option<&'a Value>,
    pub images: &'a [String],
    pub n: usize,
    pub credentials: Option<&'a Value>,
}

pub(crate) struct WebRequest<'a> {
    pub provider: &'a str,
    pub action: &'a str,
    pub raw_body: &'a [u8],
    /// Present for parity with `videoCore`; executor-driven JSON parsing is body-only.
    pub content_type: Option<&'a str>,
    pub credentials: Option<&'a Value>,
    pub proxy: Option<&'a str>,
    pub relay: Option<&'a str>,
    pub no_proxy: Option<&'a str>,
    pub cancel: Option<&'a CancellationToken>,
    pub browser: Option<&'a dyn BrowserDriver>,
}

/// Cookie rotated in place by a web executor; persisted by the video route.
#[derive(Clone, Debug)]
pub(crate) struct RotatedApiKey(pub(crate) String);

pub(crate) struct Outcome {
    pub response: Response,
    /// Set when a rotating cookie (`uc-web` `__client`) changed during the call.
    pub updated_api_key: Option<String>,
}

/// Process-wide browser driver (one Chrome per isolation key).
pub(crate) fn browser_driver() -> &'static CdpBrowserDriver {
    static DRIVER: std::sync::OnceLock<CdpBrowserDriver> = std::sync::OnceLock::new();
    DRIVER.get_or_init(CdpBrowserDriver::new)
}

pub(crate) const PROVIDERS: [&str; 4] = ["veoaifree-web", "uc-web", "grok-web", "muse-web"];

pub(crate) fn supports(provider: &str) -> bool {
    PROVIDERS.contains(&provider)
}

/// Providers that never select a connection or return `x-9router-connection-id`.
pub(crate) fn is_no_auth(provider: &str) -> bool {
    provider == "veoaifree-web"
}

pub(crate) fn accepts_action(provider: &str, action: &str) -> bool {
    supports(provider) && matches!(action, "generations" | "edits")
}

/// Validate web video model ids against the registry and the executor table.
pub(crate) fn validate_model(provider: &str, model: &str) -> Result<(), WebError> {
    if !supports(provider) {
        return Err(WebError::with_status(
            400,
            ErrorKind::InvalidRequest,
            format!("Provider '{provider}' does not support video generation"),
        ));
    }
    if model.is_empty() {
        return Ok(());
    }
    let known = crate::open_sse::providers::model_matches(provider, model, "video")
        || (provider == "uc-web" && uc::video_model_known(model));
    if !known {
        return Err(WebError::with_status(
            400,
            ErrorKind::InvalidRequest,
            format!(
                "[{provider}] Unknown video model \"{model}\" — see the provider's model list"
            ),
        ));
    }
    Ok(())
}

pub(crate) fn sanitize_credentials(text: &str, credentials: Option<&Value>) -> String {
    sanitize_secrets(text, credentials)
}

fn invalid(provider: &str, message: &str) -> WebError {
    WebError::with_status(
        400,
        ErrorKind::InvalidRequest,
        format!("[{provider}] {message}"),
    )
}

fn image_refs(parsed: &Value) -> Vec<String> {
    let selected = parsed
        .get("image")
        .filter(|value| !value.is_null())
        .or_else(|| parsed.get("image_url").filter(|value| !value.is_null()));
    let mut values = Vec::new();
    match selected {
        Some(Value::Array(items)) => values.extend(items.iter().cloned()),
        Some(value) => values.push(value.clone()),
        None => {}
    }
    for key in ["images", "image_urls"] {
        if let Some(Value::Array(items)) = parsed.get(key) {
            values.extend(items.iter().cloned());
        }
    }
    values
        .into_iter()
        .filter_map(|value| match value {
            Value::String(text) if !text.is_empty() => Some(text),
            _ => None,
        })
        .collect()
}

pub(crate) async fn generate_media(
    request: MediaRequest<'_>,
    transport: &WebTransport<'_>,
) -> Result<MediaResult, WebError> {
    match request.provider {
        "veoaifree-web" => veoaifree::generate_media(&request, transport).await,
        "uc-web" => uc::generate_media(&request, transport).await,
        "grok-web" => grok::generate_media(&request, transport).await,
        "muse-web" => muse::generate_media(&request, transport).await,
        provider => Err(WebError::with_status(
            400,
            ErrorKind::InvalidRequest,
            format!("Provider '{provider}' does not support video generation"),
        )),
    }
}

/// Executor-driven create path (`executeExecutorDrivenVideo` in `videoCore.js`).
/// `raw_body` must already have its provider prefix stripped like the Node handler.
pub(crate) async fn execute(request: WebRequest<'_>) -> Result<Outcome, WebError> {
    let provider = request.provider;
    if !supports(provider) {
        return Err(WebError::with_status(
            400,
            ErrorKind::InvalidRequest,
            format!("Provider '{provider}' does not support video generation"),
        ));
    }
    if !accepts_action(provider, request.action) {
        return Err(invalid(
            provider,
            &format!(
                "video supports 'generations' and 'edits' only (got '{}')",
                request.action
            ),
        ));
    }
    let raw_text = String::from_utf8_lossy(request.raw_body);
    let parsed: Value = serde_json::from_str(&raw_text)
        .map_err(|_| invalid(provider, "invalid video request body"))?;
    let null = Value::Null;
    let prompt = parsed.get("prompt").unwrap_or(&null);
    if !js_truthy(prompt) {
        return Err(invalid(provider, "video request requires a prompt"));
    }
    let size = parsed.get("size");
    let model = parsed.get("model");
    let resolution = parsed.get("resolution");
    let duration = parsed
        .get("seconds")
        .filter(|value| !value.is_null())
        .or_else(|| parsed.get("duration").filter(|value| !value.is_null()));
    let images = image_refs(&parsed);
    let transport = WebTransport {
        proxy: request.proxy,
        relay: request.relay,
        no_proxy: request.no_proxy,
        cancel: request.cancel,
        browser: request.browser,
    };
    let result = generate_media(
        MediaRequest {
            provider,
            prompt,
            size,
            model,
            duration,
            resolution,
            images: &images,
            n: 1,
            credentials: request.credentials,
        },
        &transport,
    )
    .await
    .map_err(|error| error.at_boundary(provider, request.credentials))?;
    let Some(media) = result.media.into_iter().next() else {
        return Err(WebError::new(
            ErrorKind::Upstream,
            "video generation returned no media",
        )
        .at_boundary(provider, request.credentials));
    };
    Ok(Outcome {
        response: success_response(provider, parsed.get("model").unwrap_or(&null), media),
        updated_api_key: result.updated_api_key,
    })
}

fn success_response(provider: &str, model: &Value, media: Media) -> Response {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let model_value = if js_truthy(model) {
        model.clone()
    } else {
        Value::String(provider.to_owned())
    };
    let mime = if media.mime.is_empty() {
        "video/mp4"
    } else {
        media.mime.as_str()
    };
    let mut video = serde_json::Map::new();
    video.insert(
        "url".to_owned(),
        json!(format!("data:{mime};base64,{}", media.b64)),
    );
    if let Some(width) = media.width.filter(|width| *width > 0) {
        video.insert("width".to_owned(), json!(width));
    }
    if let Some(height) = media.height.filter(|height| *height > 0) {
        video.insert("height".to_owned(), json!(height));
    }
    let body = json!({
        "id": format!("video-{provider}-{now_ms}"),
        "object": "video.generation",
        "created": now_ms / 1000,
        "model": model_value,
        "status": "completed",
        "video": Value::Object(video),
    });
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        ],
        serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_owned()),
    )
        .into_response()
}

pub(super) fn cancel_of(transport: &WebTransport<'_>) -> Cancel {
    Cancel::from_option(transport.cancel)
}
