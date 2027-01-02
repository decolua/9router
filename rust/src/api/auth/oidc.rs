use super::*;
use crate::open_sse::lib::{NetworkPolicy, client, public_proxy_host};
use reqwest::Url;
use serde::Deserialize;

const LIMIT: Duration = Duration::from_secs(10);
const MAX_DOCUMENT: usize = 256 * 1024;
const SCOPES: &str = "openid profile email";

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
}

fn https(value: &str) -> Option<Url> {
    http_url(value).filter(|url| url.scheme() == "https" && public_proxy_host(url))
}

pub(in crate::api) fn trusted(url: &Url) -> bool {
    std::env::var("OIDC_TRUSTED_ORIGINS").is_ok_and(|list| {
        list.split(|c: char| c == ',' || c.is_whitespace()).any(|entry| {
            let Some((_, host)) = entry.split_once("://") else { return false };
            !host.strip_suffix('/').unwrap_or(host).contains(['/', '?', '#', '@', '*', '\\'])
                && http_url(entry).is_some_and(|allowed| allowed.origin() == url.origin())
        })
    })
}

fn oidc_url(value: &str, issuer: &str) -> Option<Url> {
    let url = http_url(value)?;
    if trusted(&url) && http_url(issuer).is_some_and(|url| trusted(&url)) { return Some(url); }
    https(value)
}

