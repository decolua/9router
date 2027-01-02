pub(super) mod oidc;
mod saml;

use crate::api::auto_options;
use axum::{Router, Json, Extension, extract::{Request,State,FromRequest}, http::{HeaderMap, StatusCode, header}, response::{Response, IntoResponse}};
use crate::{lib::auth::{AuthState, settings, SESSION_COOKIE}, proxy::{Peer, tunnel_blocked}};
use serde_json::{Value,json};
use std::{collections::HashMap, net::IpAddr, sync::Arc, time::{Duration,Instant}};
use tokio::sync::Mutex;

const RESET_HINT: &str = "Forgot password? Reset to default via 9Router CLI → Settings → Reset Password to Default.";
const DELAYS: [u64;4] = [30,120,600,1800];
const WINDOW: Duration = Duration::from_secs(3600);
const MAX_FAILS: usize = 5;

#[derive(Default)]
struct Attempts { fails: usize, level: usize, last: Option<Instant>, until: Option<Instant> }
impl Attempts {
    fn retry(&mut self, now: Instant) -> Option<u64> {
        if self.last.is_some_and(|t| now.saturating_duration_since(t) > WINDOW) { *self = Self::default(); }
        let remaining = self.until?.checked_duration_since(now)?;
        (!remaining.is_zero()).then(|| remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0))
    }
    fn fail(&mut self, now: Instant) -> usize {
        self.last = Some(now);
        self.fails += 1;
        if self.fails >= MAX_FAILS {
            self.until = Some(now + Duration::from_secs(DELAYS[self.level]));
            self.level = (self.level + 1).min(DELAYS.len()-1);
            self.fails = 0;
        }
        MAX_FAILS - self.fails
    }
}
type Limiter = Arc<Mutex<HashMap<Option<IpAddr>,Arc<Mutex<Attempts>>>>>;

#[derive(Clone)]
pub(super) struct TunnelOrigin(pub(super) String);

pub(super) fn tunnel_sso_origin(cfg: &Value, path: &str, origin: &str) -> bool {
    let base = if path.starts_with("/api/auth/saml/") {
        cfg["baseUrl"].as_str().filter(|value| !value.is_empty())
    } else { None };
    oidc::callback_base(base, None).is_some_and(|url| url.origin().ascii_serialization() == origin && url.path() == "/")
}

pub fn router() -> Router<AuthState> {
    let limits: Limiter = Default::default();
    saml::router()
        .route("/api/auth/oidc/start", auto_options!(get(oidc::start)))
        .route("/api/auth/oidc/callback", auto_options!(get(oidc::callback)))
        .route("/api/auth/oidc/test", auto_options!(post(oidc::test_config)))
        .route("/api/auth/login", auto_options!(post(login)))
        .route("/api/auth/logout", auto_options!(post(logout)))
        .route(
            "/api/settings",
            auto_options!(get(super::settings::settings).patch(super::settings::change_password)),
        )
        .route("/api/auth/reset-password", auto_options!(post(reset)))
        .route("/api/auth/status", auto_options!(get(status_request)))
        .layer(Extension(limits))
}
fn response(code: StatusCode, value: Value) -> Response {
    (code, [(header::CACHE_CONTROL,"no-store")],Json(value)).into_response()
}
fn internal() -> Response { response(StatusCode::INTERNAL_SERVER_ERROR,json!({"error":"Authentication unavailable"})) }
fn locked(seconds:u64) -> Response {
    let mut res = response(StatusCode::TOO_MANY_REQUESTS,json!({"error":format!("Too many failed attempts. Try again in {seconds}s. {RESET_HINT}"),"retryAfter":seconds,"resetHint":RESET_HINT}));
    res.headers_mut().insert(header::RETRY_AFTER,seconds.into());
    res
}
fn text<'a>(cfg:&'a Value,key:&str) -> Option<&'a str> { cfg[key].as_str().map(str::trim).filter(|s| !s.is_empty()) }
fn saml(cfg:&Value) -> bool {
    saml::configured(cfg)
}

