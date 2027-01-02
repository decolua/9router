use super::{internal, response, settings, text};
use crate::lib::auth::AuthState;
use crate::api::auto_options;
use axum::{
    Router,
    body::Bytes,
    extract::{FromRequest, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use url::Url;

const ISSUER: &str = "urn:9router:sp";
const METADATA: &str = "/api/auth/saml/metadata";

pub(super) fn router() -> Router<AuthState> {
    Router::new()
        .route("/api/auth/saml/start", auto_options!(get(start)))
        .route("/api/auth/saml/acs", auto_options!(post(acs)))
        .layer(Extension(Arc::new(Flows::new())))
        .route(METADATA, auto_options!(get(metadata)))
        .route("/api/auth/saml/test", auto_options!(post(test_config)))
}

use crate::{
    api::BoundPort,
    lib::auth::VerifiedSso,
    proxy::{CallbackHost, Peer, tunnel_blocked},
};
use axum::{
    Extension,
    http::{HeaderMap, HeaderValue},
    response::Redirect,
};
use samael::{
    Certificate, EntityDescriptor, SignaturePolicy,
    service_provider::{ExpectedRequest, ServiceProvider, VerifiedAssertion},
};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

const STATE: &str = "__Host-saml_state";
const TTL: Duration = Duration::from_secs(600);
const SKEW: Duration = Duration::from_secs(60);
const MAX_PENDING: usize = 1024;
const MAX_USED: usize = 8192;
const MAX_XML: usize = 256 * 1024;
const MAX_FORM: usize = 5 * MAX_XML;
const MAX_PARALLEL: usize = 4;
const INVALID: &str = "saml_acs_failed";

#[derive(PartialEq, serde::Serialize)]
struct Config {
    mode: String,
    entry: String,
    issuer: String,
    idp: String,
    cert: String,
    acs: String,
    email: Option<String>,
    name: Option<String>,
}

pub(super) fn configured(cfg: &Value) -> bool {
    Config::load(cfg, None, None).is_some_and(|config| config.ready())
}

// Mirrors JS's getSamlBaseUrl request-derived fallback (x-forwarded-proto/host, then Host),
// but only trusts it from a verified local reverse proxy and an operator-approved origin —
// same guard oidc.rs::callback_uri uses, via a dedicated allowlist setting.
fn external_origin(peer: &Peer, headers: &HeaderMap, callback_host: Option<&str>) -> Option<String> {
    let configured = ["BASE_URL", "NEXT_PUBLIC_BASE_URL"].iter()
        .any(|key| std::env::var(key).is_ok_and(|s| !s.trim().is_empty()));
    if configured || !peer.trusted_proxy || !peer.secure {
        return None;
    }
    let host = callback_host.or_else(|| crate::proxy::header(headers, "host"))?;
    let origin = format!("https://{host}");
    super::oidc::approved_origin("ROUTER9_SAML_CALLBACK_ORIGINS", &origin).then_some(origin)
}

impl Config {
    fn load(cfg: &Value, bound: Option<Extension<BoundPort>>, external: Option<&str>) -> Option<Self> {
        let mode = text(cfg, "authMode")?;
        if !super::saml_selected(mode, &cfg["ssoType"]) {
            return None;
        }
        let entry = cfg["samlEntryPoint"].as_str()?;
        let issuer = match cfg.get("samlIssuer") {
            None | Some(Value::Null) => ISSUER,
            Some(v) => v.as_str()?,
        };
        let issuer = if issuer.is_empty() { ISSUER } else { issuer };
        // JS (@node-saml/node-saml) trusts the IdP by its signing cert alone and has no separate
        // IdP entity ID concept — default to the entry point so the locally-built IdP metadata
        // document still has a valid entityID, without requiring the admin to supply one.
        let idp = saml_idp(&cfg["samlIdpEntityId"]).unwrap_or(entry);
        let cert = text(cfg, "samlCert")?;
        let base = service_base(cfg, bound, external)?;
        let acs = format!("{}/api/auth/saml/acs", base.as_str().trim_end_matches('/'));
        if !valid_issuer(issuer)
            || !valid_saml_field("samlEntryPoint", entry)
            || super::oidc::http_url(entry)?.scheme() != "https"
            || !acs.starts_with("https://")
            || !valid_saml_field("samlCert", cert)
        {
            return None;
        }
        Some(Self {
            mode: mode.into(),
            entry: entry.into(),
            issuer: issuer.into(),
            idp: idp.into(),
            cert: cert.into(),
            acs,
            email: text(cfg, "samlAttributeEmail").map(str::to_owned),
            name: text(cfg, "samlAttributeName").map(str::to_owned),
        })
    }

    fn provider(&self) -> Option<ServiceProvider> {
        let cert = if self.cert.starts_with("-----BEGIN CERTIFICATE-----") {
            Certificate::from_pem(self.cert.as_bytes()).ok()?
        } else {
            Certificate::from_base64(&self.cert).ok()?
        };
        cert.public_key().ok()?;
        let metadata:EntityDescriptor=format!(r#"<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="{}">
<IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
<KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>{}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor>
<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="{}"/>
</IDPSSODescriptor></EntityDescriptor>"#,xml_attribute(&self.idp),cert.to_base64(),xml_attribute(&self.entry)).parse().ok()?;
        let policy = SignaturePolicy::default()
            .with_max_xml_bytes(MAX_XML)
            .with_max_xml_depth(48)
            .with_max_xml_nodes(8192)
            .with_max_signatures(2)
            .with_max_canonical_bytes(4 * MAX_XML);
        ServiceProvider::builder(self.issuer.as_str(), self.acs.as_str())
            .authn_name_id_format("urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress")
            .want_assertions_signed(true)
            .require_assertions_signed(true)
            .enforce_certificate_validity(true)
            .max_clock_skew(SKEW.try_into().ok()?)
            .signature_policy(policy)
            .build_with_idp(metadata)
            .ok()
    }

    // A pinned IdP certificate must cover the current time before sign-in is available.
    fn ready(&self) -> bool {
        self.provider()
            .is_some_and(|sp| sp.idp_signing_certs().is_ok())
    }
}

const LOGIN_SCOPE: &str = "samlLogin";
const PENDING_PREFIX: &str = "rust-request:";

fn pending_prefix(key: &str) -> String {
    format!("{PENDING_PREFIX}{:x}:", Sha256::digest(key.as_bytes()))
}

fn pending_key(key: &str, id: &str, config: &Config) -> String {
    let binding = json!([id, config]).to_string();
    format!("{}{:x}", pending_prefix(key), Sha256::digest(binding.as_bytes()))
}

async fn save_request(pool: &SqlitePool, old: Option<&str>, key: &str, id: &str, config: &Config) -> sqlx::Result<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let now = chrono::Utc::now().timestamp_millis();
    sqlx::query("DELETE FROM kv WHERE scope=? AND CAST(value AS INTEGER)<=?")
        .bind(LOGIN_SCOPE).bind(now).execute(&mut *tx).await?;
    if let Some(old) = old {
        sqlx::query("DELETE FROM kv WHERE scope=? AND key GLOB ?")
            .bind(LOGIN_SCOPE).bind(format!("{}*", pending_prefix(old))).execute(&mut *tx).await?;
    }
    let expires = now + TTL.as_millis() as i64;
    let inserted = sqlx::query("INSERT INTO kv(scope,key,value) SELECT ?,?,? WHERE
        (SELECT COUNT(*) FROM kv WHERE scope=? AND key GLOB ?) < ? ON CONFLICT(scope,key) DO NOTHING")
        .bind(LOGIN_SCOPE).bind(pending_key(key, id, config)).bind(expires.to_string())
        .bind(LOGIN_SCOPE).bind(format!("{PENDING_PREFIX}*")).bind(MAX_PENDING as i64)
        .execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    Ok(inserted == 1)
}

async fn pending(pool: &SqlitePool, key: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM kv WHERE scope=? AND key=? AND CAST(value AS INTEGER)>?)")
        .bind(LOGIN_SCOPE).bind(key).bind(chrono::Utc::now().timestamp_millis()).fetch_one(pool).await
}

async fn consume_once(pool: &SqlitePool, key: &str, issuer: &str, assertion: &VerifiedAssertion) -> sqlx::Result<bool> {
    let binding = json!([issuer, assertion.assertion_id()]).to_string();
    let marker = format!("assertion:{:x}", Sha256::digest(binding.as_bytes()));
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let now = chrono::Utc::now().timestamp_millis();
    let expires = assertion.replay_until().as_millisecond();
    if expires <= now { return Ok(false); }
    let consumed = sqlx::query("DELETE FROM kv WHERE scope=? AND key=? AND CAST(value AS INTEGER)>?")
        .bind(LOGIN_SCOPE).bind(key).bind(now).execute(&mut *tx).await?.rows_affected();
    if consumed != 1 { return Ok(false); }
    let inserted = sqlx::query("INSERT INTO kv(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO NOTHING")
        .bind(LOGIN_SCOPE).bind(marker).bind(expires.to_string()).execute(&mut *tx).await?.rows_affected();
    if inserted != 1 { return Ok(false); }
    tx.commit().await?;
    Ok(true)
}

#[derive(Default)]
struct Cache {
    used: HashMap<String, i64>,
}
struct Flows {
    cache: Mutex<Cache>,
    jobs: Arc<Semaphore>,
}
impl Flows {
    fn new() -> Self {
        Self {
            cache: Mutex::default(),
            jobs: Arc::new(Semaphore::new(MAX_PARALLEL)),
        }
    }
}

fn redirect(location: &str) -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        Redirect::to(location),
    )
        .into_response()
}
fn error(code: &str) -> Response {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("error", code)
        .finish();
    redirect(&format!("/login?{query}"))
}
fn state_cookie(value: &str, age: u64) -> HeaderValue {
    let mut header = HeaderValue::from_str(&format!(
        "{STATE}={value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age={age}"
    ))
    .expect("generated UUID cookie");
    header.set_sensitive(true);
    header
}
fn state_key(headers: &HeaderMap) -> Option<String> {
    let mut result = None;
    for line in headers.get_all(header::COOKIE).iter() {
        for item in line.to_str().ok()?.split(';') {
            if let Some((STATE, value)) = item.trim().split_once('=') {
                if result.is_some() {
                    return None;
                }
                result = Some(Uuid::parse_str(value).ok()?.to_string());
            }
        }
    }
    result
}
async fn start(
    State(state): State<AuthState>,
    Extension(peer): Extension<Peer>,
    Extension(flows): Extension<Arc<Flows>>,
    bound: Option<Extension<BoundPort>>,
    callback_host: Option<Extension<CallbackHost>>,
    headers: HeaderMap,
) -> Response {
    if !peer.secure {
        return error("saml_not_configured");
    }
    let Ok(cfg) = settings(&state.pool).await else {
        return internal();
    };
    let external = external_origin(&peer, &headers, callback_host.as_ref().map(|h| h.0.0.as_str()));
    let Some(config) = Config::load(&cfg, bound, external.as_deref()).filter(|_| !tunnel_blocked(&headers, &cfg)) else {
        return error("saml_not_configured");
    };
    let Ok(permit) = flows.jobs.clone().try_acquire_owned() else {
        return error("saml_start_failed");
    };
    let Ok(Some((destination, id, config))) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let sp = config.provider()?;
        sp.idp_signing_certs().ok()?;
        let req = sp.make_authn_request(&config.entry).ok()?;
        let destination = sp.redirect_authn_request(&req, &req.id).ok()?;
        HeaderValue::from_str(&destination).ok()?;
        Some((destination, req.id, config))
    })
    .await
    else {
        return error("saml_start_failed");
    };
    let key = Uuid::new_v4().to_string();
    let old = state_key(&headers);
    if !matches!(save_request(&state.pool, old.as_deref(), &key, &id, &config).await, Ok(true)) {
        return error("saml_start_failed");
    }
    let mut res = redirect(&destination);
    res.headers_mut()
        .append(header::SET_COOKIE, state_cookie(&key, TTL.as_secs()));
    res
}

