use super::{FlowError, MAX_CODE, imports, random_url, valid_id};
use crate::lib::auth::AuthState;
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    routing::get,
};
use base64::{
    Engine,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use rsa::{Oaep, RsaPrivateKey, RsaPublicKey, pkcs1::EncodeRsaPublicKey, rand_core::OsRng};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{net::TcpSocket, time::Instant};
use tokio_util::sync::CancellationToken;
use url::Url;

const PORT: u16 = 58443;
const TTL: Duration = Duration::from_secs(600);
const BITS: usize = 2048;
const SIGN_IN: &str = "https://zed.dev/native_app_signin";

type Owner = [u8; 32];

#[derive(Default)]
pub(crate) struct Sessions(Mutex<Option<Attempt>>);

struct Attempt {
    owner: Owner,
    expires: Instant,
    stop: CancellationToken,
    socket: Option<TcpSocket>,
    host: String,
    state: String,
    verifier: String,
    system: String,
    reconnect: Option<Value>,
    key: Option<RsaPrivateKey>,
    result: Option<Value>,
}

impl Drop for Attempt {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct Pending<'a> {
    sessions: &'a Sessions,
    owner: Owner,
    state: &'a str,
    armed: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.armed && self.sessions.stop(self.owner, Some(self.state)).is_err() {
            tracing::warn!("Failed to clear interrupted Zed login");
        }
    }
}

impl Sessions {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Option<Attempt>>, FlowError> {
        let mut slot = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        if slot.as_ref().is_some_and(|a| a.expires <= Instant::now()) {
            *slot = None;
        }
        Ok(slot)
    }

