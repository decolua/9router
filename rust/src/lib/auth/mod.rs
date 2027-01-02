use axum::http::HeaderMap;
use ring::{digest, hmac, rand::{SecureRandom, SystemRandom}};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{env, fs, io, io::Write, path::Path, sync::Arc};

pub(crate) const DEFAULT_PASSWORD: &str = "123456";
// Serialize password verification and replacement with local resets.
pub(crate) static PASSWORD_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const EXAMPLE_JWT_SECRET: &str = "change-me-to-a-long-random-secret";
const REVOKED: &str = "dashboardRevokedSessions";
pub(crate) const PASSWORD_CHANGED: &str = "Password changed. Please sign in again.";

#[derive(Debug)]
pub(crate) enum PasswordSessionError {
    Changed,
    Unavailable,
}

pub(crate) fn initial_password() -> io::Result<Option<String>> {
    match env::var("INITIAL_PASSWORD") {
        Ok(value) if !matches!(value.trim(), "" | "change-me") => Ok(Some(value.trim().to_owned())),
        Err(env::VarError::NotUnicode(_)) => Err(io::Error::other("invalid initial password")),
        _ => Ok(None),
    }
}

pub const SESSION_COOKIE: &str = "auth_token";
pub const SESSION_SECONDS: i64 = 86400;
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[derive(Clone)]
pub struct AuthState {
    pub pool: SqlitePool,
    key: Arc<hmac::Key>,
    cli: Arc<hmac::Tag>,
}

pub use crate::db::get_settings as settings;

