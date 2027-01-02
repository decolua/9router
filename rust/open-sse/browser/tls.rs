//! Chrome TLS/JA3 impersonation for grok.com (Node parity: wreq-js, profile chrome_146).
//!
//! Cloudflare Enterprise rejects the rustls handshake even with valid cookies, so every
//! Grok request must go through BoringSSL with a Chrome emulation profile instead.

use super::BrowserError;
use crate::open_sse::lib::NetworkPolicy;
use reqwest::Url;
use std::sync::OnceLock;
use wreq_util::{Emulation, EmulationOS, EmulationOption};

/// Must match the UA that earned the pasted cf_clearance cookie.
pub(crate) const GROK_TLS_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

/// Surfaced whenever Grok answers with a Cloudflare interstitial page.
pub(crate) const CLOUDFLARE_MESSAGE: &str = "Grok returned a Cloudflare challenge — re-copy the full Cookie header (with cf_clearance) from a logged-in grok.com browser on this machine";

pub(crate) struct TlsResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

fn browser_error(status: u16, message: impl Into<String>) -> BrowserError {
    BrowserError { status, message: message.into() }
}

fn builder() -> wreq::ClientBuilder {
    // chrome_137 is the closest shipped profile to the 155 UA Node pins.
    let emulation = EmulationOption::builder()
        .emulation(Emulation::Chrome137)
        .emulation_os(EmulationOS::MacOS)
        .build();
    wreq::Client::builder()
        .emulation(emulation)
        .redirect(wreq::redirect::Policy::limited(20))
        .timeout(std::time::Duration::from_secs(120))
}

// Cached so HTTP/2 settings stay stable across a Grok turn.
fn plain() -> wreq::Client {
    static CLIENT: OnceLock<wreq::Client> = OnceLock::new();
    CLIENT
        .get_or_init(|| builder().build().unwrap_or_else(|_| wreq::Client::new()))
        .clone()
}

fn proxied(policy: &NetworkPolicy<'_>) -> Result<Option<wreq::Client>, BrowserError> {
    // A relay worker terminates TLS itself; the Chrome handshake only matters to the origin.
    if policy.proxy.is_some_and(crate::open_sse::lib::is_relay) {
        return Err(browser_error(503, "Grok Web does not support relay proxies"));
    }
    let Some(raw) = policy.proxy.filter(|raw| !raw.is_empty()) else { return Ok(None) };
    let proxy = wreq::Proxy::all(raw).map_err(|_| browser_error(503, "Grok proxy URL is invalid"))?;
    builder()
        .proxy(proxy)
        .build()
        .map(Some)
        .map_err(|_| browser_error(503, "Grok TLS client unavailable"))
}

/// Sends one request through the Chrome TLS session and buffers the body.
pub(crate) async fn request(
    method: reqwest::Method,
    url: &Url,
    headers: &reqwest::header::HeaderMap,
    body: Option<&[u8]>,
    policy: &NetworkPolicy<'_>,
) -> Result<TlsResponse, BrowserError> {
    let client = match proxied(policy)? {
        Some(client) => client,
        None => plain(),
    };
    let method = wreq::Method::from_bytes(method.as_str().as_bytes())
        .map_err(|_| browser_error(400, "invalid request"))?;
    let mut request = client.request(method, url.clone());
    for (key, value) in headers {
        let name = wreq::header::HeaderName::from_bytes(key.as_str().as_bytes())
            .map_err(|_| browser_error(400, "invalid request header"))?;
        let value = wreq::header::HeaderValue::from_bytes(value.as_bytes())
            .map_err(|_| browser_error(400, "invalid request header"))?;
        request = request.header(name, value);
    }
    if let Some(body) = body {
        request = request.body(body.to_vec());
    }
    let response = request
        .send()
        .await
        .map_err(|error| browser_error(502, format!("grok fetch failed: {error}")))?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|value| (name.as_str().to_owned(), value.to_owned()))
        })
        .collect();
    let body = response
        .bytes()
        .await
        .map_err(|error| browser_error(502, format!("grok fetch failed: {error}")))?
        .to_vec();
    // A Cloudflare interstitial arrives with this marker; never show it as an origin response.
    let text = String::from_utf8_lossy(&body).to_ascii_lowercase();
    if text.contains("just a moment")
        || text.contains("attention required")
        || text.contains("cf-mitigated")
    {
        return Err(browser_error(502, CLOUDFLARE_MESSAGE));
    }
    Ok(TlsResponse { status, headers, body })
}

/// Web-adapter wrapper: maps the shared browser error onto the image/video error shape.
pub(crate) async fn grok_request(
    method: reqwest::Method,
    url: &Url,
    headers: &reqwest::header::HeaderMap,
    body: Option<&[u8]>,
    policy: &NetworkPolicy<'_>,
) -> Result<TlsResponse, (u16, String)> {
    request(method, url, headers, body, policy)
        .await
        .map_err(|error| (error.status, error.message))
}
