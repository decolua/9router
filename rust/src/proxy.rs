use axum::{extract::{ConnectInfo, OriginalUri, Request, State}, http::{HeaderMap, StatusCode, Uri}, middleware::Next, response::{IntoResponse, Redirect, Response}, Json};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::net::{IpAddr, SocketAddr};
use url::Url;
use crate::lib::auth::{AuthState, settings};

const LOCAL: &[&str] = &[
    "/api/cli-tools/cowork-settings", "/api/cli-tools/antigravity-mitm", "/api/mcp/",
    "/api/tunnel/tailscale-install", "/api/tunnel/tailscale-enable", "/api/tunnel/tailscale-disable",
    "/api/tunnel/tailscale-check", "/api/tunnel/enable", "/api/tunnel/disable", "/api/auth/reset-password",
    "/api/headroom/start", "/api/headroom/restart", "/api/headroom/stop", "/api/headroom/proxy",
];
const BOTH: &[&str] = &[
    "/api/oauth/cursor/auto-import", "/api/oauth/kiro/auto-import", "/api/oauth/zed/auto-import",
    "/api/oauth/minimax-code/lease", "/api/oauth/minimax-code-global/lease",
];
const ALWAYS: &[&str] = &["/api/shutdown", "/api/settings/database", "/api/version/shutdown", "/api/version/update"];
const PUBLIC: &[&str] = &[
    "/api/health", "/api/init", "/api/locale", "/api/auth/login", "/api/auth/logout", "/api/auth/status",
    "/api/version", "/api/settings/require-login",
];

fn public_api(method: &axum::http::Method, path: &str) -> bool {
    // SSO test handlers enforce their own session checks.
    segment(path, PUBLIC) || matches!((method.as_str(), path),
        ("GET", "/api/auth/oidc/start" | "/api/auth/oidc/callback" | "/api/auth/saml/start" | "/api/auth/saml/metadata")
        | ("POST", "/api/auth/saml/acs" | "/api/auth/oidc/test" | "/api/auth/saml/test")
    )
}
const LLM: &[&str] = &["/v1", "/v1beta", "/api/v1", "/api/v1beta", "/codex", "/responses"];

#[derive(Clone, Copy, Default)]
pub struct Peer {
    pub socket: Option<IpAddr>,
    pub client_ip: Option<IpAddr>,
    pub via_proxy: bool,
    pub trusted_proxy: bool,
    pub local: bool,
    pub secure: bool,
}

pub fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}

fn loopback(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => v == std::net::Ipv4Addr::LOCALHOST,
        IpAddr::V6(v) => v.is_loopback(),
    }
}

fn local_origin(headers: &HeaderMap) -> bool {
    if !headers.contains_key("origin") || header(headers, "origin") == Some("") { return true; }
    let Some(url) = header(headers, "origin").and_then(|s| Url::parse(s).ok()) else { return false };
    matches!(url.scheme(), "http" | "https") && match url.host() {
        Some(url::Host::Domain("localhost")) => true,
        Some(url::Host::Ipv4(ip)) => loopback(ip.into()),
        Some(url::Host::Ipv6(ip)) => loopback(ip.into()),
        _ => false,
    }
}

impl Peer {
    pub fn from_socket(socket: Option<IpAddr>, headers: &mut HeaderMap) -> Self {
        let local_socket = socket.is_some_and(loopback);
        let via_proxy = ["x-real-ip", "x-forwarded-for", "forwarded"].iter().any(|k| headers.contains_key(*k));
        let trusted_proxy = local_socket && via_proxy;
        let forwarded = header(headers, "x-real-ip").filter(|s| !s.trim().is_empty())
            .or_else(|| header(headers, "x-forwarded-for")?.split(',').next())
            .and_then(|s| s.trim().parse::<IpAddr>().ok());
        let client_ip = if trusted_proxy { forwarded.or(socket) } else { socket }.map(|ip| ip.to_canonical());
        let secure = header(headers, "x-forwarded-proto") == Some("https");
        for name in ["x-9r-real-ip", "x-9r-peer-token", "x-9r-via-proxy", "x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host", "x-forwarded-proto"] {
            headers.remove(name);
        }
        Self { socket, client_ip, via_proxy, trusted_proxy, local: local_socket && !via_proxy && local_origin(headers), secure }
    }
}

