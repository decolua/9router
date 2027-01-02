use super::common::{
    self, Cancel, HttpRequest, MAX_TEXT_BYTES, TimeoutSpec, js_string, js_truthy,
};
use super::{ErrorKind, Media, MediaRequest, MediaResult, WebError, WebTransport, cancel_of};
use crate::open_sse::lib::NetworkPolicy;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, Response, Url, header::LOCATION};
use std::net::IpAddr;
use std::time::Duration;

const BASE_URL: &str = "https://veoaifree.com";
const AJAX_URL: &str = "https://veoaifree.com/wp-admin/admin-ajax.php";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const POLL_INTERVAL_MS: u64 = 20_000;
const MAX_POLLS: usize = 30;
const FETCH_TIMEOUT_MS: u64 = 30_000;
const ARTIFACT_MAX_BYTES: usize = 100 * 1024 * 1024;
const ARTIFACT_MAX_REDIRECTS: usize = 3;
const ARTIFACT_READY_MAX_ATTEMPTS: usize = 12;
const ARTIFACT_READY_RETRY_INTERVAL_MS: u64 = 5_000;
const RETRYABLE_ARTIFACT_STATUSES: [u16; 4] = [202, 404, 409, 425];
const MAX_SESSION_REDIRECTS: usize = 20;
const VIDEO_ASPECT_PREFIX: &str = "VIDEO_ASPECT_RATIO";

struct Context<'a> {
    cookie_header: String,
    policy: &'a NetworkPolicy<'a>,
    cancel: Cancel,
}

struct ArtifactError {
    error: WebError,
    retryable: bool,
}

impl ArtifactError {
    fn fatal(error: WebError) -> Self {
        Self {
            error,
            retryable: false,
        }
    }

    fn retryable(error: WebError) -> Self {
        Self {
            error,
            retryable: true,
        }
    }
}

fn parse_jar(cookie_header: &str) -> Vec<(String, String)> {
    let mut jar: Vec<(String, String)> = Vec::new();
    for part in cookie_header.split(';').filter(|part| !part.is_empty()) {
        let trimmed = part.trim();
        let Some(eq) = trimmed.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let name = trimmed[..eq].to_owned();
        let value = trimmed[eq + 1..].to_owned();
        if let Some(slot) = jar.iter_mut().find(|(key, _)| *key == name) {
            slot.1 = value;
        } else {
            jar.push((name, value));
        }
    }
    jar
}

fn merge_set_cookies(context: &mut Context<'_>, response: &Response) {
    let cookies = common::set_cookies(response);
    if cookies.is_empty() {
        return;
    }
    let mut jar = parse_jar(&context.cookie_header);
    for cookie in cookies {
        let pair = cookie.split(';').next().unwrap_or_default().trim();
        let Some(eq) = pair.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let name = pair[..eq].trim();
        let value = &pair[eq + 1..];
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if let Some(slot) = jar.iter_mut().find(|(key, _)| key == name) {
            slot.1 = value.to_owned();
        } else {
            jar.push((name.to_owned(), value.to_owned()));
        }
    }
    context.cookie_header = jar
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
}

async fn session_send(
    context: &mut Context<'_>,
    method: Method,
    url: &Url,
    extra_headers: Vec<(&str, String)>,
    body: Option<Vec<u8>>,
    redirects: Option<usize>,
) -> Result<Response, WebError> {
    let mut headers: Vec<(String, String)> = vec![
        ("User-Agent".to_owned(), USER_AGENT.to_owned()),
        ("Referer".to_owned(), format!("{BASE_URL}/")),
    ];
    for (name, value) in extra_headers {
        if let Some(slot) = headers
            .iter_mut()
            .find(|(existing, _)| existing.eq_ignore_ascii_case(name))
        {
            slot.1 = value;
        } else {
            headers.push((name.to_owned(), value));
        }
    }
    let has_cookie = headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("cookie"));
    if !context.cookie_header.is_empty() && !has_cookie {
        headers.push(("Cookie".to_owned(), context.cookie_header.clone()));
    }
    let timeout = TimeoutSpec {
        duration: Duration::from_millis(FETCH_TIMEOUT_MS),
        message: "veoaifree request timed out",
    };
    let response = common::send(HttpRequest {
        method,
        url: url.clone(),
        headers,
        body,
        policy: context.policy,
        cancel: Some(&context.cancel),
        timeout: Some(timeout),
        redirects,
    })
    .await?;
    merge_set_cookies(context, &response);
    Ok(response)
}

