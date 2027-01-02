use super::{Failure, Job, Result};
use crate::open_sse::lib::{NetworkPolicy, client};
use axum::{
    body::Body,
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use reqwest::Url;
use serde_json::Value;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

pub(super) mod vertex;
pub(super) mod web;
const MAX_ERROR_BYTES: usize = 32 * 1024;
type Outcome = (Response, Option<(String, String)>);

const XAI: &str = "https://api.x.ai/v1/videos";
const OPENROUTER: &str = "https://openrouter.ai/api/v1/videos";
const DEADLINE_MS: u64 = 120_000;
const WEB_DEADLINE_MS: u64 = 1_590_000;
// A pre-job rotation gives the next account a fresh fetch window, but one
// request never spans more than this many windows.
const ATTEMPT_WINDOWS: u64 = 3;

fn unavailable() -> Failure {
    Failure(503, "Video upstream unavailable".into())
}

fn failed() -> Failure {
    Failure(502, "Video upstream fetch failed".into())
}

pub(super) fn policy<'a>(cfg: &'a Value, row: &'a Value) -> Result<NetworkPolicy<'a>> {
    let extra = &row["providerSpecificData"];
    let invalid_flag = |v: &Value| !v.is_null() && !v.is_boolean();
    if (!extra.is_null() && !extra.is_object())
        || (!extra["vercelRelayUrl"].is_null() && extra["vercelRelayUrl"] != "")
        || invalid_flag(&cfg["outboundProxyEnabled"])
        || invalid_flag(&extra["connectionProxyEnabled"])
        || (!extra["strictProxy"].is_null() && extra["strictProxy"] != false)
        || ["proxyPoolId", "connectionProxyPoolId"].iter().any(|key| {
            !extra[*key].is_null() && !matches!(extra[*key].as_str(), Some("" | "__none__"))
        })
        || (!extra["proxyPoolIds"].is_null()
            && !extra["proxyPoolIds"].as_array().is_some_and(Vec::is_empty))
    {
        return Err(unavailable());
    }
    let proxy = if extra["connectionProxyEnabled"] == true {
        Some(
            extra["connectionProxyUrl"]
                .as_str()
                .ok_or_else(unavailable)?,
        )
    } else if cfg["outboundProxyEnabled"] == true {
        Some(cfg["outboundProxyUrl"].as_str().ok_or_else(unavailable)?)
    } else {
        None
    };
    if proxy.is_some_and(|url| url.trim().is_empty()) {
        return Err(unavailable());
    }
    Ok(NetworkPolicy {
        proxy,
        ..Default::default()
    })
}

fn fetch_budget() -> Duration {
    let millis = std::env::var("VIDEO_FETCH_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEADLINE_MS);
    Duration::from_millis(millis)
}

fn bounded(window: Duration) -> Instant {
    let now = Instant::now();
    now.checked_add(window)
        .unwrap_or_else(|| now + Duration::from_millis(DEADLINE_MS))
}

pub(super) fn fetch_deadline() -> Instant {
    bounded(fetch_budget())
}

// A pre-job rotation (429/401/403 upstream rejected before creating a job) may
// hand the next account a fresh window, so a rate-limited first account does
// not spend the second account's time. The whole request stays capped at
// ATTEMPT_WINDOWS windows so rotation cannot extend it without bound.
pub(super) fn total_deadline() -> Instant {
    bounded(fetch_budget().saturating_mul(ATTEMPT_WINDOWS as u32))
}

pub(crate) fn web_deadline() -> Instant {
    bounded(Duration::from_millis(WEB_DEADLINE_MS))
}

#[derive(Clone, Copy)]
pub(super) enum Attempt {
    Initial,
    AfterRefresh,
}

fn timed_out(job: &Job, attempt: Attempt) -> Failure {
    if matches!(attempt, Attempt::AfterRefresh) {
        return Failure(
            502,
            format!("[{}] video retry after refresh failed: timeout", job.provider),
        );
    }
    let method = if job.poll { "GET" } else { "POST" };
    Failure(
        408,
        format!("[{}] video {method} aborted: timeout", job.provider),
    )
}

pub(super) async fn send(
    job: &Job,
    headers: &HeaderMap,
    route: &NetworkPolicy<'_>,
    row: &Value,
    deadline: Instant,
    attempt: Attempt,
    recheck: impl std::future::Future<Output = Result<Value>>,
) -> Result<Outcome> {
    if Instant::now() >= deadline {
        return Err(timed_out(job, attempt));
    }
    timeout_at(deadline, dispatch(job, headers, route, row, deadline, attempt, recheck))
        .await
        .map_err(|_| timed_out(job, attempt))?
}

async fn dispatch(
    job: &Job,
    headers: &HeaderMap,
    route: &NetworkPolicy<'_>,
    row: &Value,
    deadline: Instant,
    attempt: Attempt,
    recheck: impl std::future::Future<Output = Result<Value>>,
) -> Result<Outcome> {
    let provider = job.provider.as_str();
    if web::supports(provider) && !job.poll && true {
        let cancel = tokio_util::sync::CancellationToken::new();
        let guard = cancel.clone().drop_guard();
        let result = web::execute(web::WebRequest {
            provider,
            action: &job.target,
            raw_body: &job.body,
            content_type: None,
            credentials: Some(row),
            proxy: route.proxy,
            relay: None,
            no_proxy: None,
            cancel: Some(&cancel),
            browser: Some(web::browser_driver()),
        })
        .await;
        let _ = guard.disarm();
        return result.map(|outcome| {
            let mut response = outcome.response;
            if let Some(rotated) = outcome.updated_api_key {
                response.extensions_mut().insert(web::RotatedApiKey(rotated));
            }
            (response, None)
        }).map_err(std::convert::Into::into);
    }
    let policy = NetworkPolicy { local_origin: None, ..*route };
    let mut credentials;
    let original = row;
    let mut row = row;
    let mut url;
    let mut payload = None;
    if provider == "vertex" {
        let sa = vertex::service_account(row)?;
        credentials = row.clone();
        if let Some(sa) = &sa {
            credentials["projectId"] = Value::String(sa.project_id.clone());
        }
        let (endpoint, data) = vertex::plan(job, &credentials)?;
        if let Some(sa) = sa {
            credentials["accessToken"] = Value::String(vertex::mint(&sa, row, &policy).await?);
        }
        row = &credentials;
        url = Url::parse(&endpoint).map_err(|_| unavailable())?;
        payload = Some(data);
    } else {
        let base = match provider {
            "xai" => XAI,
            "openrouter" => OPENROUTER,
            _ => return Err(unavailable()),
        };
        url = Url::parse(base).map_err(|_| unavailable())?;
        if job.poll || provider == "xai" {
            url.path_segments_mut()
                .map_err(|_| unavailable())?
                .push(&job.target);
        }
    }
    let token = row["accessToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| row["apiKey"].as_str().filter(|_| provider != "vertex"))
        .filter(|s| !s.is_empty())
        .ok_or_else(unavailable)?;
    let endpoint = url.to_string();
    let method = if job.poll && payload.is_none() { reqwest::Method::GET } else { reqwest::Method::POST };
    let request = crate::open_sse::lib::provider_request(method, &url, &policy, true)
        .await.map_err(|_| unavailable())?;
    let mut req = if let Some(payload) = payload {
        request.json(&payload)
    } else if job.poll {
        request
    } else {
        let mut req = request.body(job.body.clone());
        if provider == "openrouter" {
            req = req.header(header::CONTENT_TYPE, "application/json");
        } else if let Some(content) = headers.get(header::CONTENT_TYPE) {
            req = req.header(header::CONTENT_TYPE, content);
        }
        if provider == "xai"
            && let Some(key) = headers.get("idempotency-key")
        {
            req = req.header("idempotency-key", key);
        }
        req
    };
    if provider == "openrouter" {
        req = req
            .header("HTTP-Referer", "https://endpoint-proxy.local")
            .header("X-Title", "Endpoint Proxy");
    }
    let req = req
        .bearer_auth(token)
        .header(header::ACCEPT, "application/json");
    {
        // Recheck direct routes too: a local denial after DNS must not trigger rotation.
        let current = recheck.await.map_err(|_| unavailable())?;
        if current["providerSpecificData"] != original["providerSpecificData"]
            || current["apiKey"] != original["apiKey"]
            || current["accessToken"] != original["accessToken"]
            || current["refreshToken"] != original["refreshToken"]
        {
            return Err(unavailable());
        }
    }
    if Instant::now() >= deadline {
        return Err(timed_out(job, attempt));
    }
    let mut upstream = req.send().await.map_err(|_| failed())?;
    let status = upstream.status();
    if !status.is_success() {
        if !status.is_client_error() && !status.is_server_error() {
            return Err(failed());
        }
        let detail = read_body(&mut upstream, MAX_ERROR_BYTES)
            .await
            .ok()
            .and_then(|bytes| {
                let raw = serde_json::from_slice::<Value>(&bytes).ok()?;
                poll_error_code(&raw, row).map(|code| match code {
                    Value::String(text) => text,
                    _ => code.to_string(),
                })
            })
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(Failure(status.as_u16(), format!("[{provider}] {detail}")));
    }
    let mut bytes = read_body(&mut upstream, super::MAX_BYTES).await?;
    let mut types = upstream.headers().get_all(header::CONTENT_TYPE).iter();
    let mime = match types.next() {
        Some(value) => value.to_str().map_err(|_| failed())?,
        None => "application/json",
    };
    if types.next().is_some() {
        return Err(failed());
    }
    let mime = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut content = mime.as_str();
    let mut created = None;
    if content.starts_with("video/") {
        // Only a bound poll can return bytes without a JSON job identifier.
        if !job.poll || provider == "vertex" || !video_matches(content, &bytes) {
            return Err(failed());
        }
    } else if let Ok(mut raw) = serde_json::from_slice::<Value>(&bytes) {
        if content != "text/plain" {
            content = "application/json";
        }
        if contains_secret(&raw, row)
            || (provider == "vertex" && original["accessToken"] != row["accessToken"]
                && contains_secret(&raw, original))
        {
            return Err(failed());
        }
        let field = if provider == "xai" {
            "request_id"
        } else {
            "id"
        };
        if job.poll
            && provider != "vertex"
            && (!raw.is_object()
                || (raw.get(field).is_some() && raw[field] != job.target.as_str())
                || (raw.get("model").is_some() && raw["model"] != job.model.as_str()))
        {
            return Err(failed());
        }
        let state = raw["status"].as_str().map(str::to_ascii_lowercase);
        // A falsy error is not a failure, including during creation and pending polls.
        let has_error = !raw["error"].is_null()
            && raw["error"] != false
            && raw["error"] != ""
            && raw["error"].as_f64() != Some(0.0);
        let terminal = match state.as_deref() {
            Some("cancelled" | "canceled") => Some("cancelled"),
            Some("expired") => Some("expired"),
            Some("error") => Some("error"),
            Some("failed") => Some("failed"),
            _ if has_error => Some("failed"),
            _ => None,
        };
        let id_field = if provider == "vertex" { "name" } else { field };
        if !job.poll && (terminal.is_none() || !raw[id_field].is_null()) {
            let id = if provider == "vertex" {
                raw["name"]
                    .as_str()
                    .and_then(|name| vertex::created_id(name, &endpoint))
            } else {
                raw[field].as_str().map(str::to_owned)
            }
            .filter(|id| super::valid_id(id))
            .ok_or_else(failed)?;
            // Without an explicit request model, only the upstream can establish the binding.
            let model = raw["model"].as_str().unwrap_or(&job.model);
            if !super::valid_model(model) || (!job.model.is_empty() && model != job.model) {
                return Err(failed());
            }
            created = Some((id, model.to_owned()));
        }
        if provider == "vertex" && job.poll {
            let name = raw["name"].as_str().ok_or_else(failed)?;
            if !vertex::matches_job(name, &job.target) {
                return Err(failed());
            }
        }
        if let Some(state) = terminal {
            // Even a successful HTTP response can carry private upstream diagnostics.
            let mut error = serde_json::json!({"message":"Video generation failed"});
            if let Some(code) = poll_error_code(&raw, row) {
                error["code"] = code;
            }
            raw = serde_json::json!({"status":state,"error":error});
            let id = if job.poll {
                Some(&job.target)
            } else {
                created.as_ref().map(|(id, _)| id)
            };
            if let Some(id) = id {
                raw[field] = Value::String(id.clone());
                if provider == "vertex" {
                    raw["request_id"] = Value::String(id.clone());
                }
            }
        } else if provider == "vertex" {
            raw = vertex::transform(raw);
        }
        let mut filtered = false;
        // Filter result URLs even before completion without changing job status.
        if provider == "xai" && terminal.is_none() {
            if let Some(video) = raw.get_mut("video") {
                for pointer in ["/url", "/file_output/public_url"] {
                    if let Some(url) = video.pointer_mut(pointer)
                        && !url.is_null() && !public_video_url(url, false)
                    {
                        *url = Value::Null;
                        filtered = true;
                    }
                }
            }
        } else if provider == "openrouter" && terminal.is_none()
            && let Some(value) = raw.get_mut("unsigned_urls")
        {
            match value {
                Value::Null => {}
                Value::Array(urls) => {
                    let count = urls.len();
                    urls.retain(|value| public_video_url(value, false));
                    filtered = urls.len() != count;
                }
                _ => {
                    *value = Value::Array(Vec::new());
                    filtered = true;
                }
            }
        } else if provider == "vertex" && raw["status"] == "completed" && terminal.is_none() {
            raw["video"] = Value::Null;
            let videos = raw["videos"].as_array_mut().ok_or_else(failed)?;
            videos.retain_mut(|video| {
                if !public_video_url(&video["url"], true) {
                    video["url"] = Value::Null;
                }
                !video["url"].is_null() || !video["b64_json"].is_null()
            });
            let first = videos.first().cloned().unwrap_or_default();
            raw["video"] = first;
        }
        if provider == "vertex" || terminal.is_some() || filtered {
            bytes.clear();
            let mut limited = LimitedWriter(&mut bytes);
            serde_json::to_writer(&mut limited, &raw).map_err(|_| failed())?;
            if !filtered {
                content = "application/json";
            }
        }
    } else {
        return Err(failed());
    }
    let response = (
        status,
        [
            ("access-control-allow-origin", "*"),
            ("content-type", content),
            ("x-content-type-options", "nosniff"),
            ("cache-control", "no-store"),
        ],
        Body::from(bytes),
    )
        .into_response();
    Ok((response, created))
}

fn public_video_url(value: &Value, allow_storage: bool) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if text.contains(['\\', ' ']) || text.chars().any(char::is_control) {
        return false;
    }
    let Ok(url) = Url::parse(text) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.port() == Some(0) {
        return false;
    }
    match url.scheme() {
        "https" => crate::open_sse::lib::public_proxy_host(&url),
        "gs" if allow_storage => {
            url.port().is_none()
                && url.host_str().is_some_and(|bucket| {
                    !bucket.is_empty() && bucket.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b)
                    })
                })
                && !url.path().trim_matches('/').is_empty()
        }
        _ => false,
    }
}