fn identity(state: &AuthState, a: &VerifiedAssertion, cfg: &Config) -> Option<HeaderValue> {
    let claim = |key: &str| {
        match key {
            "nameID" | "nameId" => a.subject_name_id().or_else(|| a.attribute(key)),
            _ => a.attribute(key),
        }
        .map(str::trim)
        .filter(|v| !v.is_empty())
    };
    let email = cfg.email.as_deref().and_then(claim).or_else(|| {
        [
            "email",
            "emailAddress",
            "mail",
            "nameID",
            "nameId",
            "upn",
            "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
            "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier",
            "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn",
        ]
        .into_iter()
        .find_map(claim)
    });
    let full = format!(
        "{} {}",
        claim("givenName").unwrap_or_default(),
        claim("sn").or_else(|| claim("surname")).unwrap_or_default()
    );
    let name = cfg
        .name
        .as_deref()
        .and_then(claim)
        .or_else(|| {
            [
                "displayName",
                "name",
                "cn",
                "commonName",
                "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
                "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
            ]
            .into_iter()
            .find_map(claim)
        })
        .or_else(|| (!full.trim().is_empty()).then_some(full.trim()))
        .or(email)
        .unwrap_or("SAML user");
    let mut expires_at = a.not_on_or_after().as_second();
    if let Some(end) = a.session_not_on_or_after() {
        expires_at = expires_at.min(end.as_second());
    }
    if let Some(end) = a.assertion().conditions.as_ref()?.not_on_or_after {
        expires_at = expires_at.min(end.as_second());
    }
    state.issue_sso_cookie(
        VerifiedSso::Saml {
            email,
            name,
            expires_at,
        },
        true,
    )
}