async fn fetch_nonce(context: &mut Context<'_>) -> Result<String, WebError> {
    let url = Url::parse(BASE_URL).map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let response = session_send(
        context,
        Method::GET,
        &url,
        Vec::new(),
        None,
        Some(MAX_SESSION_REDIRECTS),
    )
    .await?;
    let html = common::read_text(
        response,
        MAX_TEXT_BYTES,
        "veoaifree page too large",
        Some(&context.cancel),
    )
    .await?;
    extract_nonce(&html).ok_or_else(|| {
        WebError::new(
            ErrorKind::Upstream,
            "failed to extract CSRF nonce from veoaifree.com (site layout changed or rate limited)",
        )
    })
}

fn extract_nonce(html: &str) -> Option<String> {
    const MARKER: &str = "nonce\":\"";
    let mut offset = 0;
    while let Some(index) = html[offset..].find(MARKER) {
        let start = offset + index + MARKER.len();
        let rest = &html[start..];
        let end = rest
            .find(|ch: char| !(ch.is_ascii_digit() || ('a'..='f').contains(&ch)))
            .unwrap_or(rest.len());
        if end > 0 && rest[end..].starts_with('"') {
            return Some(rest[..end].to_owned());
        }
        offset = start;
    }
    None
}

fn form_body(nonce: &str, params: &[(&str, &str)]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("action", "veo_video_generator");
    serializer.append_pair("nonce", nonce);
    for (key, value) in params {
        serializer.append_pair(*key, *value);
    }
    serializer.finish()
}

async fn post_ajax(
    context: &mut Context<'_>,
    nonce: &str,
    params: &[(&str, &str)],
) -> Result<String, WebError> {
    let url = Url::parse(AJAX_URL).map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let body = form_body(nonce, params).into_bytes();
    let response = session_send(
        context,
        Method::POST,
        &url,
        vec![
            (
                "Content-Type",
                "application/x-www-form-urlencoded".to_owned(),
            ),
            ("Origin", BASE_URL.to_owned()),
        ],
        Some(body),
        Some(MAX_SESSION_REDIRECTS),
    )
    .await?;
    common::read_text(
        response,
        MAX_TEXT_BYTES,
        "veoaifree response too large",
        Some(&context.cancel),
    )
    .await
}

fn map_aspect_ratio(size: &str, prefix: &str) -> String {
    let value = size.to_ascii_lowercase();
    if value.contains("9:16") || value.contains("portrait") {
        format!("{prefix}_PORTRAIT")
    } else if value.contains("1:1") || value.contains("square") {
        format!("{prefix}_SQUARE")
    } else {
        format!("{prefix}_LANDSCAPE")
    }
}

fn video_aspect(size: Option<&serde_json::Value>) -> String {
    let value = size
        .filter(|value| js_truthy(value))
        .map(js_string)
        .unwrap_or_default();
    map_aspect_ratio(&value, VIDEO_ASPECT_PREFIX)
}

fn is_private_address(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 169 && b == 254)
                || (a == 192 && b == 0 && c == 0)
        }
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return is_private_address(&IpAddr::V4(mapped));
            }
            let first = ip.segments()[0];
            ip.is_loopback()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
        }
    }
}

async fn assert_public_host(url: &Url) -> Result<(), ArtifactError> {
    let Some(host) = url.host_str() else {
        return Err(ArtifactError::fatal(WebError::new(
            ErrorKind::Upstream,
            "artifact host could not be resolved",
        )));
    };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if is_private_address(&ip) {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                "artifact host is a blocked address",
            )));
        }
        return Ok(());
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let resolved = tokio::net::lookup_host((bare, port)).await.map_err(|_| {
        ArtifactError::fatal(WebError::new(
            ErrorKind::Upstream,
            "artifact host could not be resolved",
        ))
    })?;
    let mut any = false;
    for address in resolved {
        any = true;
        if is_private_address(&address.ip()) {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                "artifact host resolves to a blocked address",
            )));
        }
    }
    if !any {
        return Err(ArtifactError::fatal(WebError::new(
            ErrorKind::Upstream,
            "artifact host could not be resolved",
        )));
    }
    Ok(())
}