    pub(crate) fn start(
        self: &Arc<Self>,
        owner: Owner,
        port: Option<u16>,
    ) -> Result<Value, FlowError> {
        let mut slot = self.lock()?;
        if slot.as_ref().is_some_and(|a| a.owner != owner) {
            return Err(FlowError::Unavailable);
        }
        *slot = None;
        let bind = |port| {
            let socket = TcpSocket::new_v4()?;
            socket.bind((Ipv4Addr::LOCALHOST, port).into())?;
            Ok::<_, std::io::Error>(socket)
        };
        let socket = bind(port.unwrap_or(PORT))
            .or_else(|_| bind(0))
            .map_err(|_| FlowError::Unavailable)?;
        let addr = socket.local_addr().map_err(|_| FlowError::Unavailable)?;
        let expires = Instant::now() + TTL;
        let stop = CancellationToken::new();
        *slot = Some(Attempt {
            owner,
            expires,
            stop: stop.clone(),
            socket: Some(socket),
            host: addr.to_string(),
            state: random_url::<32>()?,
            verifier: random_url::<32>()?,
            system: uuid::Uuid::new_v4().to_string(),
            reconnect: None,
            key: None,
            result: None,
        });
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::select! {
                _ = stop.cancelled() => (),
                _ = tokio::time::sleep_until(expires) => {
                    if let Some(sessions) = weak.upgrade() { drop(sessions.lock()); }
                }
            }
        });
        Ok(json!({"success":true,"port":addr.port(),"callbackUrl":format!("http://{addr}/")}))
    }

    pub(crate) async fn authorize(&self, owner: Owner, redirect: &str) -> Result<Value, FlowError> {
        static GENERATING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let permit = GENERATING
            .try_acquire()
            .map_err(|_| FlowError::Unavailable)?;
        let (state, port) = {
            let slot = self.lock()?;
            let a = slot
                .as_ref()
                .filter(|a| a.owner == owner && a.key.is_none())
                .ok_or(FlowError::Invalid)?;
            if redirect != format!("http://{}/", a.host) {
                return Err(FlowError::Redirect);
            }
            let socket = a.socket.as_ref().ok_or(FlowError::Invalid)?;
            (
                a.state.clone(),
                socket
                    .local_addr()
                    .map_err(|_| FlowError::Unavailable)?
                    .port(),
            )
        };
        let mut pending = Pending { sessions: self, owner, state: &state, armed: true };
        let key = tokio::task::spawn_blocking(move || {
            let _guard = permit;
            RsaPrivateKey::new(&mut OsRng, BITS)
        })
        .await
        .map_err(|_| FlowError::Unavailable)?
        .map_err(|_| FlowError::Unavailable)?;
        let der = RsaPublicKey::from(&key)
            .to_pkcs1_der()
            .map_err(|_| FlowError::Unavailable)?;
        let mut slot = self.lock()?;
        let a = slot
            .as_mut()
            .filter(|a| {
                a.state == state && a.owner == owner && a.socket.is_some() && a.key.is_none()
            })
            .ok_or(FlowError::Invalid)?;
        let mut url = Url::parse(SIGN_IN).map_err(|_| FlowError::Unavailable)?;
        url.query_pairs_mut()
            .append_pair("native_app_port", &port.to_string())
            .append_pair("native_app_public_key", &URL_SAFE.encode(der.as_bytes()))
            .append_pair("system_id", &a.system);
        a.key = Some(key);
        pending.armed = false;
        Ok(
            json!({"state":state,"authUrl":url.as_str(),"codeVerifier":a.verifier,"systemId":a.system,
            "nativeAppPort":port,"redirectUri":redirect,"flowType":"authorization_code","callbackPath":"/"}),
        )
    }

    pub(crate) async fn register(
        self: &Arc<Self>,
        auth: AuthState,
        cookie: HeaderMap,
        owner: Owner,
        state: &str,
        verifier: &str,
        system: &str,
        redirect: Option<&str>,
        reconnect: Option<&str>,
    ) -> Result<bool, FlowError> {
        let matches = |a: &Attempt| {
            a.owner == owner && a.state == state && a.verifier == verifier
                && a.system == system && a.key.is_some() && a.socket.is_some()
                && redirect.is_none_or(|uri| uri == format!("http://{}/", a.host))
        };
        if !self.lock()?.as_ref().is_some_and(matches) {
            return Ok(false);
        }
        let snapshot = if let Some(id) = reconnect {
            if !valid_id(id) {
                return Err(FlowError::Invalid);
            }
            let row = crate::db::get_provider_connection_by_id(&auth.pool, id).await
                .map_err(|_| FlowError::Unavailable)?
                .filter(|row| row["id"] == id && row["provider"] == "zed" && row["authType"] == "oauth")
                .ok_or(FlowError::NotFound)?;
            if !row["providerSpecificData"]["userId"].as_str().is_some_and(valid_id) {
                return Err(FlowError::Identity);
            }
            Some(row)
        } else {
            None
        };
        let mut slot = self.lock()?;
        let Some(a) = slot.as_mut().filter(|a| matches(a)) else {
            return Ok(false);
        };
        let Some(socket) = a.socket.take() else {
            return Ok(false);
        };
        let Ok(listener) = socket.listen(16) else {
            *slot = None;
            return Err(FlowError::Unavailable);
        };
        a.reconnect = snapshot;
        let stop = a.stop.clone();
        let ctx = Context {
            auth,
            cookie,
            sessions: self.clone(),
            owner,
            state: state.to_owned(),
            host: a.host.clone(),
        };
        let app = Router::new()
            .route("/", get(callback))
            .route("/callback", get(callback))
            .with_state(ctx.clone());
        tokio::spawn(async move {
            if axum::serve(listener, app)
                .with_graceful_shutdown(stop.cancelled_owned())
                .await
                .is_err()
            {
                ctx.finish(Err(FlowError::Unavailable));
            }
        });
        Ok(true)
    }

    pub(crate) async fn manual(
        self: &Arc<Self>,
        auth: AuthState,
        cookie: HeaderMap,
        owner: Owner,
        input: Manual,
    ) -> Result<Value, FlowError> {
        let host = {
            let slot = self.lock()?;
            let a = slot
                .as_ref()
                .filter(|a| {
                    a.owner == owner
                        && a.state == input.state
                        && input.reconnect_connection_id.as_deref().is_none_or(|id| {
                            a.reconnect.as_ref().is_some_and(|row| row["id"] == id)
                        })
                        && a.system == input.system_id
                        && a.verifier == input.code_verifier
                        && a.socket.is_none()
                        && a.key.is_some()
                        && input.redirect_uri == format!("http://{}/", a.host)
                })
                .ok_or(FlowError::Invalid)?;
            a.host.clone()
        };
        let (base, query) = input.code.split_once('?').ok_or(FlowError::Invalid)?;
        if input.code.len() > MAX_CODE
            || input.code.contains('#')
            || (base != input.redirect_uri && base != format!("{}callback", input.redirect_uri))
        {
            return Err(FlowError::Redirect);
        }
        let ctx = Context {
            auth,
            cookie,
            sessions: self.clone(),
            owner,
            host,
            state: input.state,
        };
        ctx.submit(query).await
    }

    pub(crate) fn poll(&self, owner: Owner, state: &str) -> Result<Value, FlowError> {
        let mut slot = self.lock()?;
        let Some(a) = slot
            .as_mut()
            .filter(|a| a.owner == owner && a.state == state)
        else {
            return Ok(json!({"status":"unknown"}));
        };
        let Some(result) = a.result.take() else {
            return Ok(json!({"status":"pending"}));
        };
        *slot = None;
        Ok(result)
    }

    pub(crate) fn stop(&self, owner: Owner, state: Option<&str>) -> Result<(), FlowError> {
        let mut slot = self.lock()?;
        if slot
            .as_ref()
            .is_some_and(|a| a.owner == owner && state.is_none_or(|s| a.state == s))
        {
            *slot = None;
        }
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Manual {
    code: String,
    state: String,
    system_id: String,
    code_verifier: String,
    redirect_uri: String,
    reconnect_connection_id: Option<String>,
}

#[derive(Clone)]
struct Context {
    owner: Owner,
    sessions: Arc<Sessions>,
    auth: AuthState,
    cookie: HeaderMap,
    state: String,
    host: String,
}

impl Context {
    fn finish(&self, result: Result<Value, FlowError>) -> bool {
        let Ok(mut slot) = self.sessions.lock() else {
            return false;
        };
        let Some(a) = slot
            .as_mut()
            .filter(|a| a.owner == self.owner && a.state == self.state && a.result.is_none())
        else {
            return false;
        };
        let success = result.is_ok();
        a.key = None;
        a.result =
            Some(result.unwrap_or_else(|_| json!({"status":"error","error":"Zed sign-in failed"})));
        a.stop.cancel();
        success
    }

    async fn submit(self, query: &str) -> Result<Value, FlowError> {
        let (uid, encrypted) = payload(query, &self.state).ok_or(FlowError::Invalid)?;
        let (key, system, stop, expires, owner, reconnect) = {
            let mut slot = self.sessions.lock()?;
            let a = slot
                .as_mut()
                .filter(|a| a.owner == self.owner && a.state == self.state && a.socket.is_none() && !a.stop.is_cancelled())
                .ok_or(FlowError::Invalid)?;
            if self.auth.session(&self.cookie).is_none() {
                *slot = None;
                return Err(FlowError::Invalid);
            }
            (
                a.key.take().ok_or(FlowError::Invalid)?,
                a.system.clone(),
                a.stop.clone(),
                a.expires,
                a.owner,
                a.reconnect.take(),
            )
        };
        let mut pending = Pending { sessions: &self.sessions, owner, state: &self.state, armed: true };
        let result = tokio::select! {
            biased;
            _ = stop.cancelled() => return Err(FlowError::Invalid),
            _ = tokio::time::sleep_until(expires) => return Err(FlowError::Invalid),
            res = self.exchange(uid, encrypted, key, system, reconnect) => res,
        };
        let status = result.as_ref().map(|v| json!({"status":"done","connectionId":v["connection"]["id"],"email":v["connection"]["email"]})).map_err(|_| FlowError::Invalid);
        let completed = self.finish(status);
        pending.armed = false;
        if result.is_ok() && !completed { return Err(FlowError::Invalid); }
        result
    }

    async fn exchange(
        &self,
        uid: String,
        encrypted: Vec<u8>,
        key: RsaPrivateKey,
        system: String,
        reconnect: Option<Value>,
    ) -> Result<Value, FlowError> {
        let bytes = tokio::task::spawn_blocking(move || {
            key.decrypt_blinded(&mut OsRng, Oaep::new::<Sha256>(), &encrypted)
        })
        .await
        .map_err(|_| FlowError::Unavailable)?
        .map_err(|_| FlowError::Invalid)?;
        let token = String::from_utf8(bytes).map_err(|_| FlowError::Invalid)?;
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(FlowError::Invalid);
        }
        self.auth.session(&self.cookie).ok_or(FlowError::Invalid)?;
        let input =
            serde_json::from_value(json!({"accessToken":token,"userId":uid,"systemId":system}))
                .map_err(|_| FlowError::Invalid)?;
        let data = imports::verified_zed(input)
            .await
            .map_err(|err| match err {
                imports::Error::Flow(e) => e,
                imports::Error::Bad(_) => FlowError::Invalid,
                imports::Error::Rejected(_) | imports::Error::Rotation(_) => FlowError::Identity,
            })?;
        self.auth.session(&self.cookie).ok_or(FlowError::Invalid)?;
        let Some(row) = reconnect else {
            return imports::save(&self.auth.pool, data).await.map_err(|_| FlowError::Unavailable);
        };
        let id = row["id"].as_str().ok_or(FlowError::Invalid)?;
        let result = imports::saved_result(&data, id);
        super::save_relogin(&self.auth.pool, id, "zed", data, Some(&row), |_, old, fresh| {
            if !crate::db::zed_identity_matches(old, fresh) {
                return Err(FlowError::Identity);
            }
            Ok(())
        }).await?;
        Ok(result)
    }
}

