use super::common::{
    self, Cancel, CookieJar, HttpRequest, MAX_ERROR_BYTES, MAX_RESPONSE_BYTES, MAX_TEXT_BYTES,
    decode_base64_lenient, decode_jwt, encode_uri_component, js_number, js_slice, js_string,
    js_truthy, number_value,
};
use super::{ErrorKind, Media, MediaRequest, MediaResult, WebError, WebTransport, cancel_of};
use crate::open_sse::lib::NetworkPolicy;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, Response, Url};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const UC_ORIGIN: &str = "https://uncensored.com";
const UC_CLERK_FAPI: &str = "https://clerk.uncensored.com";
const UC_CLERK_JS_VERSION: &str = "5.127.1";
const UC_VIDEO_URL: &str = "https://internal.chatuncensored.ai/image_to_video";
const UC_SIGNED_URL: &str = "https://internal-6.pubyar.com/generate-signed-url";
const POLL_INTERVAL_MS: u64 = 5_000;
const POLL_TIMEOUT_MS: u64 = 300_000;
const UC_DEFAULT_VIDEO_MODEL: &str = "default";
const UA_IMAGE_FETCH: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
const MAX_FETCH_REDIRECTS: usize = 20;

const ASPECTS_STANDARD: &[&str] = &["auto", "16:9", "9:16", "1:1"];
const RESOLUTIONS_STANDARD: &[&str] = &["480p", "720p"];
const SECONDS_5_8: &[u64] = &[5, 8];
const SECONDS_4_8_12: &[u64] = &[4, 8, 12];

#[derive(Clone, Copy)]
struct VideoModelSpec {
    t2v: bool,
    i2v: bool,
    aspects: Option<&'static [&'static str]>,
    resolutions: Option<&'static [&'static str]>,
    seconds: Option<&'static [u64]>,
}

const fn spec(
    aspects: Option<&'static [&'static str]>,
    resolutions: Option<&'static [&'static str]>,
    seconds: Option<&'static [u64]>,
) -> VideoModelSpec {
    VideoModelSpec {
        t2v: true,
        i2v: true,
        aspects,
        resolutions,
        seconds,
    }
}

const EMPTY_SPEC: VideoModelSpec = spec(None, None, None);
const STANDARD_SPEC: VideoModelSpec =
    spec(Some(ASPECTS_STANDARD), Some(RESOLUTIONS_STANDARD), Some(SECONDS_5_8));
const WAN_26_SPEC: VideoModelSpec = spec(Some(ASPECTS_STANDARD), None, Some(SECONDS_5_8));
const SORA_SPEC: VideoModelSpec = spec(None, None, Some(SECONDS_4_8_12));

fn video_model_spec(id: &str) -> Option<VideoModelSpec> {
    Some(match id {
        "default" | "turbo" | "wan-2.2-uncensored-v2" | "wan-2.2-uncensored" => STANDARD_SPEC,
        "wan-2.6" => WAN_26_SPEC,
        "sora-2" | "sora-2-pro" => SORA_SPEC,
        "wan-2.6-ultra"
        | "wan-2.7"
        | "wan-2.7-pro"
        | "wan-2.7-uncensored"
        | "wan-2.7-uncensored-v2"
        | "wan-3.0"
        | "wan-3.0-uncensored"
        | "wan-3.0-uncensored-pro"
        | "grok-imagine-video"
        | "bytedance-seedance-2.0"
        | "seedance-2.0-fast"
        | "seedance-2.0-uncensored"
        | "seedance-2.0-fast-uncensored"
        | "seedance-2.0-mini-uncensored"
        | "seedance-2.0-mini-turbo"
        | "seedance-v1.5-pro-uncensored"
        | "seedance-2.5-uncensored"
        | "seedance-2.5"
        | "vidu-q3-uncensored"
        | "av-gen-v2"
        | "cosmos-predict"
        | "minimax-h3"
        | "happyhorse-1.0"
        | "wan/v2.2-a14b" => EMPTY_SPEC,
        _ => return None,
    })
}

pub(super) fn video_model_known(id: &str) -> bool {
    video_model_spec(id).is_some()
}

struct Session {
    jwt: String,
    uid: String,
    rotated_client: String,
}

struct MintOptions<'a> {
    policy: &'a NetworkPolicy<'a>,
    cancel: &'a Cancel,
}