pub fn extract_api_key(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    header(headers, "authorization").and_then(|a| a.strip_prefix("Bearer "))
        .or_else(|| header(headers, "x-api-key").filter(|k| !k.is_empty()))
        .or_else(|| header(headers, "x-goog-api-key").filter(|k| !k.is_empty()))
        .map(str::to_owned).or_else(|| url::form_urlencoded::parse(uri.query()?.as_bytes())
            .find(|(k, _)| k == "key").map(|(_, v)| v.into_owned())).filter(|k| !k.is_empty())
}

pub(crate) fn key_expiry_iso(value: &str) -> Option<String> {
    // Reject loose chrono dates and leap seconds before applying Node's time-zone rules.
    fn digits(s: &str) -> bool {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
    }
    let date = value.get(..10)?;
    if !date.bytes().enumerate().all(|(i, b)| match i {
        4 | 7 => b == b'-',
        _ => b.is_ascii_digit(),
    }) {
        // Chrono treats obsolete military zones as UTC even when Node rejects them.
        let zone = value.split_ascii_whitespace().next_back()?;
        let known_zone = match zone.as_bytes() {
            [b'+' | b'-', b'0'..=b'2', b'0'..=b'9', b'0'..=b'5', b'0'..=b'9'] => true,
            _ => ["UT", "GMT", "EST", "EDT", "CST", "CDT", "MST", "MDT", "PST", "PDT", "Z"]
                .iter().any(|name| zone.eq_ignore_ascii_case(name)),
        };
        if !known_zone { return None; }
        let time = chrono::DateTime::parse_from_rfc2822(value).ok()?;
        return (time.timestamp_subsec_millis() < 1000)
            .then(|| time.to_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    if value.len() > date.len() {
        let time = value[date.len()..].strip_prefix(['T', 't', ' '])?;
        let clock = time.split(['Z', 'z', '+', '-']).next()?;
        let hms = match clock.split_once('.') {
            Some((hms, fraction)) if hms.len() == 8 && digits(fraction) => hms,
            Some(_) => return None,
            None => clock,
        };
        if !matches!(hms.len(), 5 | 8)
            || !hms.bytes().enumerate().all(|(i, b)| match i {
                2 | 5 => b == b':',
                3 | 6 => matches!(b, b'0'..=b'5'),
                _ => b.is_ascii_digit(),
            })
        {
            return None;
        }
    }
    crate::api::usage::filter_date(value)
}

pub(crate) fn key_expired(expires: Option<&str>, now: chrono::DateTime<chrono::Utc>) -> bool {
    let Some(value) = expires.filter(|s| !s.is_empty()) else { return false };
    key_expiry_iso(value)
        .and_then(|iso| chrono::DateTime::parse_from_rfc3339(&iso).ok())
        .is_none_or(|deadline| deadline <= now)
}

pub async fn validate_api_key(pool: &SqlitePool, key: &str) -> bool {
    if key.is_empty() { return false; }
    // JS's validateApiKey (apiKeysRepo.js) only checks isActive and expiry — access
    // restriction is a separate, independent gate (services/auth.rs::key_access).
    let Ok(Some(row)) = sqlx::query("SELECT * FROM apiKeys WHERE key = ? AND isActive = 1 LIMIT 1")
        .bind(key).fetch_optional(pool).await else { return false };
    crate::db::key_text(&row, "expiresAt").is_ok_and(|expires| !key_expired(expires.as_deref(), chrono::Utc::now()))
}

pub fn tunnel_blocked(headers: &HeaderMap, cfg: &Value) -> bool {
    if cfg["tunnelDashboardAccess"] == true { return false; }
    let Some(host) = header(headers, "host").and_then(|h| h.parse::<axum::http::uri::Authority>().ok()) else { return false };
    ["tunnelUrl", "tailscaleUrl"].iter().filter_map(|k| Url::parse(cfg[*k].as_str()?).ok())
        .any(|u| u.host_str().is_some_and(|h| h.eq_ignore_ascii_case(host.host())))
}

fn local_dashboard_host(headers: &HeaderMap, uri: &Uri) -> bool {
    let raw = if headers.contains_key("host") { header(headers, "host") } else { uri.authority().map(|a| a.as_str()) };
    let Some(raw) = raw else { return false };
    if uri.authority().is_some_and(|a| !a.as_str().eq_ignore_ascii_case(raw)) { return false; }
    let Ok(authority) = raw.parse::<axum::http::uri::Authority>() else { return false };
    let host = authority.host();
    if raw.contains('@') || (raw != host && authority.port_u16().is_none()) { return false; }
    if let Some(ip) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return ip.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| loopback(ip.into()));
    }
    host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| loopback(ip.into()))
}