pub(super) fn http_url(value: &str) -> Option<Url> {
    let (scheme, rest) = value.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || authority.is_empty()
        || authority.ends_with(':')
        || authority.contains('@')
        || value.contains('\\')
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
        || value.split('%').skip(1).any(|part| {
            !part.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.port() != Some(0))
    .then_some(url)
}

const NETWORK: &str = "OIDC discovery request failed or was blocked by network policy";
const TIMEOUT: &str = "OIDC discovery request timed out";
const UNAVAILABLE: &str = "OIDC discovery service unavailable";
const INVALID: &str = "Invalid OIDC discovery document";

fn discovery_failed(error: &'static str) -> Response {
    let kind = match error {
        NETWORK | TIMEOUT => "network",
        UNAVAILABLE => "upstream",
        _ => "configuration",
    };
    response(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({
            "ok":false,"discoveryOk":false,"clientSecretTested":false,"clientSecretValid":null,
            "error":error,"errorType":kind
        }),
    )
}

fn outbound(cfg: &Value, issuer: &str) -> Outcome<Option<String>> {
    if matches!(cfg["outboundProxyEnabled"], Value::Null | Value::Bool(false)) { return Ok(None); }
    if cfg["outboundProxyEnabled"] != true || cfg["oidcIssuerUrl"] != issuer { return Err(NETWORK); }
    let origin = https(issuer).ok_or(NETWORK)?.origin().ascii_serialization();
    if !approved_origin("ROUTER9_OIDC_PROXY_ORIGINS", &origin) { return Err(NETWORK); }
    let endpoint = cfg["outboundProxyUrl"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or(NETWORK)?;
    crate::open_sse::lib::ProxyRoute {
        outbound: Some(endpoint.to_owned()),
        outbound_no_proxy: cfg["outboundNoProxy"].as_str().unwrap_or_default().to_owned(),
        ..Default::default()
    }.encode().map_err(|_| NETWORK)
}

pub(super) fn approved_origin(setting: &str, origin: &str) -> bool {
    std::env::var(setting).is_ok_and(|list| list.split(',').map(str::trim)
        .any(|entry| entry == origin && https(entry).is_some_and(|url| url.origin().ascii_serialization() == entry)))
}

async fn oidc_client(url: &Url, issuer: &str, proxy: Option<&str>) -> Outcome<reqwest::Client> {
    if proxy.is_none() && trusted(url) && http_url(issuer).is_some_and(|u| trusted(&u)) {
        let name = url.host_str().ok_or(NETWORK)?.trim_matches(['[', ']']);
        let port = url.port_or_known_default().ok_or(NETWORK)?;
        let addresses: Vec<_> = tokio::net::lookup_host((name, port)).await.map_err(|_| NETWORK)?.collect();
        if addresses.is_empty() || addresses.iter().any(|a| a.ip().is_unspecified() || a.ip().is_multicast()) { return Err(NETWORK); }
        return reqwest::Client::builder().no_proxy().retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none()).resolve_to_addrs(name, &addresses)
            .timeout(LIMIT).build().map_err(|_| NETWORK);
    }
    let fixed = proxy.is_some() && approved_origin("ROUTER9_OIDC_PROXY_ORIGINS", &url.origin().ascii_serialization());
    if proxy.is_some() && !fixed { return Err(NETWORK); }
    client(url, &NetworkPolicy { proxy, ..Default::default() }, fixed).await.map_err(|_| NETWORK)
}

async fn discover(issuer: &str, proxy: Option<&str>) -> Result<Discovery, &'static str> {
    if oidc_url(issuer, issuer).is_none_or(|url| url.query().is_some()) {
        return Err("Invalid OIDC issuer URL");
    }
    // Only the discovery URL drops trailing slashes, never the issuer identifier.
    let base = issuer.trim_end_matches('/');
    let url = oidc_url(&format!("{base}/.well-known/openid-configuration"), issuer).ok_or(INVALID)?;
    let http = oidc_client(&url, issuer, proxy)
        .await
        .map_err(|_| NETWORK)?;
    let mut res = http
        .get(url)
        .header(header::ACCEPT, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .send()
        .await
        .map_err(|_| NETWORK)?;
    let status = res.status();
    if status.is_server_error() || matches!(status, StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS) {
        return Err(UNAVAILABLE);
    }
    if status != StatusCode::OK {
        return Err("OIDC discovery endpoint did not return HTTP 200");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| NETWORK)? {
        if chunk.len() > MAX_DOCUMENT - bytes.len() {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
    }
    let doc = parse_discovery(issuer, &bytes)?;
    // Preflight before browser navigation; document() pins fresh addresses at each server request.
    for endpoint in [&doc.authorization_endpoint, &doc.token_endpoint, &doc.jwks_uri] {
        let url = oidc_url(endpoint, issuer).ok_or(INVALID)?;
        oidc_client(&url, issuer, proxy)
            .await
            .map_err(|_| NETWORK)?;
    }
    Ok(doc)
}

fn parse_discovery(issuer: &str, bytes: &[u8]) -> Outcome<Discovery> {
    // Serde also accepts positional arrays for structs, but discovery requires an object.
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(INVALID);
    }
    let doc: Discovery = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if doc.issuer != issuer {
        return Err("OIDC discovery issuer does not match the configured issuer");
    }
    oidc_url(&doc.authorization_endpoint, issuer).ok_or("Invalid OIDC authorization endpoint")?;
    oidc_url(&doc.token_endpoint, issuer).ok_or("Invalid OIDC token endpoint")?;
    oidc_url(&doc.jwks_uri, issuer).ok_or("Invalid OIDC JWKS URI")?;
    Ok(doc)
}

// Callback previews must not depend on request-controlled Host or forwarding headers.
pub(super) fn callback_base(
    configured: Option<&str>,
    bound: Option<axum::Extension<crate::api::BoundPort>>,
) -> Option<Url> {
    let base = configured.map(str::to_owned).or_else(|| {
        ["BASE_URL", "NEXT_PUBLIC_BASE_URL"].iter()
            .find_map(|key| std::env::var(key).ok().filter(|v| !v.trim().is_empty()))
    }).or_else(|| {
        use clap::Parser;
        let port = match bound {
            Some(axum::Extension(crate::api::BoundPort(port))) => port,
            None => crate::cli::Cli::try_parse()
                .or_else(|_| crate::cli::Cli::try_parse_from(["9router"]))
                .ok()?.port,
        };
        Some(format!("http://localhost:{port}"))
    })?;
    let url = http_url(&base)?;
    let local = match url.host()? {
        url::Host::Domain(name) => name == "localhost",
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    };
    (url.query().is_none() && (url.scheme() == "https" || local)).then_some(url)
}

fn callback_uri(request: &Request) -> Option<String> {
    let bound = request.extensions().get::<crate::api::BoundPort>().copied().map(axum::Extension);
    let configured = ["BASE_URL", "NEXT_PUBLIC_BASE_URL"].iter()
        .any(|key| std::env::var(key).is_ok_and(|s| !s.trim().is_empty()));
    let external = request.extensions().get::<Peer>().filter(|peer| !configured && peer.trusted_proxy && peer.secure)
        .and_then(|_| {
            let host = request.extensions().get::<crate::proxy::CallbackHost>().map(|h| h.0.as_str())
                .or_else(|| crate::proxy::header(request.headers(), "host"))?;
            let origin = format!("https://{host}");
            approved_origin("ROUTER9_OIDC_CALLBACK_ORIGINS", &origin).then_some(origin)
        });
    let base = callback_base(external.as_deref(), bound)?;
    Some(format!("{}/api/auth/oidc/callback", base.as_str().trim_end_matches('/')))
}

async fn probe_secret(doc: &Discovery, id: &str, secret: &str, redirect: &str, proxy: Option<&str>) -> Option<bool> {
    let endpoint = oidc_url(&doc.token_endpoint, &doc.issuer)?;
    if endpoint.origin() != oidc_url(&doc.issuer, &doc.issuer)?.origin() || endpoint.query().is_some() { return None; }
    let http = oidc_client(&endpoint, &doc.issuer, proxy).await.ok()?;
    let mut res = http.post(endpoint).form(&[
        ("grant_type", "authorization_code"), ("client_id", id), ("client_secret", secret),
        ("code", "__oidc_test_invalid_code__"), ("redirect_uri", redirect),
        ("code_verifier", "__oidc_test_invalid_verifier__"),
    ]).send().await.ok()?;
    if !matches!(res.status().as_u16(), 400 | 401 | 403) { return None; }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if chunk.len() > MAX_DOCUMENT - bytes.len() { return None; }
        bytes.extend_from_slice(&chunk);
    }
    let reply: Value = serde_json::from_slice(&bytes).ok()?;
    match reply["error"].as_str()? {
        "invalid_client" | "unauthorized_client" => Some(false),
        "invalid_grant" | "invalid_code" => Some(true),
        _ => None,
    }
}