fn credential_string(credentials: Option<&Value>, key: &str) -> String {
    credentials
        .and_then(|credentials| credentials.get(key))
        .map(|value| {
            if js_truthy(value) {
                js_string(value)
            } else {
                String::new()
            }
        })
        .unwrap_or_default()
}

async fn uc_send(
    method: Method,
    url: &Url,
    headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
    options: &MintOptions<'_>,
) -> Result<Response, WebError> {
    common::send(HttpRequest {
        method,
        url: url.clone(),
        headers,
        body,
        policy: options.policy,
        cancel: Some(options.cancel),
        timeout: None,
        redirects: Some(MAX_FETCH_REDIRECTS),
    })
    .await
}

async fn error_detail(response: Response, cancel: &Cancel) -> String {
    match common::read_text(
        response,
        MAX_ERROR_BYTES,
        "UC response too large",
        Some(cancel),
    )
    .await
    {
        Ok(text) => js_slice(&text, 200),
        Err(_) => String::new(),
    }
}

async fn resolve_clerk_session_id(
    client_jwt: &str,
    cookie_header: &str,
    options: &MintOptions<'_>,
) -> Result<(String, Option<String>), WebError> {
    if let Some(sid) = decode_jwt(client_jwt)
        .and_then(|payload| payload.get("sid").cloned())
        .and_then(|sid| sid.as_str().map(str::to_owned))
        .filter(|sid| !sid.is_empty())
    {
        return Ok((sid, None));
    }
    let url = Url::parse(&format!(
        "{UC_CLERK_FAPI}/v1/client?_clerk_js_version={UC_CLERK_JS_VERSION}"
    ))
    .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let headers = vec![
        ("Cookie".to_owned(), cookie_header.to_owned()),
        ("Origin".to_owned(), UC_ORIGIN.to_owned()),
        ("Referer".to_owned(), format!("{UC_ORIGIN}/")),
        ("Accept".to_owned(), "application/json".to_owned()),
    ];
    let response = uc_send(Method::GET, &url, headers, None, options).await?;
    if !(200..300).contains(&response.status().as_u16()) {
        return Ok((String::new(), None));
    }
    let rotated = common::read_set_cookie(&response, "__client");
    let body = common::read_bytes(
        response,
        MAX_ERROR_BYTES,
        "UC Clerk response too large",
        Some(options.cancel),
    )
    .await
    .ok()
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let payload = body
        .as_ref()
        .and_then(|body| body.get("response"))
        .filter(|value| !value.is_null())
        .or_else(|| {
            body.as_ref()
                .and_then(|body| body.get("client"))
                .filter(|value| !value.is_null())
        })
        .or(body.as_ref());
    let sessions = payload
        .and_then(|payload| payload.get("sessions"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let active = sessions
        .iter()
        .find(|session| session.get("status").and_then(Value::as_str) == Some("active"))
        .or_else(|| sessions.first());
    let sid = active
        .and_then(|session| session.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    Ok((sid, rotated))
}

async fn mint_session(cookie_header: &str, options: &MintOptions<'_>) -> Result<Session, WebError> {
    let jar = CookieJar::from_header(cookie_header);
    let Some(_) = jar.get("__client").filter(|value| !value.is_empty()) else {
        return Err(WebError::with_status(
            401,
            ErrorKind::Auth,
            "UC credential missing the __client cookie — paste the full uncensored.com Cookie header from a logged-in session",
        ));
    };
    let cookie = jar.header();
    let (sid, resolved_rotated) = resolve_clerk_session_id(
        jar.get("__client").unwrap_or_default(),
        &cookie,
        options,
    )
    .await?;
    if sid.is_empty() {
        return Err(WebError::with_status(
            401,
            ErrorKind::Auth,
            "UC Clerk session not found — the __client cookie has no active session. Log in again via Login via Browser",
        ));
    }
    let url = Url::parse(&format!(
        "{UC_CLERK_FAPI}/v1/client/sessions/{}/tokens?_clerk_js_version={UC_CLERK_JS_VERSION}",
        encode_uri_component(&sid)
    ))
    .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let headers = vec![
        (
            "Content-Type".to_owned(),
            "application/x-www-form-urlencoded".to_owned(),
        ),
        ("Origin".to_owned(), UC_ORIGIN.to_owned()),
        ("Referer".to_owned(), format!("{UC_ORIGIN}/")),
        ("Cookie".to_owned(), cookie),
    ];
    let response = uc_send(Method::POST, &url, headers, Some(Vec::new()), options).await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = error_detail(response, options.cancel).await;
        return Err(WebError::with_status(
            status,
            ErrorKind::Upstream,
            format!("UC Clerk token mint failed (HTTP {status}) {detail}"),
        ));
    }
    let rotated_client = common::read_set_cookie(&response, "__client")
        .or(resolved_rotated)
        .unwrap_or_default();
    let body = common::read_bytes(
        response,
        MAX_ERROR_BYTES,
        "UC Clerk response too large",
        Some(options.cancel),
    )
    .await
    .ok()
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let jwt = body
        .as_ref()
        .and_then(|body| body.get("jwt"))
        .and_then(Value::as_str)
        .filter(|jwt| !jwt.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| {
            WebError::with_status(
                502,
                ErrorKind::Upstream,
                "UC Clerk token mint returned no jwt",
            )
        })?;
    let uid = decode_jwt(&jwt)
        .and_then(|payload| payload.get("uid").cloned())
        .and_then(|uid| uid.as_str().map(str::to_owned))
        .unwrap_or_default();
    Ok(Session {
        jwt,
        uid,
        rotated_client,
    })
}

fn with_rotated_client(cookie_header: &str, rotated_client: &str) -> Option<String> {
    if rotated_client.is_empty() {
        return None;
    }
    let mut jar = CookieJar::from_header(cookie_header);
    if jar.get("__client") == Some(rotated_client) {
        return None;
    }
    jar.set("__client".to_owned(), rotated_client.to_owned());
    Some(jar.header())
}

fn auth_headers(jwt: &str) -> Vec<(String, String)> {
    vec![
        ("Authorization".to_owned(), format!("Bearer {jwt}")),
        ("Origin".to_owned(), UC_ORIGIN.to_owned()),
        ("Referer".to_owned(), format!("{UC_ORIGIN}/")),
        ("Content-Type".to_owned(), "application/json".to_owned()),
    ]
}

fn pick_resolution(spec: &VideoModelSpec, resolution: Option<&Value>) -> String {
    let Some(list) = spec.resolutions.filter(|list| !list.is_empty()) else {
        return "480p".to_owned();
    };
    let want = resolution
        .filter(|value| js_truthy(value))
        .map(js_string)
        .unwrap_or_default();
    if list.contains(&want.as_str()) {
        want
    } else {
        list[0].to_owned()
    }
}

fn seconds_for(spec: &VideoModelSpec, duration: Option<&Value>) -> f64 {
    let given = duration.map(js_number).unwrap_or(f64::NAN);
    if given > 0.0 {
        given
    } else {
        spec.seconds
            .and_then(|values| values.first())
            .copied()
            .unwrap_or(5) as f64
    }
}

async fn resolve_image_bytes(
    reference: &str,
    options: &MintOptions<'_>,
) -> Result<Vec<u8>, WebError> {
    if let Some(rest) = reference.strip_prefix("data:") {
        if let Some(semicolon) = rest.find(';') {
            let after = &rest[semicolon + 1..];
            if let Some(data) = after.strip_prefix("base64,") {
                if !data.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                    return Ok(decode_base64_lenient(data));
                }
            }
        }
    }
    if common::is_http_url(reference) {
        let url = Url::parse(reference)
            .map_err(|_| WebError::new(ErrorKind::Upstream, "input image URL is invalid"))?;
        let headers = vec![
            ("Accept".to_owned(), "image/*".to_owned()),
            ("User-Agent".to_owned(), UA_IMAGE_FETCH.to_owned()),
        ];
        let response = uc_send(Method::GET, &url, headers, None, options).await?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(WebError::new(
                ErrorKind::Upstream,
                format!("input image download failed (HTTP {status})"),
            ));
        }
        return common::read_bytes(
            response,
            MAX_RESPONSE_BYTES,
            "input image too large",
            Some(options.cancel),
        )
        .await;
    }
    Ok(decode_base64_lenient(reference))
}