fn prefix(path: &str, list: &[&str]) -> bool {
    list.iter().any(|p| path.starts_with(*p))
}
fn segment(path: &str, list: &[&str]) -> bool {
    list.iter().any(|p| path == *p || path.strip_prefix(*p).is_some_and(|s| s.starts_with('/')))
}
fn error(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({"error": msg}))).into_response()
}

pub(crate) type PageParams = Result<axum::extract::Path<std::collections::HashMap<String, String>>, axum::extract::rejection::PathRejection>;

pub(crate) fn validate_page(path: &str, params: PageParams) -> Result<(), StatusCode> {
    let Ok(axum::extract::Path(params)) = params else { return Err(StatusCode::BAD_REQUEST) };
    if path.split('%').skip(1).any(|p| !p.as_bytes().get(..2).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))) {
        return Err(StatusCode::BAD_REQUEST);
    }
    if params.values().any(|part| part.starts_with('.') || part.contains(['/', '\\']) || part.chars().any(char::is_control)) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(())
}

async fn canonical_page(mut req: Request) -> Response {
    use axum::{RequestExt, http::header};
    let params: PageParams = req.extract_parts().await;
    let uri = req.uri();
    let Some(path) = uri.path().strip_suffix('/') else { return StatusCode::BAD_REQUEST.into_response() };
    if let Err(status) = validate_page(path, params) { return status.into_response(); }
    let location = match uri.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.to_owned(),
    };
    let mut response = Redirect::permanent(&location).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("private, no-store"));
    if path == "/callback" {
        headers.insert(header::REFERRER_POLICY, header::HeaderValue::from_static("no-referrer"));
    }
    response
}

#[derive(Clone, Copy)]
pub(crate) struct VerifiedCli(());

#[derive(Clone, Copy)]
pub(crate) struct BrowserBridge(());

#[derive(Clone)]
pub(crate) struct CallbackHost(pub(crate) String);

