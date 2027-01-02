// Pre-fetch remote image URLs into base64 BEFORE translation, for target
// formats whose upstream providers cannot fetch remote URLs themselves
// (they require inline base64). Runs on the source-format body.
use super::{IMAGE, IMAGE_URL, RequestFormat, text};
use crate::open_sse::executors::NetworkPolicy;
use serde_json::{Value, json};

const MAX_BYTES: usize = 10 * 1024 * 1024;

fn is_remote_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

// Mirrors fetchImageAsBase64(): SSRF-guarded (public-host check + DNS-pinned client,
// no redirects), size-capped, magic-byte verified. Returns the full `data:` URI + mime.
async fn fetch_image(url: &str, policy: &NetworkPolicy<'_>) -> Option<(String, String)> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let fetch = async {
        let parsed = reqwest::Url::parse(url).ok()?;
        if !matches!(parsed.scheme(), "http" | "https")
            || !crate::open_sse::lib::public_proxy_host(&parsed)
        {
            return None;
        }
        let http = crate::open_sse::lib::client(&parsed, policy, false).await.ok()?;
        let mut res = http.get(parsed).send().await.ok()?;
        if !res.status().is_success()
            || res.content_length().is_some_and(|size| size > MAX_BYTES as u64)
        {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if bytes.len() + chunk.len() > MAX_BYTES {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let mime = detect_image_mime(&bytes)?;
        Some((
            format!("data:{mime};base64,{}", STANDARD.encode(&bytes)),
            mime.to_owned(),
        ))
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), fetch)
        .await
        .ok()
        .flatten()
}

fn base64_payload(data_url: &str) -> &str {
    data_url.split_once(',').map_or("", |(_, b)| b)
}

async fn convert_gemini_parts(body: &mut Value, policy: &NetworkPolicy<'_>) -> usize {
    let mut converted = 0;
    for path in ["/contents", "/request/contents"] {
        let Some(turns) = body.pointer_mut(path).and_then(Value::as_array_mut) else {
            continue;
        };
        for turn in turns {
            let Some(parts) = turn.get_mut("parts").and_then(Value::as_array_mut) else {
                continue;
            };
            for part in parts {
                let Some(uri) = part["fileData"]["fileUri"].as_str().map(str::to_owned) else {
                    continue;
                };
                if !is_remote_url(&uri) {
                    continue;
                }
                let Some((data_url, mime)) = fetch_image(&uri, policy).await else {
                    continue;
                };
                if let Some(obj) = part.as_object_mut() {
                    obj.remove("fileData");
                    obj.insert(
                        "inlineData".into(),
                        json!({"mimeType": mime, "data": base64_payload(&data_url)}),
                    );
                }
                converted += 1;
            }
        }
    }
    converted
}

async fn convert_claude_blocks(body: &mut Value, policy: &NetworkPolicy<'_>) -> usize {
    let mut converted = 0;
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return 0;
    };
    for msg in messages {
        let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for block in blocks {
            if text(&block["type"]) != IMAGE || text(&block["source"]["type"]) != "url" {
                continue;
            }
            let Some(url) = block["source"]["url"].as_str().map(str::to_owned) else {
                continue;
            };
            if !is_remote_url(&url) {
                continue;
            }
            let Some((data_url, mime)) = fetch_image(&url, policy).await else {
                continue;
            };
            block["source"] = json!({"type":"base64","media_type":mime,"data":base64_payload(&data_url)});
            converted += 1;
        }
    }
    converted
}

async fn convert_openai_blocks(body: &mut Value, policy: &NetworkPolicy<'_>) -> usize {
    let mut converted = 0;
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return 0;
    };
    for msg in messages {
        let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for block in blocks {
            if text(&block["type"]) != IMAGE_URL {
                continue;
            }
            let as_string = block["image_url"].is_string();
            let url = if as_string {
                block["image_url"].as_str().map(str::to_owned)
            } else {
                block["image_url"]["url"].as_str().map(str::to_owned)
            };
            let Some(url) = url else { continue };
            if !is_remote_url(&url) {
                continue;
            }
            let Some((data_url, _)) = fetch_image(&url, policy).await else {
                continue;
            };
            if as_string {
                block["image_url"] = json!(data_url);
            } else {
                block["image_url"]["url"] = json!(data_url);
            }
            converted += 1;
        }
    }
    converted
}

/// Replace remote image URLs with inline base64 when the target needs it
/// (targets that cannot fetch remote URLs themselves). No-op otherwise, or
/// when the body carries none. Mirrors prefetchRemoteImages() in the JS engine.
pub(crate) async fn remote_images(
    body: &mut Value,
    source: RequestFormat,
    needs_base64: bool,
    policy: &NetworkPolicy<'_>,
) -> usize {
    use RequestFormat::*;
    if !needs_base64 {
        return 0;
    }
    match source {
        Gemini => convert_gemini_parts(body, policy).await,
        Claude => convert_claude_blocks(body, policy).await,
        OpenAi | Responses => convert_openai_blocks(body, policy).await,
    }
}
