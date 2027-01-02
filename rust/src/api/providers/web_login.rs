use super::{Bytes, RawQuery, Response, StatusCode, Value, failure, json, response};

use crate::{
    api::BoundPort,
    db,
    lib::{
        auth::{AuthState, SESSION_COOKIE},
        oauth::RefreshError,
    },
    proxy::{Peer, header},
};
use axum::{Extension, http::HeaderMap};
use sha2::{Digest, Sha256};

fn provider(query: Option<String>) -> String {
    url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "provider")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}
fn owner(auth: &AuthState, peer: Peer, port: u16, h: &HeaderMap, write: bool) -> Option<[u8; 32]> {
    let host = header(h, "host")?;
    if !peer.local
        || peer.via_proxy
        || !peer.socket?.is_loopback()
        || header(h, "sec-fetch-site") != Some("same-origin")
        || !["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|ip| host == format!("{ip}:{port}"))
    {
        return None;
    }
    if write || h.contains_key("origin") {
        let scheme = if peer.secure { "https" } else { "http" };
        if header(h, "origin")? != format!("{scheme}://{host}") {
            return None;
        }
    }
    auth.session(h)?;
    let token = header(h, "cookie")?
        .split(';')
        .filter_map(|v| v.trim().split_once('='))
        .find(|(k, _)| *k == SESSION_COOKIE)?
        .1;
    let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    Some(digest)
}
fn denied() -> Response {
    failure(StatusCode::FORBIDDEN, "Local dashboard sign-in required")
}
fn reply(status: StatusCode, data: Value) -> Response {
    let mut res = response(status, data);
    res.headers_mut().insert(
        "cache-control",
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    res
}
fn reply_tuple((status, data): (u16, Value)) -> Response {
    reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), data)
}

pub(super) async fn status(
    RawQuery(query): RawQuery,
    auth: Option<Extension<AuthState>>,
    peer: Option<Extension<Peer>>,
    port: Option<Extension<BoundPort>>,
    headers: HeaderMap,
) -> Response {
    let requested = provider(query);
    if requested.is_empty() {
        let profiles = match (&auth, &peer, &port) {
            (Some(Extension(auth)), Some(Extension(peer)), Some(Extension(port)))
                if owner(auth, *peer, port.0, &headers, false).is_some() =>
            {
                crate::lib::web_login::list_web_login_profiles()
            }
            _ => Vec::new(),
        };
        return reply(
            StatusCode::OK,
            json!({
                "providers": crate::lib::web_login::list_web_login_providers(),
                "profiles": profiles,
            }),
        );
    }
    let (Some(Extension(auth)), Some(Extension(peer)), Some(Extension(port))) = (auth, peer, port) else {
        return denied();
    };
    let Some(key) = owner(&auth, peer, port.0, &headers, false) else {
        return denied();
    };
    reply_tuple(crate::lib::web_login::handle_get(&key, &auth.pool, Some(&requested)).await)
}

pub(super) async fn start(
    Extension(auth): Extension<AuthState>,
    Extension(peer): Extension<Peer>,
    Extension(port): Extension<BoundPort>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(key) = owner(&auth, peer, port.0, &headers, true) else {
        return denied();
    };
    let Ok(input) = serde_json::from_slice::<Value>(&body) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid JSON");
    };
    let requested = input["provider"].as_str().unwrap_or_default().trim();
    if crate::lib::web_login::get_web_login_config(requested).is_none() {
        return failure(StatusCode::BAD_REQUEST, "Unsupported login provider");
    }
    let Ok(settings) = db::get_settings(&auth.pool).await else {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "Web login unavailable");
    };
    if !RefreshError::direct_probe(&settings, requested, &input) {
        return failure(StatusCode::SERVICE_UNAVAILABLE, "Web login unavailable");
    }
    reply_tuple(crate::lib::web_login::handle_post_raw(&key, &body))
}

pub(super) async fn cancel(
    RawQuery(query): RawQuery,
    Extension(auth): Extension<AuthState>,
    Extension(peer): Extension<Peer>,
    Extension(port): Extension<BoundPort>,
    headers: HeaderMap,
) -> Response {
    let requested = provider(query);
    if requested.is_empty() {
        return failure(StatusCode::BAD_REQUEST, "provider is required");
    }
    let Some(key) = owner(&auth, peer, port.0, &headers, true) else {
        return denied();
    };
    reply_tuple(crate::lib::web_login::handle_delete(&key, Some(&requested)))
}