async fn download_artifact(
    context: &mut Context<'_>,
    artifact_url: &str,
) -> Result<Vec<u8>, ArtifactError> {
    let mut current = Url::parse(artifact_url).map_err(|_| {
        ArtifactError::fatal(WebError::new(ErrorKind::Upstream, "Invalid artifact URL"))
    })?;
    for redirect in 0..=ARTIFACT_MAX_REDIRECTS {
        if current.scheme() != "https" {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                "artifact URL must use HTTPS",
            )));
        }
        assert_public_host(&current).await?;
        let response = session_send(
            context,
            Method::GET,
            &current,
            Vec::new(),
            None,
            None,
        )
        .await
        .map_err(ArtifactError::fatal)?;
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    ArtifactError::fatal(WebError::new(
                        ErrorKind::Upstream,
                        "artifact redirect is missing a destination",
                    ))
                })?;
            let next = current.join(location).map_err(|_| {
                ArtifactError::fatal(WebError::new(ErrorKind::Upstream, "Invalid artifact URL"))
            })?;
            if redirect == ARTIFACT_MAX_REDIRECTS {
                return Err(ArtifactError::fatal(WebError::new(
                    ErrorKind::Upstream,
                    "artifact exceeded the redirect limit",
                )));
            }
            current = next;
            continue;
        }
        if RETRYABLE_ARTIFACT_STATUSES.contains(&status) {
            return Err(ArtifactError::retryable(WebError::new(
                ErrorKind::Upstream,
                "artifact not available yet",
            )));
        }
        if !(200..300).contains(&status) {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                format!("artifact download failed (HTTP {status})"),
            )));
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if content_type != "video/mp4" && content_type != "application/octet-stream" {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                format!("artifact returned unsupported content type ({content_type})"),
            )));
        }
        let cancel = context.cancel.clone();
        let buffer = common::read_bytes(
            response,
            ARTIFACT_MAX_BYTES,
            "artifact exceeds 100MB limit",
            Some(&cancel),
        )
        .await
        .map_err(ArtifactError::fatal)?;
        if buffer.len() < 12 || &buffer[4..8] != b"ftyp" {
            return Err(ArtifactError::fatal(WebError::new(
                ErrorKind::Upstream,
                "artifact is not a valid MP4 file",
            )));
        }
        return Ok(buffer);
    }
    Err(ArtifactError::fatal(WebError::new(
        ErrorKind::Upstream,
        "artifact exceeded the redirect limit",
    )))
}

async fn download_artifact_with_retry(
    context: &mut Context<'_>,
    artifact_url: &str,
) -> Result<Vec<u8>, WebError> {
    let mut last = None;
    for _ in 0..ARTIFACT_READY_MAX_ATTEMPTS {
        match download_artifact(context, artifact_url).await {
            Ok(buffer) => return Ok(buffer),
            Err(error) => {
                if !error.retryable {
                    return Err(error.error);
                }
                last = Some(error.error);
                if !context
                    .cancel
                    .sleep(ARTIFACT_READY_RETRY_INTERVAL_MS)
                    .await
                {
                    return Err(WebError::new(ErrorKind::Aborted, "aborted"));
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| {
        WebError::new(ErrorKind::Timeout, "artifact did not become available in time")
    }))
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
    let mut context = Context {
        cookie_header: String::new(),
        policy: &policy,
        cancel,
    };
    let nonce = fetch_nonce(&mut context).await?;
    let aspect = video_aspect(request.size);
    let generated = post_ajax(
        &mut context,
        &nonce,
        &[
            ("prompt", prompt),
            ("totalVariations", "1"),
            ("aspectRatio", aspect.as_str()),
            ("actionType", "full-video-generate"),
        ],
    )
    .await?;
    let scene_data = generated.trim();
    if scene_data.is_empty()
        || scene_data == "0"
        || scene_data.to_lowercase().contains("error")
    {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!(
                "veoaifree video submit failed: {}",
                common::js_slice(scene_data, 120)
            ),
        ));
    }
    for poll in 0..MAX_POLLS {
        context.cancel.check("aborted")?;
        if !context.cancel.sleep(POLL_INTERVAL_MS).await {
            return Err(WebError::new(ErrorKind::Aborted, "aborted"));
        }
        let polled = post_ajax(
            &mut context,
            &nonce,
            &[
                ("sceneData", scene_data),
                ("actionType", "final-video-results"),
            ],
        )
        .await?;
        let polled = polled.trim();
        if polled.is_empty() || polled == "0" || polled.to_lowercase().contains("error") {
            continue;
        }
        let url = polled
            .split(|ch| ch == ',' || ch == '\n')
            .map(str::trim)
            .find(|part| common::is_http_url(part));
        let Some(url) = url else {
            continue;
        };
        let buffer = download_artifact_with_retry(&mut context, url).await?;
        tracing::info!("VEOAI-FREE video ready after {} poll(s)", poll + 1);
        return Ok(MediaResult {
            media: vec![Media {
                b64: STANDARD.encode(buffer),
                mime: "video/mp4".to_owned(),
                width: None,
                height: None,
            }],
            updated_api_key: None,
        });
    }
    Err(WebError::new(
        ErrorKind::Timeout,
        "veoaifree video generation timed out after 10 minutes",
    ))
}