pub async fn guard(State(state): State<AuthState>, mut req: Request, next: Next) -> Response {
    let socket = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|v| v.0.ip());
    let forwarded = header(req.headers(), "x-forwarded-host").filter(|s| s.len() <= 255).map(str::to_owned);
    let peer = Peer::from_socket(socket, req.headers_mut());
    if peer.trusted_proxy && peer.secure && let Some(host) = forwarded {
        req.extensions_mut().insert(CallbackHost(host));
    }
    req.extensions_mut().insert(peer);
    let bridge = peer.local && !peer.via_proxy && peer.socket.is_some_and(|ip| ip.is_loopback())
        && matches!((req.method().as_str(), req.uri().path()),
            ("GET", "/api/mcp/browsermcp/sse") | ("POST", "/api/mcp/browsermcp/message"))
        && header(req.headers(), "x-9r-browser-bridge").is_some_and(|token| state.browser_bridge_valid(token));
    req.headers_mut().remove("x-9r-browser-bridge");
    let cli = peer.local && !peer.via_proxy
        && header(req.headers(), "x-9r-cli-token").is_some_and(|s| state.cli_valid(s));
    req.headers_mut().remove("x-9r-cli-token");
    req.extensions_mut().remove::<BrowserBridge>();
    if bridge {
        req.extensions_mut().insert(BrowserBridge(()));
    }
    if cli || bridge {
        req.extensions_mut().insert(VerifiedCli(()));
    } else {
        req.extensions_mut().remove::<VerifiedCli>();
    }
    let original = req.extensions().get::<OriginalUri>().map(|u| &u.0).unwrap_or(req.uri()).clone();
    let uri = &original;
    let path = uri.path();
    if path == "/" { return Redirect::temporary("/dashboard").into_response(); }
    // Browsers label cross-origin calls; another site must not change dashboard state.
    // SAML posts back from the identity provider by design.
    if segment(path, &["/api"]) && !segment(path, LLM) && path != "/api/auth/saml/acs"
        && !matches!(*req.method(), axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS)
        && matches!(header(req.headers(), "sec-fetch-site"), Some("cross-site" | "same-site"))
    {
        return error(StatusCode::FORBIDDEN, "Cross-origin request blocked");
    }
    // Next canonicalizes registered pages before session checks; never serve content here.
    if path.ends_with('/') && path == req.uri().path()
        && (matches!(path, "/login/" | "/landing/" | "/callback/") || path.starts_with("/dashboard/"))
        && req.extensions().get::<axum::extract::MatchedPath>().is_some_and(|route| route.as_str().ends_with('/'))
    {
        return canonical_page(req).await;
    }
    if segment(path, LLM) {
        if !peer.local && !cli {
            let key = extract_api_key(req.headers(), uri).unwrap_or_default();
            if !validate_api_key(&state.pool, &key).await {
                return error(StatusCode::UNAUTHORIZED, "API key required for remote API access");
            }
        }
        return next.run(req).await;
    }
    let jwt = if (path.starts_with("/api/") || path.starts_with("/dashboard")) && req.headers().contains_key("cookie") {
        let valid = state.active_session(req.headers()).await.is_some();
        if !valid && state.session(req.headers()).is_some() && path != "/api/auth/logout" {
            let other: Vec<_> = req.headers().get_all("cookie").iter()
                .filter_map(|line| line.to_str().ok())
                .flat_map(|line| line.split(';')).map(str::trim)
                .filter(|pair| pair.split_once('=').is_some_and(|(name, _)| name != crate::lib::auth::SESSION_COOKIE))
                .collect();
            let other = other.join("; ");
            req.headers_mut().remove("cookie");
            if !other.is_empty() && let Ok(line) = other.parse() {
                req.headers_mut().insert("cookie", line);
            }
        }
        valid
    } else { false };
    let both = prefix(path, BOTH);
    let local_only = both || prefix(path, LOCAL);
    let always = both || prefix(path, ALWAYS);
    let dashboard = path.starts_with("/dashboard");
    if dashboard || (!cli && !bridge && path.starts_with("/api/") && (always || local_only || !public_api(req.method(), path))) {
        let cfg = if dashboard || (!jwt && (local_only || !always)) {
            match settings(&state.pool).await {
                Ok(cfg) => cfg,
                // A valid session cannot replace the remote dashboard policy.
                Err(_) if dashboard && jwt && !(peer.local && local_dashboard_host(req.headers(), uri)) => {
                    return error(StatusCode::SERVICE_UNAVAILABLE, "Dashboard temporarily unavailable");
                }
                Err(_) => Value::Null,
            }
        } else { Value::Null };
        let authenticated = jwt || cfg["requireLogin"] == false;
        if local_only && !(peer.local && authenticated) {
            return error(StatusCode::FORBIDDEN, "Local only: CLI token required");
        }
        if dashboard && (!authenticated || tunnel_blocked(req.headers(), &cfg)) {
            return Redirect::temporary("/login").into_response();
        }
        if !authenticated || (always && !jwt) { return error(StatusCode::UNAUTHORIZED, "Unauthorized"); }
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn untrusted_headers_never_grant_local_access() {
        let mut h = HeaderMap::new();
        for name in ["x-9r-real-ip", "x-real-ip", "x-forwarded-for"] { h.insert(name, "127.0.0.1".parse().unwrap()); }
        let remote = Some("192.0.2.1".parse().unwrap());
        let peer = Peer::from_socket(remote, &mut h);
        assert_eq!(peer.client_ip, remote);
        assert!(!peer.local && h.is_empty());
        assert!(!Peer::from_socket(None, &mut h).local);
    }
    #[test]
    fn proxy_is_not_local() {
        let mut h = HeaderMap::new();
        let socket = Some("::ffff:127.0.0.1".parse().unwrap());
        h.insert("x-forwarded-for", "192.0.2.2, 127.0.0.1".parse().unwrap());
        let peer = Peer::from_socket(socket, &mut h);
        assert!(!peer.local && peer.trusted_proxy);
        assert_eq!(peer.client_ip, Some("192.0.2.2".parse().unwrap()));
        assert!(Peer::from_socket(socket, &mut h).local);
        h.insert("origin", "https://example.org".parse().unwrap());
        assert!(!Peer::from_socket(socket, &mut h).local);
    }

    #[test]
    fn key_precedence_and_public_boundaries() {
        let uri: Uri = "/v1?key=query".parse().unwrap();
        let mut headers = HeaderMap::new();
        assert_eq!(extract_api_key(&headers, &uri).as_deref(), Some("query"));
        for (name, value, expected) in [("x-goog-api-key", "google", "google"), ("x-api-key", "standard", "standard"), ("authorization", "Bearer first", "first")] {
            headers.insert(name, value.parse().unwrap());
            assert_eq!(extract_api_key(&headers, &uri).as_deref(), Some(expected));
        }
        assert!(!segment("/api/auth/login-extra", PUBLIC));
        assert!(segment("/api/auth/login/nested", PUBLIC));
        assert!(!segment("/api/v10", LLM));
        assert!(prefix("/api/version/update-now", ALWAYS));
    }

    #[test]
    fn public_sso_requires_exact_method_and_path() {
        use axum::http::Method;

        let routes = [
            (Method::GET, "/api/auth/oidc/start"),
            (Method::GET, "/api/auth/oidc/callback"),
            (Method::POST, "/api/auth/oidc/test"),
            (Method::GET, "/api/auth/saml/start"),
            (Method::GET, "/api/auth/saml/metadata"),
            (Method::POST, "/api/auth/saml/acs"),
            (Method::POST, "/api/auth/saml/test"),
        ];
        for method in [Method::GET, Method::POST, Method::HEAD, Method::OPTIONS, Method::PUT, Method::PATCH, Method::DELETE] {
            for (allowed, path) in &routes {
                assert_eq!(public_api(&method, path), &method == allowed, "{method} {path}");
                for suffix in ["/", "/admin", "-admin"] {
                    let adjacent = format!("{path}{suffix}");
                    assert!(!public_api(&method, &adjacent), "{method} {adjacent}");
                }
            }
            for path in ["/api/auth/oidc", "/api/auth/saml", "/api/auth/oidc/settings",
                "/api/auth/saml/settings", "/api/auth/reset-password", "/api/settings", "/api/settings/database"] {
                assert!(!public_api(&method, path), "{method} {path}");
            }
        }
    }

    #[tokio::test]
    async fn validate_persisted_keys() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        for (key, active, expires, valid) in [
            ("enabled", 1, None, true), ("disabled", 0, None, false),
            ("expired", 1, Some("2000-01-01T00:00:00Z"), false),
            ("future", 1, Some("2999-01-01T00:00:00Z"), true),
            ("invalid", 1, Some("invalid"), false),
        ] {
            sqlx::query("INSERT INTO apiKeys(id,key,isActive,expiresAt,createdAt) VALUES(?,?,?,?,CURRENT_TIMESTAMP)")
                .bind(key).bind(key).bind(active).bind(expires).execute(&pool).await.unwrap();
            assert_eq!(validate_api_key(&pool, key).await, valid);
        }
        assert!(!validate_api_key(&pool, "absent").await);
        pool.close().await;
        assert!(!validate_api_key(&pool, "enabled").await);
    }
}