async fn consume(
    state: &AuthState,
    flows: &Flows,
    bound: Option<Extension<BoundPort>>,
    request: Request,
) -> Result<HeaderValue, &'static str> {
    let key = state_key(request.headers());
    let peer = request.extensions().get::<Peer>().copied().unwrap_or_default();
    let callback_host = request.extensions().get::<CallbackHost>().map(|h| h.0.clone());
    let (parts, body) = request.into_parts();
    let external = external_origin(&peer, &parts.headers, callback_host.as_deref());
    let mime = crate::proxy::header(&parts.headers, "content-type")
        .and_then(|v| v.split(';').next())
        .unwrap_or_default()
        .trim();
    if !mime.eq_ignore_ascii_case("application/x-www-form-urlencoded") {
        return Err("saml_missing_response");
    }
    let bytes = tokio::time::timeout(
        Duration::from_secs(10),
        axum::body::to_bytes(body, MAX_FORM),
    )
    .await
    .map_err(|_| INVALID)?
    .map_err(|_| INVALID)?;
    let mut fields = url::form_urlencoded::parse(&bytes).filter(|(key, _)| key == "SAMLResponse");
    let (_, value) = fields
        .next()
        .filter(|(_, v)| !v.is_empty())
        .ok_or("saml_missing_response")?;
    if fields.next().is_some() || !value.is_ascii() {
        return Err(INVALID);
    }
    let current_config = |cfg: &Value| {
        Config::load(cfg, bound.clone(), external.as_deref())
            .filter(|_| !tunnel_blocked(&parts.headers, cfg))
            .ok_or("saml_not_configured")
    };
    let config = current_config(&settings(&state.pool).await.map_err(|_| INVALID)?)?;
    let key = key.ok_or(INVALID)?;
    let mut relay = url::form_urlencoded::parse(&bytes)
        .filter_map(|(key, value)| (key == "RelayState").then_some(value));
    let id = relay.next().filter(|v| !v.is_empty() && v.len() <= 512).ok_or(INVALID)?.into_owned();
    let request_key = pending_key(&key, &id, &config);
    if relay.next().is_some() || !pending(&state.pool, &request_key).await.map_err(|_| INVALID)? {
        return Err(INVALID);
    }
    let permit = flows
        .jobs
        .clone()
        .try_acquire_owned()
        .map_err(|_| INVALID)?;
    let encoded = value.into_owned();
    let (assertion, config) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let assertion = verify_post(&config, &encoded, &id, samael::Timestamp::now())?;
        Ok::<_, &'static str>((assertion, config))
    })
    .await
    .map_err(|_| INVALID)??;
    let latest = current_config(&settings(&state.pool).await.map_err(|_| INVALID)?)?;
    if latest != config { return Err(INVALID); }
    flows.cache.lock().await.reserve_verified(&assertion, &config, chrono::Utc::now().timestamp())?;
    if !consume_once(&state.pool, &request_key, &config.idp, &assertion).await.map_err(|_| INVALID)? {
        return Err(INVALID);
    }
    identity(state, &assertion, &config).ok_or(INVALID)
}

