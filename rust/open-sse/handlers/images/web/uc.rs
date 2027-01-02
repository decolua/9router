// UC (uncensored.com) web image adapter — Clerk session mint + /v2/image-gen.
//
// Ported from open-sse/executors/uc-web.js generateMedia({kind:"image"}):
// __client cookie → Clerk session id → 60s __session JWT → image-gen →
// HEAD poll of the pre-determined result URL → binary download.

use super::common::*;
use crate::open_sse::executors::NetworkPolicy;
use base64::Engine as _;
use reqwest::Method;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const UC_ORIGIN: &str = "https://uncensored.com";
const UC_CLERK_FAPI: &str = "https://clerk.uncensored.com";
const UC_CLERK_JS_VERSION: &str = "5.127.1";
const UC_IMAGE_URL: &str = "https://internal.chatuncensored.ai/v2/image-gen";
const POLL_INTERVAL_MS: u64 = 5000;
const POLL_TIMEOUT_MS: u64 = 300000;

const UC_IMAGE_MODE: &str = "dev";
const UC_MODERATION_MODE: &str = "SUPER_LIGHT";
const UC_COUNTRY: &str = "US";
const UC_DEFAULT_IMAGE_MODEL: &str = "seedream-v4.5";

// aspect_ratio → pixel size accepted by /v2/image-gen for the generic models.
const UC_ASPECT_SIZES: [(&str, &str, &str); 10] = [
    ("1:1", "1024", "1024"),
    ("16:9", "1024", "576"),
    ("9:16", "576", "1024"),
    ("4:3", "1024", "768"),
    ("3:4", "768", "1024"),
    ("3:2", "1152", "768"),
    ("2:3", "768", "1152"),
    ("4:5", "896", "1120"),
    ("5:4", "1120", "896"),
    ("21:9", "1344", "576"),
];

struct ImageModelSpec {
    upstream: Option<&'static str>,
    aspects: &'static [&'static str],
    resolutions: &'static [&'static str],
}

const NO_RESOLUTIONS: &[&str] = &[];

pub(super) fn image_model_known(id: &str) -> bool {
    image_model_spec(id).is_some()
}

