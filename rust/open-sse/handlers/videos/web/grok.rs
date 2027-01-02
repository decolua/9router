use super::common::{
    MAX_RESPONSE_BYTES, build_grok_cookie_header, js_number, js_slice,
    js_string, js_truthy, number_value, random_chars, random_uuid,
};
use super::{ErrorKind, Media, MediaRequest, MediaResult, WebError, WebTransport, cancel_of};
use crate::open_sse::lib::NetworkPolicy;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, Url};
use serde_json::{Value, json};
use std::time::Duration;

const GROK_CHAT_API: &str = "https://grok.com/rest/app-chat/conversations/new";
const GROK_ASSETS: &str = "https://assets.grok.com/";
use crate::open_sse::browser::tls::GROK_TLS_USER_AGENT;
// Grok Imagine free tier renders 480p; paid quota keys may accept 720p.
const GROK_VIDEO_RESOLUTION: &str = "480p";
const VIDEO_TURN_TIMEOUT_MS: u64 = 300_000;
const DOWNLOAD_TIMEOUT_MS: u64 = 120_000;

/// Grok video headers are plain pairs; the TLS helper needs a request header map.
fn header_map(pairs: &[(String, String)]) -> Result<reqwest::header::HeaderMap, WebError> {
    let mut map = reqwest::header::HeaderMap::new();
    for (name, value) in pairs {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| WebError::new(ErrorKind::InvalidRequest, "invalid request header"))?;
        let mut value = reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| WebError::new(ErrorKind::InvalidRequest, "invalid request header"))?;
        value.set_sensitive(true);
        map.insert(name, value);
    }
    Ok(map)
}
const MAX_SCAN_DEPTH: usize = 128;

fn is_aspect_ratio(value: &str) -> bool {
    let Some((left, right)) = value.split_once(':') else {
        return false;
    };
    let digits = |part: &str| {
        (1..=2).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    digits(left) && digits(right)
}

fn build_video_payload(prompt: &str, size: Option<&Value>, duration: Option<&Value>) -> Value {
    let size_text = size.filter(|value| js_truthy(value)).map(js_string).unwrap_or_default();
    let aspect_ratio = if is_aspect_ratio(&size_text) {
        size_text
    } else {
        "16:9".to_owned()
    };
    let duration_value = duration
        .map(js_number)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(number_value)
        .unwrap_or_else(|| json!(6));
    json!({
        "modelName": "imagine-video-gen",
        "message": format!("{prompt} --mode=custom"),
        "enableImageStreaming": true,
        "enableSideBySide": true,
        "sendFinalMetadata": true,
        "responseMetadata": {
            "experiments": [],
            "modelConfigOverride": {"modelMap": {}},
        },
        "mediaGenInput": {
            "textToVideo": {
                "prompt": prompt,
                "aspectRatio": aspect_ratio,
                "duration": duration_value,
                "resolutionName": GROK_VIDEO_RESOLUTION,
            }
        },
        "kind": "CONVERSATION_KIND_IMAGINE",
    })
}

fn is_mp4_url(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let mut offset = 0;
    while let Some(index) = lower[offset..].find(".mp4") {
        let end = offset + index + 4;
        let rest = &lower[end..];
        if rest.is_empty()
            || rest.starts_with('?')
            || rest.starts_with('#')
            || (rest == "\n" || rest == "\r" || rest == "\r\n")
        {
            return true;
        }
        offset = end;
    }
    false
}

fn visit_video_urls(value: &Value, found: &mut Vec<String>, depth: usize) {
    if found.len() > 8 || depth > MAX_SCAN_DEPTH {
        return;
    }
    match value {
        Value::String(text) => {
            if is_mp4_url(text) {
                found.push(text.clone());
                return;
            }
            let trimmed = text.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    visit_video_urls(&parsed, found, depth + 1);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                visit_video_urls(item, found, depth + 1);
            }
        }
        Value::Object(map) => {
            for item in map.values() {
                visit_video_urls(item, found, depth + 1);
            }
        }
        _ => {}
    }
}

fn find_grok_video_url(text: &str) -> Option<String> {
    let mut found = Vec::new();
    for line in text.split('\n') {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(event) = serde_json::from_str::<Value>(trimmed) {
            visit_video_urls(&event, &mut found, 0);
        }
    }
    found.pop()
}

fn random_bool() -> bool {
    (uuid::Uuid::new_v4().as_bytes()[0] & 1) == 0
}

fn generate_statsig_id() -> String {
    let message = if random_bool() {
        format!(
            "x1:TypeError: Cannot read properties of null (reading 'children[\"{}\"]')",
            random_chars(5, true)
        )
    } else {
        format!(
            "x1:TypeError: Cannot read properties of undefined (reading '{}')",
            random_chars(10, false)
        )
    };
    STANDARD.encode(message.as_bytes())
}

fn is_cloudflare_challenge(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("just a moment")
        || lower.contains("attention required")
        || lower.contains("cf-mitigated")
}

fn credential_cookie(credentials: Option<&Value>) -> String {
    credentials
        .and_then(|credentials| credentials.get("apiKey"))
        .map(|value| {
            if js_truthy(value) {
                js_string(value)
            } else {
                String::new()
            }
        })
        .unwrap_or_default()
}

