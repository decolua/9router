// Grok Web image adapter — conversations/new Imagine turn + assets.grok.com download.
//
// Ported from open-sse/executors/grok-web.js generateMedia({kind:"image"}).
// Node sends this request through wreq-js (Chrome TLS fingerprint) because
// grok.com is Cloudflare-gated; this port uses the shared wreq BoringSSL client
// (open-sse/browser/tls.rs) with the same Chrome emulation profile.

use super::common::*;
use crate::open_sse::browser::tls::{GROK_TLS_USER_AGENT, grok_request};
use crate::open_sse::executors::NetworkPolicy;
use reqwest::{Method, Url};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

const GROK_CHAT_API: &str = "https://grok.com/rest/app-chat/conversations/new";
const IMAGE_TURN_TIMEOUT_MS: u64 = 170000;
const DOWNLOAD_TIMEOUT_MS: u64 = 60000;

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

fn has_cookie_pair(raw: &str, name: &str) -> bool {
    let needle = format!("{name}=");
    let mut search = 0usize;
    while let Some(relative) = raw[search..].find(&needle) {
        let index = search + relative;
        if index == 0 {
            return true;
        }
        let before = raw[..index].trim_end_matches(char::is_whitespace);
        if before.ends_with(';') {
            return true;
        }
        search = index + 1;
    }
    false
}

fn extract_cookie_value(raw: &str, name: &str) -> String {
    let trimmed = strip_cookie_input_prefix(raw);
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains(';') {
        let needle = format!("{name}=");
        let mut search = 0usize;
        while let Some(relative) = trimmed[search..].find(&needle) {
            let index = search + relative;
            let prefix_ok = if index == 0 {
                true
            } else {
                trimmed[..index].trim_end_matches(char::is_whitespace).ends_with(';')
            };
            if prefix_ok {
                let after = &trimmed[index + needle.len()..];
                if let Some(first) = after.chars().next()
                    && !first.is_whitespace()
                {
                    let value: String = after.chars().take_while(|c| !c.is_whitespace()).collect();
                    if !value.is_empty() {
                        return value;
                    }
                }
            }
            search = index + 1;
        }
        return String::new();
    }
    let prefix = format!("{name}=");
    if let Some(rest) = trimmed.strip_prefix(&prefix) {
        return rest.to_owned();
    }
    trimmed
}

fn build_grok_cookie_header(raw: &str) -> String {
    let sso = extract_cookie_value(raw, "sso");
    if sso.is_empty() {
        return String::new();
    }
    let mut parts = vec![format!("sso={sso}")];
    for name in ["sso-rw", "cf_clearance", "__cf_bm"] {
        if has_cookie_pair(raw, name) {
            let value = extract_cookie_value(raw, name);
            if !value.is_empty() {
                parts.push(format!("{name}={value}"));
            }
        }
    }
    parts.join("; ")
}

fn random_string(length: usize, alphanumeric: bool) -> String {
    const ALPHA: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    const LETTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyz";
    let table = if alphanumeric { ALPHA } else { LETTERS };
    let bytes = Uuid::new_v4().into_bytes();
    (0..length)
        .map(|index| table[usize::from(bytes[index % bytes.len()]) % table.len()] as char)
        .collect()
}

fn generate_statsig_id() -> String {
    let bytes = Uuid::new_v4().into_bytes();
    let msg = if bytes[0] < 128 {
        format!(
            "x1:TypeError: Cannot read properties of null (reading 'children[\"{}\"]')",
            random_string(5, true)
        )
    } else {
        format!(
            "x1:TypeError: Cannot read properties of undefined (reading '{}')",
            random_string(10, false)
        )
    };
    encode_base64(msg.as_bytes())
}

fn is_cloudflare_challenge(text: &str) -> bool {
    let low = text.to_lowercase();
    low.contains("just a moment") || low.contains("attention required") || low.contains("cf-mitigated")
}

fn final_chunk(text: &str) -> Option<(String, Value)> {
    let mut found: Option<(String, Value)> = None;
    for line in text.split('\n') {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(outer) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(card) = outer["result"]["response"]["cardAttachment"]["jsonData"].as_str() else {
            continue;
        };
        let Ok(inner) = serde_json::from_str::<Value>(card) else {
            continue;
        };
        let chunk = &inner["image_chunk"];
        if js_truthy(chunk)
            && js_number(&chunk["progress"]) >= 100.0
            && js_truthy(&chunk["imageUrl"])
        {
            found = Some((js_string(&chunk["imageUrl"]), chunk["mimeType"].clone()));
        }
    }
    found
}