async fn poll_result_url(
    result_url: &str,
    options: &MintOptions<'_>,
    timeout_ms: u64,
) -> Result<(), WebError> {
    let deadline = Instant::now()
        .checked_add(Duration::from_millis(timeout_ms))
        .unwrap_or_else(|| Instant::now() + Duration::from_millis(POLL_TIMEOUT_MS));
    let parsed = Url::parse(result_url).ok();
    while Instant::now() < deadline {
        if options.cancel.is_cancelled() {
            return Err(WebError::new(ErrorKind::Aborted, "aborted"));
        }
        if !options.cancel.sleep(POLL_INTERVAL_MS).await {
            return Err(WebError::new(ErrorKind::Aborted, "aborted"));
        }
        let mut status = 0u16;
        if let Some(url) = &parsed {
            let headers = vec![("Referer".to_owned(), format!("{UC_ORIGIN}/"))];
            match common::send(HttpRequest {
                method: Method::HEAD,
                url: url.clone(),
                headers,
                body: None,
                policy: options.policy,
                cancel: Some(options.cancel),
                timeout: None,
                redirects: Some(MAX_FETCH_REDIRECTS),
            })
            .await
            {
                Ok(response) => status = response.status().as_u16(),
                Err(error) if error.kind() == ErrorKind::Aborted => return Err(error),
                Err(_) => status = 0,
            }
        }
        if status == 200 {
            return Ok(());
        }
        if (400..500).contains(&status) && status != 429 {
            tracing::warn!(
                "UC-WEB result poll got HTTP {status} — continuing until timeout"
            );
        }
    }
    Err(WebError::new(
        ErrorKind::Timeout,
        "UC result did not become available in time",
    ))
}