fn video_matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "video/mp4" | "video/quicktime" => {
            let Some(prefix) = bytes.first_chunk::<16>() else {
                return false;
            };
            let [a, b, c, d, ..] = *prefix;
            let size = u32::from_be_bytes([a, b, c, d]) as usize;
            (16..bytes.len()).contains(&size)
                && size.is_multiple_of(4)
                && bytes[size..].get(4..8).is_some_and(|kind| {
                    matches!(
                        kind,
                        b"moov" | b"mdat" | b"free" | b"wide" | b"skip" | b"sidx"
                    )
                })
                && &prefix[4..8] == b"ftyp"
                && match mime {
                    "video/quicktime" => &prefix[8..12] == b"qt  ",
                    _ => matches!(
                        &prefix[8..12],
                        b"isom"
                            | b"iso2"
                            | b"iso5"
                            | b"iso6"
                            | b"mp41"
                            | b"mp42"
                            | b"avc1"
                            | b"M4V "
                    ),
                }
        }
        "video/webm" => {
            // Check the EBML header and its WebM DocType, not just the container magic.
            let Some(rest) = bytes.strip_prefix(b"\x1a\x45\xdf\xa3") else {
                return false;
            };
            let Some((&size, rest)) = rest.split_first() else {
                return false;
            };
            let doc_type = b"\x42\x82\x84webm";
            (0x80..0xff).contains(&size)
                && rest
                    .split_at_checked(usize::from(size & 0x7f))
                    .is_some_and(|(header, body)| {
                        header.windows(doc_type.len()).any(|w| w == doc_type)
                            && body.starts_with(b"\x18\x53\x80\x67")
                    })
        }
        _ => false,
    }
}