pub(super) async fn test_config(
    State(state): State<AuthState>,
    request: Request,
) -> Response {
    let Ok(cfg) = settings(&state.pool).await else {
        return internal();
    };
    if cfg["requireLogin"] != false && state.session(request.headers()).is_none() {
        return response(StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"}));
    }
    let bad = |error: &str| response(StatusCode::BAD_REQUEST, json!({"error":error}));
    let can_probe = request.extensions().get::<Peer>().is_some_and(|p| p.local && !p.via_proxy)
        && state.session(request.headers()).is_some()
        && crate::api::keys::same_origin(request.headers());
    let redirect = callback_uri(&request);
    let Ok(bytes) = axum::body::Bytes::from_request(request, &state).await else {
        return bad("Invalid request body");
    };
    let Ok(Value::Object(body)) = serde_json::from_slice::<Value>(&bytes) else {
        return bad("Invalid request body");
    };
    for (key, saved) in [("issuerUrl", "oidcIssuerUrl"), ("clientId", "oidcClientId"),
                         ("scopes", "oidcScopes"), ("clientSecret", "oidcClientSecret")] {
        if body.get(key).or_else(|| cfg.get(saved).filter(|v| !v.is_null()))
            .is_some_and(|v| !v.is_string()) {
            return bad(&format!("Invalid {key}"));
        }
    }
    let field = |key: &str, saved: &str| {
        body.get(key)
            .unwrap_or(&cfg[saved]).as_str().unwrap_or_default().trim()
    };
    let issuer = field("issuerUrl", "oidcIssuerUrl");
    let id = field("clientId", "oidcClientId");
    if issuer.trim().is_empty() {
        return bad("Issuer URL is required");
    }
    if oidc_url(issuer, issuer).is_none_or(|url| url.query().is_some()) {
        return bad("Invalid OIDC issuer URL");
    }
    if id.trim().is_empty() {
        return bad("Client ID is required");
    }
    if id != id.trim() || id.chars().any(char::is_control) {
        return bad("Invalid client ID");
    }
    let scopes = field("scopes", "oidcScopes");
    if !scopes.is_empty() && (!scopes.split(' ').any(|s| s == "openid")
        || scopes.split(' ').any(|s| s.is_empty() || !s.bytes().all(|b| matches!(b, 0x21 | 0x23..=0x5b | 0x5d..=0x7e)))) {
        return bad("Invalid OIDC scopes");
    }
    let Some(redirect) = redirect else {
        return internal();
    };
    let same_client = issuer == cfg["oidcIssuerUrl"] && id == cfg["oidcClientId"];
    let explicit = body.get("clientSecret").and_then(Value::as_str).map(str::trim)
        .is_some_and(|s| !s.is_empty() && !crate::api::settings::saml_cert_placeholder(s));
    if !same_client && !explicit && cfg["oidcClientSecret"].as_str().is_some_and(|s| !s.is_empty()) {
        return bad("Provide a new client secret for the changed issuer or client ID.");
    }
    let Ok(proxy) = outbound(&cfg, issuer) else { return discovery_failed(NETWORK) };
    let doc = match tokio::time::timeout(LIMIT, discover(issuer, proxy.as_deref())).await {
        Ok(Ok(doc)) => doc,
        Ok(Err(error)) => return discovery_failed(error),
        Err(_) => return discovery_failed(TIMEOUT),
    };
    // An explicit empty string overrides a saved secret for this discovery check only.
    let supplied = field("clientSecret", "oidcClientSecret");
    let masked = !supplied.is_empty() && crate::api::settings::saml_cert_placeholder(supplied);
    let secret = if masked && same_client { cfg["oidcClientSecret"].as_str().unwrap_or_default() } else { supplied };
    let no_secret = supplied.is_empty();
    let mut result = json!({
        "ok":no_secret,"discoveryOk":true,"clientSecretTested":false,"clientSecretValid":null,
        "issuerUrl":issuer,"clientId":id,"scopes":if scopes.is_empty() { SCOPES } else { scopes },
        "redirectUri":redirect,"authorizationEndpoint":doc.authorization_endpoint,
        "tokenEndpoint":doc.token_endpoint,"jwksUri":doc.jwks_uri,
    });
    if no_secret {
        result["message"] =
            json!("No client secret was provided, so secret validation was skipped.");
    } else if can_probe && (same_client || explicit) && !crate::api::settings::saml_cert_placeholder(secret.trim())
        && oidc_url(&doc.token_endpoint, issuer).zip(oidc_url(issuer, issuer)).is_some_and(|(a,b)| a.origin() == b.origin() && a.query().is_none())
        && settings(&state.pool).await.is_ok_and(|current| current == cfg)
    {
        let accepted = tokio::time::timeout(LIMIT, probe_secret(&doc, id, secret, &redirect, proxy.as_deref())).await.ok().flatten();
        result["clientSecretTested"] = true.into();
        result["clientSecretValid"] = json!(accepted);
        result["ok"] = json!(accepted == Some(true));
        match accepted {
            Some(true) => result["message"] = json!("Token endpoint rejected the test code, not the client credentials."),
            Some(false) => result["error"] = json!("Token endpoint rejected the client credentials."),
            None => result["error"] = json!("Client credential check was inconclusive."),
        }
    } else {
        // Discovery does not establish trust in a token endpoint for stored credentials.
        result["error"] = json!(
            "Discovery loaded. Client secret and token were not checked; sign-in remains unverified."
        );
    }
    response(StatusCode::OK, result)
}

use openidconnect::{
    ClientId, IssuerUrl, Nonce, PkceCodeChallenge,
    core::{
        CoreGenderClaim, CoreIdTokenVerifier, CoreJsonWebKeySet, CoreJweContentEncryptionAlgorithm,
        CoreJwsSigningAlgorithm as Alg,
    },
};
use ring::digest::{SHA256, digest};
use std::sync::LazyLock;

const TTL: Duration = Duration::from_secs(600);
const MAX_FLOWS: usize = 1024;
const COOKIES: [&str; 3] = ["oidc_state", "oidc_nonce", "oidc_code_verifier"];
const START_FAILED: &str = "oidc_start_failed";
const FAILED: &str = "oidc_callback_failed";
const INVALID_STATE: &str = "oidc_invalid_state";
const NOT_CONFIGURED: &str = "oidc_not_configured";
type Outcome<T> = Result<T, &'static str>;

struct Pending {
    created: Instant,
    config: Vec<u8>,
    discovery: Discovery,
}

// Only the browser holds the three raw values; removal precedes the first network call.
static PENDING: LazyLock<Mutex<HashMap<Vec<u8>, Pending>>> = LazyLock::new(Mutex::default);
fn fingerprint(parts: &[&str]) -> Vec<u8> {
    digest(&SHA256, parts.join("\0").as_bytes())
        .as_ref()
        .to_vec()
}

struct Config {
    mode: String,
    issuer: String,
    id: String,
    secret: String,
    scopes: String,
    redirect: String,
    proxy: Option<String>,
}
impl Config {
    fn fingerprint(&self) -> Vec<u8> {
        fingerprint(&[
            &self.mode,
            &self.issuer,
            &self.id,
            &self.secret,
            &self.scopes,
            &self.redirect,
            self.proxy.as_deref().unwrap_or_default(),
        ])
    }
}

async fn runtime(
    state: &AuthState,
    headers: &HeaderMap,
    redirect: Option<String>,
) -> Outcome<Config> {
    let cfg = settings(&state.pool).await.map_err(|_| NOT_CONFIGURED)?;
    if tunnel_blocked(headers, &cfg) {
        return Err(NOT_CONFIGURED);
    }
    load(&cfg, redirect)
}

pub(super) fn configured(cfg: &Value) -> bool {
    let redirect = callback_base(None, None).map(|url| url.to_string());
    load(cfg, redirect).is_ok_and(|config| oidc_url(&config.issuer, &config.issuer).is_some_and(|url| url.query().is_none()))
}

// Mode and credentials only; the callback origin and outbound proxy are runtime conditions.
pub(super) fn credentials_complete(cfg: &Value) -> bool {
    fields(cfg).is_ok()
}

fn fields(cfg: &Value) -> Outcome<Config> {
    if !matches!(cfg["authMode"].as_str(), Some("oidc" | "sso" | "both"))
        || !matches!(cfg["ssoType"], Value::Null) && cfg["ssoType"] != "oidc"
    {
        return Err(NOT_CONFIGURED);
    }
    let required = |key: &str| {
        text(cfg, key)
            .filter(|v| !v.chars().any(char::is_control))
            .filter(|v| key != "oidcClientSecret" || !crate::api::settings::saml_cert_placeholder(v))
            .map(str::to_owned)
            .ok_or(NOT_CONFIGURED)
    };
    let scopes = match &cfg["oidcScopes"] {
        Value::Null => SCOPES,
        Value::String(s) if s.trim().is_empty() => SCOPES,
        Value::String(s) => s.trim(),
        _ => return Err(NOT_CONFIGURED),
    };
    if !scopes.split(' ').any(|s| s == "openid")
        || scopes
            .split(' ')
            .any(|s| s.is_empty() || !s.bytes().all(|b| matches!(b,0x21|0x23..=0x5b|0x5d..=0x7e)))
    {
        return Err(NOT_CONFIGURED);
    }
    Ok(Config {
        mode: required("authMode")?,
        issuer: required("oidcIssuerUrl")?,
        id: required("oidcClientId")?,
        secret: required("oidcClientSecret")?,
        scopes: scopes.to_owned(),
        redirect: String::new(),
        proxy: None,
    })
}

fn load(cfg: &Value, redirect: Option<String>) -> Outcome<Config> {
    let mut config = fields(cfg)?;
    config.proxy = outbound(cfg, &config.issuer).map_err(|_| NOT_CONFIGURED)?;
    config.redirect = redirect.ok_or(NOT_CONFIGURED)?;
    Ok(config)
}

fn secure(peer: &Peer, redirect: Option<&str>) -> bool {
    peer.secure
        || redirect.is_some_and(|s| s.starts_with("https://"))
        || std::env::var("AUTH_COOKIE_SECURE").as_deref() == Ok("true")
}
fn redirect_to(target: &str, secure: bool, values: Option<[&str; 3]>) -> Response {
    let Ok(location) = http::HeaderValue::from_str(target) else {
        return internal();
    };
    let mut res = StatusCode::TEMPORARY_REDIRECT.into_response();
    let headers = res.headers_mut();
    headers.insert(header::LOCATION, location);
    headers.insert(
        header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        http::HeaderValue::from_static("no-referrer"),
    );
    let age = if values.is_some() { TTL.as_secs() } else { 0 };
    let flag = if secure { "; Secure" } else { "" };
    for (key, value) in COOKIES.into_iter().zip(values.unwrap_or([""; 3])) {
        let cookie = format!("{key}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={age}{flag}");
        let Ok(cookie) = cookie.parse() else {
            return internal();
        };
        headers.append(header::SET_COOKIE, cookie);
    }
    res
}
fn failure(error: &str, secure: bool) -> Response {
    redirect_to(&format!("/login?error={error}"), secure, None)
}

pub(super) async fn start(
    State(state): State<AuthState>,
    Extension(peer): Extension<Peer>,
    request: Request,
) -> Response {
    let uri = callback_uri(&request);
    let secure = secure(&peer, uri.as_deref());
    let Ok(cfg) = runtime(&state, request.headers(), uri).await else {
        return failure(NOT_CONFIGURED, secure);
    };
    let Ok(Ok(doc)) = tokio::time::timeout(LIMIT, discover(&cfg.issuer, cfg.proxy.as_deref())).await else {
        return failure(START_FAILED, secure);
    };
    let Some(mut url) = oidc_url(&doc.authorization_endpoint, &cfg.issuer) else {
        return failure(START_FAILED, secure);
    };
    if let Err(error) = recheck_exchange_config(&state, request.headers(), &cfg).await {
        return failure(error, secure);
    }
    let state = Nonce::new_random_len(32);
    let nonce = Nonce::new_random_len(32);
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let values = [
        state.secret().as_str(),
        nonce.secret().as_str(),
        verifier.secret().as_str(),
    ];
    let params = [
        ("response_type", "code"),
        ("client_id", cfg.id.as_str()),
        ("redirect_uri", cfg.redirect.as_str()),
        ("scope", cfg.scopes.as_str()),
        ("state", values[0]),
        ("nonce", values[1]),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ];
    if url.query_pairs().any(|(name, _)| {
        params.iter().any(|(k, _)| *k == name.as_ref())
            || matches!(name.as_ref(), "request" | "request_uri" | "response_mode")
    }) {
        return failure(START_FAILED, secure);
    }
    url.query_pairs_mut().extend_pairs(params);
    let mut pending = PENDING.lock().await;
    pending.retain(|_, p| p.created.elapsed() < TTL);
    if let Ok([csrf, nonce, verifier]) = browser_values(request.headers()) {
        pending.remove(&fingerprint(&[&csrf, &nonce, &verifier]));
    }
    if pending.len() >= MAX_FLOWS {
        return failure(START_FAILED, secure);
    }
    pending.insert(
        fingerprint(&values),
        Pending {
            created: Instant::now(),
            config: cfg.fingerprint(),
            discovery: doc,
        },
    );
    redirect_to(url.as_str(), secure, Some(values))
}

async fn recheck_exchange_config(state: &AuthState, headers: &HeaderMap, cfg: &Config) -> Outcome<()> {
    let current = runtime(state, headers, Some(cfg.redirect.clone())).await?;
    if current.fingerprint() != cfg.fingerprint() {
        return Err(INVALID_STATE);
    }
    Ok(())
}

async fn document<T: serde::de::DeserializeOwned>(
    issuer: &str,
    endpoint: &str,
    proxy: Option<&str>,
    exchange: Option<(&[(&str, &str)], &AuthState, &HeaderMap, &Config)>,
) -> Outcome<T> {
    let url = oidc_url(endpoint, issuer).ok_or(FAILED)?;
    let http = oidc_client(&url, issuer, proxy)
        .await
        .map_err(|_| FAILED)?;
    let req = match exchange {
        Some((body, state, headers, cfg)) => {
            // Discovery and DNS can outlive the settings snapshot taken at callback entry.
            recheck_exchange_config(state, headers, cfg).await?;
            http.post(url).form(body)
        }
        None => http.get(url),
    };
    let mut res = req
        .header(header::ACCEPT, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .send()
        .await
        .map_err(|_| FAILED)?;
    if res.status() != StatusCode::OK {
        return Err(FAILED);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| FAILED)? {
        if chunk.len() > MAX_DOCUMENT - bytes.len() {
            return Err(FAILED);
        }
        bytes.extend_from_slice(&chunk);
    }
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return Err(FAILED);
    }
    serde_json::from_slice(&bytes).map_err(|_| FAILED)
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
struct ExtraClaims {
    nbf: Option<i64>,
}
impl openidconnect::AdditionalClaims for ExtraClaims {}
#[derive(Deserialize)]
struct Exchange {
    id_token: openidconnect::IdToken<
        ExtraClaims,
        CoreGenderClaim,
        CoreJweContentEncryptionAlgorithm,
        Alg,
    >,
    error: Option<String>,
}

struct VerifiedProfile {
    sub: String,
    email: Option<String>,
    name: String,
    expires_at: i64,
}

async fn exchange(
    state: &AuthState,
    headers: &HeaderMap,
    cfg: &Config,
    previous: Discovery,
    code: &str,
    nonce: String,
    verifier: &str,
) -> Outcome<VerifiedProfile> {
    let doc = discover(&cfg.issuer, cfg.proxy.as_deref()).await.map_err(|_| FAILED)?;
    if doc.token_endpoint != previous.token_endpoint
        || doc.jwks_uri != previous.jwks_uri
        || doc.authorization_endpoint != previous.authorization_endpoint
    {
        return Err(FAILED);
    }
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", cfg.redirect.as_str()),
        ("client_id", cfg.id.as_str()),
        ("client_secret", cfg.secret.as_str()),
        ("code_verifier", verifier),
    ];
    let tokens: Exchange = document(&cfg.issuer, &doc.token_endpoint, cfg.proxy.as_deref(), Some((&form, state, headers, cfg))).await?;
    if tokens.error.is_some() {
        return Err(FAILED);
    }
    let keys: CoreJsonWebKeySet = document(&cfg.issuer, &doc.jwks_uri, cfg.proxy.as_deref(), None).await?;
    verify_id_token(tokens, keys, cfg.id.clone(), cfg.issuer.clone(), nonce)
}

fn verify_id_token(
    tokens: Exchange,
    keys: CoreJsonWebKeySet,
    client_id: String,
    issuer: String,
    nonce: String,
) -> Outcome<VerifiedProfile> {
    let id = ClientId::new(client_id);
    let issuer = IssuerUrl::new(issuer).map_err(|_| FAILED)?;
    // A public verifier has no shared secret and cannot accept client-secret MACs.
    let verifier = CoreIdTokenVerifier::new_public_client(id.clone(), issuer, keys)
        .set_allowed_algs([
            Alg::RsaSsaPkcs1V15Sha256,
            Alg::RsaSsaPkcs1V15Sha384,
            Alg::RsaSsaPkcs1V15Sha512,
            Alg::RsaSsaPssSha256,
            Alg::RsaSsaPssSha384,
            Alg::RsaSsaPssSha512,
            Alg::EcdsaP256Sha256,
            Alg::EcdsaP384Sha384,
            Alg::EdDsa,
        ]);
    let claims = tokens
        .id_token
        .claims(&verifier, &Nonce::new(nonce))
        .map_err(|_| FAILED)?;
    let now = chrono::Utc::now();
    let sub = claims.subject().as_str();
    if claims.audiences().len() != 1
        || claims.authorized_party().is_some_and(|party| party != &id)
        || claims.issue_time() > now
        || claims.expiration() <= now
        || claims
            .additional_claims()
            .nbf
            .is_some_and(|t| t > now.timestamp())
        || sub.trim().is_empty()
        || sub.len() > 255
        || !sub.is_ascii()
        || sub.chars().any(char::is_control)
    {
        return Err(FAILED);
    }
    let clean =
        |v: &&str| !v.trim().is_empty() && v.len() <= 255 && !v.chars().any(char::is_control);
    let email = claims.email().map(|v| v.as_str()).filter(clean);
    let name = [
        claims.preferred_username().map(|v| v.as_str()),
        email,
        claims.name().and_then(|v| v.get(None)).map(|v| v.as_str()),
        claims
            .given_name()
            .and_then(|v| v.get(None))
            .map(|v| v.as_str()),
    ]
    .into_iter()
    .flatten()
    .find(clean)
    .unwrap_or(sub);
    Ok(VerifiedProfile {
        sub: sub.to_owned(),
        email: email.map(str::to_owned),
        name: name.to_owned(),
        expires_at: claims.expiration().timestamp(),
    })
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    iss: Option<String>,
}
fn browser_values(headers: &HeaderMap) -> Outcome<[String; 3]> {
    let mut values = [String::new(), String::new(), String::new()];
    for header in headers.get_all(header::COOKIE).iter() {
        for cookie in header.to_str().map_err(|_| INVALID_STATE)?.split(';') {
            let Some((key, value)) = cookie.trim().split_once('=') else {
                continue;
            };
            let Some(i) = COOKIES.iter().position(|k| *k == key) else {
                continue;
            };
            if !values[i].is_empty()
                || value.is_empty()
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            {
                return Err(INVALID_STATE);
            }
            values[i] = value.to_owned();
        }
    }
    if values.iter().any(String::is_empty) {
        return Err(INVALID_STATE);
    }
    Ok(values)
}
async fn finish(
    state: &AuthState,
    headers: &HeaderMap,
    uri: &http::Uri,
    redirect: Option<String>,
) -> Outcome<VerifiedProfile> {
    let query = axum::extract::Query::<Callback>::try_from_uri(uri)
        .map_err(|_| INVALID_STATE)?
        .0;
    let missing = query.state.as_deref().is_none_or(str::is_empty)
        || query.code.as_deref().is_none_or(str::is_empty);
    let callback_error = match query.error.as_deref() {
        Some("access_denied") => Some("access_denied"),
        Some("login_required") => Some("login_required"),
        Some("consent_required") => Some("consent_required"),
        Some(_) => Some(FAILED),
        None if missing => Some("oidc_missing_code"),
        None => None,
    };
    let [csrf, nonce, verifier] = browser_values(headers)
        .map_err(|_| callback_error.unwrap_or(INVALID_STATE))?;
    if query.state.as_deref() != Some(csrf.as_str()) {
        return Err(callback_error.unwrap_or(INVALID_STATE));
    }
    let pending = PENDING
        .lock()
        .await
        .remove(&fingerprint(&[&csrf, &nonce, &verifier]))
        .filter(|p| p.created.elapsed() < TTL)
        .ok_or(INVALID_STATE)?;
    if let Some(error) = callback_error {
        return Err(error);
    }
    let code = query
        .code
        .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
        .ok_or("oidc_missing_code")?;
    let cfg = runtime(state, headers, redirect).await?;
    if pending.config != cfg.fingerprint() || query.iss.is_some_and(|iss| iss != cfg.issuer) {
        return Err(INVALID_STATE);
    }
    let profile = tokio::time::timeout(
        LIMIT,
        exchange(state, headers, &cfg, pending.discovery, &code, nonce, &verifier),
    )
    .await
    .map_err(|_| FAILED)??;
    recheck_exchange_config(state, headers, &cfg).await?;
    if pending.created.elapsed() >= TTL {
        return Err(INVALID_STATE);
    }
    Ok(profile)
}

pub(super) async fn callback(
    State(state): State<AuthState>,
    Extension(peer): Extension<Peer>,
    request: Request,
) -> Response {
    let redirect = callback_uri(&request);
    let secure = secure(&peer, redirect.as_deref());
    let profile = match finish(&state, request.headers(), request.uri(), redirect).await {
        Ok(profile) => profile,
        Err(error) => return failure(error, secure),
    };
    let identity = crate::lib::auth::VerifiedSso::Oidc {
        sub: &profile.sub,
        email: profile.email.as_deref(),
        name: &profile.name,
        expires_at: profile.expires_at,
    };
    let Some(cookie) = state.issue_sso_cookie(identity, secure) else {
        return failure(FAILED, secure);
    };
    let mut res = redirect_to("/dashboard", secure, None);
    if res.status() == StatusCode::TEMPORARY_REDIRECT {
        res.headers_mut().append(header::SET_COOKIE, cookie);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, lib::auth::SESSION_COOKIE};
    use axum::body::{Body, to_bytes};

    #[test]
    fn discovery_rejects_unsafe_browser_token_and_key_urls_offline() {
        const ISSUER: &str = "https://issuer.invalid";
        let valid = json!({
            "issuer": ISSUER,
            "authorization_endpoint": "https://login.invalid/authorize?tenant=a",
            "token_endpoint": "https://issuer.invalid/token",
            "jwks_uri": "https://keys.invalid/jwks"
        });
        let parse = |doc: &Value| parse_discovery(ISSUER, &serde_json::to_vec(doc).unwrap());
        assert!(parse(&valid).is_ok());
        assert!(callback_base(Some("http://localhost:20128"), None).is_some());
        for (field, error) in [
            ("authorization_endpoint", "Invalid OIDC authorization endpoint"),
            ("token_endpoint", "Invalid OIDC token endpoint"),
            ("jwks_uri", "Invalid OIDC JWKS URI"),
        ] {
            for url in [
                "http://login.invalid/path", "http://localhost:20128", "https://127.1/",
                "https://[::ffff:127.0.0.1]/", "https://169.254.169.254/", "https://10.0.0.1/",
                "https://idp.local/", "https://user@login.invalid/", "https://login.invalid/#x",
            ] {
                let mut doc = valid.clone();
                doc[field] = json!(url);
                assert_eq!(parse(&doc).err(), Some(error), "{field}: {url}");
            }
        }
    }

    #[test]
    fn verifies_signed_id_token_and_rejects_wrong_key_or_claims_offline() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as b64};
        use ring::signature::{Ed25519KeyPair, KeyPair};

        const ISSUER: &str = "https://issuer.invalid";
        const CLIENT: &str = "dashboard";
        const NONCE: &str = "callback-nonce";
        let key = || {
            let pkcs8 = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
            Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap()
        };
        let trusted = key();
        let jwks: CoreJsonWebKeySet = serde_json::from_value(json!({"keys": [{
            "kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "use": "sig",
            "x": b64.encode(trusted.public_key().as_ref())
        }]})).unwrap();
        let header = b64.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let verify = |claims: &Value, signer: &Ed25519KeyPair| {
            let payload = b64.encode(serde_json::to_vec(claims).unwrap());
            let input = format!("{header}.{payload}");
            let signature = b64.encode(signer.sign(input.as_bytes()).as_ref());
            let tokens = serde_json::from_value(json!({
                "id_token": format!("{input}.{signature}")
            })).unwrap();
            verify_id_token(tokens, jwks.clone(), CLIENT.into(), ISSUER.into(), NONCE.into())
        };
        let now = chrono::Utc::now().timestamp();
        let valid = json!({
            "iss": ISSUER, "aud": CLIENT, "azp": CLIENT, "nonce": NONCE,
            "sub": "sample-user", "iat": now - 60, "exp": now + 300
        });
        assert_eq!(verify(&valid, &trusted).unwrap().sub, "sample-user");
        assert_eq!(verify(&valid, &key()).err(), Some(FAILED));
        for (field, value) in [
            ("aud", json!("other-client")),
            ("aud", json!([CLIENT, "other-client"])),
            ("iss", json!("https://other.invalid")),
            ("nonce", json!("other-nonce")),
            ("azp", json!("other-client")),
        ] {
            let mut changed = valid.clone();
            changed[field] = value;
            assert_eq!(verify(&changed, &trusted).err(), Some(FAILED), "{field}");
        }
    }

    #[test]
    fn callback_base_prefers_configuration_over_bound_port_and_ignores_host() {
        for port in [49161, 53729] {
            let request = axum::http::Request::post("/api/auth/oidc/test")
                .extension(crate::api::BoundPort(port))
                .header(header::HOST, "untrusted.invalid:9090")
                .header("x-forwarded-host", "forwarded.invalid")
                .header("x-forwarded-proto", "https")
                .body(Body::empty()).unwrap();
            let bound = request.extensions().get::<crate::api::BoundPort>().copied().map(axum::Extension);
            let configured = "https://sp.example:8443/dashboard/";
            assert_eq!(callback_base(Some(configured), bound).unwrap().as_str(), configured);
            assert!(callback_base(Some("http://untrusted.invalid"), bound).is_none());
            let expected = ["BASE_URL", "NEXT_PUBLIC_BASE_URL"].into_iter()
                .filter_map(|key| std::env::var(key).ok())
                .find(|value| !value.trim().is_empty())
                .unwrap_or_else(|| format!("http://localhost:{port}"));
            let expected_uri = callback_base(Some(&expected), None).map(|url| {
                format!("{}/api/auth/oidc/callback", url.as_str().trim_end_matches('/'))
            });
            assert!(callback_uri(&request) == expected_uri);
        }
    }

    #[tokio::test]
    async fn rejects_wrong_state_cookies_and_replay_before_exchange() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        let values = ["callback-state", "callback-nonce", "callback-verifier"];
        let key = fingerprint(&values);
        let pending = Pending {
            created: Instant::now(),
            config: Vec::new(),
            discovery: Discovery {
                issuer: String::new(),
                authorization_endpoint: String::new(),
                token_endpoint: String::new(),
                jwks_uri: String::new(),
            },
        };
        assert!(PENDING.lock().await.insert(key.clone(), pending).is_none());
        let uri = "/api/auth/oidc/callback?code=test&state=callback-state".parse().unwrap();
        let wrong = "/api/auth/oidc/callback?code=test&state=other".parse().unwrap();
        let cookies = |parts: [&str; 3]| {
            let cookie = COOKIES.into_iter().zip(parts)
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>().join("; ");
            let mut headers = HeaderMap::new();
            headers.insert(header::COOKIE, cookie.parse().unwrap());
            headers
        };
        let valid = cookies(values);
        // No redirect URI: even a valid flow stops at runtime configuration before discovery.
        assert_eq!(finish(&state, &valid, &wrong, None).await.err(), Some(INVALID_STATE));
        for i in 0..values.len() {
            let mut changed = values;
            changed[i] = "other";
            let headers = cookies(changed);
            assert_eq!(finish(&state, &headers, &uri, None).await.err(), Some(INVALID_STATE));
        }
        assert!(PENDING.lock().await.contains_key(&key));
        assert_eq!(finish(&state, &valid, &uri, None).await.err(), Some(NOT_CONFIGURED));
        assert!(!PENDING.lock().await.contains_key(&key));
        assert_eq!(finish(&state, &valid, &uri, None).await.err(), Some(INVALID_STATE));
    }

    #[tokio::test]
    async fn changed_issuer_or_client_consumes_state_before_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        // Loopback issuers fail locally with FAILED if the binding check is skipped.
        let original = json!({
            "authMode": "oidc", "outboundProxyEnabled": false,
            "oidcIssuerUrl": "https://127.0.0.1/first", "oidcClientId": "dashboard",
            "oidcClientSecret": "test-only", "oidcScopes": SCOPES
        });
        let redirect = || Some("http://localhost/api/auth/oidc/callback".to_owned());
        let values = ["config-state", "config-nonce", "config-verifier"];
        let key = fingerprint(&values);
        let mut headers = HeaderMap::new();
        for (name, value) in COOKIES.into_iter().zip(values) {
            headers.append(header::COOKIE, format!("{name}={value}").parse().unwrap());
        }
        let uri = "/api/auth/oidc/callback?code=test&state=config-state".parse().unwrap();
        db::update_settings(&state.pool, &original).await.unwrap();
        let cfg = runtime(&state, &headers, redirect()).await.unwrap();
        for change in [
            json!({"oidcIssuerUrl": "https://127.0.0.1/second"}),
            json!({"oidcClientId": "different-client"}),
        ] {
            let pending = Pending {
                created: Instant::now(),
                config: cfg.fingerprint(),
                discovery: Discovery {
                    issuer: cfg.issuer.clone(),
                    authorization_endpoint: String::new(),
                    token_endpoint: String::new(),
                    jwks_uri: String::new(),
                },
            };
            assert!(PENDING.lock().await.insert(key.clone(), pending).is_none());
            db::update_settings(&state.pool, &change).await.unwrap();
            assert_eq!(finish(&state, &headers, &uri, redirect()).await.err(), Some(INVALID_STATE));
            assert!(!PENDING.lock().await.contains_key(&key));
            db::update_settings(&state.pool, &original).await.unwrap();
            assert_eq!(finish(&state, &headers, &uri, redirect()).await.err(), Some(INVALID_STATE));
        }
    }

    #[tokio::test]
    async fn rechecks_settings_after_discovery_before_sending_secret_offline() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        let headers = HeaderMap::new();
        let original = json!({
            "authMode": "oidc", "outboundProxyEnabled": false,
            "oidcIssuerUrl": "https://issuer.invalid", "oidcClientId": "dashboard",
            "oidcClientSecret": "test-only", "oidcScopes": SCOPES
        });
        db::update_settings(&state.pool, &original).await.unwrap();
        let redirect = Some("http://localhost/api/auth/oidc/callback".to_owned());
        let cfg = runtime(&state, &headers, redirect).await.unwrap();
        assert_eq!(recheck_exchange_config(&state, &headers, &cfg).await, Ok(()));
        for (change, error) in [
            (json!({"oidcIssuerUrl": "https://other.invalid"}), INVALID_STATE),
            (json!({"oidcClientId": "other-client"}), INVALID_STATE),
            (json!({"oidcClientSecret": "rotated-test-only"}), INVALID_STATE),
            (json!({"oidcScopes": "openid"}), INVALID_STATE),
            (json!({"authMode": "password"}), NOT_CONFIGURED),
            (json!({"outboundProxyEnabled": true}), NOT_CONFIGURED),
        ] {
            db::update_settings(&state.pool, &change).await.unwrap();
            assert_eq!(recheck_exchange_config(&state, &headers, &cfg).await, Err(error));
            db::update_settings(&state.pool, &original).await.unwrap();
            assert_eq!(recheck_exchange_config(&state, &headers, &cfg).await, Ok(()));
        }
    }

    #[tokio::test]
    async fn rejects_invalid_fields_before_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        // The proxy guard blocks discovery even if validation regresses.
        db::update_settings(&pool, &json!({
            "requireLogin": true, "outboundProxyEnabled": true,
            "oidcIssuerUrl": "https://idp.example.com", "oidcClientId": "dashboard",
            "oidcScopes": SCOPES
        })).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", state.issue());
        for (body, error) in [
            ("{", "Invalid request body"),
            ("[]", "Invalid request body"),
            (r#"{"issuerUrl":null}"#, "Invalid issuerUrl"),
            (r#"{"issuerUrl":"https://127.0.0.1"}"#, "Invalid OIDC issuer URL"),
            (r#"{"issuerUrl":"https://idp.example.com?x=1"}"#, "Invalid OIDC issuer URL"),
            (r#"{"clientId":42}"#, "Invalid clientId"),
            (r#"{"clientId":" "}"#, "Client ID is required"),
            (r#"{"clientId":"a\nb"}"#, "Invalid client ID"),
            (r#"{"scopes":[]}"#, "Invalid scopes"),
            (r#"{"scopes":"profile"}"#, "Invalid OIDC scopes"),
            (r#"{"scopes":"openid  email"}"#, "Invalid OIDC scopes"),
            (r#"{"scopes":"openid a\\b"}"#, "Invalid OIDC scopes"),
            (r#"{"clientSecret":false}"#, "Invalid clientSecret"),
        ] {
            let request = axum::http::Request::post("/api/auth/oidc/test")
                .header(header::COOKIE, cookie.as_str())
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body)).unwrap();
            let res = test_config(State(state.clone()), request).await;
            assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{body}");
            assert!(!res.headers().contains_key(header::SET_COOKIE));
            let bytes = to_bytes(res.into_body(), 16384).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!({"error":error}), "{body}");
        }
    }
}