// OIDC sign-in readiness is owned by the runtime so settings saves cannot outrun it.
pub(crate) fn oidc_sign_in_ready(cfg: &Value) -> bool {
    oidc::configured(cfg)
}

const SAML_UNAVAILABLE: &str = "saml_sign_in_unavailable";

const OIDC_UNAVAILABLE: &str = "oidc_sign_in_unavailable";

// Legacy SAML-only settings may inherit the default OIDC selector.
pub(crate) fn saml_selected(mode: &str, selector: &Value) -> bool {
    let provider = selector.as_str().map(str::trim);
    match mode {
        "saml" => selector.is_null() || matches!(provider, Some("" | "oidc" | "saml")),
        "oidc" => selector == "saml",
        "sso" | "both" => provider == Some("saml"),
        _ => false,
    }
}

fn sso_only_provider(cfg: &Value) -> Option<&str> {
    match text(cfg, "authMode")? {
        // Legacy SAML mode can inherit the default OIDC selector from settings.
        "saml" => Some("saml"),
        "sso" | "oidc" => Some(text(cfg, "ssoType").unwrap_or("oidc")),
        "password" | "both" => None,
        _ => Some("unknown"),
    }
}

const AUTH_MODES: [&str; 5] = ["password", "both", "oidc", "sso", "saml"];
const SSO_TYPES: [&str; 2] = ["oidc", "saml"];

// Status must stay inside the dashboard whitelist even for a hand-edited settings row.
fn status_auth_mode(cfg: &Value) -> &str {
    match text(cfg, "authMode") {
        None => "password",
        Some(mode) if AUTH_MODES.contains(&mode) => mode,
        Some(_) => "sso",
    }
}

fn status_sso_type<'a>(cfg: &'a Value, provider: Option<&str>) -> &'a str {
    match provider {
        Some("saml") => "saml",
        Some(_) => "oidc",
        None => text(cfg, "ssoType")
            .filter(|kind| SSO_TYPES.contains(kind))
            .unwrap_or("oidc"),
    }
}

fn password_denial(cfg: &Value) -> Option<Response> {
    let provider = sso_only_provider(cfg)?;
    if provider == "saml" && !saml(cfg) {
        return Some(response(StatusCode::FORBIDDEN, json!({
            "code": SAML_UNAVAILABLE,
            "error": "SAML sign-in is unavailable and password login is disabled. Ask your administrator to restore access through the previous SAML-enabled deployment."
        })));
    }
    if provider == "oidc" && !oidc::configured(cfg) {
        // Complete credentials still demand SSO; an unsupported runtime never restores password login.
        let error = if oidc::credentials_complete(cfg) {
            "Password login is disabled. Use OIDC sign in."
        } else {
            "OIDC sign-in is unavailable and password login is disabled. Contact your administrator."
        };
        return Some(response(StatusCode::FORBIDDEN, json!({
            "code": OIDC_UNAVAILABLE,
            "error": error
        })));
    }
    // SSO readiness must never enable a password fallback in an SSO-only mode.
    let error = match provider {
        "saml" => "Password login is disabled. Use SAML SSO sign in.",
        "oidc" => "Password login is disabled. Use OIDC sign in.",
        _ => "Password login is disabled.",
    };
    Some(response(StatusCode::FORBIDDEN, json!({"error":error})))
}

#[test]
fn legacy_saml_policy_is_independent_of_sign_in_readiness() {
    let mut cfg = json!({"authMode":"saml", "samlEntryPoint":"https://example.org/sso", "samlCert":"legacy"});
    assert!(!saml(&cfg));
    assert_eq!(password_denial(&cfg).unwrap().status(), StatusCode::FORBIDDEN);
    cfg["ssoType"] = json!("saml");
    for mode in ["sso", "oidc", "saml"] {
        cfg["authMode"] = json!(mode);
        assert_eq!(password_denial(&cfg).unwrap().status(), StatusCode::FORBIDDEN);
    }
    for mode in ["password", "both"] {
        cfg["authMode"] = json!(mode);
        assert!(password_denial(&cfg).is_none());
    }
    cfg["authMode"] = json!("sso");
    cfg["samlCert"] = json!("");
    assert!(password_denial(&cfg).is_some());
    cfg["samlCert"] = json!(" ");
    assert!(password_denial(&cfg).is_some());
    cfg["samlEntryPoint"] = Value::Null;
    assert!(password_denial(&cfg).is_some());
}