// Vertex duplicates the first video in the normalized response.
struct LimitedWriter<'a>(&'a mut Vec<u8>);

impl std::io::Write for LimitedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() > super::MAX_BYTES.saturating_sub(self.0.len()) {
            return Err(std::io::Error::other("Video response too large"));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

async fn read_body(upstream: &mut reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    if upstream.content_length().is_some_and(|n| n > limit as u64) {
        return Err(failed());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = upstream.chunk().await.map_err(|_| failed())? {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(failed());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn exposed(text: &str, row: &Value) -> bool {
    let matches_secret = |part: &str| {
        ["accessToken", "refreshToken", "apiKey"]
            .iter()
            .filter_map(|k| row[*k].as_str())
            .filter(|s| !s.is_empty())
            .any(|secret| part.contains(secret))
    };
    matches_secret(text)
        || (text.contains('%')
            && url::form_urlencoded::parse(text.as_bytes())
                .any(|(key, value)| matches_secret(&key) || matches_secret(&value)))
}

fn contains_secret(value: &Value, row: &Value) -> bool {
    match value {
        Value::String(s) => exposed(s, row),
        Value::Object(map) => map
            .iter()
            .any(|(k, v)| exposed(k, row) || contains_secret(v, row)),
        Value::Array(items) => items.iter().any(|v| contains_secret(v, row)),
        _ => false,
    }
}

fn poll_error_code(raw: &Value, row: &Value) -> Option<Value> {
    let code = raw["error"].get("code").or_else(|| raw.get("code"))?;
    (allowed_error_code(code) && !exposed(&code.to_string(), row)).then(|| code.clone())
}

pub(super) fn allowed_error_code(code: &Value) -> bool {
    match code {
        Value::String(s) => matches!(
            s.as_str(),
            "invalid_request_error"
                | "invalid_request"
                | "not_found"
                | "rate_limit_exceeded"
                | "insufficient_quota"
                | "content_policy_violation"
                | "content_filter"
                | "moderation_blocked"
                | "generation_failed"
                | "video_generation_failed"
                | "internal_error"
                | "server_error"
                | "timeout"
                | "INVALID_ARGUMENT"
                | "NOT_FOUND"
                | "PERMISSION_DENIED"
                | "RESOURCE_EXHAUSTED"
                | "DEADLINE_EXCEEDED"
                | "INTERNAL"
                | "UNAVAILABLE"
        ),
        Value::Number(n) => matches!(
            n.as_u64(),
            Some(1..=16 | 400..=404 | 408 | 409 | 413 | 422 | 429 | 500..=504)
        ),
        _ => false,
    }
}