fn secret(path: &Path, generate: impl FnOnce() -> io::Result<String>) -> io::Result<String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => {
            let value = fs::read_to_string(path)?.trim().to_owned();
            if value.is_empty() { return Err(io::Error::other("empty authentication file")); }
            return Ok(value);
        }
        Ok(_) => return Err(io::Error::other("invalid authentication file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    let value = generate()?;
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(value.as_bytes())?;
    file.sync_all()?;
    Ok(value)
}

pub(crate) fn random_secret() -> io::Result<String> {
    let mut data = [0u8; 32];
    SystemRandom::new().fill(&mut data).map_err(|_| io::Error::other("randomness unavailable"))?;
    Ok(data.iter().map(|b| format!("{b:02x}")).collect())
}

fn encode(bytes: &[u8]) -> String {
    let mut encoded = String::new();
    for chunk in bytes.chunks(3) {
        let mut block = [0; 4];
        block[1..=chunk.len()].copy_from_slice(chunk);
        let value = u32::from_be_bytes(block);
        for i in 0..=chunk.len() {
            encoded.push(ALPHABET[((value >> (18 - i*6)) & 63) as usize] as char);
        }
    }
    encoded
}

fn decode(input: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut buf = 0u16;
    let mut bits = 0;
    for byte in input.bytes() {
        buf = (buf << 6) | ALPHABET.iter().position(|v| *v == byte)? as u16;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    (bits < 6 && buf == 0).then_some(bytes)
}

// Construct only from the server verifier's result, never deserialize callback input.
pub(crate) enum VerifiedSso<'a> {
    Oidc { sub: &'a str, email: Option<&'a str>, name: &'a str, expires_at: i64 },
    Saml { email: Option<&'a str>, name: &'a str, expires_at: i64 },
}

impl AuthState {
    pub fn new(pool: SqlitePool, data_dir: &Path) -> io::Result<Self> {
        if data_dir.as_os_str().is_empty() || !fs::symlink_metadata(data_dir)?.is_dir() {
            return Err(io::Error::other("invalid authentication data directory"));
        }
        let auth = data_dir.join("auth");
        let mut dirs = fs::DirBuilder::new();
        #[cfg(unix)] {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.recursive(true).create(&auth)?;
        if !fs::symlink_metadata(&auth)?.is_dir() { return Err(io::Error::other("invalid auth directory")); }
        let jwt = match env::var("JWT_SECRET") {
            Ok(v) if !v.trim().is_empty() && v.trim() != EXAMPLE_JWT_SECRET => v.trim().to_owned(),
            Err(env::VarError::NotUnicode(_)) => return Err(io::Error::other("invalid session configuration")),
            _ => secret(&data_dir.join("jwt-secret"), random_secret)?,
        };
        if jwt.trim() == EXAMPLE_JWT_SECRET { return Err(io::Error::other("invalid local signing key")); }
        let machine = secret(&data_dir.join("machine-id"), || Ok(uuid::Uuid::new_v4().to_string()))?;
        let extra = secret(&auth.join("cli-secret"), random_secret)?;
        let hash = digest::digest(&digest::SHA256, format!("{machine}9r-cli-auth{extra}").as_bytes());
        let token: String = hash.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect();
        let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, jwt.as_bytes()));
        let cli = Arc::new(hmac::sign(&key, token.as_bytes()));
        Ok(Self { pool, key, cli })
    }

    #[cfg(any(target_os = "macos", windows))]
    pub(crate) fn tailscale_restart_key(&self) -> hmac::Key {
        let material = hmac::sign(&self.key, b"9router:tailscale:windows:restart:v1");
        hmac::Key::new(hmac::HMAC_SHA256, material.as_ref())
    }

    pub(crate) fn browser_bridge_token(&self) -> String {
        let tag = hmac::sign(&self.key, b"9router:browsermcp:loopback:v1");
        tag.as_ref().iter().map(|b| format!("{b:02x}")).collect()
    }

    pub(crate) fn browser_bridge_valid(&self, value: &str) -> bool {
        if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) { return false; }
        let mut tag = [0u8; 32];
        for (slot, pair) in tag.iter_mut().zip(value.as_bytes().chunks_exact(2)) {
            let Ok(byte) = u8::from_str_radix(std::str::from_utf8(pair).unwrap_or_default(), 16) else { return false };
            *slot = byte;
        }
        hmac::verify(&self.key, b"9router:browsermcp:loopback:v1", &tag).is_ok()
    }

    // Each tunnel listener has its own ephemeral session domain, never the admin signing key.
    pub(crate) fn tunnel_viewer(&self) -> io::Result<Self> {
        let key = hmac::Key::new(hmac::HMAC_SHA256, random_secret()?.as_bytes());
        let cli = hmac::sign(&key, b"no-cli-on-remote-viewer");
        Ok(Self { pool: self.pool.clone(), key: Arc::new(key), cli: Arc::new(cli) })
    }

    pub fn cli_valid(&self, token: &str) -> bool {
        token.len() == 16 && hmac::verify(&self.key, token.as_bytes(), self.cli.as_ref().as_ref()).is_ok()
    }

    pub fn issue(&self) -> String {
        self.sign_session(chrono::Utc::now().timestamp(), json!({}))
    }

    pub(crate) async fn issue_password_cookie(
        &self, peer_secure: bool, expected: &str,
    ) -> Result<axum::http::HeaderValue, PasswordSessionError> {
        use PasswordSessionError::{Changed, Unavailable};
        let mut tx = self.pool.begin().await.map_err(|_| Unavailable)?;
        let version = crate::db::password_version(&mut tx).await.map_err(|_| Unavailable)?;
        let current: Option<String> = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_optional(&mut *tx).await.map_err(|_| Unavailable)?;
        let cfg: Value = serde_json::from_str(current.as_deref().unwrap_or("{}")).map_err(|_| Unavailable)?;
        if !cfg.is_object() || !(cfg["password"].is_string() || cfg["password"].is_null()) { return Err(Unavailable); }
        if cfg["password"].as_str().unwrap_or_default() != expected { return Err(Changed); }
        tx.commit().await.map_err(|_| Unavailable)?;
        let claims = json!({"passwordVersion":version});
        Self::session_cookie(self.sign_session(chrono::Utc::now().timestamp(), claims), peer_secure).ok_or(Unavailable)
    }

    pub(crate) fn viewer_sso_cookie(&self, claims: Value) -> Option<axum::http::HeaderValue> {
        let issued = claims["iat"].as_i64()?;
        if claims["exp"].as_i64()? != issued.checked_add(SESSION_SECONDS)?
            || (claims["saml"] != true && claims["oidc"] != true) { return None; }
        Self::session_cookie(self.sign_session(issued, claims), true)
    }

    pub(crate) fn issue_sso_cookie(
        &self, identity: VerifiedSso<'_>, peer_secure: bool,
    ) -> Option<axum::http::HeaderValue> {
        let now = chrono::Utc::now().timestamp();
        let fields = match identity {
            VerifiedSso::Oidc { sub, email, name, expires_at }
                if expires_at > now && !sub.trim().is_empty() && !name.trim().is_empty() =>
                json!({"oidc": true, "oidcSub": sub, "oidcEmail": email, "oidcName": name}),
            VerifiedSso::Saml { email, name, expires_at }
                if expires_at > now && !name.trim().is_empty() =>
                json!({"saml": true, "samlEmail": email, "samlName": name}),
            _ => return None,
        };
        Self::session_cookie(self.sign_session(now, fields), peer_secure)
    }

    pub(crate) fn cookie_secure_suffix(peer_secure: bool) -> &'static str {
        if peer_secure || env::var("AUTH_COOKIE_SECURE").as_deref() == Ok("true") {
            "; Secure"
        } else { "" }
    }

    fn session_cookie(token: String, peer_secure: bool) -> Option<axum::http::HeaderValue> {
        const MAX_COOKIE_BYTES: usize = 4096;
        let secure = Self::cookie_secure_suffix(peer_secure);
        let cookie = format!("{SESSION_COOKIE}={token}; Path=/; Max-Age={SESSION_SECONDS}; HttpOnly; SameSite=Lax{secure}");
        if cookie.len() > MAX_COOKIE_BYTES { return None; }
        let mut header = axum::http::HeaderValue::from_bytes(cookie.as_bytes()).ok()?;
        header.set_sensitive(true);
        Some(header)
    }

    fn sign_session(&self, now: i64, mut payload: Value) -> String {
        payload["jti"] = json!(uuid::Uuid::new_v4().to_string());
        payload["authenticated"] = json!(true);
        payload["iat"] = json!(now);
        payload["exp"] = json!(now + SESSION_SECONDS);
        let signed = format!("{}.{}", encode(br#"{"alg":"HS256"}"#), encode(payload.to_string().as_bytes()));
        let sig = hmac::sign(&self.key, signed.as_bytes());
        format!("{signed}.{}", encode(sig.as_ref()))
    }

    fn cookie_token(headers: &HeaderMap) -> Option<&str> {
        let mut token = None;
        for line in headers.get_all("cookie").iter() {
            for pair in line.to_str().ok()?.split(';') {
                let Some((name, value)) = pair.trim().split_once('=') else { continue };
                if name == SESSION_COOKIE && token.replace(value).is_some() { return None; }
            }
        }
        token
    }

    fn session_id(headers: &HeaderMap) -> Option<String> {
        let signed = Self::cookie_token(headers)?.rsplit_once('.')?.0;
        Some(digest::digest(&digest::SHA256, signed.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect())
    }

    pub(crate) async fn active_session(&self, headers: &HeaderMap) -> Option<Value> {
        let claims = self.session(headers)?;
        let id = Self::session_id(headers)?;
        let mut tx = self.pool.begin().await.ok()?;
        let revoked: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM kv WHERE scope=? AND key=?)")
            .bind(REVOKED).bind(id).fetch_one(&mut *tx).await.ok()?;
        if revoked { return None; }
        if claims["oidc"] != true && claims["saml"] != true {
            let version = crate::db::password_version(&mut tx).await.ok()?;
            if claims["passwordVersion"] != json!(version) { return None; }
        }
        tx.commit().await.ok()?;
        Some(claims)
    }

    pub(crate) async fn revoke(&self, headers: &HeaderMap) -> Result<(), sqlx::Error> {
        let Some(claims) = self.session(headers) else { return Ok(()) };
        let Some(id) = Self::session_id(headers) else { return Ok(()) };
        let expires = claims["exp"].as_i64().and_then(|s| s.checked_mul(1000))
            .ok_or_else(|| sqlx::Error::InvalidArgument("Invalid expiry".into()))?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM kv WHERE scope=? AND CAST(value AS INTEGER)<=?")
            .bind(REVOKED).bind(chrono::Utc::now().timestamp_millis()).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO kv(scope,key,value) SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM kv WHERE scope=? AND key=?)")
            .bind(REVOKED).bind(&id).bind(expires.to_string()).bind(REVOKED).bind(&id).execute(&mut *tx).await?;
        tx.commit().await
    }

    pub fn session(&self, headers: &HeaderMap) -> Option<Value> {
        let token = Self::cookie_token(headers)?;
        let (signed, sig) = token.rsplit_once('.')?;
        hmac::verify(&self.key, signed.as_bytes(), &decode(sig)?).ok()?;
        let (header, payload) = signed.split_once('.')?;
        let header: Value = serde_json::from_slice(&decode(header)?).ok()?;
        if header["alg"] != "HS256" || header.get("crit").is_some() { return None; }
        let claims: Value = serde_json::from_slice(&decode(payload)?).ok()?;
        let now = chrono::Utc::now().timestamp();
        let exp = claims["exp"].as_i64()?;
        if claims["authenticated"] != true || exp <= now { return None; }
        let issued = claims["iat"].as_i64()?;
        // JS reads the clock twice; tolerate a second boundary without extending session age.
        if issued > now || now.checked_sub(issued)? >= SESSION_SECONDS
            || exp.checked_sub(issued)? > SESSION_SECONDS + 1 {
            return None;
        }
        if claims["oidc"] == true && claims["saml"] == true { return None; }
        if let Some(nbf) = claims.get("nbf") { if nbf.as_i64()? > now { return None; } }
        verified_session(claims)
    }
}