fn image_model_spec(id: &str) -> Option<ImageModelSpec> {
    let (upstream, aspects, resolutions): (Option<&'static str>, &'static [&'static str], &'static [&'static str]) =
        match id {
            "seedream-v4.5" => (None, &["1:1", "16:9", "9:16", "4:3", "3:4"], NO_RESOLUTIONS),
            "seedream-v5" => (None, &["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "seedream-v5-flash" => (
                None,
                &["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"],
                &["1k", "1.5k", "2k"],
            ),
            "nano-banana-pro-ultra" => (
                None,
                &["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
                &["4k", "8k"],
            ),
            "nano-banana-pro" => (
                None,
                &["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
                &["1k", "2k", "4k"],
            ),
            "nano-banana" => (
                None,
                &["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "5:4", "4:5", "21:9"],
                NO_RESOLUTIONS,
            ),
            "nano-banana-2" => (
                None,
                &["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
                &["1k", "2k", "4k"],
            ),
            "gpt-image" => (None, &["1:1", "2:3", "3:2"], NO_RESOLUTIONS),
            "gpt-image-2" => (
                None,
                &["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
                NO_RESOLUTIONS,
            ),
            "gpt-image-2.5-flare" => (
                None,
                &["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "2:1", "1:2", "3:1", "1:3", "9:21"],
                NO_RESOLUTIONS,
            ),
            "gpt-image-2.5-sunburst" => (
                None,
                &["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "2:1", "1:2", "3:1", "1:3", "9:21"],
                NO_RESOLUTIONS,
            ),
            "wan-2.6" => (None, &["1:1", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "wan-2.6-image" => (Some("wan-2.6"), &["1:1", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "wan-2.7-text-to-image" => (None, &["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "wan-2.7-text-to-image-pro" => (None, &["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "prefect-pony-xl" => (None, &["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], NO_RESOLUTIONS),
            "1.0" => (None, &[], NO_RESOLUTIONS),
            "1.1" => (None, &[], NO_RESOLUTIONS),
            "1.2" => (None, &[], NO_RESOLUTIONS),
            "2.0" => (None, &[], NO_RESOLUTIONS),
            "flux-2-max" => (None, &[], NO_RESOLUTIONS),
            "SDXL" => (None, &[], NO_RESOLUTIONS),
            "realism" => (None, &[], NO_RESOLUTIONS),
            "realism-2" => (None, &[], NO_RESOLUTIONS),
            "z-image-turbo" => (None, &[], NO_RESOLUTIONS),
            _ => return None,
        };
    Some(ImageModelSpec {
        upstream,
        aspects,
        resolutions,
    })
}

struct Aspect {
    aspect_ratio: String,
    width: Option<&'static str>,
    height: Option<&'static str>,
}

fn aspect_for(size: &str, allowed: &[&str]) -> Aspect {
    let allowed_list = if allowed.is_empty() { None } else { Some(allowed) };
    let dims = |aspect: &str| -> Option<(&'static str, &'static str)> {
        UC_ASPECT_SIZES
            .into_iter()
            .find(|(name, _, _)| *name == aspect)
            .map(|(_, width, height)| (width, height))
    };
    let make = |aspect: &str| -> Option<Aspect> {
        if let Some(list) = allowed_list
            && !list.contains(&aspect)
        {
            return None;
        }
        let (width, height) = dims(aspect)?;
        Some(Aspect {
            aspect_ratio: aspect.to_owned(),
            width: Some(width),
            height: Some(height),
        })
    };
    if let Some(direct) = make(size) {
        return direct;
    }
    if size.contains('x') {
        let mut parts = size.split('x');
        let width = js_number(&Value::String(parts.next().unwrap_or("").to_owned()));
        let height = js_number(&Value::String(parts.next().unwrap_or("").to_owned()));
        if width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0 {
            let mut best: Option<&'static str> = None;
            let mut best_delta = f64::INFINITY;
            for (aspect, image_width, image_height) in UC_ASPECT_SIZES {
                if let Some(list) = allowed_list
                    && !list.contains(&aspect)
                {
                    continue;
                }
                let target = image_width.parse::<f64>().unwrap_or(0.0) / image_height.parse::<f64>().unwrap_or(1.0);
                let delta = (target - width / height).abs();
                if delta < best_delta {
                    best_delta = delta;
                    best = Some(aspect);
                }
            }
            if let Some(best) = best
                && let Some((image_width, image_height)) = dims(best)
            {
                return Aspect {
                    aspect_ratio: best.to_owned(),
                    width: Some(image_width),
                    height: Some(image_height),
                };
            }
        }
    }
    let fallback = allowed_list
        .and_then(|list| list.first().copied())
        .unwrap_or("1:1");
    let (width, height) = dims(fallback).unwrap_or(("", ""));
    Aspect {
        aspect_ratio: fallback.to_owned(),
        width: (!width.is_empty()).then_some(width),
        height: (!height.is_empty()).then_some(height),
    }
}

fn jar_get<'a>(jar: &'a [(String, String)], name: &str) -> Option<&'a str> {
    jar.iter().find(|(key, _)| key.as_str() == name).map(|(_, value)| value.as_str())
}

fn jar_set(jar: &mut Vec<(String, String)>, name: String, value: String) {
    if let Some(entry) = jar.iter_mut().find(|(key, _)| key.as_str() == name.as_str()) {
        entry.1 = value;
    } else {
        jar.push((name, value));
    }
}

fn parse_cookie_jar(header: &str) -> Vec<(String, String)> {
    let mut jar: Vec<(String, String)> = Vec::new();
    for part in header.split(';') {
        let Some(eq) = part.find('=') else {
            continue;
        };
        let name = part[..eq].trim();
        if name.is_empty() {
            continue;
        }
        jar_set(&mut jar, name.to_owned(), part[eq + 1..].trim().to_owned());
    }
    jar
}

fn cookie_header_of(jar: &[(String, String)]) -> String {
    jar.iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn decode_jwt(token: &str) -> Option<Value> {
    let encoded = token.split('.').nth(1)?;
    let standard = encoded.replace('-', "+").replace('_', "/");
    let padding = (4 - standard.len() % 4) % 4;
    let padded = format!("{standard}{}", "=".repeat(padding));
    let bytes = base64::engine::general_purpose::STANDARD.decode(padded.as_bytes()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

struct ClerkSession {
    jwt: String,
    uid: String,
    rotated_client: String,
}

async fn resolve_clerk_session_id(
    client_jwt: &str,
    clerk_headers: &[(&str, String)],
    policy: &NetworkPolicy<'_>,
) -> WebResult<(String, String)> {
    if let Some(sid) = decode_jwt(client_jwt)
        .and_then(|value| value["sid"].as_str().filter(|sid| !sid.is_empty()).map(str::to_owned))
    {
        return Ok((sid, String::new()));
    }
    let url = format!("{UC_CLERK_FAPI}/v1/client?_clerk_js_version={UC_CLERK_JS_VERSION}");
    let response = send(
        Method::GET,
        &url,
        headers(clerk_headers)?,
        None,
        policy,
        Duration::from_secs(60),
    )
    .await?;
    if !response.status().is_success() {
        return Ok((String::new(), String::new()));
    }
    let lines = set_cookies(&response);
    let rotated_client = set_cookie_value(&lines, "__client");
    let bytes = read_limited(response, 4 * 1024 * 1024).await.unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let payload = if !body["response"].is_null() {
        &body["response"]
    } else if !body["client"].is_null() {
        &body["client"]
    } else {
        &body
    };
    let sessions = payload["sessions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let active = sessions
        .iter()
        .find(|session| (*session)["status"].as_str() == Some("active"))
        .or_else(|| sessions.first());
    let sid = active
        .and_then(|session| session["id"].as_str())
        .unwrap_or_default()
        .to_owned();
    Ok((sid, rotated_client))
}

async fn mint_session(cookie_header: &str, policy: &NetworkPolicy<'_>) -> WebResult<ClerkSession> {
    let jar = parse_cookie_jar(cookie_header);
    let client = match jar_get(&jar, "__client") {
        Some(client) if !client.is_empty() => client.to_owned(),
        _ => {
            return err(
                401,
                "UC credential missing the __client cookie — paste the full uncensored.com Cookie header from a logged-in session",
            );
        }
    };
    let clerk_headers = [
        ("Cookie", cookie_header_of(&jar)),
        ("Origin", UC_ORIGIN.to_owned()),
        ("Referer", format!("{UC_ORIGIN}/")),
        ("Accept", "application/json".into()),
    ];
    let (sid, resolved_rotated) = resolve_clerk_session_id(&client, &clerk_headers, policy).await?;
    if sid.is_empty() {
        return err(
            401,
            "UC Clerk session not found — the __client cookie has no active session. Log in again via Login via Browser",
        );
    }
    let url = format!(
        "{UC_CLERK_FAPI}/v1/client/sessions/{}/tokens?_clerk_js_version={UC_CLERK_JS_VERSION}",
        encode_uri_component(&sid)
    );
    let token_headers = headers(&[
        ("Content-Type", "application/x-www-form-urlencoded".into()),
        ("Origin", UC_ORIGIN.into()),
        ("Referer", format!("{UC_ORIGIN}/")),
        ("Cookie", cookie_header_of(&jar)),
    ])?;
    let response = send(
        Method::POST,
        &url,
        token_headers,
        Some(String::new()),
        policy,
        Duration::from_secs(60),
    )
    .await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = read_text_limited(response, 1024 * 1024)
            .await
            .map(|text| truncate_chars(&text, 200))
            .unwrap_or_default();
        return err(status, format!("UC Clerk token mint failed (HTTP {status}) {detail}"));
    }
    let lines = set_cookies(&response);
    let rotated = set_cookie_value(&lines, "__client");
    let rotated_client = if rotated.is_empty() { resolved_rotated } else { rotated };
    let bytes = read_limited(response, 4 * 1024 * 1024).await.unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let jwt = body["jwt"]
        .as_str()
        .filter(|jwt| !jwt.is_empty())
        .ok_or_else(|| super::common::WebErr {
            status: 502,
            message: "UC Clerk token mint returned no jwt".into(),
        })?
        .to_owned();
    let uid = decode_jwt(&jwt)
        .and_then(|value| value["uid"].as_str().map(str::to_owned))
        .unwrap_or_default();
    Ok(ClerkSession {
        jwt,
        uid,
        rotated_client,
    })
}

fn with_rotated_client(cookie_header: &str, rotated_client: &str) -> String {
    if rotated_client.is_empty() {
        return String::new();
    }
    let mut jar = parse_cookie_jar(cookie_header);
    if jar_get(&jar, "__client") == Some(rotated_client) {
        return String::new();
    }
    jar_set(&mut jar, "__client".into(), rotated_client.to_owned());
    cookie_header_of(&jar)
}

async fn poll_result_url(url: &str, policy: &NetworkPolicy<'_>) -> WebResult<()> {
    let deadline = Instant::now() + Duration::from_millis(POLL_TIMEOUT_MS);
    let request_headers = headers(&[("Referer", format!("{UC_ORIGIN}/"))])?;
    while Instant::now() < deadline {
        sleep_ms(POLL_INTERVAL_MS).await;
        let status = match follow(
            Method::HEAD,
            url,
            request_headers.clone(),
            policy,
            Duration::from_secs(60),
        )
        .await
        {
            Ok(response) => response.status().as_u16(),
            Err(_) => 0,
        };
        if status == 200 {
            return Ok(());
        }
    }
    fail("UC result did not become available in time")
}

async fn download_binary(url: &str, policy: &NetworkPolicy<'_>) -> WebResult<Media> {
    let request_headers = headers(&[("Referer", format!("{UC_ORIGIN}/"))])?;
    let response = follow(
        Method::GET,
        url,
        request_headers,
        policy,
        Duration::from_secs(120),
    )
    .await?;
    if !response.status().is_success() {
        return fail(format!(
            "UC result download failed (HTTP {})",
            response.status().as_u16()
        ));
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let first = content_type.split(';').next().unwrap_or("");
    let mime = if first.is_empty() {
        "application/octet-stream".to_owned()
    } else {
        first.to_owned()
    };
    let bytes = read_limited(response, 128 * 1024 * 1024).await?;
    Ok(Media::b64(encode_base64(&bytes), Some(mime)))
}

pub(super) async fn generate(
    policy: &NetworkPolicy<'_>,
    model: &str,
    body: &Value,
    account: &Value,
) -> WebResult<Vec<Media>> {
    let prompt = body["prompt"].as_str().unwrap_or_default();
    if prompt.trim().is_empty() {
        return fail("prompt is required");
    }
    let cookie_header = js_or_empty(&account["apiKey"]);
    let session = mint_session(&cookie_header, policy).await?;
    // Node mutates credentials.apiKey when Clerk rotates __client; the
    // rotated value is computed here but only caller wiring can persist it.
    let rotated = with_rotated_client(&cookie_header, &session.rotated_client);
    let _uid = &session.uid;
    let auth = headers(&[
        ("Authorization", format!("Bearer {}", session.jwt)),
        ("Origin", UC_ORIGIN.into()),
        ("Referer", format!("{UC_ORIGIN}/")),
        ("Content-Type", "application/json".into()),
    ])?;
    let image_model = if model.is_empty() { UC_DEFAULT_IMAGE_MODEL } else { model };
    let Some(spec) = image_model_spec(image_model) else {
        return err(
            400,
            format!("Unknown UC image model \"{image_model}\" — see the provider's model list"),
        );
    };
    let size = js_or_empty(&body["size"]).trim().to_owned();
    let aspect = aspect_for(&size, spec.aspects);
    let mut payload = object(vec![
        ("prompt", json!(prompt)),
        ("mode", json!(UC_IMAGE_MODE)),
        ("model_version", json!(spec.upstream.map_or(image_model, |value| value))),
        ("m_n_user", json!(true)),
        ("moderationMode", json!(UC_MODERATION_MODE)),
        ("country", json!(UC_COUNTRY)),
        ("vdiscount", json!(false)),
        ("aspect_ratio", json!(aspect.aspect_ratio)),
    ]);
    if let (Some(width), Some(height)) = (aspect.width, aspect.height)
        && let Some(map) = payload.as_object_mut()
    {
        map.insert("imageWidth".into(), json!(width));
        map.insert("imageHeight".into(), json!(height));
    }
    if !spec.resolutions.is_empty() {
        let want = js_or_empty(&body["resolution"]).to_lowercase();
        let resolution = if spec.resolutions.contains(&want.as_str()) {
            want
        } else {
            spec.resolutions[0].to_owned()
        };
        if let Some(map) = payload.as_object_mut() {
            map.insert("resolution".into(), json!(resolution));
        }
    }
    let response = send(
        Method::POST,
        UC_IMAGE_URL,
        auth,
        Some(payload.to_string()),
        policy,
        Duration::from_secs(120),
    )
    .await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = read_text_limited(response, 1024 * 1024)
            .await
            .map(|text| truncate_chars(&text, 200))
            .unwrap_or_default();
        return err(status, format!("UC image request failed (HTTP {status}) {detail}"));
    }
    let bytes = read_limited(response, 4 * 1024 * 1024).await.unwrap_or_default();
    let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let result_url = json["url"].as_str().unwrap_or_default();
    if result_url.is_empty() {
        return fail("UC image response carried no result url");
    }
    poll_result_url(result_url, policy).await?;
    let mut media = download_binary(result_url, policy).await?;
    // Node persists the rotated Clerk cookie in place after a successful call.
    if rotated != cookie_header {
        media.rotated_api_key = Some(rotated);
    }
    Ok(vec![media])
}