#[test]
fn oidc_environment_shortfall_keeps_sso_only() {
    // Complete credentials; the callback origin is unreachable for this host unless BASE_URL is set.
    let mut cfg = json!({
        "authMode": "oidc", "ssoType": "oidc", "outboundProxyEnabled": true,
        "oidcIssuerUrl": "https://idp.example.test", "oidcClientId": "dashboard",
        "oidcClientSecret": "test-only", "oidcScopes": "openid profile email"
    });
    assert!(!oidc::configured(&cfg));
    assert!(oidc::credentials_complete(&cfg));
    assert_eq!(password_denial(&cfg).unwrap().status(), StatusCode::FORBIDDEN);
    // Missing credentials stay SSO-only too.
    cfg["oidcClientSecret"] = json!("");
    assert!(!oidc::credentials_complete(&cfg));
    assert_eq!(password_denial(&cfg).unwrap().status(), StatusCode::FORBIDDEN);
    // SSO-only never restores password login, whether or not this host can run OIDC.
    cfg["oidcClientSecret"] = json!("test-only");
    cfg["outboundProxyEnabled"] = json!(false);
    assert_eq!(password_denial(&cfg).unwrap().status(), StatusCode::FORBIDDEN);
    cfg["authMode"] = json!("both");
    assert!(password_denial(&cfg).is_none());
}

async fn login(State(state): State<AuthState>, Extension(peer): Extension<Peer>, Extension(limits): Extension<Limiter>, request: Request) -> Response {
    let bucket = {
        let mut limits = limits.lock().await;
        if limits.len() >= 1024 {
            limits.retain(|_,v| Arc::strong_count(v)>1 || v.try_lock().map(|a|a.last.is_some_and(|t|t.elapsed()<=WINDOW)).unwrap_or(true));
        }
        limits.entry(peer.client_ip).or_default().clone()
    };
    let mut attempts = bucket.lock().await;
    if let Some(seconds) = attempts.retry(Instant::now()) { return locked(seconds); }
    let headers = request.headers().clone();
    let Ok(body) = axum::body::Bytes::from_request(request, &state).await else { return internal() };
    let Ok(input) = serde_json::from_slice::<Value>(&body) else { return internal() };
    if input.is_null() { return internal(); }
    let Ok(cfg) = settings(&state.pool).await else { return internal() };
    if tunnel_blocked(&headers,&cfg) { return response(StatusCode::FORBIDDEN,json!({"error":"Dashboard access via tunnel is disabled"})); }
    if let Some(denial) = password_denial(&cfg) { return denial; }
    let password = input["password"].as_str().unwrap_or_default();
    let Ok(initial) = crate::lib::auth::initial_password() else { return internal() };
    let stored = cfg["password"].as_str().filter(|s| !s.is_empty());
    if !cfg["password"].is_null() && !cfg["password"].is_string() { return internal(); }
    let valid = if let Some(hash) = stored {
        let Some(password) = input["password"].as_str().map(str::to_owned) else { return internal() };
        let hash = hash.to_owned();
        match tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash)).await {
            Ok(Ok(ok)) => ok,
            _ => return internal(),
        }
    } else {
        let expected = initial.as_deref().unwrap_or(crate::lib::auth::DEFAULT_PASSWORD);
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256,expected.as_bytes());
        ring::hmac::verify(&key,password.as_bytes(),ring::hmac::sign(&key,expected.as_bytes()).as_ref()).is_ok()
    };
    if !valid {
        let now = Instant::now();
        let left = attempts.fail(now);
        if let Some(seconds) = attempts.retry(now) { return locked(seconds); }
        return response(StatusCode::UNAUTHORIZED,json!({"error":format!("Invalid password. {left} attempt(s) left before lockout."),"remainingBeforeLock":left}));
    }
    // A password change or reset may have completed while bcrypt was running.
    let _guard = crate::lib::auth::PASSWORD_WRITE.lock().await;
    let Ok(latest) = settings(&state.pool).await else { return internal() };
    if tunnel_blocked(&headers, &latest) {
        return response(StatusCode::FORBIDDEN, json!({"error":"Dashboard access via tunnel is disabled"}));
    }
    if let Some(denial) = password_denial(&latest) { return denial; }
    let changed = || response(StatusCode::CONFLICT, json!({"error":crate::lib::auth::PASSWORD_CHANGED}));
    if latest["password"] != cfg["password"] { return changed(); }
    *attempts = Attempts::default();
    if stored.is_none() && initial.is_none() && !peer.local {
        return response(StatusCode::FORBIDDEN,json!({"success":false,"error":"Default password must be changed before remote access. Change it from the local machine (or set INITIAL_PASSWORD).","mustChangePassword":true}));
    }
    let value = match state.issue_password_cookie(peer.secure, stored.unwrap_or_default()).await {
        Ok(value) => value,
        Err(crate::lib::auth::PasswordSessionError::Changed) => return changed(),
        Err(_) => return internal(),
    };
    let mut res = response(StatusCode::OK,json!({"success":true,"mustChangePassword":false}));
    res.headers_mut().insert(header::SET_COOKIE,value);
    res
}
async fn logout(State(state): State<AuthState>, Extension(peer): Extension<Peer>, headers: HeaderMap) -> Response {
    if state.revoke(&headers).await.is_err() {
        return response(StatusCode::SERVICE_UNAVAILABLE, json!({"error":"Unable to sign out. Please retry."}));
    }
    let mut res = response(StatusCode::OK,json!({"success":true}));
    for name in [SESSION_COOKIE,"oidc_state","oidc_nonce","oidc_code_verifier"] {
        let secure = AuthState::cookie_secure_suffix(peer.secure);
        let Ok(value) = format!("{name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax{secure}").parse() else { return internal() };
        res.headers_mut().append(header::SET_COOKIE,value);
    }
    res
}
async fn reset(State(state):State<AuthState>) -> Response {
    let _guard = crate::lib::auth::PASSWORD_WRITE.lock().await;
    match crate::db::update_settings(&state.pool, &json!({"password": null})).await {
        Ok(_) => response(StatusCode::OK,json!({"success":true})),
        Err(_) => internal(),
    }
}
#[cfg(test)]
async fn status(state: State<AuthState>, headers: HeaderMap) -> Response {
    status_request(state, None, headers).await
}