async fn download_binary(
    result_url: &str,
    options: &MintOptions<'_>,
) -> Result<Media, WebError> {
    let url = Url::parse(result_url)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "UC result URL is invalid"))?;
    let headers = vec![("Referer".to_owned(), format!("{UC_ORIGIN}/"))];
    let response = uc_send(Method::GET, &url, headers, None, options).await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!("UC result download failed (HTTP {status})"),
        ));
    }
    let mime = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .to_owned();
    let mime = if mime.is_empty() {
        "application/octet-stream".to_owned()
    } else {
        mime
    };
    let bytes = common::read_bytes(
        response,
        MAX_RESPONSE_BYTES,
        "UC result download too large",
        Some(options.cancel),
    )
    .await?;
    Ok(Media {
        b64: STANDARD.encode(bytes),
        mime,
        width: None,
        height: None,
    })
}

pub(super) async fn generate_media(
    request: &MediaRequest<'_>,
    transport: &WebTransport<'_>,
) -> Result<MediaResult, WebError> {
    let Some(prompt) = request.prompt.as_str() else {
        return Err(WebError::new(ErrorKind::InvalidRequest, "prompt is required"));
    };
    if prompt.trim().is_empty() {
        return Err(WebError::new(ErrorKind::InvalidRequest, "prompt is required"));
    }
    let policy = NetworkPolicy {
        proxy: transport.proxy,
        ..Default::default()
    };
    let cancel = cancel_of(transport);
    let options = MintOptions {
        policy: &policy,
        cancel: &cancel,
    };
    let cookie_header = credential_string(request.credentials, "apiKey");
    let minted = mint_session(&cookie_header, &options).await?;
    let next_cookie = with_rotated_client(&cookie_header, &minted.rotated_client);
    let updated_api_key = next_cookie.filter(|_| request.credentials.is_some());
    let model_raw = request
        .model
        .filter(|value| js_truthy(value))
        .map(js_string)
        .unwrap_or_else(|| UC_DEFAULT_VIDEO_MODEL.to_owned());
    let Some(spec) = video_model_spec(&model_raw) else {
        return Err(WebError::with_status(
            400,
            ErrorKind::InvalidRequest,
            format!(
                "Unknown UC video model \"{model_raw}\" — see the provider's model list"
            ),
        ));
    };
    let input_image = request
        .images
        .first()
        .filter(|image| !image.is_empty());
    if input_image.is_some() && !spec.i2v {
        return Err(WebError::new(
            ErrorKind::InvalidRequest,
            format!("UC video model \"{model_raw}\" does not accept an input image"),
        ));
    }
    if input_image.is_none() && !spec.t2v {
        return Err(WebError::new(
            ErrorKind::InvalidRequest,
            format!("UC video model \"{model_raw}\" requires an input image"),
        ));
    }
    let seconds = seconds_for(&spec, request.duration);
    let resolution = pick_resolution(&spec, request.resolution);
    let aspect_ratio = if spec.aspects.is_some_and(|aspects| aspects.contains(&"auto")) {
        "auto"
    } else {
        "9:16"
    };
    let num_frames = (seconds * 16.0).round() as i64 + 1;
    let seconds_value = number_value(seconds);
    let mut video_body = json!({
        "prompt": prompt,
        "media_blob_name": null,
        "num_frames": num_frames,
        "frames_per_second": 16,
        "num_inference_steps": 30,
        "guide_scale": 5,
        "shift": 5,
        "aspect_ratio": aspect_ratio,
        "pro_mode": model_raw == "wan-3.0-uncensored-pro",
        "turbo": model_raw == "turbo",
        "resolution": resolution.clone(),
        "sora_resolution": resolution,
        "end_frame_blob_name": null,
        "model": model_raw,
        "seconds": seconds_value.clone(),
        "video_to_video_duration": seconds_value,
        "vdiscount": false,
    });
    if let Some(image_ref) = input_image {
        if minted.uid.is_empty() {
            return Err(WebError::with_status(
                401,
                ErrorKind::Auth,
                "Could not derive the account uid — re-paste the full Cookie header",
            ));
        }
        let bytes = resolve_image_bytes(image_ref, &options).await?;
        let signed_url = Url::parse(UC_SIGNED_URL)
            .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
        let payload = serde_json::to_vec(&json!({
            "content_type": "image/png",
            "user_identifier": minted.uid,
        }))
        .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid JSON payload"))?;
        let response = uc_send(
            Method::POST,
            &signed_url,
            auth_headers(&minted.jwt),
            Some(payload),
            &options,
        )
        .await?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let detail = error_detail(response, &cancel).await;
            return Err(WebError::with_status(
                status,
                ErrorKind::Upstream,
                format!("UC signed-url request failed (HTTP {status}) {detail}"),
            ));
        }
        let signed = common::read_bytes(
            response,
            MAX_ERROR_BYTES,
            "UC signed-url response too large",
            Some(&cancel),
        )
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let signed_url_value = signed
            .as_ref()
            .and_then(|value| value.get("signed_url"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let blob_name = signed
            .as_ref()
            .and_then(|value| value.get("blob_name"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let (Some(signed_url_value), Some(blob_name)) = (signed_url_value, blob_name) else {
            return Err(WebError::new(
                ErrorKind::Upstream,
                "UC signed-url response missing signed_url or blob_name",
            ));
        };
        let put_url = Url::parse(signed_url_value).map_err(|_| {
            WebError::new(ErrorKind::Upstream, "UC signed upload URL is invalid")
        })?;
        let put_headers = vec![("Content-Type".to_owned(), "image/png".to_owned())];
        let put = uc_send(
            Method::PUT,
            &put_url,
            put_headers,
            Some(bytes),
            &options,
        )
        .await?;
        let put_status = put.status().as_u16();
        if !(200..300).contains(&put_status) {
            return Err(WebError::with_status(
                put_status,
                ErrorKind::Upstream,
                format!("UC input-image upload failed (HTTP {put_status})"),
            ));
        }
        video_body["media_blob_name"] = Value::String(blob_name.to_owned());
    }
    let video_url =
        Url::parse(UC_VIDEO_URL).map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let body = serde_json::to_vec(&video_body)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid JSON payload"))?;
    let response = uc_send(
        Method::POST,
        &video_url,
        auth_headers(&minted.jwt),
        Some(body),
        &options,
    )
    .await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = error_detail(response, &cancel).await;
        return Err(WebError::with_status(
            status,
            ErrorKind::Upstream,
            format!("UC video request failed (HTTP {status}) {detail}"),
        ));
    }
    let generated = common::read_bytes(
        response,
        MAX_TEXT_BYTES,
        "UC video response too large",
        Some(&cancel),
    )
    .await
    .ok()
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let result_url = generated
        .as_ref()
        .and_then(|value| value.get("url"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            WebError::new(
                ErrorKind::Upstream,
                "UC video response carried no result url",
            )
        })?
        .to_owned();
    let timeout_ms = generated
        .as_ref()
        .and_then(|value| value.get("timeout_seconds"))
        .map(js_number)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map_or(POLL_TIMEOUT_MS, |value| (value * 1000.0) as u64);
    poll_result_url(&result_url, &options, timeout_ms).await?;
    let media = download_binary(&result_url, &options).await?;
    Ok(MediaResult {
        media: vec![media],
        updated_api_key,
    })
}