fn payload(query: &str, state: &str) -> Option<(String, Vec<u8>)> {
    if query.len() > MAX_CODE {
        return None;
    }
    let (mut uid, mut token, mut seen_state) = (None, None, false);
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "user_id" | "userId" if uid.is_none() && valid_id(&v) => uid = Some(v.into_owned()),
            "access_token" | "accessToken" | "token" if token.is_none() => token = Some(v),
            "state" if !seen_state && v == state => seen_state = true,
            "user_id" | "userId" | "access_token" | "accessToken" | "token" | "state" | "error" => {
                return None;
            }
            _ => (),
        }
    }
    let encoded = token?;
    let bytes = URL_SAFE
        .decode(encoded.as_bytes())
        .or_else(|_| URL_SAFE_NO_PAD.decode(encoded.as_bytes()))
        .ok()?;
    if bytes.len() != BITS / 8 {
        return None;
    }
    Some((uid?, bytes))
}

async fn callback(
    State(ctx): State<Context>,
    method: Method,
    headers: HeaderMap,
    uri: Uri,
) -> impl axum::response::IntoResponse {
    let security = [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        (
            "content-security-policy",
            "default-src 'none'; frame-ancestors 'none'",
        ),
        ("connection", "close"),
    ];
    if method != Method::GET
        || uri.authority().is_some()
        || headers.get_all("host").iter().count() != 1
        || headers.get("host").and_then(|v| v.to_str().ok()) != Some(ctx.host.as_str())
        || (headers.contains_key("origin")
            && (headers.get_all("origin").iter().count() != 1
                || headers.get("origin").and_then(|v| v.to_str().ok())
                    != Some(format!("http://{}", ctx.host).as_str())))
        || ctx.submit(uri.query().unwrap_or_default()).await.is_err()
    {
        return (StatusCode::BAD_REQUEST, security, "Invalid Zed callback");
    }
    (StatusCode::OK, security, "You can close this window.")
}