pub(super) async fn generate(
    policy: &NetworkPolicy<'_>,
    _model: &str,
    body: &Value,
    account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.trim().is_empty() {
        return fail("prompt is required for media generation");
    }
    let cookie_header = build_grok_cookie_header(&js_or_empty(&account["apiKey"]));
    if cookie_header.is_empty() {
        return fail("Grok Web requires the grok.com Cookie header (sso) pasted into the connection");
    }
    let size_value = &body["size"];
    let size = if js_truthy(size_value) {
        js_string(size_value)
    } else {
        String::new()
    };
    let message = if size.is_empty() {
        format!("Generate an image: {prompt}")
    } else {
        format!("Generate an image ({size}): {prompt}")
    };
    let n = clamped_n(&body["n"], 4.0);
    let mut results = Vec::new();
    for _ in 0..iterations(n) {
        let request_id = Uuid::new_v4().to_string();
        let request_headers = headers(&[
            ("Content-Type", "application/json".into()),
            ("Accept", "text/event-stream".into()),
            ("User-Agent", GROK_TLS_USER_AGENT.into()),
            ("Sec-Ch-Ua", "\"Chromium\";v=\"146\", \"Not(A:Brand\";v=\"24\"".into()),
            ("Sec-Ch-Ua-Mobile", "?0".into()),
            ("Sec-Ch-Ua-Platform", "\"macOS\"".into()),
            ("Origin", "https://grok.com".into()),
            ("Referer", "https://grok.com/".into()),
            ("Browser-Id", request_id.clone()),
            ("x-xai-request-id", request_id.clone()),
            ("x-statsig-id", generate_statsig_id()),
            ("Cookie", cookie_header.clone()),
        ])?;
        let payload = json!({
            "temporary": true,
            "modelName": "grok-4-1-thinking-1129",
            "modelMode": "MODEL_MODE_FAST",
            "message": message,
            "fileAttachments": [],
            "imageAttachments": [],
            "disableSearch": false,
            "enableImageGeneration": true,
            "returnImageBytes": false,
            "returnRawGrokInXaiRequest": false,
            "enableImageStreaming": true,
            "imageGenerationCount": 1,
            "forceConcise": false,
            "toolOverrides": {},
            "enableSideBySide": true,
            "sendFinalMetadata": true,
            "isReasoning": false,
            "disableTextFollowUps": false,
            "disableMemory": true,
            "forceSideBySide": false,
            "isAsyncChat": false,
            "disableSelfHarmShortCircuit": false,
            "deviceEnvInfo": {
                "darkModeEnabled": false,
                "devicePixelRatio": 2,
                "screenWidth": 2056,
                "screenHeight": 1329,
                "viewportWidth": 2056,
                "viewportHeight": 1083,
            },
        });
        let chat_url = Url::parse(GROK_CHAT_API).map_err(|_| problem(400, "invalid URL"))?;
        let turn = tokio::time::timeout(Duration::from_millis(IMAGE_TURN_TIMEOUT_MS), async {
            let response = grok_tls(Method::POST, &chat_url, &request_headers, Some(payload.to_string().as_bytes()), policy)
                .await?;
            Ok::<_, super::common::WebErr>((response.status, String::from_utf8_lossy(&response.body).into_owned()))
        })
        .await;
        let (status, text) = match turn {
            Ok(value) => value?,
            Err(_) => return fail("request timed out"),
        };
        if !(200..300).contains(&status) || is_cloudflare_challenge(&text) {
            let message = if is_cloudflare_challenge(&text) {
                crate::open_sse::browser::tls::CLOUDFLARE_MESSAGE.to_owned()
            } else {
                format!(
                    "grok image request failed: HTTP {status} {}",
                    truncate_chars(&text, 200)
                )
            };
            return fail(message);
        }
        let Some((image_url, mime_value)) = final_chunk(&text) else {
            return fail("grok returned no completed image chunk — prompt may have been moderated or image generation is unavailable for this account");
        };
        let download_url = Url::parse(&format!("https://assets.grok.com/{image_url}"))
            .map_err(|_| problem(400, "invalid image URL"))?;
        let download_headers = headers(&[
            ("User-Agent", GROK_TLS_USER_AGENT.into()),
            ("Referer", "https://grok.com/".into()),
            ("Cookie", cookie_header.clone()),
        ])?;
        let download = tokio::time::timeout(Duration::from_millis(DOWNLOAD_TIMEOUT_MS), async {
            let download = grok_tls(Method::GET, &download_url, &download_headers, None, policy).await?;
            if !(200..300).contains(&download.status) {
                return Err(super::common::WebErr {
                    status: 502,
                    message: format!("image download failed: HTTP {}", download.status),
                });
            }
            Ok::<_, super::common::WebErr>(download.body)
        })
        .await;
        let bytes = match download {
            Ok(value) => value?,
            Err(_) => return fail("request timed out"),
        };
        let mime = if js_truthy(&mime_value) {
            js_string(&mime_value)
        } else {
            "image/jpeg".into()
        };
        results.push(Media::b64(encode_base64(&bytes), Some(mime)));
    }
    Ok(results)
}

/// Grok is Cloudflare-gated: every request needs the Chrome TLS session, not rustls.
async fn grok_tls(
    method: Method,
    url: &Url,
    headers: &reqwest::header::HeaderMap,
    body: Option<&[u8]>,
    policy: &NetworkPolicy<'_>,
) -> WebResult<crate::open_sse::browser::tls::TlsResponse> {
    grok_request(method, url, headers, body, policy)
        .await
        .map_err(|(status, message)| problem(status, message))
}