pub(super) async fn generate_media(
    request: &MediaRequest<'_>,
    transport: &WebTransport<'_>,
) -> Result<MediaResult, WebError> {
    let Some(prompt) = request.prompt.as_str() else {
        return Err(WebError::new(
            ErrorKind::InvalidRequest,
            "prompt is required for media generation",
        ));
    };
    if prompt.trim().is_empty() {
        return Err(WebError::new(
            ErrorKind::InvalidRequest,
            "prompt is required for media generation",
        ));
    }
    let raw_cookie = credential_cookie(request.credentials);
    let cookie_header = build_grok_cookie_header(&raw_cookie);
    if cookie_header.is_empty() {
        return Err(WebError::new(
            ErrorKind::Auth,
            "Grok Web requires the grok.com Cookie header (sso) pasted into the connection",
        ));
    }
    let policy = NetworkPolicy {
        proxy: transport.proxy,
        ..Default::default()
    };
    let cancel = cancel_of(transport);
    cancel.check("aborted")?;
    let request_id = random_uuid();
    let payload = build_video_payload(prompt, request.size, request.duration);
    let body = serde_json::to_vec(&payload)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid JSON payload"))?;
    let headers = vec![
        ("Content-Type".to_owned(), "application/json".to_owned()),
        ("Accept".to_owned(), "text/event-stream".to_owned()),
        ("User-Agent".to_owned(), GROK_TLS_USER_AGENT.to_owned()),
        (
            "Sec-Ch-Ua".to_owned(),
            "\"Chromium\";v=\"146\", \"Not(A:Brand\";v=\"24\"".to_owned(),
        ),
        ("Sec-Ch-Ua-Mobile".to_owned(), "?0".to_owned()),
        ("Sec-Ch-Ua-Platform".to_owned(), "\"macOS\"".to_owned()),
        ("Origin".to_owned(), "https://grok.com".to_owned()),
        ("Referer".to_owned(), "https://grok.com/".to_owned()),
        ("Browser-Id".to_owned(), request_id.clone()),
        ("x-xai-request-id".to_owned(), request_id),
        ("x-statsig-id".to_owned(), generate_statsig_id()),
        ("Cookie".to_owned(), cookie_header.clone()),
    ];
    let chat_url = Url::parse(GROK_CHAT_API)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let turn = cancel
        .timed(
            Duration::from_millis(VIDEO_TURN_TIMEOUT_MS),
            "grok video request timed out",
            async {
                let response = crate::open_sse::browser::tls::request(
                    Method::POST, &chat_url, &header_map(&headers)?, Some(&body), &policy,
                )
                .await
                .map_err(|error| WebError::new(ErrorKind::Upstream, error.message))?;
                if response.body.len() > MAX_RESPONSE_BYTES {
                    return Err(WebError::new(ErrorKind::Upstream, "grok response too large"));
                }
                Ok::<_, WebError>((response.status, String::from_utf8_lossy(&response.body).into_owned()))
            },
        )
        .await??;
    let (status, text) = turn;
    if !(200..300).contains(&status) || is_cloudflare_challenge(&text) {
        let message = if is_cloudflare_challenge(&text) {
            crate::open_sse::browser::tls::CLOUDFLARE_MESSAGE.to_owned()
        } else {
            format!(
                "grok video request failed: HTTP {status} {}",
                js_slice(&text, 200)
            )
        };
        return Err(WebError::new(ErrorKind::Upstream, message));
    }
    let Some(video_url) = find_grok_video_url(&text) else {
        tracing::warn!("GROK-WEB video response contained no video URL");
        return Err(WebError::new(
            ErrorKind::Upstream,
            "grok returned no video asset — quota may be exhausted (1 video/day) or the prompt was moderated",
        ));
    };
    let download_url = if video_url.starts_with("http") {
        video_url
    } else {
        format!("{GROK_ASSETS}{video_url}")
    };
    let download_url = Url::parse(&download_url)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "video download URL is invalid"))?;
    let download_headers = vec![
        ("User-Agent".to_owned(), GROK_TLS_USER_AGENT.to_owned()),
        ("Referer".to_owned(), "https://grok.com/".to_owned()),
        ("Cookie".to_owned(), cookie_header),
    ];
    let bytes = cancel
        .timed(
            Duration::from_millis(DOWNLOAD_TIMEOUT_MS),
            "grok video download timed out",
            async {
                let response = crate::open_sse::browser::tls::request(
                    Method::GET, &download_url, &header_map(&download_headers)?, None, &policy,
                )
                .await
                .map_err(|error| WebError::new(ErrorKind::Upstream, error.message))?;
                if !(200..300).contains(&response.status) {
                    return Err(WebError::new(
                        ErrorKind::Upstream,
                        format!("video download failed: HTTP {}", response.status),
                    ));
                }
                if response.body.len() > MAX_RESPONSE_BYTES {
                    return Err(WebError::new(ErrorKind::Upstream, "video download too large"));
                }
                Ok::<_, WebError>(response.body)
            },
        )
        .await??;
    tracing::info!("GROK-WEB video generation completed (1 item(s))");
    Ok(MediaResult {
        media: vec![Media {
            b64: STANDARD.encode(bytes),
            mime: "video/mp4".to_owned(),
            width: None,
            height: None,
        }],
        updated_api_key: None,
    })
}