async fn status_request(State(state): State<AuthState>, tunnel: Option<Extension<TunnelOrigin>>, headers: HeaderMap) -> Response {
    let (cfg, session, ready) = match settings(&state.pool).await {
        Ok(cfg) => (cfg, state.session(&headers), true),
        Err(_) => (Value::Null, None, false),
    };
    let authenticated = session.is_some();
    let session = session.unwrap_or_default();
    let method = if session["saml"]==true {"SAML"} else if session["oidc"]==true {"OIDC"} else {"Password"};
    let name = ["samlName","samlEmail","oidcName","oidcEmail"].iter().find_map(|k|text(&session,k)).map(str::to_owned).unwrap_or_else(||format!("{method} user"));
    let provider = sso_only_provider(&cfg);
    let allowed = ready && !tunnel_blocked(&headers, &cfg);
    let reachable = |path: &str| tunnel.as_ref().is_none_or(|Extension(origin)| tunnel_sso_origin(&cfg, path, &origin.0));
    let saml_ready = allowed && saml(&cfg) && reachable("/api/auth/saml/start");
    let oidc_ready = allowed && oidc::configured(&cfg) && reachable("/api/auth/oidc/start");
    // Configuration presence is distinct from eligibility to start an SSO flow.
    let oidc_configured = allowed && reachable("/api/auth/oidc/start")
        && super::settings::oidc_configured(|key| &cfg[key]);
    let mut res = response(StatusCode::OK,json!({
        "requireLogin":cfg["requireLogin"]!=false,"authMode":status_auth_mode(&cfg),"ssoType":status_sso_type(&cfg,provider),
        "oidcConfigured":oidc_configured,"oidcLoginLabel":text(&cfg,"oidcLoginLabel").unwrap_or("Sign in with OIDC"),
        "samlConfigured":saml_ready,"samlLoginLabel":text(&cfg,"samlLoginLabel").unwrap_or("Sign in with SAML SSO"),
        "hasPassword":cfg["password"].as_str().is_some_and(|s| !s.is_empty()),"displayName":name,"loginMethod":method,"authenticated":authenticated,
        "oidcName":text(&session,"oidcName"),"oidcEmail":text(&session,"oidcEmail"),"oidcLogin":session["oidc"]==true,
        "samlName":text(&session,"samlName"),"samlEmail":text(&session,"samlEmail"),"samlLogin":session["saml"]==true
    }));
    let unavailable = match provider {
        Some("saml") if !saml_ready => Some(SAML_UNAVAILABLE),
        Some("oidc") if !oidc_ready => Some(OIDC_UNAVAILABLE),
        Some("saml" | "oidc") | None => None,
        Some(_) => Some("sso_sign_in_unavailable"),
    };
    if let Some(error) = unavailable.filter(|_| cfg["requireLogin"] != false && !authenticated) {
        res.headers_mut().insert("x-auth-error", header::HeaderValue::from_static(error));
    }
    if ready {
        res.headers_mut().insert("x-auth-status", header::HeaderValue::from_static("ready"));
    }
    res
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn closed_settings_pool_defaults_status_and_blocks_password_login() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        crate::db::update_settings(&pool, &json!({"authMode":"sso"})).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        let peer = Peer { local: true, ..Peer::default() };
        let limits = Limiter::default();
        let request = || Request::new(axum::body::Body::from(
            json!({"password":crate::lib::auth::DEFAULT_PASSWORD}).to_string(),
        ));
        let denied = login(State(state.clone()), Extension(peer), Extension(limits.clone()), request()).await;
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);

        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, format!("{SESSION_COOKIE}={}", state.issue()).parse().unwrap());
        assert!(state.session(&headers).is_some());
        state.pool.close().await;
        let info = status(State(state.clone()), headers).await;
        assert_eq!(info.status(), StatusCode::OK);
        assert_eq!(info.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!info.headers().contains_key(header::SET_COOKIE));
        let body = axum::body::to_bytes(info.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({
            "requireLogin":true, "authMode":"password", "ssoType":"oidc",
            "oidcConfigured":false, "oidcLoginLabel":"Sign in with OIDC",
            "samlConfigured":false, "samlLoginLabel":"Sign in with SAML SSO",
            "hasPassword":false, "displayName":"Password user", "loginMethod":"Password",
            "authenticated":false, "oidcName":null, "oidcEmail":null, "oidcLogin":false,
            "samlName":null, "samlEmail":null, "samlLogin":false
        }));

        let res = login(State(state), Extension(peer), Extension(limits), request()).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!res.headers().contains_key(header::SET_COOKIE));
        let body = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"error":"Authentication unavailable"}));
    }

    #[test]
    fn status_values_stay_in_dashboard_whitelist() {
        let cfg = json!({"authMode":"bogus","ssoType":"carrier-pigeon"});
        assert_eq!(status_auth_mode(&cfg), "sso");
        assert_eq!(status_sso_type(&cfg, Some("unknown")), "oidc");
        assert_eq!(status_sso_type(&cfg, None), "oidc");
        assert_eq!(status_sso_type(&json!({"ssoType":"saml"}), None), "saml");
        assert_eq!(status_auth_mode(&json!({"authMode":"both"})), "both");
        assert_eq!(status_auth_mode(&json!({})), "password");
    }

    #[test]
    fn progressive_lock() {
        let mut a = Attempts::default();
        let mut now = Instant::now();
        for seconds in [30,120,600,1800,1800] {
            for _ in 0..5 { a.fail(now); }
            assert_eq!(a.retry(now),Some(seconds));
            now += Duration::from_secs(seconds);
            assert_eq!(a.retry(now),None);
        }
        a.retry(now + WINDOW);
        assert_eq!(a.level,0);
    }
}