fn verify_post(
    config: &Config,
    encoded: &str,
    request_id: &str,
    now: samael::Timestamp,
) -> Result<VerifiedAssertion, &'static str> {
    let assertion = config.provider().ok_or(INVALID)?
        .parse_post_response_at(encoded, ExpectedRequest::One(request_id), now)
        .map_err(|_| INVALID)?;
    if assertion.in_response_to() != Some(request_id) || !assertion.assertion_was_signed() {
        return Err(INVALID);
    }
    Ok(assertion)
}

impl Cache {
    fn reserve_verified(
        &mut self,
        assertion: &VerifiedAssertion,
        config: &Config,
        now: i64,
    ) -> Result<(), &'static str> {
        self.reserve_assertion(
            assertion.assertion_id(),
            assertion.assertion_was_signed(),
            assertion.assertion().conditions.as_ref().ok_or(INVALID)?,
            &config.issuer,
            assertion.replay_until().as_second(),
            now,
        )
    }

    // Apply session policy only after samael has verified the XML and request binding.
    fn reserve_assertion(
        &mut self,
        id: &str,
        signed: bool,
        conditions: &samael::schema::Conditions,
        issuer: &str,
        replay_until: i64,
        now: i64,
    ) -> Result<(), &'static str> {
        let restrictions = &conditions.audience_restrictions;
        if !signed
            || id.is_empty()
            || id.len() > 512
            || replay_until <= now
            || conditions.not_on_or_after.is_some_and(|end| end.as_second() <= now)
            || restrictions.is_empty()
            || !restrictions.iter().all(|r| r.audiences.iter().any(|a| a == issuer))
        {
            return Err(INVALID);
        }
        self.used.retain(|_, expiry| *expiry >= now);
        if self.used.len() >= MAX_USED || self.used.contains_key(id) {
            return Err(INVALID);
        }
        self.used.insert(id.to_owned(), replay_until);
        Ok(())
    }
}

async fn acs(
    State(state): State<AuthState>,
    Extension(peer): Extension<Peer>,
    Extension(limits): Extension<super::Limiter>,
    Extension(flows): Extension<Arc<Flows>>,
    bound: Option<Extension<BoundPort>>,
    request: Request,
) -> Response {
    if !peer.secure {
        return error("saml_not_configured");
    }
    handle_acs(state, peer, limits, flows, bound, request).await
}

async fn handle_acs(
    state: AuthState,
    peer: Peer,
    limits: super::Limiter,
    flows: Arc<Flows>,
    bound: Option<Extension<BoundPort>>,
    request: Request,
) -> Response {
    if !peer.secure {
        return error("saml_not_configured");
    }
    let bucket = {
        let mut limits = limits.lock().await;
        if limits.len() >= MAX_PENDING {
            limits.retain(|_, v| {
                Arc::strong_count(v) > 1
                    || v.try_lock()
                        .map(|a| a.last.is_some_and(|t| t.elapsed() <= super::WINDOW))
                        .unwrap_or(true)
            });
        }
        limits.entry(peer.client_ip).or_default().clone()
    };
    let mut attempts = bucket.lock().await;
    if let Some(seconds) = attempts.retry(Instant::now()) {
        return error(&format!(
            "Too many failed attempts. Try again in {seconds}s."
        ));
    }
    let mut res = match consume(&state, &flows, bound, request).await {
        Ok(cookie) => {
            *attempts = super::Attempts::default();
            let mut res = redirect("/dashboard");
            res.headers_mut().append(header::SET_COOKIE, cookie);
            res
        }
        Err(code) => {
            attempts.fail(Instant::now());
            error(code)
        }
    };
    res.headers_mut()
        .append(header::SET_COOKIE, state_cookie("", 0));
    res
}

fn xml(status: StatusCode, body: String) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/xml"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        body,
    )
        .into_response()
}

use crate::api::settings::{
    can_reuse_saml_cert, saml_cert_placeholder, saml_idp, valid_saml_field, valid_saml_issuer as valid_issuer,
};

async fn metadata(
    State(state): State<AuthState>,
    bound: Option<axum::Extension<crate::api::BoundPort>>,
    peer: Option<axum::Extension<Peer>>,
    callback_host: Option<axum::Extension<CallbackHost>>,
    headers: HeaderMap,
) -> Response {
    let failure = || {
        xml(
            StatusCode::INTERNAL_SERVER_ERROR,
            r#"<?xml version="1.0"?><Error>Failed to generate metadata</Error>"#.into(),
        )
    };
    let Ok(cfg) = settings(&state.pool).await else {
        return failure();
    };
    let issuer = match cfg.get("samlIssuer") {
        None | Some(Value::Null) => ISSUER,
        Some(Value::String(s)) if s.is_empty() => ISSUER,
        Some(Value::String(s)) => s.as_str(),
        _ => return failure(),
    };
    if !valid_issuer(issuer) {
        return failure();
    }
    let peer = peer.map_or_else(Peer::default, |p| p.0);
    let external = external_origin(&peer, &headers, callback_host.as_ref().map(|h| h.0.0.as_str()));
    let Some((acs_url, _)) = service_urls(&cfg, bound, external.as_deref()) else {
        return failure();
    };
    let entity = xml_attribute(issuer);
    let location = xml_attribute(&acs_url);
    xml(
        StatusCode::OK,
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="{entity}">
  <SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" WantAssertionsSigned="true">
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="{location}" index="1" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>"#
        ),
    )
}

fn xml_attribute(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn service_base(
    cfg: &Value,
    bound: Option<axum::Extension<crate::api::BoundPort>>,
    external: Option<&str>,
) -> Option<Url> {
    let configured = match cfg.get("baseUrl") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_str()?).filter(|s| !s.is_empty()),
    };
    super::oidc::callback_base(configured.or(external), bound)
}