// Only project dashboard claims after signature and lifetime checks, never from an ID token.
fn verified_session(mut claims: Value) -> Option<Value> {
    let fields = claims.as_object_mut()?;
    for (method, keys) in [
        ("oidc", &["oidcSub", "oidcEmail", "oidcName"][..]),
        ("saml", &["samlEmail", "samlName"][..]),
    ] {
        let enabled = match fields.get(method) {
            Some(Value::Bool(enabled)) => *enabled,
            None => false,
            _ => return None,
        };
        for &key in keys {
            if !enabled {
                fields.remove(key);
            } else if !matches!(fields.get(key), None | Some(Value::Null | Value::String(_))) {
                return None;
            }
        }
    }
    Some(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn base64url_no_padding() {
        for (raw, encoded) in [("f", "Zg"), ("fo", "Zm8"), ("foo", "Zm9v")] {
            assert_eq!(encode(raw.as_bytes()), encoded);
            assert_eq!(decode(encoded).unwrap(), raw.as_bytes());
        }
        assert!(decode("Zg==").is_none());
        assert!(decode("Zh").is_none());
    }

    fn session_state() -> AuthState {
        let pool = SqlitePool::connect_lazy("sqlite::memory:").unwrap();
        let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]));
        let cli = Arc::new(hmac::sign(&key, b"fixture"));
        AuthState { pool, key, cli }
    }

    #[tokio::test]
    async fn verified_sso_cookie_round_trips_only_its_own_claims() {
        let state = session_state();
        let now = chrono::Utc::now().timestamp();
        let expires_at = now + SESSION_SECONDS;
        for email in [Some("user@example.invalid"), None] {
            for (identity, mut expected) in [
                (VerifiedSso::Oidc { sub: "subject", email, name: "OIDC User", expires_at },
                 json!({"oidc": true, "oidcSub": "subject", "oidcEmail": email, "oidcName": "OIDC User"})),
                (VerifiedSso::Saml { email, name: "SAML User", expires_at },
                 json!({"saml": true, "samlEmail": email, "samlName": "SAML User"})),
            ] {
                let header = state.issue_sso_cookie(identity, true).unwrap();
                assert!(header.is_sensitive());
                let raw = header.to_str().unwrap();
                for attr in ["Path=/", "Max-Age=86400", "HttpOnly", "SameSite=Lax", "Secure"] {
                    assert!(raw.split("; ").any(|v| v == attr), "{attr}");
                }
                let cookie = raw.split(';').next().unwrap();
                let mut headers = HeaderMap::new();
                headers.insert("cookie", cookie.parse().unwrap());
                let claims = state.session(&headers).unwrap();
                let issued = claims["iat"].as_i64().unwrap();
                assert!(issued >= now);
                let id = uuid::Uuid::parse_str(claims["jti"].as_str().unwrap()).unwrap();
                expected["jti"] = json!(id.to_string());
                expected["authenticated"] = json!(true);
                expected["iat"] = json!(issued);
                expected["exp"] = json!(issued + SESSION_SECONDS);
                assert_eq!(claims, expected);

                // Check the signed payload before session projection can hide unrelated fields.
                let payload = cookie.split('.').nth(1).unwrap();
                let signed: Value = serde_json::from_slice(&decode(payload).unwrap()).unwrap();
                assert_eq!(signed, expected);
            }
        }
    }

    #[tokio::test]
    async fn verified_sso_cookie_rejects_expired_incomplete_or_oversized_identity() {
        let state = session_state();
        let now = chrono::Utc::now().timestamp();
        let expires_at = now + SESSION_SECONDS;
        let oversized = "x".repeat(4096);
        for (name, expiry) in [("User", now - 1), ("User", now), ("", expires_at),
            (" \t", expires_at), (oversized.as_str(), expires_at)] {
            for identity in [
                VerifiedSso::Oidc { sub: "subject", email: None, name, expires_at: expiry },
                VerifiedSso::Saml { email: None, name, expires_at: expiry },
            ] {
                assert!(state.issue_sso_cookie(identity, true).is_none());
            }
        }
        for sub in ["", " \t"] {
            let identity = VerifiedSso::Oidc { sub, email: None, name: "User", expires_at };
            assert!(state.issue_sso_cookie(identity, true).is_none());
        }
    }

    #[tokio::test]
    async fn migrated_oidc_session_requires_verified_cookie_and_typed_claims() {
        let state = session_state();
        let session = |claims: &Value, signer: &hmac::Key| {
            let signed = format!("{}.{}", encode(br#"{"alg":"HS256"}"#), encode(claims.to_string().as_bytes()));
            let sig = hmac::sign(signer, signed.as_bytes());
            let cookie = format!("{SESSION_COOKIE}={signed}.{}", encode(sig.as_ref()));
            let mut headers = HeaderMap::new();
            headers.insert("cookie", cookie.parse().unwrap());
            state.session(&headers)
        };
        let now = chrono::Utc::now().timestamp();
        let valid = json!({
            "authenticated": true, "iat": now, "exp": now + SESSION_SECONDS,
            "oidc": true, "oidcSub": "subject", "oidcEmail": "user@example.invalid", "oidcName": "Fixture"
        });
        assert_eq!(session(&valid, &state.key).as_ref(), Some(&valid));
        let other = hmac::Key::new(hmac::HMAC_SHA256, &[8; 32]);
        assert!(session(&valid, &other).is_none());
        let mut expired = valid.clone();
        expired["iat"] = json!(now - SESSION_SECONDS);
        expired["exp"] = json!(now);
        assert!(session(&expired, &state.key).is_none());

        for (field, value) in [("oidc", json!("true")), ("oidcSub", json!(42)),
            ("oidcEmail", json!([])), ("oidcName", json!({}))] {
            let mut invalid = valid.clone();
            invalid[field] = value;
            assert!(session(&invalid, &state.key).is_none(), "{field}");
        }
        let mut partial = valid.clone();
        partial["oidcEmail"] = Value::Null;
        partial.as_object_mut().unwrap().remove("oidcName");
        assert_eq!(session(&partial, &state.key).as_ref(), Some(&partial));

        let saml = json!({
            "authenticated": true, "iat": now, "exp": now + SESSION_SECONDS,
            "saml": true, "samlName": "SAML Fixture", "samlEmail": "saml@example.invalid"
        });
        assert_eq!(session(&saml, &state.key).as_ref(), Some(&saml));
        assert!(session(&saml, &other).is_none());
        for (field, value) in [
            ("exp", json!(now)), ("authenticated", json!(false)), ("saml", json!("true")),
            ("samlName", json!([])), ("samlEmail", json!({})),
        ] {
            let mut invalid = saml.clone();
            invalid[field] = value;
            assert!(session(&invalid, &state.key).is_none(), "{field}");
        }
        let mut oidc = valid.clone();
        oidc["samlName"] = saml["samlName"].clone();
        oidc["samlEmail"] = saml["samlEmail"].clone();
        assert_eq!(session(&oidc, &state.key).as_ref(), Some(&valid));
        oidc["saml"] = json!(false);
        let mut expected_oidc = valid.clone();
        expected_oidc["saml"] = json!(false);
        assert_eq!(session(&oidc, &state.key), Some(expected_oidc));

        let mut unmarked = valid;
        unmarked.as_object_mut().unwrap().remove("oidc");
        let mut expected = json!({"authenticated": true, "iat": now, "exp": now + SESSION_SECONDS});
        assert_eq!(session(&unmarked, &state.key), Some(expected.clone()));
        unmarked["oidc"] = json!(false);
        expected["oidc"] = json!(false);
        assert_eq!(session(&unmarked, &state.key), Some(expected));
    }

    #[tokio::test]
    async fn reset_requires_local_session_or_cli_and_invalidates_pending_change() {
        use axum::{body::{Body, to_bytes}, extract::ConnectInfo, http::{Request, header}};
        use std::net::SocketAddr;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let other = crate::db::open(dir.path()).await.unwrap();
        let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]));
        let token = "0123456789abcdef";
        let cli = Arc::new(hmac::sign(&key, token.as_bytes()));
        let state = AuthState { pool, key, cli };
        crate::db::update_settings(&state.pool, &json!({"password":"old", "requireLogin":true})).await.unwrap();
        let app = crate::api::router(state.clone());
        let session = state.issue_password_cookie(false, "old").await.unwrap();
        let cookie = session.to_str().unwrap().split(';').next().unwrap().to_owned();
        let reset = |addr: &str, session: &str, cli: &str| app.clone().oneshot(
            Request::post("/api/auth/reset-password")
                .extension(ConnectInfo(addr.parse::<SocketAddr>().unwrap()))
                .header(header::COOKIE, session).header("x-9r-cli-token", cli)
                .body(Body::empty()).unwrap()
        );
        let local = "127.0.0.1:1234";
        assert_eq!(reset(local, "", "invalid").await.unwrap().status(), 403);
        assert_eq!(reset("192.0.2.1:1234", &cookie, "invalid").await.unwrap().status(), 403);
        assert_eq!(settings(&other).await.unwrap()["password"], "old");
        let result = reset(local, &cookie, "").await.unwrap();
        assert_eq!(result.status(), 200);
        let body = to_bytes(result.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"success":true}));
        assert!(!crate::db::compare_and_set_password(&other, "old", "stale").await.unwrap());
        assert!(settings(&other).await.unwrap()["password"].is_null());
        assert_eq!(reset(local, "", token).await.unwrap().status(), 200);
        sqlx::query("CREATE TRIGGER reject_reset BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'private-fixture'); END")
            .execute(&other).await.unwrap();
        let result = reset(local, "", token).await.unwrap();
        assert_eq!(result.status(), 500);
        let body = to_bytes(result.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"error":"Authentication unavailable"}));
        other.close().await;
        state.pool.close().await;
    }

    #[tokio::test]
    async fn password_change_requires_session_and_only_writes_hash() {
        use axum::{body::{Body, to_bytes}, http::{Request, header}};
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]));
        let cli = Arc::new(hmac::sign(&key, b"fixture"));
        let state = AuthState { pool, key, cli };
        let initial = json!({"requireLogin":false,"oidcClientSecret":"private-fixture","mitmSudoEncrypted":"private-fixture"});
        crate::db::update_settings(&state.pool, &initial).await.unwrap();
        let app = crate::api::router(state.clone());
        let cookie = format!("{SESSION_COOKIE}={}", state.issue());
        let patch = |token: &str, body: Value| app.clone().oneshot(
            Request::patch("/api/settings").header(header::COOKIE, token)
                .header(header::CONTENT_TYPE, "application/json").body(Body::from(body.to_string())).unwrap()
        );
        let first = json!({"newPassword":"first-fixture","password":"raw","requireLogin":true,
            "mitmSudoEncrypted":"raw","oidcClientSecret":"","extra":true});
        assert_eq!(patch("auth_token=invalid", first.clone()).await.unwrap().status(), 401);
        for invalid in [json!({"password":"raw"}), json!({"newPassword":1}), json!({"newPassword":" "}),
            json!({"newPassword":"é".repeat(37)}), json!(["", "first-fixture"])] {
            assert_eq!(patch(&cookie, invalid).await.unwrap().status(), 400);
        }
        let wrong = json!({"newPassword":"second-fixture","currentPassword":"wrong"});
        assert_eq!(patch(&cookie, wrong.clone()).await.unwrap().status(), 401);
        let result = patch(&cookie, first.clone()).await.unwrap();
        assert_eq!(result.status(), 200);
        let cookie = result.headers()[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = to_bytes(result.into_body(), 65536).await.unwrap();
        let safe: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(safe["hasPassword"], true);
        assert!(safe.get("password").is_none() && !safe.to_string().contains("fixture"));
        let saved = settings(&state.pool).await.unwrap();
        for (k, v) in initial.as_object().unwrap() { assert_eq!(&saved[k.as_str()], v); }
        for k in ["extra", "currentPassword", "newPassword"] { assert!(saved.get(k).is_none()); }
        let hash = saved["password"].as_str().unwrap();
        assert_eq!(hash.split('$').nth(2), Some("10"));
        assert!(!safe.to_string().contains(hash));
        assert_eq!(patch(&cookie, first).await.unwrap().status(), 400);
        assert_eq!(patch(&cookie, wrong).await.unwrap().status(), 401);
        assert_eq!(settings(&state.pool).await.unwrap(), saved);
        let next = json!({"currentPassword":"first-fixture","newPassword":"second-fixture"});
        let missing = json!({"currentPassword":null,"newPassword":"second-fixture"});
        let result = patch(&cookie, missing).await.unwrap();
        assert_eq!(result.status(), 400);
        let body = to_bytes(result.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"error":"Current password required"}));
        let other = json!({"currentPassword":"first-fixture","newPassword":"third-fixture"});
        let (a, b) = tokio::join!(patch(&cookie, next.clone()), patch(&cookie, other));
        let winner = match (a.unwrap().status().as_u16(), b.unwrap().status().as_u16()) {
            (200, 401) => "second-fixture",
            (401, 200) => "third-fixture",
            codes => panic!("unexpected concurrent PATCH statuses: {codes:?}"),
        };
        let updated = settings(&state.pool).await.unwrap();
        assert!(bcrypt::verify(winner, updated["password"].as_str().unwrap()).unwrap());
        crate::db::update_settings(&state.pool, &json!({"password":"invalid-fixture"})).await.unwrap();
        assert_eq!(patch(&cookie, next.clone()).await.unwrap().status(), 401);
        assert_eq!(settings(&state.pool).await.unwrap()["password"], "invalid-fixture");
        crate::db::update_settings(&state.pool, &json!({"password":null})).await.unwrap();
        sqlx::query("CREATE TRIGGER reject_change BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'private-fixture'); END")
            .execute(&state.pool).await.unwrap();
        let renewed = state.issue_password_cookie(false, "").await.unwrap();
        let cookie = renewed.to_str().unwrap().split(';').next().unwrap();
        let result = patch(cookie, json!({"currentPassword":null,"newPassword":"second-fixture"})).await.unwrap();
        assert_eq!(result.status(), 500);
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        let body = to_bytes(result.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"error":"Failed to update settings"}));
        assert!(settings(&state.pool).await.unwrap()["password"].is_null());
        state.pool.close().await;
    }

    #[tokio::test]
    async fn dashboard_and_chat_gate_contract() {
        use axum::{body::{Body, to_bytes}, extract::ConnectInfo, http::{Request, header}};
        use std::net::SocketAddr;
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let hash = bcrypt::hash("fixture", 4).unwrap();
        crate::db::update_settings(&pool, &json!({"password":hash,"requireLogin":true,"requireApiKey":false})).await.unwrap();
        sqlx::query("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('fixture','active',1,CURRENT_TIMESTAMP)")
            .execute(&pool).await.unwrap();
        let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]));
        let cli = Arc::new(hmac::sign(&key, b"fixture"));
        let state = AuthState { pool, key, cli };
        let app = crate::api::router(state.clone());
        let send = |req| app.clone().oneshot(req);
        let remote = ConnectInfo("192.0.2.1:9000".parse::<SocketAddr>().unwrap());
        let login = |body: &'static str| Request::post("/api/auth/login").extension(remote).body(Body::from(body)).unwrap();
        assert_eq!(send(login("null")).await.unwrap().status(), 500);
        assert_eq!(send(login(r#"{"password":"wrong"}"#)).await.unwrap().status(), 401);
        let mut https = login(r#"{"password":"fixture"}"#);
        https.headers_mut().insert("x-forwarded-proto", "https".parse().unwrap());
        let result = send(https).await.unwrap();
        assert_eq!(result.status(), 200);
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        let raw = result.headers()[header::SET_COOKIE].to_str().unwrap();
        for attr in ["Path=/", "Max-Age=86400", "HttpOnly", "SameSite=Lax", "Secure"] {
            assert!(raw.split("; ").any(|v| v == attr));
        }
        let cookie = raw.split(';').next().unwrap();
        let settings_req = |value: &str| Request::get("/api/settings").header(header::COOKIE, value).body(Body::empty()).unwrap();
        assert_eq!(send(settings_req(cookie)).await.unwrap().status(), 200);
        let anonymous = Request::get("/dashboard/usage").body(Body::empty()).unwrap();
        let redirect = send(anonymous).await.unwrap();
        assert_eq!(redirect.status(), 307);
        assert_eq!(redirect.headers()[header::LOCATION], "/login");
        let status = |value: &str| Request::get("/api/auth/status").header(header::COOKIE, value).body(Body::empty()).unwrap();
        let expired = format!("{}.{}", encode(br#"{"alg":"HS256"}"#), encode(br#"{"authenticated":true,"exp":1}"#));
        let expired = format!("auth_token={expired}.{}", encode(hmac::sign(&state.key, expired.as_bytes()).as_ref()));
        let mut tampered = cookie.to_owned();
        let start = cookie.rfind('.').unwrap() + 1;
        let changed = if cookie.as_bytes()[start] == b'A' { "B" } else { "A" };
        tampered.replace_range(start..start+1, changed);
        let duplicate = format!("{cookie}; auth_token=");
        for (value, expected) in [(cookie,true), (&expired,false), (&tampered,false), (&duplicate,false), ("other=1",false), ("auth_token=invalid",false)] {
            let result = send(status(value)).await.unwrap();
            assert_eq!(result.status(), 200);
            let body = to_bytes(result.into_body(), 4096).await.unwrap();
            let data: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(data["authenticated"], expected);
            assert_eq!(data["requireLogin"], true);
            assert_eq!(data["hasPassword"], true);
            assert_eq!(data["loginMethod"], "Password");
            if !expected { assert_eq!(send(settings_req(value)).await.unwrap().status(), 401); }
        }
        let logout = Request::post("/api/auth/logout").header(header::COOKIE,cookie).body(Body::empty()).unwrap();
        let result = send(logout).await.unwrap();
        assert_eq!(result.status(),200);
        assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
        let cleared: Vec<_> = result.headers().get_all(header::SET_COOKIE).iter()
            .map(|v| v.to_str().unwrap().strip_suffix("=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax").unwrap()).collect();
        assert_eq!(cleared, ["auth_token", "oidc_state", "oidc_nonce", "oidc_code_verifier"]);
        assert_eq!(send(settings_req("auth_token=")).await.unwrap().status(), 401);
        assert_eq!(send(settings_req(cookie)).await.unwrap().status(), 401);
        for expected in [401, 401, 401, 401, 429] {
            let failure = send(login(r#"{"password":"wrong"}"#)).await.unwrap();
            assert_eq!(failure.status(), expected);
            assert!(!failure.headers().contains_key(header::SET_COOKIE));
            if expected == 429 { assert_eq!(failure.headers()[header::RETRY_AFTER], "30"); }
        }
        assert_eq!(send(login("not-json")).await.unwrap().status(), 429);
        for url in ["/v1/chat/completions", "/api/v1/chat/completions"] {
            for (api_key, expected) in [("missing",401), ("active",200)] {
                let req = Request::builder().method("OPTIONS").uri(url).extension(remote)
                    .header("x-forwarded-for","127.0.0.1").header(header::COOKIE,cookie)
                    .header("x-api-key",api_key).body(Body::empty()).unwrap();
                assert_eq!(send(req).await.unwrap().status(), expected);
            }
            let req = Request::post(url).extension(remote).header("x-forwarded-for","127.0.0.1")
                .header(header::COOKIE,cookie).body(Body::empty()).unwrap();
            assert_eq!(send(req).await.unwrap().status(),401);
        }
        state.pool.close().await;
        let fallback = send(status(cookie)).await.unwrap();
        assert_eq!(fallback.status(), 200);
        let data: Value = serde_json::from_slice(&to_bytes(fallback.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(data["requireLogin"], true);
        assert_eq!(data["authenticated"], false);
        assert_eq!(data["hasPassword"], false);
    }
}
