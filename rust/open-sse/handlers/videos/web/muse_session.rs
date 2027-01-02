use super::browser::BrowserCookie;
use super::common::{
    self, Cancel, CookieJar, HttpRequest, MAX_ERROR_BYTES, js_string, js_truthy,
    normalize_cookie_header_input, parse_cookie_pairs, random_uuid,
};
use super::{ErrorKind, WebError};
use crate::open_sse::lib::NetworkPolicy;
use reqwest::{Method, Url};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(super) const SITE: &str = "https://muse.ai";
pub(super) const NEW_THREAD_URL: &str = "https://muse.ai/thread/new";
const SESSION_API: &str = "https://muse.ai/api/session";
const VM_WAKE_API: &str = "https://muse.ai/api/hatch/vm/wake";
pub(super) const MUSE_USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const MAX_FETCH_REDIRECTS: usize = 20;

pub(super) struct RenewedSession {
    pub cookie_header: String,
}

fn nullish_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_string(value),
    }
}

/// `resolveMuseCookie`: apiKey / cookie fields plus the providerSpecificData fallback.
pub(super) fn resolve_muse_cookie(credentials: Option<&Value>) -> Result<String, WebError> {
    let direct = {
        let api_key = nullish_string(credentials.and_then(|value| value.get("apiKey"))).trim().to_owned();
        if !api_key.is_empty() {
            api_key
        } else {
            nullish_string(credentials.and_then(|value| value.get("cookie")))
                .trim()
                .to_owned()
        }
    };
    let fallback = credentials
        .and_then(|value| value.get("providerSpecificData"))
        .and_then(Value::as_object)
        .map(|data| {
            nullish_string(data.get("cookie")).trim().to_owned()
        })
        .unwrap_or_default();
    let chosen = if direct.is_empty() { fallback } else { direct };
    normalize_cookie_header_input(&chosen)
        .map_err(|message| WebError::new(ErrorKind::Auth, message))
}

fn session_header(jar: &CookieJar) -> Vec<(String, String)> {
    vec![
        ("User-Agent".to_owned(), MUSE_USER_AGENT.to_owned()),
        ("Origin".to_owned(), SITE.to_owned()),
        ("Referer".to_owned(), NEW_THREAD_URL.to_owned()),
        ("Accept".to_owned(), "application/json".to_owned()),
        ("Cookie".to_owned(), jar.header()),
    ]
}

/// Renew the muse.ai session over plain HTTP (rotates short-lived cookies via Set-Cookie).
pub(super) async fn renew_session(
    raw_cookie_header: &str,
    policy: &NetworkPolicy<'_>,
    cancel: &Cancel,
) -> Result<RenewedSession, WebError> {
    let mut jar = CookieJar::default();
    for (name, value) in parse_cookie_pairs(raw_cookie_header) {
        jar.set(name, value);
    }
    let url = Url::parse(SESSION_API)
        .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
    let send = common::send(HttpRequest {
        method: Method::GET,
        url,
        headers: session_header(&jar),
        body: None,
        policy,
        cancel: Some(cancel),
        timeout: None,
        redirects: Some(MAX_FETCH_REDIRECTS),
    });
    let response = match send.await {
        Ok(response) => response,
        Err(error) if error.kind() == ErrorKind::Aborted => return Err(error),
        Err(error) => {
            return Err(WebError::new(
                ErrorKind::Upstream,
                format!(
                    "muse.ai session endpoint unreachable: {}",
                    error.message()
                ),
            ));
        }
    };
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return Err(WebError::new(
            ErrorKind::Auth,
            format!(
                "muse.ai session rejected (HTTP {status}); cookies are no longer valid"
            ),
        ));
    }
    if status >= 400 {
        return Err(WebError::new(
            ErrorKind::Upstream,
            format!("muse.ai session endpoint returned HTTP {status}"),
        ));
    }
    for line in common::set_cookies(&response) {
        let first = line.split(';').next().unwrap_or_default().trim();
        let Some(eq) = first.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let name = first[..eq].trim();
        let value = first[eq + 1..].trim();
        if !name.is_empty() && !value.is_empty() {
            jar.set(name.to_owned(), value.to_owned());
        }
    }
    let body_json = if response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"))
    {
        common::read_bytes(
            response,
            MAX_ERROR_BYTES,
            "muse.ai session response too large",
            Some(cancel),
        )
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    } else {
        None
    };
    let empty = Value::Null;
    let body = body_json.as_ref().unwrap_or(&empty);
    let session_status = body.get("status").cloned();
    let vm_id = body.get("vm_id").cloned();
    let vm_state = body.get("vm_state").cloned();
    let wake = vm_id.as_ref().is_some_and(js_truthy)
        && vm_state.as_ref().and_then(Value::as_str) != Some("DISABLED");
    if wake {
        let wake_url = Url::parse(VM_WAKE_API)
            .map_err(|_| WebError::new(ErrorKind::Upstream, "invalid URL"))?;
        let wake_body = serde_json::to_vec(&json!({
            "vm_id": vm_id,
            "retry_count": 0,
            "connect_attempt_id": random_uuid(),
        }))
        .unwrap_or_default();
        let headers = vec![
            ("User-Agent".to_owned(), MUSE_USER_AGENT.to_owned()),
            ("Origin".to_owned(), SITE.to_owned()),
            ("Referer".to_owned(), NEW_THREAD_URL.to_owned()),
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Cookie".to_owned(), jar.header()),
        ];
        // Wake failures (including abort) are best-effort, as in the Node flow.
        let _ = common::send(HttpRequest {
            method: Method::POST,
            url: wake_url,
            headers,
            body: Some(wake_body),
            policy,
            cancel: Some(cancel),
            timeout: None,
            redirects: Some(MAX_FETCH_REDIRECTS),
        })
        .await;
    }
    if session_status
        .as_ref()
        .is_some_and(js_truthy)
        && session_status.as_ref().and_then(Value::as_str) != Some("assigned")
    {
        // Surfaces in logs only as a generic note; never include upstream text.
        tracing::debug!("MUSE-WEB session returned a non-assigned status");
    }
    Ok(RenewedSession {
        cookie_header: jar.header(),
    })
}

/// Playwright `addCookies()` entries for `.muse.ai`; `__Host-` cookies are host-only.
pub(super) fn to_muse_cookies(header: &str) -> Vec<BrowserCookie> {
    parse_cookie_pairs(header)
        .into_iter()
        .map(|(name, value)| BrowserCookie {
            domain: if name.starts_with("__Host-") {
                "muse.ai".to_owned()
            } else {
                ".muse.ai".to_owned()
            },
            name,
            value,
            path: "/".to_owned(),
            secure: true,
            http_only: false,
            same_site: "Lax",
            expires_ms: -1,
        })
        .collect()
}

/// `resolveSystemChromeExecutable`: existing system browser path, or None.
pub(super) fn resolve_system_chrome_executable() -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    for key in ["NINEROUTER_BROWSER_BIN", "CHROME_PATH"] {
        if let Ok(value) = std::env::var(key) {
            candidates.push(value);
        }
    }
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ] {
        candidates.push(path.to_owned());
    }
    for root in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(root) {
            let path: PathBuf = Path::new(&base)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe");
            candidates.push(path.to_string_lossy().into_owned());
        }
    }
    candidates
        .into_iter()
        .map(|candidate| candidate.trim().to_owned())
        .find(|candidate| !candidate.is_empty() && Path::new(candidate).exists())
}