fn service_urls(
    cfg: &Value,
    bound: Option<axum::Extension<crate::api::BoundPort>>,
    external: Option<&str>,
) -> Option<(String, String)> {
    let base = service_base(cfg, bound, external)?.origin().ascii_serialization();
    Some((format!("{base}/api/auth/saml/acs"), format!("{base}{METADATA}")))
}

async fn test_config(State(state): State<AuthState>, bound: Option<axum::Extension<crate::api::BoundPort>>, request: Request) -> Response {
    let Ok(cfg) = settings(&state.pool).await else {
        return internal();
    };
    if cfg["requireLogin"] != false && state.session(request.headers()).is_none() {
        return response(StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"}));
    }
    let peer = request.extensions().get::<Peer>().copied().unwrap_or_default();
    let callback_host = request.extensions().get::<CallbackHost>().map(|h| h.0.clone());
    let external = external_origin(&peer, request.headers(), callback_host.as_deref());
    let bad = |error: &str| response(StatusCode::BAD_REQUEST, json!({"error":error}));
    let Ok(bytes) = Bytes::from_request(request, &state).await else {
        return bad("Invalid request body");
    };
    let Ok(Value::Object(body)) = serde_json::from_slice::<Value>(&bytes) else {
        return bad("Invalid request body");
    };
    let field = |key: &str| body.get(key).unwrap_or(&cfg[key]);
    let entry_value = field("samlEntryPoint");
    let Some(entry) = entry_value.as_str().filter(|s| !s.is_empty()) else {
        return bad("Single Sign-On Service URL (samlEntryPoint) is required");
    };
    if !valid_saml_field("samlEntryPoint", entry) || super::oidc::http_url(entry).is_none() {
        return bad("Single Sign-On Service URL must be a valid HTTPS URL without query or fragment");
    }
    let requested = match body.get("samlIssuer") {
        Some(Value::String(s)) if s.is_empty() => None,
        other => other,
    };
    let issuer = match requested.or_else(|| cfg.get("samlIssuer")) {
        None | Some(Value::Null) if requested.is_none() => ISSUER,
        Some(Value::String(s)) if s.is_empty() => ISSUER,
        Some(Value::String(s)) => s.as_str(),
        _ => return bad("Invalid SP Entity ID / Issuer (samlIssuer)"),
    };
    if !valid_issuer(issuer) {
        return bad("Invalid SP Entity ID / Issuer (samlIssuer)");
    }
    for key in ["samlLoginLabel", "samlAttributeEmail", "samlAttributeName"] {
        if let Some(value) = body.get(key).or_else(|| cfg.get(key)) {
            if !value.as_str().is_some_and(|s| valid_saml_field(key, s)) {
                return bad(&format!("Invalid {key}"));
            }
        }
    }
    let supplied = match body.get("samlCert") {
        Some(Value::String(s)) => Some(s.trim()),
        Some(_) => return bad("Invalid IdP X.509 Certificate format"),
        None => None,
    };
    // JS has no separate IdP entity ID concept — trust is cert-based. Default to the entry point
    // so the locally-built IdP metadata still has a valid entityID, without requiring the admin
    // to supply one.
    fn resolve_idp<'a>(value: &'a Value, entry: &'a str) -> &'a str {
        saml_idp(value).unwrap_or(entry)
    }
    let idp = resolve_idp(field("samlIdpEntityId"), entry);
    let cert = match supplied {
        Some(s) if !saml_cert_placeholder(s) => s,
        _ if resolve_idp(&cfg["samlIdpEntityId"], entry) == idp
            && can_reuse_saml_cert(&cfg, entry_value)
            && (supplied.is_none() || body.len() > 1) => {
            text(&cfg, "samlCert").unwrap_or_default()
        }
        _ => "",
    };
    if cert.is_empty() {
        return bad("IdP X.509 Certificate (samlCert) is required");
    }
    if !valid_saml_field("samlCert", cert) {
        return bad("Invalid IdP X.509 Certificate format");
    }
    let Some((acs_url, metadata_url)) = service_urls(&cfg, bound.clone(), external.as_deref()) else {
        return internal();
    };
    let mut candidate = cfg.clone();
    candidate["authMode"] = json!("saml");
    candidate["ssoType"] = json!("saml");
    candidate["samlEntryPoint"] = json!(entry);
    candidate["samlIssuer"] = json!(issuer);
    candidate["samlIdpEntityId"] = json!(idp);
    candidate["samlCert"] = json!(cert);
    let available = Config::load(&candidate, bound, external.as_deref()).is_some_and(|config| config.ready());
    response(
        StatusCode::OK,
        json!({
            "ok": true, "samlIssuer": issuer, "metadataUrl": metadata_url,
            "samlEntryPoint": entry, "samlIdpEntityId": idp,
            "acsUrl": acs_url, "acsAvailable": available,
            "certValid": null, "certFormatValid": true, "signatureVerified": false,
            "message": "Offline format check only. Certificate not verified against an IdP assertion."
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, lib::auth::SESSION_COOKIE};
    use axum::{body::{Body, to_bytes}, http::Request};
    use tower::ServiceExt;

    const ACS: &str = "https://sp.example:8443/dashboard/api/auth/saml/acs";
    const PUBLIC_ACS: &str = "https://sp.example:8443/api/auth/saml/acs";

    #[tokio::test]
    async fn signed_post_checks_trust_conditions_request_and_replay() {
        use samael::{
            CertificateParams, DigestAlgorithm, KeySpec, SignatureAlgorithm, SigningCredentials,
            Timestamp, ToXml, sign_xml, signature::Signature,
        };

        const IDP: &str = "https://idp.example";
        const REQUEST: &str = "_request";
        const ID: &str = "_assertion";
        let seconds = chrono::Utc::now().timestamp();
        let at = |offset| Timestamp::from_second(seconds + offset).unwrap();
        let now = at(0);
        let start = at(-60);
        let end = at(120);
        let confirmation_end = at(240);
        let credentials = || {
            SigningCredentials::generate_self_signed_at(
                KeySpec::Rsa2048,
                &CertificateParams::new("idp.example", 1),
                start,
            ).unwrap()
        };
        let signer = credentials();
        let mut config = Config {
            mode: "saml".into(),
            entry: format!("{IDP}/sso"),
            issuer: ISSUER.into(),
            idp: IDP.into(),
            cert: signer.certificate().to_base64(),
            acs: ACS.into(),
            email: None,
            name: None,
        };
        use base64::{Engine, engine::general_purpose::STANDARD};
        let signature = Signature::template_with_encoded_cert(
            ID, config.cert.clone(), SignatureAlgorithm::RsaSha256, DigestAlgorithm::Sha256,
        ).to_xml().unwrap();
        let response = |issuer: &str, audience: &str| {
            let assertion = format!(r#"<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
                ID="{ID}" Version="2.0" IssueInstant="{now}">
              <saml:Issuer>{issuer}</saml:Issuer>{signature}
              <saml:Subject>
                <saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">user@example.invalid</saml:NameID>
                <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
                  <saml:SubjectConfirmationData Recipient="{ACS}" InResponseTo="{REQUEST}" NotOnOrAfter="{confirmation_end}"/>
                </saml:SubjectConfirmation>
              </saml:Subject>
              <saml:Conditions NotBefore="{start}" NotOnOrAfter="{end}">
                <saml:AudienceRestriction><saml:Audience>{audience}</saml:Audience></saml:AudienceRestriction>
              </saml:Conditions>
              <saml:AuthnStatement AuthnInstant="{now}">
                <saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext>
              </saml:AuthnStatement>
            </saml:Assertion>"#);
            let signed = sign_xml(&assertion, signer.private_key(), &SignaturePolicy::default()).unwrap();
            format!(r#"<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"
                xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_response" Version="2.0"
                Destination="{ACS}" InResponseTo="{REQUEST}" IssueInstant="{now}">
              <saml:Issuer>{IDP}</saml:Issuer>
              <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
              {signed}
            </samlp:Response>"#)
        };
        let xml = response(IDP, ISSUER);
        let validate = |cache: &mut Cache, cfg: &Config, body: &str, request: &str, time: Timestamp| {
            let assertion = verify_post(cfg, &STANDARD.encode(body), request, time)?;
            cache.reserve_verified(&assertion, cfg, time.as_second())?;
            Ok::<_, &'static str>(assertion)
        };
        let mut cache = Cache::default();
        let verified = validate(&mut cache, &config, &xml, REQUEST, now).unwrap();
        assert!(verified.assertion_was_signed());
        assert_eq!(verified.assertion_id(), ID);
        assert_eq!(verified.in_response_to(), Some(REQUEST));
        assert!(validate(&mut cache, &config, &xml, REQUEST, now).is_err());
        check_acs(&config, REQUEST, &xml).await;

        // Isolate each rejection so a cached assertion ID cannot mask a validation failure.
        let rejected = |cfg: &Config, body: &str, request: &str, time| {
            let mut fresh = Cache::default();
            assert!(validate(&mut fresh, cfg, body, request, time).is_err());
            assert!(fresh.used.is_empty());
        };
        rejected(&config, &response("https://other.example", ISSUER), REQUEST, now);
        rejected(&config, &response(IDP, "urn:other:sp"), REQUEST, now);
        rejected(&config, &xml, "_other", now);
        rejected(&config, &xml, REQUEST, end);
        rejected(&config, &xml, REQUEST, at(181));
        let altered = xml.replace("user@example.invalid", "other@example.invalid");
        assert_ne!(altered, xml);
        rejected(&config, &altered, REQUEST, now);
        config.cert = credentials().certificate().to_base64();
        config.provider().unwrap();
        rejected(&config, &xml, REQUEST, now);
    }

    async fn check_acs(config: &Config, id: &str, xml: &str) {
        use base64::{Engine, engine::general_purpose::STANDARD};

        let (_dir, state) = setup().await;
        db::update_settings(&state.pool, &json!({
            "authMode": "saml", "ssoType": "saml", "samlIssuer": config.issuer,
            "samlEntryPoint": config.entry, "samlIdpEntityId": config.idp,
            "samlCert": config.cert
        })).await.unwrap();
        let cfg = settings(&state.pool).await.unwrap();
        let flows = Arc::new(Flows::new());
        let limits: super::super::Limiter = Default::default();
        let peer = || Peer {
            socket: None, client_ip: Some("192.0.2.1".parse().unwrap()),
            via_proxy: false, trusted_proxy: false, local: false, secure: true,
        };
        let encoded = STANDARD.encode(xml);
        let post = |key: Option<&str>, relay: &[&str]| {
            let mut form = url::form_urlencoded::Serializer::new(String::new());
            form.append_pair("SAMLResponse", &encoded);
            for value in relay {
                form.append_pair("RelayState", value);
            }
            let mut req = Request::post("/api/auth/saml/acs")
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
            if let Some(key) = key {
                req = req.header(header::COOKIE, format!("{STATE}={key}"));
            }
            req.body(Body::from(form.finish())).unwrap()
        };
        let key = Uuid::new_v4().to_string();
        let current = Config::load(&cfg, None, None).unwrap();
        let request_key = pending_key(&key, id, &current);
        assert!(save_request(&state.pool, None, &key, id, &current).await.unwrap());
        let insecure = Peer { secure: false, ..peer() };
        let blocked = acs(
            State(state.clone()), Extension(insecure), Extension(limits.clone()),
            Extension(flows.clone()), None, post(Some(&key), &[id]),
        ).await;
        assert_eq!(blocked.status(), StatusCode::SEE_OTHER);
        assert_eq!(blocked.headers()[header::LOCATION], "/login?error=saml_not_configured");
        assert!(!blocked.headers().contains_key(header::SET_COOKIE));
        let call = |req| handle_acs(state.clone(), peer(), limits.clone(), flows.clone(), None, req);
        let rejected = |res: Response| {
            assert_eq!(res.status(), StatusCode::SEE_OTHER);
            assert_eq!(res.headers()[header::LOCATION], format!("/login?error={INVALID}"));
            let mut cookies = res.headers().get_all(header::SET_COOKIE).iter();
            assert_eq!(cookies.next(), Some(&state_cookie("", 0)));
            assert!(cookies.next().is_none());
        };
        for expired in [false, true] {
            let mut stale = Config::load(&cfg, None, None).unwrap();
            if !expired { stale.mode = "both".into(); }
            assert!(save_request(&state.pool, Some(&key), &key, id, &stale).await.unwrap());
            if expired {
                sqlx::query("UPDATE kv SET value='0' WHERE scope=? AND key=?")
                    .bind(LOGIN_SCOPE).bind(&request_key).execute(&state.pool).await.unwrap();
            }
            let res = handle_acs(
                state.clone(), peer(), Default::default(), flows.clone(), None, post(Some(&key), &[id]),
            ).await;
            rejected(res);
            assert!(!pending(&state.pool, &request_key).await.unwrap());
            assert!(flows.cache.lock().await.used.is_empty());
        }
        assert!(save_request(&state.pool, Some(&key), &key, id, &current).await.unwrap());
        rejected(call(post(None, &[id])).await);
        assert!(pending(&state.pool, &request_key).await.unwrap());
        for relay in [&["_wrong"][..], &[][..], &[id, id][..]] {
            rejected(call(post(Some(&key), relay)).await);
            assert!(flows.cache.lock().await.used.is_empty());
            assert!(pending(&state.pool, &request_key).await.unwrap());
        }
        let res = call(post(Some(&key), &[id])).await;
        assert_eq!(res.status(), StatusCode::SEE_OTHER);
        assert_eq!(res.headers()[header::LOCATION], "/dashboard");
        let mut headers = HeaderMap::new();
        for cookie in res.headers().get_all(header::SET_COOKIE).iter() {
            let pair = cookie.to_str().unwrap().split(';').next().unwrap();
            headers.append(header::COOKIE, HeaderValue::from_str(pair).unwrap());
        }
        let session = state.session(&headers).unwrap();
        assert_eq!(session["saml"], true);
        assert_eq!(session["samlEmail"], "user@example.invalid");
        rejected(call(post(Some(&key), &[id])).await);
        assert!(!pending(&state.pool, &request_key).await.unwrap());
        assert!(save_request(&state.pool, None, &key, id, &current).await.unwrap());
        rejected(handle_acs(state.clone(), peer(), Default::default(), Arc::new(Flows::new()), None, post(Some(&key), &[id])).await);
    }

    #[test]
    fn unsigned_xml_is_rejected_by_samael() {
        use samael::{CryptoError, KeySpec, PrivateKey, crypto::verify_and_extract_signed_with_keys};

        let xml = r#"<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"
            ID="_unsigned" Version="2.0" IssueInstant="2025-01-01T00:00:00Z">
            <saml:Issuer>https://idp.example</saml:Issuer>
            <saml:Subject><saml:NameID>user@example.invalid</saml:NameID></saml:Subject>
        </saml:Assertion>"#;
        let key = PrivateKey::generate(KeySpec::EcP256).unwrap();
        assert!(matches!(
            verify_and_extract_signed_with_keys(xml, &[key.public_key()], &SignaturePolicy::default()),
            Err(CryptoError::MissingSignature)
        ));
    }

    #[test]
    fn session_gate_rejects_unsigned_expired_wrong_audience_and_replayed_assertions() {
        use samael::{Timestamp, schema::{AudienceRestriction, Conditions}};

        let now = Timestamp::from_second(1_735_689_600).unwrap();
        let end = Timestamp::from_second(now.as_second() + 300).unwrap();
        let restriction = |audience: &str| AudienceRestriction {
            audiences: vec![audience.to_owned()],
        };
        let valid = Conditions {
            not_on_or_after: Some(end),
            audience_restrictions: vec![restriction(ISSUER)],
            ..Default::default()
        };
        let mut expired = valid.clone();
        expired.not_on_or_after = Some(now);
        let mut wrong = valid.clone();
        wrong.audience_restrictions.push(restriction("urn:other:sp"));
        let mut missing = valid.clone();
        missing.audience_restrictions.clear();
        let mut cache = Cache::default();
        let mut reserve = |signed, conditions: &Conditions| {
            cache.reserve_assertion(
                "_synthetic", signed, conditions, ISSUER, end.as_second(), now.as_second(),
            )
        };
        assert_eq!(reserve(false, &valid), Err(INVALID));
        assert_eq!(reserve(true, &expired), Err(INVALID));
        assert_eq!(reserve(true, &wrong), Err(INVALID));
        assert_eq!(reserve(true, &missing), Err(INVALID));
        assert_eq!(reserve(true, &valid), Ok(()));
        assert_eq!(reserve(true, &valid), Err(INVALID));
        assert_eq!(cache.used.len(), 1);
    }

    async fn setup() -> (tempfile::TempDir, AuthState) {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        db::update_settings(&pool, &json!({
            "requireLogin": true,
            "baseUrl": "https://sp.example:8443/dashboard",
            "samlIssuer": "urn:sp:a&b<\"' >"
        })).await.unwrap();
        let state = AuthState::new(pool, dir.path()).unwrap();
        (dir, state)
    }

    async fn send(state: &AuthState, request: Request<Body>) -> Response {
        router().with_state(state.clone()).oneshot(request).await.unwrap()
    }

    #[tokio::test]
    async fn metadata_escapes_issuer_and_uses_only_configured_origin() {
        let (_dir, state) = setup().await;
        let request = Request::get(METADATA)
            .extension(crate::api::BoundPort(49161))
            .header(header::HOST, "untrusted.invalid")
            .header("forwarded", "host=proxy.invalid;proto=http")
            .header("x-forwarded-host", "forwarded.invalid")
            .header("x-forwarded-proto", "http")
            .body(Body::empty()).unwrap();
        let res = send(&state, request).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/xml");
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-cache");
        let bytes = to_bytes(res.into_body(), 16384).await.unwrap();
        let xml = std::str::from_utf8(&bytes).unwrap();
        assert!(xml.contains(r#"entityID="urn:sp:a&amp;b&lt;&quot;&apos; &gt;""#));
        assert_eq!(xml.matches("<AssertionConsumerService ").count(), 1);
        assert!(xml.contains(&format!(
            r#"<AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="{PUBLIC_ACS}""#
        )));
        assert!(!xml.contains(".invalid"));
    }

    #[tokio::test]
    async fn metadata_rejects_forbidden_xml_characters() {
        let (_dir, state) = setup().await;
        for issuer in ["urn:sp:\u{1}", "urn:sp:\u{fffe}", "urn:sp:\u{ffff}"] {
            db::update_settings(&state.pool, &json!({"samlIssuer": issuer})).await.unwrap();
            let res = send(&state, Request::get(METADATA).body(Body::empty()).unwrap()).await;
            assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(res.headers()[header::CONTENT_TYPE], "application/xml");
        }
    }

    #[tokio::test]
    async fn rejects_invalid_fields_before_certificate_check() {
        let (_dir, state) = setup().await;
        let cookie = format!("{SESSION_COOKIE}={}", state.issue());
        for (key, value, error) in [
            ("samlEntryPoint", json!("https://idp.example/%zz"),
                "Single Sign-On Service URL must be a valid HTTPS URL without query or fragment"),
            ("samlIssuer", Value::Null, "Invalid SP Entity ID / Issuer (samlIssuer)"),
            ("samlIssuer", json!("urn:sp:test#fragment"), "Invalid SP Entity ID / Issuer (samlIssuer)"),
            ("samlLoginLabel", json!("  "), "Invalid samlLoginLabel"),
            ("samlAttributeEmail", json!([]), "Invalid samlAttributeEmail"),
            ("samlAttributeName", json!(" name"), "Invalid samlAttributeName"),
            ("samlCert", json!(false), "Invalid IdP X.509 Certificate format"),
        ] {
            let mut body = json!({"samlEntryPoint":"https://idp.example/login", "samlIssuer":ISSUER});
            body[key] = value;
            let request = Request::post("/api/auth/saml/test")
                .header(header::COOKIE, cookie.as_str())
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string())).unwrap();
            let res = send(&state, request).await;
            assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{key}");
            assert!(!res.headers().contains_key(header::SET_COOKIE));
            let bytes = to_bytes(res.into_body(), 16384).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!({"error":error}), "{key}");
        }
    }

    #[tokio::test]
    async fn pem_format_does_not_verify_signatures_or_enable_acs() {
        let (_dir, state) = setup().await;
        let request = |data: &str| {
            let body = json!({
                "samlEntryPoint": "https://idp.example/login",
                "samlIssuer": ISSUER,
                "samlIdpEntityId": "urn:example:idp",
                "samlCert": format!("-----BEGIN CERTIFICATE-----\n{data}\n-----END CERTIFICATE-----")
            });
            Request::post("/api/auth/saml/test")
                .extension(crate::api::BoundPort(53729))
                .header(header::HOST, "untrusted.invalid")
                .header("x-forwarded-host", "forwarded.invalid")
                .header("x-forwarded-proto", "http")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, format!("{SESSION_COOKIE}={}", state.issue()))
                .body(Body::from(body.to_string())).unwrap()
        };
        assert_eq!(send(&state, request("!!!!")).await.status(), StatusCode::BAD_REQUEST);
        let res = send(&state, request("YWJj")).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key(header::SET_COOKIE));
        let bytes = to_bytes(res.into_body(), 16384).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["acsUrl"], PUBLIC_ACS);
        assert_eq!(result["metadataUrl"], "https://sp.example:8443/api/auth/saml/metadata");
        assert_eq!(result["certFormatValid"], true);
        assert_eq!(result["signatureVerified"], false);
        assert_eq!(result["acsAvailable"], false);

        db::update_settings(&state.pool, &json!({"baseUrl": ""})).await.unwrap();
        let res = send(&state, request("YWJj")).await;
        let expected = ["BASE_URL", "NEXT_PUBLIC_BASE_URL"].into_iter()
            .filter_map(|key| std::env::var(key).ok())
            .find(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "http://localhost:53729".to_owned());
        let Some(base) = super::super::oidc::callback_base(Some(&expected), None) else {
            assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
            return;
        };
        let origin = base.origin().ascii_serialization();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = to_bytes(res.into_body(), 16384).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(result["acsUrl"] == format!("{origin}/api/auth/saml/acs"));
        assert!(result["metadataUrl"] == format!("{origin}{METADATA}"));
    }
}
