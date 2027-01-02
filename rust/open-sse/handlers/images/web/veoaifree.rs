// veoaifree.com free image adapter — WordPress AJAX nano-banana generator.
//
// Ported from open-sse/executors/veoaifree-web.js generateMedia({kind:"image"}):
// fetch the CSRF nonce from the homepage, POST banan-image-generator, split
// comma-separated URLs/base64 parts. No authentication required.

use super::common::*;
use crate::open_sse::executors::NetworkPolicy;
use reqwest::Method;
use serde_json::Value;
use std::time::Duration;
use tokio::sync::Mutex;

const BASE_URL: &str = "https://veoaifree.com";
const AJAX_URL: &str = "https://veoaifree.com/wp-admin/admin-ajax.php";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS: u64 = 30000;

struct Context {
    cookie_header: String,
}

fn jar_set(jar: &mut Vec<(String, String)>, name: String, value: String) {
    if let Some(entry) = jar.iter_mut().find(|(key, _)| key.as_str() == name.as_str()) {
        entry.1 = value;
    } else {
        jar.push((name, value));
    }
}

fn merge_set_cookies(context: &mut Context, response: &reqwest::Response) {
    let lines = set_cookies(response);
    if lines.is_empty() {
        return;
    }
    let mut jar: Vec<(String, String)> = Vec::new();
    for part in context.cookie_header.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(eq) = trimmed.find('=')
            && eq > 0
        {
            jar_set(&mut jar, trimmed[..eq].to_owned(), trimmed[eq + 1..].to_owned());
        }
    }
    for line in lines {
        let pair = line.split(';').next().unwrap_or("").trim();
        if let Some(eq) = pair.find('=')
            && eq > 0
        {
            let value = &pair[eq + 1..];
            if !value.is_empty() {
                jar_set(&mut jar, pair[..eq].trim().to_owned(), value.to_owned());
            }
        }
    }
    context.cookie_header = jar
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
}

async fn session_fetch(
    context: &Mutex<Context>,
    method: Method,
    url: &str,
    extra: Vec<(&str, String)>,
    body: Option<String>,
    policy: &NetworkPolicy<'_>,
) -> WebResult<reqwest::Response> {
    let cookie = context.lock().await.cookie_header.clone();
    let mut pairs: Vec<(&str, String)> = vec![
        ("User-Agent", USER_AGENT.to_owned()),
        ("Referer", format!("{BASE_URL}/")),
    ];
    pairs.extend(extra);
    let mut request_headers = headers(&pairs)?;
    if !cookie.is_empty() && !request_headers.contains_key("cookie") {
        add_header(&mut request_headers, "Cookie", &cookie)?;
    }
    let response = send(
        method,
        url,
        request_headers,
        body,
        policy,
        Duration::from_millis(FETCH_TIMEOUT_MS),
    )
    .await
    .map_err(|error| super::common::WebErr {
        status: 502,
        message: if error.message == "request timed out" {
            "veoaifree request timed out".into()
        } else {
            error.message
        },
    })?;
    let mut guard = context.lock().await;
    merge_set_cookies(&mut guard, &response);
    Ok(response)
}

fn find_nonce(html: &str) -> Option<String> {
    let needle = "nonce\":\"";
    let mut search = 0usize;
    while let Some(relative) = html[search..].find(needle) {
        let start = search + relative + needle.len();
        let value: String = html[start..]
            .chars()
            .take_while(|ch| ch.is_ascii_digit() || ('a'..='f').contains(ch))
            .collect();
        if !value.is_empty() {
            return Some(value);
        }
        search += relative + 1;
    }
    None
}

async fn fetch_nonce(context: &Mutex<Context>, policy: &NetworkPolicy<'_>) -> WebResult<String> {
    let response = session_fetch(context, Method::GET, BASE_URL, vec![], None, policy).await?;
    let html = read_text_limited(response, 32 * 1024 * 1024).await?;
    find_nonce(&html).ok_or_else(|| super::common::WebErr {
        status: 502,
        message: "failed to extract CSRF nonce from veoaifree.com (site layout changed or rate limited)".into(),
    })
}

async fn post_ajax(
    context: &Mutex<Context>,
    policy: &NetworkPolicy<'_>,
    nonce: &str,
    params: Vec<(&str, String)>,
) -> WebResult<String> {
    let mut pairs: Vec<(&str, String)> = vec![
        ("action", "veo_video_generator".into()),
        ("nonce", nonce.to_owned()),
    ];
    pairs.extend(params);
    let body = pairs
        .iter()
        .map(|(key, value)| format!("{}={}", form_encode(key), form_encode(value)))
        .collect::<Vec<_>>()
        .join("&");
    let response = session_fetch(
        context,
        Method::POST,
        AJAX_URL,
        vec![
            ("Content-Type", "application/x-www-form-urlencoded".into()),
            ("Origin", BASE_URL.into()),
        ],
        Some(body),
        policy,
    )
    .await?;
    read_text_limited(response, 32 * 1024 * 1024).await
}

fn map_aspect_ratio(size: &str, prefix: &str) -> String {
    let value = size.to_lowercase();
    if value.contains("9:16") || value.contains("portrait") {
        format!("{prefix}_PORTRAIT")
    } else if value.contains("1:1") || value.contains("square") {
        format!("{prefix}_SQUARE")
    } else {
        format!("{prefix}_LANDSCAPE")
    }
}

pub(super) async fn generate(
    policy: &NetworkPolicy<'_>,
    _model: &str,
    body: &Value,
    _account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.trim().is_empty() {
        return fail("prompt is required");
    }
    let context = Mutex::new(Context {
        cookie_header: String::new(),
    });
    let nonce = fetch_nonce(&context, policy).await?;
    let size = js_or_empty(&body["size"]);
    let aspect = map_aspect_ratio(&size, "IMAGE_ASPECT_RATIO");
    let result = post_ajax(
        &context,
        policy,
        &nonce,
        vec![
            ("promptIMG", prompt.to_owned()),
            ("totalVariationsIMG", "1".into()),
            ("aspectRatioIMG", aspect),
            ("actionType", "banan-image-generator".into()),
        ],
    )
    .await?;
    let trimmed = result.trim();
    let low = trimmed.to_lowercase();
    if trimmed.is_empty() || trimmed == "0" || low.contains("error") {
        return fail(format!(
            "veoaifree image generation failed: {}",
            truncate_chars(trimmed, 120)
        ));
    }
    let results = trimmed
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            let low = part.to_lowercase();
            if low.starts_with("http://") || low.starts_with("https://") {
                Media::url(part.to_owned())
            } else {
                Media::b64(part.to_owned(), Some("image/png".into()))
            }
        })
        .collect();
    Ok(results)
}
