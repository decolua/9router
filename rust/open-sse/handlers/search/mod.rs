mod chat;
mod dedicated;
use crate::open_sse::{
    executors::{NetworkPolicy, TransportError},
    lib::client,
};
use chrono::Utc;
pub(super) use dedicated::{Input, SearchError};
use dedicated::{SearchAuth, SearchDraft, checked_output};
use serde_json::Value;
use std::time::{Duration, Instant};
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const CHAT_TIMEOUT_MS: u64 = 15_000;

// Moonshot search accepts platform keys only, never Kimi Code or OAuth credentials.
pub(super) fn moonshot_key(account: &Value) -> Option<&str> {
    let extra = &account["providerSpecificData"];
    if account["provider"] != "kimi"
        || !matches!(account["authType"].as_str(), Some("apikey" | "api_key"))
        || !(extra.is_null() || extra.is_object())
        || ["accessToken", "refreshToken", "idToken"]
            .iter()
            .any(|k| !account[*k].is_null() && account[*k] != "")
    {
        return None;
    }
    let key = account["apiKey"].as_str()?;
    let suffix = key.strip_prefix("sk-")?;
    if suffix.is_empty()
        || suffix.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("kimi-"))
        || !suffix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    Some(key)
}

pub(super) fn supports(id: &str) -> bool {
    Input::supports(id) || chat::config(id).is_some()
}
async fn send(
    mut draft: SearchDraft,
    token: &str,
    proxy: Option<&str>,
    start: Instant,
    via_chat: bool,
    received: &mut bool,
) -> Result<(Vec<u8>, u64), SearchError> {
    let policy = NetworkPolicy {
        local_origin: draft.local_origin.as_deref(),
        proxy,
        ..Default::default()
    };
    let fixed = !matches!(&draft.auth, SearchAuth::Anonymous);
    // Only the administrator's configured SearXNG endpoint can opt into internal routing.
    let operator = std::env::var("SEARXNG_URL").ok().and_then(|raw| {
        let base = raw.trim().trim_end_matches('/');
        let endpoint = if base.ends_with("/search") { base.to_owned() } else { format!("{base}/search") };
        url::Url::parse(&endpoint).ok()
    }).filter(|base| !fixed && base.origin() == draft.url.origin() && base.path() == draft.url.path()
        && base.username().is_empty() && base.password().is_none() && base.query().is_none() && base.fragment().is_none());
    let approved = |url: &url::Url| operator.as_ref().is_some_and(|base| base.origin() == url.origin() && base.path() == url.path());
    let allowed = |url: &url::Url| {
        fixed || policy.local_origin.is_some_and(|origin| origin == url.origin().ascii_serialization())
            || crate::open_sse::lib::public_proxy_host(url)
    };
    if !allowed(&draft.url) { return Err(SearchError::new(400, "Invalid search destination")); }
    let proxy_safe = |url: &url::Url| {
        fixed || (proxy.is_some() && url.scheme() == "https" && crate::open_sse::lib::public_proxy_host(url)
            && (approved(url) || matches!(url.host(), Some(url::Host::Ipv4(_) | url::Host::Ipv6(_)))))
    };
    let transport = async |method: reqwest::Method, url: &url::Url| {
        if fixed {
            return crate::open_sse::lib::provider_request(method, url, &policy, true).await;
        }
        if draft.operator_search && approved(url) && matches!(url.scheme(), "http" | "https")
            && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
            && std::env::var("ROUTER9_SEARXNG_INTERNAL_DIRECT").as_deref() == Ok("1")
            && crate::open_sse::lib::proxy_for(url, &policy)?.is_none()
        {
            return Ok(crate::open_sse::lib::private_search_client(url).await?.request(method, url.clone()));
        }
        // Split DNS names may look public locally but resolve only on the approved proxy.
        if draft.operator_search && approved(url) && proxy.is_some() && url.scheme() == "https"
            && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
            && (policy.local_origin.is_some() || matches!(url.host(), Some(url::Host::Domain(_))))
            && std::env::var("ROUTER9_SEARXNG_INTERNAL_PROXY").as_deref() == Ok("1")
        {
            if let Some(endpoint) = crate::open_sse::lib::proxy_for(url, &policy)? {
                return Ok(crate::open_sse::lib::internal_search_client(&endpoint).await?.request(method, url.clone()));
            }
        }
        Ok(client(url, &policy, proxy_safe(url)).await?.request(method, url.clone()))
    };
    match draft.auth {
        SearchAuth::Anonymous => {}
        SearchAuth::Query(name) => {
            draft.url.query_pairs_mut().append_pair(name, token);
        }
        kind => {
            let (name, value) = if let SearchAuth::Header(name) = kind {
                (name, token.to_owned())
            } else {
                ("authorization", format!("Bearer {token}"))
            };
            let mut header = http::HeaderValue::from_str(&value)
                .map_err(|_| SearchError::new(401, "Invalid provider credentials"))?;
            header.set_sensitive(true);
            draft.headers.insert(name, header);
        }
    }
    const MAX_REDIRECTS: usize = 5;
    let mut redirects = 0;
    let mut current = draft.url;
    let mut response = loop {
        let mut request = transport(draft.method.clone(), &current).await.map_err(|err| match err {
            TransportError::InvalidDestination => SearchError::new(400, "Invalid search destination"),
            TransportError::Connection => SearchError::upstream(),
            _ if redirects == 0 => SearchError::new(503, "Upstream unavailable"),
            _ => SearchError::upstream(),
        })?.headers(draft.headers.clone());
        if let Some(body) = &draft.body {
            request = request.json(body);
        }
        // A dispatched request may be processed even when the connection drops before headers.
        let prior_response = *received;
        *received = true;
        let response = match request.send().await {
            Ok(response) => {
                *received = prior_response;
                response
            }
            Err(error) => {
                if error.is_connect() || error.is_builder() {
                    *received = prior_response;
                }
                return Err(SearchError::upstream().with_received(*received));
            }
        };
        if !response.status().is_redirection() {
            break response;
        }
        // A redirected POST may already have been billed, even if fetching the result fails.
        if draft.method == http::Method::POST {
            *received = true;
        }
        match response.status().as_u16() {
            301..=303 if draft.method == http::Method::POST => {
                draft.method = http::Method::GET;
                draft.body = None;
                draft.headers.remove(http::header::CONTENT_TYPE);
                draft.headers.remove(http::header::CONTENT_LENGTH);
            }
            301..=303 | 307 | 308 => {}
            _ => return Err(SearchError::upstream()),
        }
        let locations = response.headers().get_all(reqwest::header::LOCATION);
        let mut values = locations.iter();
        let location = values.next().and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty() && !s.contains(['\\', '\t']))
            .ok_or_else(SearchError::upstream)?;
        if redirects >= MAX_REDIRECTS || values.next().is_some() {
            return Err(SearchError::upstream());
        }
        let mut next = current.join(location).map_err(|_| SearchError::upstream())?;
        next.set_fragment(None);
        // Credentials and request bodies must not follow redirects to another origin.
        if (fixed || operator.is_some()) && next.origin() != current.origin() {
            return Err(SearchError::upstream());
        }
        if !allowed(&next) {
            return Err(SearchError::new(400, "Invalid search destination"));
        }
        current = next;
        redirects += 1;
    };
    let latency = start.elapsed().as_millis() as u64;
    let code = response.status().as_u16();
    let failed = !response.status().is_success();
    let received_success = !failed;
    if received_success {
        *received = true;
    }
    if failed && !(400..600).contains(&code) {
        return Err(SearchError::upstream());
    }
    if failed && !fixed {
        return Err(SearchError::new(code, format!("searxng returned {code}")));
    }
    if failed && !via_chat {
        return Err(SearchError::new(code, "Search provider returned an error"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| SearchError::upstream().with_received(received_success))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE {
            return Err(SearchError::upstream().with_received(received_success));
        }
        bytes.extend_from_slice(&chunk);
    }
    if failed {
        // Chat search decodes JSON before checking HTTP status. Never echo upstream data.
        serde_json::from_slice::<serde_json::Value>(&bytes)
            .map_err(|_| SearchError::new(502, "Invalid upstream response"))?;
        return Err(SearchError::new(code, "Search provider returned an error"));
    }
    Ok((bytes, latency))
}
pub(super) async fn run(
    input: &Input,
    id: &str,
    account: &Value,
    proxy: Option<&str>,
) -> Result<(Value, u64), SearchError> {
    let start = Instant::now();
    let token = if id == "kimi" {
        moonshot_key(account).ok_or(SearchError::new(400, "Invalid search credentials"))?
    } else if id == "searxng" {
        ""
    } else {
        ["apiKey", "accessToken"]
            .into_iter()
            .filter_map(|k| account[k].as_str())
            .find(|v| !v.is_empty())
            .ok_or(SearchError::new(
                401,
                "Missing credentials (apiKey or accessToken)",
            ))?
    };
    let extra = &account["providerSpecificData"];
    let plan = Input::supports(id).then(|| input.plan(id)).transpose()?;
    let (draft, ms) = if let Some(plan) = &plan {
        (
            plan.prepare(Utc::now(), extra)?,
            plan.timeout_ms(start.elapsed().as_millis() as u64),
        )
    } else {
        (chat::prepare(id, &input.query, account)?, CHAT_TIMEOUT_MS)
    };
    let mut received = false;
    let result = tokio::time::timeout(
        Duration::from_millis(ms),
        send(draft, token, proxy, start, plan.is_none(), &mut received),
    )
    .await;
    let (bytes, latency) = result
        .map_err(|_| match id {
            "searxng" => SearchError::new(504, "searxng timeout: This operation was aborted")
                .with_received(received),
            _ => SearchError::timeout().with_received(received),
        })?
        .map_err(|err| err.with_received(received))?;
    let (out, output) = if let Some(plan) = plan {
        (
            plan.finish(200, &bytes, Utc::now(), start.elapsed().as_millis() as u64)
                .map_err(SearchError::after_response)?,
            0,
        )
    } else {
        chat::finish(id, input, &bytes, start, latency)
            .map_err(SearchError::after_response)?
    };
    let out = if token.is_empty() {
        out
    } else {
        checked_output(out, token).map_err(SearchError::after_response)?
    };
    Ok((out, output))
}
