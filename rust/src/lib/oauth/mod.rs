mod antigravity;
pub(crate) mod chatgpt;
pub(crate) mod zed;
mod cline;
pub(crate) mod cursor;
pub(crate) mod cursor_local;
pub(crate) mod local_accounts;
mod device;
mod github;
mod google;
mod kimchi;
pub(crate) mod imports;
pub(crate) mod kiro;
pub(crate) mod minimax;
mod refresh;
use chrono::Datelike;
pub(crate) use device::{DeviceProvider, Poll};
pub use refresh::{RefreshError, check_and_refresh_token};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use url::Url;

const TTL: Duration = Duration::from_secs(5 * 60);
const TOKEN_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_TOKEN_RESPONSE: usize = 64 * 1024;
const MAX_CODE: usize = 8192;
const MAX_PENDING: usize = 256;
const DEFAULT_CALLBACK: &str = "http://localhost:8080/callback";
const XAI_PORT: u16 = 56121;
const XAI_ISSUER: &str = "https://auth.x.ai";
const XAI_VERIFIER_BYTES: usize = 96;
const PLAN_TTL: Duration = Duration::from_secs(10 * 60);
const PLAN_BACKLOG: u32 = 16;
const PLAN_PATH: &str = "/oauth2callback";
const CODEX_PORT: u16 = 1455;
const CODEX_PATH: &str = "/auth/callback";
const CALLBACK: &str = "/callback";
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Kimchi,
    Antigravity,
    Cline,
    ClinePass,
    Codex,
    Xai,
    Claude,
    #[serde(rename = "gemini-cli")]
    Gemini,
    #[serde(rename = "google-ai-plan")]
    Plan,
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum FlowError {
    #[error("Invalid redirect URI")]
    Redirect,
    #[error("Invalid or expired OAuth session")]
    Invalid,
    #[error("OAuth authorization denied")]
    Denied,
    #[error("OAuth connection not found for this provider")]
    NotFound,
    #[error("Cannot verify OAuth account")]
    Identity,
    #[error("OAuth exchange failed")]
    Upstream,
    #[error("OAuth unavailable")]
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    auth_url: String,
    state: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    code_verifier: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    code_challenge: String,
    redirect_uri: String,
    flow_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    fixed_port: Option<u16>,
    callback_path: &'static str,
}

struct CallbackRelay {
    code: Option<String>,
    saved: tokio::sync::oneshot::Sender<bool>,
}

struct Pending {
    relay: Option<CallbackRelay>,
    local_callback: bool,
    claimed: bool,
    plan_nonce: Option<String>,
    owner: [u8; 32],
    provider: Provider,
    verifier: String,
    redirect: String,
    expires: Instant,
    reconnect: Option<String>,
}

#[derive(Default)]
pub struct Sessions(
    Mutex<HashMap<String, Pending>>,
    Mutex<device::Devices>,
    Mutex<HashMap<String, Listener>>,
    Mutex<HashMap<String, PlanCompletion>>,
    std::sync::OnceLock<()>,
    Mutex<HashMap<String, PlanPort>>,
    Mutex<HashMap<String, chatgpt::Slot>>,
    std::sync::Arc<zed::Sessions>,
);

impl Sessions {
    pub(crate) fn zed(&self) -> &std::sync::Arc<zed::Sessions> {
        &self.7
    }
}

struct PlanPort {
    owner: [u8; 32],
    expires: Instant,
    state: Option<String>,
    socket: tokio::net::TcpSocket,
}

struct PlanBinding {
    verifier: [u8; 32],
    redirect: String,
    reconnect: Option<String>,
}

impl PlanBinding {
    fn matches(&self, input: &Callback) -> bool {
        input.code_verifier.as_ref().is_none_or(|value| {
            digest(&SHA256, value.as_bytes()).as_ref() == self.verifier.as_slice()
        }) && input.redirect_uri.as_ref().is_none_or(|uri| uri == &self.redirect)
            && input.reconnect_connection_id.as_ref().is_none_or(|id| Some(id) == self.reconnect.as_ref())
    }
}

struct PlanCompletion {
    owner: [u8; 32],
    fingerprint: [u8; 32],
    binding: Option<PlanBinding>,
    expires: Instant,
    result: tokio::sync::watch::Receiver<Option<Result<Value, FlowError>>>,
}

impl Sessions {
    pub(crate) fn maintain(self: &std::sync::Arc<Self>, social: &std::sync::Arc<kiro::Social>) {
        self.4.get_or_init(|| {
            let weak = std::sync::Arc::downgrade(self);
            let social = std::sync::Arc::downgrade(social);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(TOKEN_TIMEOUT).await;
                    let Some(sessions) = weak.upgrade() else { break };
                    let now = Instant::now();
                    if let Ok(mut pending) = sessions.0.lock() {
                        pending.retain(|_, p| p.expires > now);
                    }
                    if let Ok(mut devices) = sessions.1.lock() {
                        devices.prune(now);
                    }
                    if let Ok(mut listeners) = sessions.2.lock() {
                        listeners.retain(|_, l| l.expires > now);
                    }
                    if let Ok(mut plans) = sessions.3.lock() {
                        plans.retain(|_, p| p.expires > now);
                    }
                    if let Ok(mut ports) = sessions.5.lock() {
                        ports.retain(|_, p| p.expires > now);
                    }
                    if let Ok(mut attempts) = sessions.6.lock() {
                        attempts.retain(|_, slot| slot.expires > now);
                    }
                    if let Some(social) = social.upgrade() {
                        social.prune(now);
                    }
                }
            });
        });
    }

    pub(crate) fn pending(&self, owner: [u8; 32], provider: Provider, state: &str) -> Result<bool, FlowError> {
        let sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        Ok(sessions.get(state).is_some_and(|p| {
            p.owner == owner && p.provider == provider && p.expires > Instant::now()
        }))
    }

    // A loopback callback may deposit once, but only the authenticated owner can redeem it.
    pub(crate) fn deposit_callback(
        &self, claude: bool, state: &str, redirect: &str, code: Option<String>,
    ) -> Result<tokio::sync::oneshot::Receiver<bool>, FlowError> {
        if code.as_ref().is_some_and(|v| v.is_empty() || v.len() > MAX_CODE
            || (claude && v.contains([':', '?', '/', '\\'])) || !v.bytes().all(|b| b.is_ascii_graphic())) {
            return Err(FlowError::Invalid);
        }
        let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let pending = sessions.get_mut(state).filter(|p| (p.provider == Provider::Claude) == claude
            && (claude || p.local_callback)
            && p.expires > Instant::now() && p.redirect == redirect && !p.claimed && p.relay.is_none())
            .ok_or(FlowError::Invalid)?;
        if code.as_deref().and_then(|v| v.split_once('#')).is_some_and(|(v, embedded)|
            !claude || v.is_empty() || embedded != state) { return Err(FlowError::Invalid); }
        let (saved, receipt) = tokio::sync::oneshot::channel();
        pending.relay = Some(CallbackRelay { code, saved });
        Ok(receipt)
    }

    pub(crate) async fn poll_callback(
        &self, provider: Provider, owner: [u8; 32], state: String, verifier: String, redirect: String,
        cancel: bool, pool: &sqlx::SqlitePool,
    ) -> Result<Value, FlowError> {
        let relay = {
            let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
            let pending = sessions.get_mut(&state).filter(|p| p.provider == provider
                && (provider == Provider::Claude || p.local_callback)
                && p.owner == owner && p.verifier == verifier && p.redirect == redirect
                && p.expires > Instant::now()).ok_or(FlowError::Invalid)?;
            if cancel || pending.relay.as_ref().is_some_and(|r| r.saved.is_closed()) {
                sessions.remove(&state);
                if !cancel { return Err(FlowError::Invalid); }
                return Ok(json!({"cancelled":true}));
            }
            let Some(relay) = pending.relay.take() else { return Ok(json!({"pending":true})); };
            pending.claimed = true;
            relay
        };
        let input = Callback {
            error: relay.code.is_none().then(|| "denied".to_owned()),
            code: relay.code, state: Some(state), code_verifier: Some(verifier),
            redirect_uri: Some(redirect), reconnect_connection_id: None,
        };
        tracing::info!(target: "CONNECT", "{} callback received", provider.name());
        let attempt = self.consume(owner, provider, input, true)?;
        let connection = attempt.complete(pool).await?;
        let _ = relay.saved.send(connection["id"].as_str().is_some_and(|id| !id.is_empty()));
        Ok(json!({"success":true,"connection":connection}))
    }

    pub(crate) async fn plan_exchange(
        &self, owner: [u8; 32], input: Callback, pool: sqlx::SqlitePool,
    ) -> Result<Value, FlowError> {
        let mut result = self.begin_plan(owner, input, pool, false)?;
        let completed = result.wait_for(Option::is_some).await.map_err(|_| FlowError::Unavailable)?;
        (*completed).clone().ok_or(FlowError::Unavailable)?
    }

    fn begin_plan(
        &self, owner: [u8; 32], mut input: Callback, pool: sqlx::SqlitePool, automatic: bool,
    ) -> Result<tokio::sync::watch::Receiver<Option<Result<Value, FlowError>>>, FlowError> {
        let state = input.state.clone().ok_or(FlowError::Invalid)?;
        let mut plans = self.3.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        plans.retain(|_, p| p.expires > now);
        if input.error.is_none() {
            let code = input.code.as_deref().unwrap_or_default().trim();
            if code.is_empty() || code.len() > MAX_CODE { return Err(FlowError::Invalid); }
            input.code = Some(code.to_owned());
        }
        let mut fingerprint = [0; 32];
        fingerprint.copy_from_slice(digest(&SHA256, input.code.as_deref().unwrap_or_default().as_bytes()).as_ref());
        if let Some(plan) = plans.get(&state) {
            if automatic || input.error.is_some() || plan.owner != owner || plan.fingerprint != fingerprint
                || !plan.binding.as_ref().is_some_and(|binding| binding.matches(&input))
            {
                return Err(FlowError::Invalid);
            }
            return Ok(plan.result.clone());
        }
        if plans.len() >= MAX_PENDING { return Err(FlowError::Unavailable); }
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let registered = listeners.get(&state).is_some_and(|l| l.owner == owner
            && l.provider == Provider::Plan && l.expires > now && !l.stop.is_cancelled());
        if !registered {
            let pending = self.0.lock().map_err(|_| FlowError::Unavailable)?;
            if automatic || pending.get(&state).is_none_or(|p| p.redirect.ends_with(PLAN_PATH)) {
                return Err(FlowError::Invalid);
            }
        }
        let (tx, rx) = tokio::sync::watch::channel(None);
        let binding = match self.consume_inner(owner, Provider::Plan, input, true) {
            Ok(attempt) => {
                let mut verifier = [0; 32];
                verifier.copy_from_slice(digest(&SHA256, attempt.code_verifier.as_bytes()).as_ref());
                let binding = PlanBinding {
                    verifier, redirect: attempt.redirect_uri.clone(), reconnect: attempt.reconnect.clone(),
                };
                tokio::spawn(async move {
                    let _ = tx.send_replace(Some(attempt.complete(&pool).await));
                });
                Some(binding)
            }
            Err(FlowError::Denied) => {
                let _ = tx.send_replace(Some(Err(FlowError::Denied)));
                None
            }
            Err(err) => return Err(err),
        };
        listeners.remove(&state);
        plans.insert(state, PlanCompletion {
            owner, fingerprint, binding, expires: now + PLAN_TTL, result: rx.clone(),
        });
        Ok(rx)
    }

    pub(crate) fn plan_status(&self, owner: [u8; 32], state: &str) -> Result<Value, FlowError> {
        let mut plans = self.3.lock().map_err(|_| FlowError::Unavailable)?;
        plans.retain(|_, p| p.expires > Instant::now());
        let Some(plan) = plans.get(state).filter(|p| p.owner == owner) else {
            return Ok(if self.pending(owner, Provider::Plan, state)? {
                json!({"status":"pending"})
            } else {
                json!({"status":"unknown"})
            });
        };
        let closed = plan.result.has_changed().is_err();
        let result = plan.result.borrow().clone();
        let payload = match result {
            Some(Ok(connection)) => {
                let mut result = json!({"status":"done","connectionId":connection["id"]});
                if let Some(email) = connection["email"].as_str() { result["email"] = json!(email); }
                result
            }
            Some(Err(err)) => json!({"status":"error","error":err.to_string()}),
            None if closed => json!({"status":"error","error":FlowError::Unavailable.to_string()}),
            None => return Ok(json!({"status":"pending"})),
        };
        plans.remove(state);
        Ok(payload)
    }
}

struct Listener {
    owner: [u8; 32],
    provider: Provider,
    expires: Instant,
    stop: tokio_util::sync::CancellationToken,
    result: Option<Value>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

pub(crate) struct Loopback {
    pub socket: tokio::net::TcpListener,
    pub host: String,
    pub path: &'static str,
    pub expires: Instant,
    pub stop: tokio_util::sync::CancellationToken,
}

impl Sessions {
    pub(crate) fn reserve_plan_port(&self, owner: [u8; 32]) -> Result<Value, FlowError> {
        let mut ports = self.5.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        ports.retain(|_, p| p.expires > now);
        if ports.len() >= MAX_PENDING { return Err(FlowError::Unavailable); }
        // Bind without listening: no callback can queue before registration.
        let socket = tokio::net::TcpSocket::new_v4().map_err(|_| FlowError::Unavailable)?;
        if socket.bind((std::net::Ipv4Addr::LOCALHOST, 0).into()).is_err() {
            return Ok(json!({"success":false,"reason":"start_failed"}));
        }
        let addr = socket.local_addr().map_err(|_| FlowError::Unavailable)?;
        let uri = format!("http://{addr}{PLAN_PATH}");
        ports.insert(uri.clone(), PlanPort { owner, expires: now + PLAN_TTL, state: None, socket });
        Ok(json!({"success":true,"port":addr.port(),"callbackUrl":uri}))
    }

    pub(crate) fn register_plan(
        &self, owner: [u8; 32], state: &str, verifier: &str, uri: &str, reconnect: Option<String>,
    ) -> Result<Option<Loopback>, FlowError> {
        let mut ports = self.5.lock().map_err(|_| FlowError::Unavailable)?;
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        listeners.retain(|_, l| l.expires > now);
        let Some(port) = ports.get(uri).filter(|p| p.owner == owner && p.expires > now
            && p.state.as_deref() == Some(state)) else { return Ok(None) };
        let Some(pending) = sessions.get_mut(state).filter(|p| p.owner == owner
            && p.provider == Provider::Plan && p.redirect == uri && p.expires > now
            && !verifier.is_empty() && p.verifier == verifier) else { return Ok(None) };
        if reconnect.as_deref().is_some_and(|id| !valid_id(id)
            || pending.reconnect.as_deref().is_some_and(|old| old != id))
            || listeners.contains_key(state) || listeners.len() >= MAX_PENDING {
            return Ok(None);
        }
        let host = port.socket.local_addr().map_err(|_| FlowError::Unavailable)?.to_string();
        let socket = ports.remove(uri).ok_or(FlowError::Invalid)?.socket.listen(PLAN_BACKLOG)
            .map_err(|_| FlowError::Unavailable)?;
        if reconnect.is_some() { pending.reconnect = reconnect; }
        let expires = pending.expires;
        let stop = tokio_util::sync::CancellationToken::new();
        listeners.insert(state.to_owned(), Listener {
            owner, provider: Provider::Plan, expires, stop: stop.clone(), result: None,
        });
        Ok(Some(Loopback { socket, host, path: PLAN_PATH, expires, stop }))
    }

    pub(crate) fn stop_plan(&self, owner: [u8; 32], state: Option<&str>) -> Result<(), FlowError> {
        let mut ports = self.5.lock().map_err(|_| FlowError::Unavailable)?;
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        ports.retain(|_, p| p.expires > now);
        listeners.retain(|_, l| l.expires > now);
        let target = if let Some(state) = state {
            state.to_owned()
        } else {
            // A state-less close must not guess between concurrent tabs.
            let mut targets = ports.values().filter(|p| p.owner == owner).map(|p| p.state.clone())
                .chain(listeners.iter().filter(|(_, l)| l.owner == owner && l.provider == Provider::Plan)
                    .map(|(key, _)| Some(key.clone())));
            let first = targets.next();
            if targets.next().is_some() { return Err(FlowError::Invalid); }
            match first {
                Some(Some(key)) => key,
                Some(None) => { ports.retain(|_, p| p.owner != owner); return Ok(()); }
                None => return Ok(()),
            }
        };
        ports.retain(|_, p| p.owner != owner || p.state.as_deref() != Some(target.as_str()));
        if listeners.get(&target).is_some_and(|l| l.owner == owner && l.provider == Provider::Plan) {
            listeners.remove(&target);
        }
        if sessions.get(&target).is_some_and(|p| p.owner == owner && p.provider == Provider::Plan) {
            sessions.remove(&target);
        }
        Ok(())
    }

    pub(crate) fn listen(
        &self,
        owner: [u8; 32],
        provider: Provider,
        state: &str,
        uri: &str,
    ) -> Result<(Value, Option<Loopback>), FlowError> {
        let (host, port, path) = match provider {
            Provider::Codex => ("localhost", CODEX_PORT, CODEX_PATH),
            Provider::Xai => ("127.0.0.1", XAI_PORT, CALLBACK),
            _ => return Err(FlowError::Invalid),
        };
        let host = format!("{host}:{port}");
        if uri != format!("http://{host}{path}") {
            return Err(FlowError::Redirect);
        }
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        let pending = sessions.get(state).filter(|p| {
            p.owner == owner && p.provider == provider && p.redirect == uri
                && p.expires > now && !p.verifier.is_empty()
        }).ok_or(FlowError::Invalid)?;
        listeners.retain(|_, l| l.expires > now);
        let ready = json!({"success":true,"serverSide":true,"port":port});
        if let Some(listener) = listeners.get(state) {
            if listener.stop.is_cancelled() {
                return Err(FlowError::Unavailable);
            }
            return Ok((ready, None));
        }
        if listeners.len() >= MAX_PENDING {
            return Err(FlowError::Unavailable);
        }
        // The dashboard port is never a bind address or forwarding destination.
        let socket = match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)) {
            Ok(socket) => socket,
            Err(err) => {
                let reason = if err.kind() == std::io::ErrorKind::AddrInUse {
                    "port_busy"
                } else {
                    "start_failed"
                };
                return Ok((json!({"success":false,"serverSide":false,"reason":reason}), None));
            }
        };
        socket.set_nonblocking(true).map_err(|_| FlowError::Unavailable)?;
        let socket = tokio::net::TcpListener::from_std(socket).map_err(|_| FlowError::Unavailable)?;
        let stop = tokio_util::sync::CancellationToken::new();
        let expires = pending.expires;
        listeners.insert(state.to_owned(), Listener {
            owner, provider, expires, stop: stop.clone(), result: None,
        });
        Ok((ready, Some(Loopback { socket, host, path, expires, stop })))
    }

    pub(crate) fn listener_status(
        &self, owner: [u8; 32], provider: Provider, state: &str,
    ) -> Result<Value, FlowError> {
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        listeners.retain(|_, l| l.expires > now);
        let Some(l) = listeners.get_mut(state).filter(|l| l.owner == owner && l.provider == provider) else {
            return Ok(json!({"status":"unknown"}));
        };
        if l.stop.is_cancelled() && l.result.is_none() && self.pending(owner, provider, state)? {
            listeners.remove(state);
            return Ok(json!({"status":"error","error":FlowError::Unavailable.to_string()}));
        }
        if let Some(result) = l.result.take() {
            listeners.remove(state);
            return Ok(result);
        }
        Ok(json!({"status":"pending"}))
    }

    // JS's stop-proxy (stopCodexProxy/stopXaiProxy) only closes the local callback listener —
    // it never touches the pending exchange session, which a later denial exchange still consumes.
    pub(crate) fn stop_listener(
        &self, owner: [u8; 32], provider: Provider, state: &str,
    ) -> Result<(), FlowError> {
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        if listeners.get(state).is_some_and(|l| l.owner == owner && l.provider == provider) {
            listeners.remove(state); // Listener's Drop cancels the token.
        }
        Ok(())
    }

}

#[cfg(test)]
#[test]
fn stop_is_scoped_to_one_attempt() {
    let sessions = Sessions::default();
    let owner = [1; 32];
    for (provider, other, redirect) in [
        (Provider::Codex, Provider::Xai, format!("http://localhost:{CODEX_PORT}{CODEX_PATH}")),
        (Provider::Xai, Provider::Codex, format!("http://127.0.0.1:{XAI_PORT}{CALLBACK}")),
    ] {
        let attempt = || {
            let state = sessions.authorize(owner, provider, Some(&redirect), None).unwrap().state;
            let stop = tokio_util::sync::CancellationToken::new();
            sessions.2.lock().unwrap().insert(state.clone(), Listener {
                owner, provider, expires: Instant::now() + TTL, stop: stop.clone(), result: None,
            });
            (state, stop)
        };
        let (first, first_stop) = attempt();
        let (second, second_stop) = attempt();
        sessions.stop_listener([2; 32], provider, &first).unwrap();
        sessions.stop_listener(owner, other, &first).unwrap();
        assert!(!first_stop.is_cancelled());
        for _ in 0..2 {
            sessions.stop_listener(owner, provider, &first).unwrap();
            assert!(first_stop.is_cancelled());
            assert!(!second_stop.is_cancelled());
            // Stopping the listener never removes the pending exchange session.
            let pending = sessions.0.lock().unwrap();
            assert!(pending.contains_key(&first));
            assert!(pending.contains_key(&second));
        }
        sessions.stop_listener(owner, provider, &second).unwrap();
        assert!(second_stop.is_cancelled());
    }
}

impl Sessions {

    pub(crate) fn receive(
        self: &std::sync::Arc<Self>, owner: [u8; 32], provider: Provider,
        state: &str, code: Option<String>, denied: bool, pool: sqlx::SqlitePool,
    ) -> Result<(), FlowError> {
        if provider == Provider::Plan {
            let input = Callback {
                state: Some(state.to_owned()), code, error: denied.then(|| "denied".into()),
                code_verifier: None, redirect_uri: None, reconnect_connection_id: None,
            };
            return self.begin_plan(owner, input, pool, true).map(|_| ());
        }
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let listener = listeners.get_mut(state).filter(|l| {
            l.owner == owner && l.provider == provider && !l.stop.is_cancelled()
        }).ok_or(FlowError::Invalid)?;
        if listener.expires <= Instant::now() {
            listeners.remove(state);
            return Err(FlowError::Invalid);
        }
        let input = Callback {
            state: Some(state.to_owned()), code, error: denied.then(|| "denied".into()),
            code_verifier: None, redirect_uri: None, reconnect_connection_id: None,
        };
        let attempt = match self.consume_inner(owner, provider, input, false) {
            Ok(attempt) => attempt,
            Err(FlowError::Denied) => {
                listener.stop.cancel();
                listener.expires = Instant::now() + TTL;
                listener.result = Some(json!({"status":"error","error":FlowError::Denied.to_string()}));
                return Ok(());
            }
            Err(err) => return Err(err),
        };
        listener.stop.cancel();
        listener.expires = Instant::now() + TTL;
        let sessions = self.clone();
        let key = state.to_owned();
        // Finish independently of the browser closing the callback tab.
        tokio::spawn(async move {
            let result = match attempt.complete(&pool).await {
                Ok(connection) => json!({"status":"done","connectionId":connection["id"]}),
                Err(err) => json!({"status":"error","error":err.to_string()}),
            };
            if let Ok(mut listeners) = sessions.2.lock() {
                if let Some(listener) = listeners.get_mut(&key).filter(|l| {
                    l.owner == owner && l.provider == provider && l.expires > Instant::now()
                        && l.stop.is_cancelled() && l.result.is_none()
                }) {
                    listener.result = Some(result);
                }
            }
        });
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Callback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    code_verifier: Option<String>,
    redirect_uri: Option<String>,
    reconnect_connection_id: Option<String>,
}

impl Callback {
    fn unpack_claude_url(&mut self) -> Result<(), FlowError> {
        let Some(raw) = self.code.as_deref() else { return Ok(()) };
        if !raw.contains([':', '?', '/', '\\']) {
            return Ok(());
        }
        let (base, _) = raw.split_once('?').ok_or(FlowError::Invalid)?;
        if base.is_empty() || self.error.is_some() || self.redirect_uri.as_deref() != Some(base) {
            return Err(FlowError::Invalid);
        }
        redirect(Provider::Claude, Some(base))?;
        let url = Url::parse(raw).map_err(|_| FlowError::Redirect)?;
        if url.fragment().is_some() || url.as_str() != raw {
            return Err(FlowError::Redirect);
        }
        let mut code = None;
        let mut state = None;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "code" | "token" if code.is_none() => code = Some(value.into_owned()),
                "state" if state.is_none() && !value.is_empty() => state = Some(value.into_owned()),
                "error" => return Err(FlowError::Denied),
                "code" | "token" | "state" => return Err(FlowError::Invalid),
                _ => {}
            }
        }
        let code = code.ok_or(FlowError::Invalid)?;
        if let Some(state) = state {
            if self.state.as_ref().is_some_and(|s| s != &state) {
                return Err(FlowError::Invalid);
            }
            self.state = Some(state);
        } else if !code.split_once('#').is_some_and(|(_, s)| !s.is_empty()) {
            return Err(FlowError::Invalid);
        }
        self.code = Some(code);
        Ok(())
    }
}

pub struct Exchange {
    plan_nonce: Option<String>,
    pub provider: Provider,
    pub code: String,
    pub state: String,
    pub redirect_uri: String,
    pub code_verifier: String,
    reconnect: Option<String>,
}

fn base64url(bytes: &[u8]) -> String {
    let mut output = String::new();
    for chunk in bytes.chunks(3) {
        let mut block = [0; 4];
        block[1..=chunk.len()].copy_from_slice(chunk);
        let value = u32::from_be_bytes(block);
        for i in 0..=chunk.len() {
            output.push(ALPHABET[((value >> (18 - i * 6)) & 63) as usize] as char);
        }
    }
    output
}

fn nonce() -> Result<String, FlowError> {
    random_url::<32>()
}

fn random_url<const N: usize>() -> Result<String, FlowError> {
    let mut data = [0; N];
    SystemRandom::new()
        .fill(&mut data)
        .map_err(|_| FlowError::Unavailable)?;
    Ok(base64url(&data))
}

fn redirect(provider: Provider, requested: Option<&str>) -> Result<String, FlowError> {
    if provider == Provider::Xai {
        let uri = format!("http://127.0.0.1:{XAI_PORT}{CALLBACK}");
        if requested.is_some_and(|raw| !raw.is_empty() && raw != uri) {
            return Err(FlowError::Redirect);
        }
        return Ok(uri);
    }
    let raw = requested
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_CALLBACK);
    let url = Url::parse(raw).map_err(|_| FlowError::Redirect)?;
    let valid_path = url.path() == CALLBACK
        || (provider == Provider::Plan && url.path() == PLAN_PATH)
        || (provider == Provider::Codex
            && url.path() == CODEX_PATH
            && url.port() == Some(CODEX_PORT));
    if !valid_path
        || url.scheme() != "http"
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
        || raw != url.as_str()
    {
        return Err(FlowError::Redirect);
    }
    Ok(raw.to_owned())
}

impl Provider {
    fn is_cline(self) -> bool {
        matches!(self, Self::Cline | Self::ClinePass)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Cline => "cline",
            Self::ClinePass => "clinepass",
            Self::Kimchi => kimchi::NAME,
            Self::Antigravity => "antigravity",
            Self::Gemini => "gemini-cli",
            Self::Plan => "google-ai-plan",
            Self::Claude => "claude",
            Self::Xai => "xai",
            Self::Codex => "codex",
        }
    }

    fn token_url(self) -> &'static str {
        match self {
            Self::Kimchi => kimchi::VALIDATION,
            Self::Cline | Self::ClinePass => cline::TOKEN,
            Self::Antigravity | Self::Gemini | Self::Plan => google::TOKEN,
            Self::Xai => "https://auth.x.ai/oauth2/token",
            Self::Codex => "https://auth.openai.com/oauth/token",
            Self::Claude => "https://api.anthropic.com/v1/oauth/token",
        }
    }

    fn client_id(self) -> &'static str {
        match self {
            Self::Kimchi => "", // Browser tokens have no OAuth client.
            Self::Cline | Self::ClinePass => cline::CLIENT,
            Self::Antigravity => antigravity::CLIENT,
            Self::Gemini => {
                "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com"
            }
            Self::Plan => {
                "680186431664-n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com"
            }
            Self::Xai => "b1a00492-073a-47ea-816f-4c329264a828",
            Self::Codex => "app_EMoamEEZ73f0CkXaXp7hrann",
            Self::Claude => "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        }
    }

    fn auth_url(
        self,
        redirect: &str,
        challenge: &str,
        state: &str,
        application: Option<&str>,
        plan_nonce: Option<&str>,
    ) -> Result<String, FlowError> {
        let client = application.unwrap_or_else(|| self.client_id());
        let (endpoint, scope) = match self {
            Self::Kimchi => return kimchi::authorize(redirect, state),
            Self::Cline | Self::ClinePass => return cline::authorize(redirect, state),
            Self::Xai => (
                "https://auth.x.ai/oauth2/authorize",
                "openid profile email offline_access grok-cli:access api:access",
            ),
            Self::Antigravity => (google::AUTH, antigravity::SCOPE),
            Self::Gemini => (google::AUTH, google::GEMINI_SCOPE),
            Self::Plan => (google::AUTH, google::PLAN_SCOPE),
            Self::Codex => (
                "https://auth.openai.com/oauth/authorize",
                "openid profile email offline_access",
            ),
            Self::Claude => (
                "https://claude.ai/oauth/authorize",
                "org:create_api_key user:profile user:inference",
            ),
        };
        let mut url = Url::parse(endpoint).map_err(|_| FlowError::Unavailable)?;
        let mut params = url.query_pairs_mut();
        match self {
            Self::Kimchi | Self::Cline | Self::ClinePass => return Err(FlowError::Invalid),
            Self::Antigravity
            | Self::Gemini
            | Self::Plan
            | Self::Codex
            | Self::Xai => params
                .append_pair("response_type", "code")
                .append_pair("client_id", client),
            Self::Claude => params
                .append_pair("code", "true")
                .append_pair("client_id", client)
                .append_pair("response_type", "code"),
        };
        params
            .append_pair("redirect_uri", redirect)
            .append_pair("scope", scope)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        if self == Self::Codex {
            params
                .append_pair("id_token_add_organizations", "true")
                .append_pair("codex_cli_simplified_flow", "true")
                .append_pair("originator", "codex_cli_rs");
        }
        if matches!(self, Self::Antigravity | Self::Gemini | Self::Plan) {
            params
                .append_pair("access_type", "offline")
                .append_pair("prompt", "consent");
        }
        if self == Self::Plan {
            params.append_pair("nonce", plan_nonce.ok_or(FlowError::Invalid)?);
        }
        params.append_pair("state", state);
        if self == Self::Xai {
            params
                .append_pair("nonce", &google::oidc_nonce(challenge))
                .append_pair("plan", "generic")
                .append_pair("referrer", "cli-proxy-api");
        }
        drop(params);
        Ok(if matches!(self, Self::Codex | Self::Xai) {
            url.as_str().replace('+', "%20")
        } else {
            url.to_string()
        })
    }
}

#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    id_token: Option<String>,
    account: Option<Value>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    refresh_token_expires_in: Option<i64>,
    scope: Option<String>,
    token_type: Option<String>,
    error: Option<serde::de::IgnoredAny>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}

// Only inspect claims received directly from the fixed HTTPS token endpoint.
fn claims(token: &str) -> Option<Value> {
    let mut parts = token.split('.');
    let header = parts.next()?;
    let payload = parts.next()?;
    if header.is_empty() || parts.next()?.is_empty() || parts.next().is_some() {
        return None;
    }
    serde_json::from_slice(&decode_url(payload)?).ok()
}

fn decode_url(payload: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut bits = 0u16;
    let mut count = 0;
    for byte in payload.bytes() {
        let value = ALPHABET.iter().position(|&b| b == byte)? as u16;
        bits = (bits << 6) | value;
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push((bits >> count) as u8);
        }
    }
    if base64url(&bytes) != payload {
        return None;
    }
    Some(bytes)
}

fn email(value: &Value) -> Option<&str> {
    let s = value.as_str()?.trim();
    let (local, domain) = s.split_once('@')?;
    (!local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && s.bytes().all(|b| b.is_ascii_graphic()))
    .then_some(s)
}

impl Provider {
    fn address(self, value: &Value) -> Option<&str> {
        if self == Self::Kimchi {
            return kimchi::address(value);
        }
        email(value)
    }

    fn identity_key(self) -> &'static str {
        match self {
            Self::Cline | Self::ClinePass => "clineUserId",
            Self::Kimchi => kimchi::KEY,
            Self::Antigravity => antigravity::BINDING,
            Self::Gemini | Self::Plan | Self::Xai => "sub",
            Self::Codex => "chatgptAccountId",
            Self::Claude => "accountUuid",
        }
    }

    fn identity(self, tokens: &Tokens, data: &mut Value) -> Result<(), FlowError> {
        let mut extra = json!({});
        match self {
            Self::Kimchi
            | Self::Antigravity
            | Self::Gemini
            | Self::Plan
            | Self::Cline
            | Self::ClinePass => {
                return Err(FlowError::Identity);
            }
            Self::Xai => {
                if let Some(token) = &tokens.id_token {
                    // Direct HTTPS token response only; claims() does not verify the JWT signature.
                    let payload = claims(token).ok_or(FlowError::Identity)?;
                    let audience = payload["aud"].as_str() == Some(self.client_id())
                        || payload["aud"].as_array().is_some_and(|ids| {
                            ids.iter().any(|id| id == self.client_id())
                                && (ids.len() == 1 || payload["azp"] == self.client_id())
                        });
                    if payload["iss"] != XAI_ISSUER
                        || !audience
                        || (!payload["azp"].is_null() && payload["azp"] != self.client_id())
                        || payload["exp"]
                            .as_i64()
                            .is_none_or(|t| t <= chrono::Utc::now().timestamp())
                        || !payload["sub"].as_str().is_some_and(valid_id)
                    {
                        return Err(FlowError::Identity);
                    }
                    extra[self.identity_key()] = payload["sub"].clone();
                    if payload["email_verified"] == true {
                        data["email"] = json!(email(&payload["email"]).ok_or(FlowError::Identity)?);
                    }
                }
            }
            Self::Claude => {
                if let Some(account) = &tokens.account {
                    if let Some(address) = email(&account["email_address"]) {
                        data["email"] = json!(address);
                    }
                    if let Some(id) = account["uuid"].as_str().filter(|id| valid_id(id)) {
                        extra[self.identity_key()] = json!(id);
                    }
                }
            }
            Self::Codex => {
                for payload in [
                    tokens.id_token.as_deref().and_then(claims),
                    claims(&tokens.access_token),
                ]
                .into_iter()
                .flatten()
                {
                    if payload["email_verified"] == false {
                        return Err(FlowError::Identity);
                    }
                    let auth = &payload["https://api.openai.com/auth"];
                    for address in [
                        &payload["email"],
                        &payload["https://api.openai.com/profile"]["email"],
                    ]
                    .into_iter()
                    .filter_map(email)
                    {
                        if email(&data["email"])
                            .is_some_and(|old| !old.eq_ignore_ascii_case(address))
                        {
                            return Err(FlowError::Identity);
                        }
                        data["email"] = json!(address);
                    }
                    for id in [&auth["chatgpt_account_id"], &payload["account_id"]]
                        .into_iter()
                        .filter_map(Value::as_str)
                    {
                        if !valid_id(id)
                            || extra[self.identity_key()]
                                .as_str()
                                .is_some_and(|old| old != id)
                        {
                            return Err(FlowError::Identity);
                        }
                        extra[self.identity_key()] = json!(id);
                    }
                    if let Some(plan) = auth["chatgpt_plan_type"]
                        .as_str()
                        .or_else(|| payload["plan_type"].as_str())
                        .filter(|v| valid_id(v))
                    {
                        extra["chatgptPlanType"] = json!(plan);
                    }
                }
            }
        }
        if !extra[self.identity_key()].is_null() {
            data["providerSpecificData"] = extra;
        }
        Ok(())
    }

    async fn check_target(self, pool: &sqlx::SqlitePool, id: &str) -> Result<Value, FlowError> {
        let row = crate::db::get_provider_connection_by_id(pool, id)
            .await
            .map_err(|_| FlowError::Unavailable)?
            .filter(|row| row["provider"] == self.name() && row["authType"] == "oauth")
            .ok_or(FlowError::NotFound)?;
        let optional_email = self == Self::Xai && row["email"].is_null();
        if (!optional_email && self.address(&row["email"]).is_none())
            || !row["providerSpecificData"][self.identity_key()]
                .as_str()
                .is_some_and(valid_id)
        {
            return Err(FlowError::Identity);
        }
        Ok(row)
    }

    async fn reconnect(
        self,
        pool: &sqlx::SqlitePool,
        id: &str,
        patch: Value,
        expected: Option<&Value>,
    ) -> Result<(), FlowError> {
        let verify = |address: Option<String>, old: &Value, patch: &Value| {
            let key = self.identity_key();
            let stored = &old["providerSpecificData"][key];
            let matches_address = match address {
                Some(address) => self
                    .address(&patch["email"])
                    .is_some_and(|fresh| fresh.eq_ignore_ascii_case(address.trim())),
                None => self == Self::Xai,
            };
            if !matches_address
                || !stored.as_str().is_some_and(valid_id)
                || stored != &patch["providerSpecificData"][key]
            {
                return Err(FlowError::Identity);
            }
            Ok(())
        };
        if matches!(self, Self::Claude | Self::Codex) {
            return save_relogin(pool, id, self.name(), patch, expected, verify).await;
        }
        update_verified(pool, id, self.name(), patch, verify).await
    }
}

async fn save_relogin(
    pool: &sqlx::SqlitePool,
    id: &str,
    provider: &str,
    mut patch: Value,
    expected: Option<&Value>,
    verify: impl FnOnce(Option<String>, &Value, &Value) -> Result<(), FlowError>,
) -> Result<(), FlowError> {
    let loaded;
    let row = match expected {
        Some(row) => row,
        None => {
            loaded = crate::db::get_provider_connection_by_id(pool, id)
                .await
                .map_err(|_| FlowError::Unavailable)?
                .ok_or(FlowError::NotFound)?;
            &loaded
        }
    };
    if row["id"] != id || row["provider"] != provider || row["authType"] != "oauth" {
        return Err(FlowError::NotFound);
    }
    verify(row["email"].as_str().map(str::to_owned), row, &patch)?;
    let fields = patch.as_object_mut().ok_or(FlowError::Invalid)?;
    fields.retain(|key, _| matches!(key.as_str(),
        "provider" | "authType" | "testStatus" | "accessToken" | "refreshToken" | "scope"
        | "expiresAt" | "expiresIn" | "lastRefreshAt" | "providerSpecificData"
    ));
    fields.entry("expiresAt").or_insert(Value::Null);
    // Commit only against the exact account whose identity was verified.
    crate::db::update_provider_connection_if_current(pool, id, &patch, Some(row))
        .await
        .map_err(|_| FlowError::Unavailable)?
        .ok_or(FlowError::NotFound)?;
    Ok(())
}

async fn update_verified(
    pool: &sqlx::SqlitePool,
    id: &str,
    provider: &str,
    mut patch: Value,
    verify: impl FnOnce(Option<String>, &Value, &Value) -> Result<(), FlowError>,
) -> Result<(), FlowError> {
    if provider == github::PROVIDER {
        return save_relogin(pool, id, provider, patch, None, verify).await;
    }
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| FlowError::Unavailable)?;
    let (address, raw): (Option<String>, String) = sqlx::query_as(
        "SELECT email,data FROM providerConnections WHERE id=? AND provider=? AND authType='oauth'",
    )
    .bind(id)
    .bind(provider)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| FlowError::Unavailable)?
    .ok_or(FlowError::NotFound)?;
    let mut old: Value = serde_json::from_str(&raw).map_err(|_| FlowError::Unavailable)?;
    verify(address, &old, &patch)?;
    if let Some(extra) = patch["providerSpecificData"].as_object() {
        if old["providerSpecificData"].is_null() {
            old["providerSpecificData"] = json!({});
        }
        old["providerSpecificData"]
            .as_object_mut()
            .ok_or(FlowError::Identity)?
            .extend(extra.clone());
    }
    let fields = old.as_object_mut().ok_or(FlowError::Unavailable)?;
    fields.retain(|k, _| !k.starts_with("modelLock_"));
    for k in [
        "lastError",
        "lastErrorAt",
        "errorCode",
        "rateLimitedUntil",
        "expiresAt",
        "expiresIn",
        "idToken",
    ] {
        fields.remove(k);
    }
    fields.insert("backoffLevel".into(), json!(0));
    for k in [
        "accessToken",
        "idToken",
        "apiKey",
        "refreshToken",
        "expiresAt",
        "expiresIn",
        "scope",
        "projectId",
        "lastRefreshAt",
        "testStatus",
    ] {
        if !patch[k].is_null() {
            fields.insert(k.into(), patch[k].take());
        }
    }
    let result = sqlx::query("UPDATE providerConnections SET data=?,updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND provider=? AND authType='oauth'")
            .bind(old.to_string()).bind(id).bind(provider).execute(&mut *tx).await.map_err(|_| FlowError::Unavailable)?;
    if result.rows_affected() != 1 {
        return Err(FlowError::NotFound);
    }
    tx.commit().await.map_err(|_| FlowError::Unavailable)
}

fn oauth_client() -> Result<reqwest::Client, FlowError> {
    reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(TOKEN_TIMEOUT)
        .build()
        .map_err(|_| FlowError::Unavailable)
}

async fn bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, FlowError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FlowError::Upstream)? {
        if chunk.len() > MAX_TOKEN_RESPONSE - bytes.len() {
            return Err(FlowError::Upstream);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl Exchange {
    fn request(&self, client: &reqwest::Client) -> Result<reqwest::Request, FlowError> {
        let mut fields = vec![
            ("grant_type", "authorization_code"),
            ("client_id", self.provider.client_id()),
            ("code", self.code.as_str()),
            ("redirect_uri", self.redirect_uri.as_str()),
            ("code_verifier", self.code_verifier.as_str()),
        ];
        let request = match self.provider {
            Provider::Antigravity | Provider::Gemini => {
                google::form(client, self.provider, &fields)?
            }
            Provider::Kimchi | Provider::Plan | Provider::Cline | Provider::ClinePass => {
                return Err(FlowError::Invalid);
            }
            Provider::Codex | Provider::Xai => client.post(self.provider.token_url()).form(&fields),
            Provider::Claude => {
                fields.push(("state", self.state.as_str()));
                client
                    .post(self.provider.token_url())
                    .json(&fields.into_iter().collect::<HashMap<_, _>>())
            }
        };
        request
            .header(reqwest::header::ACCEPT, "application/json")
            .build()
            .map_err(|_| FlowError::Unavailable)
    }

    pub(crate) async fn complete(self, pool: &sqlx::SqlitePool) -> Result<Value, FlowError> {
        let target = match &self.reconnect {
            Some(id) => Some(self.provider.check_target(pool, id).await?),
            None => None,
        };
        let client = oauth_client()?;
        if self.provider == Provider::Plan {
            let mut expected = google::plan(&client, &self).await?;
            let reservation = google::reserve_plan(&expected)?;
            let public = self.provider.persist(pool, expected.clone(), self.reconnect.as_deref()).await?;
            let id = public["id"].as_str().filter(|id| valid_id(id)).ok_or(FlowError::Identity)?;
            expected["id"] = json!(id);
            let saved = crate::db::get_provider_connection_by_id(pool, id)
                .await
                .map_err(|_| FlowError::Unavailable)?
                .ok_or(FlowError::NotFound)?;
            reservation.commit(&expected, &saved)?;
            return Ok(public);
        }
        let login = match self.provider {
            Provider::Kimchi => Some(kimchi::login(&client, &self).await?),
            Provider::Cline | Provider::ClinePass => Some(cline::login(&client, &self).await?),
            _ => None,
        };
        if let Some(data) = login {
            return self
                .provider
                .persist(pool, data, self.reconnect.as_deref())
                .await;
        }
        let response = client
            .execute(self.request(&client)?)
            .await
            .map_err(|err| {
                let cause = if err.is_timeout() { "timeout" } else if err.is_connect() { "connection failed" } else { "transport failed" };
                tracing::warn!(target: "CONNECT", "{} token exchange: {cause}", self.provider.name());
                if self.provider == Provider::Claude && (err.is_connect() || err.is_timeout()) {
                    FlowError::Unavailable
                } else {
                    FlowError::Upstream
                }
            })?;
        let provider = self.provider.name();
        if !response.status().is_success() {
            tracing::warn!(target: "CONNECT", "{provider} token exchange HTTP {}", response.status().as_u16());
            return Err(FlowError::Upstream);
        }
        let bytes = bounded_body(response).await.inspect_err(|_| tracing::warn!(target: "CONNECT", "{provider} token response read failed"))?;
        let tokens: Tokens = serde_json::from_slice(&bytes).map_err(|_| {
            tracing::warn!(target: "CONNECT", "{provider} token response invalid");
            FlowError::Upstream
        })?;
        tracing::info!(target: "CONNECT", "{provider} token exchange completed");
        if self.provider == Provider::Xai {
            let challenge = base64url(digest(&SHA256, self.code_verifier.as_bytes()).as_ref());
            let payload = tokens
                .id_token
                .as_deref()
                .and_then(claims)
                .ok_or(FlowError::Identity)?;
            if payload["nonce"] != google::oidc_nonce(&challenge) {
                return Err(FlowError::Identity);
            }
        }
        self.provider
            .save_tokens(pool, tokens, self.reconnect.as_deref(), target.as_ref())
            .await
            .inspect(|_| tracing::info!(target: "CONNECT", "{provider} connection saved"))
            .inspect_err(|e| tracing::warn!(target: "CONNECT", "{provider} connection not saved: {e}"))
    }
}

impl Provider {
    #[cfg(test)]
    async fn save(
        self,
        pool: &sqlx::SqlitePool,
        bytes: &[u8],
        reconnect: Option<&str>,
    ) -> Result<Value, FlowError> {
        let tokens: Tokens = serde_json::from_slice(bytes).map_err(|_| FlowError::Upstream)?;
        if self == Self::Xai {
            return Err(FlowError::Invalid);
        }
        self.save_tokens(pool, tokens, reconnect, None).await
    }

    async fn save_tokens(
        self,
        pool: &sqlx::SqlitePool,
        tokens: Tokens,
        reconnect: Option<&str>,
        expected: Option<&Value>,
    ) -> Result<Value, FlowError> {
        let invalid = |s: &str| s.is_empty() || !s.bytes().all(|b| b.is_ascii_graphic());
        if tokens.error.is_some()
            || (self == Self::Gemini && !tokens.expires_in.is_some_and(|s| s > 0))
            || invalid(&tokens.access_token)
            || tokens.refresh_token.as_deref().is_some_and(invalid)
            || tokens
                .token_type
                .as_deref()
                .is_some_and(|s| !s.eq_ignore_ascii_case("bearer"))
        {
            return Err(FlowError::Upstream);
        }
        let provider = self.name();
        let now = chrono::Utc::now();
        let mut data = json!({"provider":provider,"authType":"oauth","testStatus":"active",
            "accessToken":tokens.access_token,"refreshToken":tokens.refresh_token});
        if self == Self::Antigravity {
            antigravity::login(&mut data, &tokens).await.inspect_err(|e| {
                tracing::warn!(target: "CONNECT", "antigravity account verification failed: {e}");
            })?;
        } else if self == Self::Gemini {
            google::gemini(&mut data).await?;
        } else {
            self.identity(&tokens, &mut data)?;
        }
        if matches!(self, Self::Antigravity | Self::Gemini) {
            google::refresh_expiry(&mut data, tokens.refresh_token_expires_in, now)?;
        }
        set_expiry(&mut data, tokens.expires_in, now)?;
        match self {
            Self::Codex => {
                data["lastRefreshAt"] =
                    json!(now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            }
            Self::Antigravity => {}
            Self::Xai => {
                data["idToken"] = json!(tokens.id_token);
                data["scope"] = json!(tokens.scope);
            }
            Self::Claude | Self::Gemini => data["scope"] = json!(tokens.scope),
            Self::Kimchi | Self::Plan | Self::Cline | Self::ClinePass => {
                return Err(FlowError::Invalid);
            }
        }
        if let Some(id) = reconnect {
            self.reconnect(pool, id, data, expected).await?;
            return Ok(json!({"id":id,"provider":provider}));
        }
        self.persist(pool, data, None).await
    }

    async fn persist(
        self,
        pool: &sqlx::SqlitePool,
        mut data: Value,
        reconnect: Option<&str>,
    ) -> Result<Value, FlowError> {
        let provider = self.name();
        if let Some(id) = reconnect {
            self.reconnect(pool, id, data, None).await?;
            return Ok(json!({"id":id,"provider":provider}));
        }
        data["allowOverwrite"] = json!(false);
        let saved = crate::db::create_provider_connection(pool, &data)
            .await
            .map_err(|_| FlowError::Unavailable)?;
        let id = saved["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(FlowError::Unavailable)?;
        Ok(json!({"id":id,"provider":provider}))
    }
}

fn set_expiry(
    data: &mut Value,
    seconds: Option<i64>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<(), FlowError> {
    if let Some(seconds) = seconds {
        let expiry = chrono::TimeDelta::try_seconds(seconds)
            .filter(|_| seconds > 0)
            .and_then(|delta| now.checked_add_signed(delta))
            .filter(|date| date.year() <= 9999)
            .ok_or(FlowError::Upstream)?;
        data["expiresIn"] = json!(seconds);
        data["expiresAt"] = json!(expiry.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
    Ok(())
}

impl Sessions {
    pub(crate) fn authorize(
        &self,
        owner: [u8; 32],
        provider: Provider,
        requested: Option<&str>,
        reconnect: Option<String>,
    ) -> Result<Authorization, FlowError> {
        self.authorize_app(owner, provider, requested, reconnect, None, None, false)
    }

    pub(crate) fn authorize_app(
        &self,
        owner: [u8; 32],
        provider: Provider,
        requested: Option<&str>,
        reconnect: Option<String>,
        client_id: Option<String>,
        base: Option<&str>,
        local_callback: bool,
    ) -> Result<Authorization, FlowError> {
        if client_id.is_some() || base.is_some() {
            return Err(FlowError::Invalid);
        }
        let client_id: Option<String> = None;
        if reconnect.as_deref().is_some_and(|id| !valid_id(id)) {
            return Err(FlowError::Invalid);
        }
        let redirect_uri = redirect(provider, requested)?;
        let plan_loopback = provider == Provider::Plan && redirect_uri.ends_with(PLAN_PATH);
        let mut ports = if plan_loopback {
            Some(self.5.lock().map_err(|_| FlowError::Unavailable)?)
        } else { None };
        // Only explicitly opted-in loopback attempts can receive a deposited code.
        let mut state = nonce()?;
        if provider == Provider::Claude {
            state.insert_str(0, "claude_");
        } else if local_callback {
            if !matches!(provider, Provider::Gemini | Provider::Antigravity
                | Provider::Cline | Provider::ClinePass | Provider::Kimchi)
                || !Url::parse(&redirect_uri).is_ok_and(|url| url.host_str() == Some("localhost"))
            {
                return Err(FlowError::Redirect);
            }
            state.insert_str(0, "local_");
        }
        let (code_verifier, code_challenge, flow_type) = if provider.is_cline() {
            (String::new(), String::new(), "authorization_code")
        } else {
            let verifier = if provider == Provider::Xai {
                random_url::<XAI_VERIFIER_BYTES>()?
            } else {
                nonce()?
            };
            let challenge = base64url(digest(&SHA256, verifier.as_bytes()).as_ref());
            if provider == Provider::Kimchi {
                (verifier, challenge, kimchi::FLOW)
            } else {
                (verifier, challenge, "authorization_code_pkce")
            }
        };
        let plan_nonce = (provider == Provider::Plan).then(nonce).transpose()?;
        let auth_url = provider.auth_url(
            &redirect_uri, &code_challenge, &state, client_id.as_deref(), plan_nonce.as_deref(),
        )?;
        let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        sessions.retain(|_, p| p.expires > now);
        if sessions.len() >= MAX_PENDING || sessions.contains_key(&state) {
            return Err(FlowError::Unavailable);
        }
        let expires = if let Some(ports) = ports.as_mut() {
            let port = ports.get_mut(&redirect_uri).filter(|p| p.owner == owner
                && p.expires > now && p.state.is_none()).ok_or(FlowError::Redirect)?;
            port.state = Some(state.clone());
            port.expires
        } else { now + TTL };
        sessions.insert(
            state.clone(),
            Pending {
                relay: None,
                local_callback,
                claimed: false,
                plan_nonce,
                owner,
                provider,
                verifier: code_verifier.clone(),
                redirect: redirect_uri.clone(),
                expires,
                reconnect,
            },
        );
        Ok(Authorization {
            auth_url,
            state,
            code_verifier,
            code_challenge,
            redirect_uri,
            flow_type,
            fixed_port: match provider {
                Provider::Codex => Some(CODEX_PORT),
                Provider::Xai => Some(XAI_PORT),
                _ => None,
            },
            callback_path: if provider == Provider::Codex {
                CODEX_PATH
            } else if plan_loopback {
                PLAN_PATH
            } else {
                CALLBACK
            },
        })
    }

    pub(crate) fn consume(
        &self,
        owner: [u8; 32],
        provider: Provider,
        input: Callback,
        exchange: bool,
    ) -> Result<Exchange, FlowError> {
        if !matches!(provider, Provider::Codex | Provider::Xai) {
            return self.consume_inner(owner, provider, input, exchange);
        }
        let mut listeners = self.2.lock().map_err(|_| FlowError::Unavailable)?;
        let state = input.state.clone().ok_or(FlowError::Invalid)?;
        let result = self.consume_inner(owner, provider, input, exchange);
        if matches!(&result, Ok(_) | Err(FlowError::Denied)) {
            listeners.remove(&state);
        }
        result
    }

    fn consume_inner(
        &self,
        owner: [u8; 32],
        provider: Provider,
        input: Callback,
        exchange: bool,
    ) -> Result<Exchange, FlowError> {
        let mut input = input;
        if provider == Provider::Claude && exchange {
            input.unpack_claude_url()?;
        }
        if exchange && provider == Provider::Kimchi && input.state.is_none() && input.error.is_none() {
            let verifier = input.code_verifier.as_deref().filter(|v| !v.is_empty()).ok_or(FlowError::Invalid)?;
            let sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
            input.state = sessions.iter().find(|(_, p)| {
                p.provider == provider && p.owner == owner && p.expires > Instant::now()
                    && p.verifier == verifier && input.redirect_uri.as_ref() == Some(&p.redirect)
            }).map(|(state, _)| state.clone());
        }
        let raw = input.code.as_deref().unwrap_or_default();
        let (code, embedded) = match (provider, raw.split_once('#')) {
            (Provider::Claude, Some((code, state))) => (code, (!state.is_empty()).then_some(state)),
            _ => (raw, None),
        };
        let state = input
            .state
            .as_deref()
            .filter(|s| provider != Provider::Claude || !s.is_empty())
            .or(embedded)
            .ok_or(FlowError::Invalid)?;
        if embedded.is_some_and(|s| s != state) {
            return Err(FlowError::Invalid);
        }
        let mut sessions = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        sessions.retain(|_, p| p.expires > now);
        let pending = sessions.get(state).ok_or(FlowError::Invalid)?;
        if pending.owner != owner || pending.provider != provider {
            return Err(FlowError::Invalid);
        }
        if let Some(error) = input.error.as_deref() {
            if error.trim().is_empty() || input.code.is_some() {
                return Err(FlowError::Invalid);
            }
            sessions.remove(state);
            return Err(FlowError::Denied);
        }
        if let Some(id) = input.reconnect_connection_id.as_deref() {
            if !valid_id(id)
                || pending
                    .reconnect
                    .as_deref()
                    .is_some_and(|bound| bound != id)
                || ((!exchange
                    || matches!(provider, Provider::Kimchi | Provider::Xai)
                    || provider.is_cline()
                    || matches!(
                        provider,
                        Provider::Antigravity | Provider::Gemini | Provider::Plan
                    ))
                    && pending.reconnect.is_none())
            {
                return Err(FlowError::Invalid);
            }
        }
        if code.is_empty()
            || (provider == Provider::Claude && code.contains([':', '?', '/', '\\']))
            || code.len() > MAX_CODE
            || code.contains('#')
            || code.chars().any(char::is_whitespace)
            || code.chars().any(char::is_control)
            || ((exchange || provider == Provider::Kimchi)
                && provider != Provider::Plan
                && ((!provider.is_cline() && !(exchange && provider == Provider::Kimchi) && input.code_verifier.is_none())
                    || input.redirect_uri.is_none()))
            || input
                .code_verifier
                .as_ref()
                .is_some_and(|v| v != &pending.verifier)
            || input
                .redirect_uri
                .as_ref()
                .is_some_and(|r| r != &pending.redirect)
        {
            return Err(FlowError::Invalid);
        }
        let pending = sessions.remove(state).ok_or(FlowError::Invalid)?;
        Ok(Exchange {
            plan_nonce: pending.plan_nonce,
            provider,
            code: code.to_owned(),
            state: state.to_owned(),
            redirect_uri: pending.redirect,
            code_verifier: pending.verifier,
            reconnect: pending.reconnect.or(input.reconnect_connection_id),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fixed_token_requests_and_private_storage() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for provider in [Provider::Codex, Provider::Claude] {
            let attempt = Exchange {
                plan_nonce: None,
                provider,
                code: "sample&code".into(),
                state: "state".into(),
                redirect_uri: DEFAULT_CALLBACK.into(),
                code_verifier: "verifier".into(),
                reconnect: None,
            };
            let req = attempt.request(&client).unwrap();
            let body = req.body().unwrap().as_bytes().unwrap();
            assert_eq!(req.method(), reqwest::Method::POST);
            if provider == Provider::Codex {
                assert_eq!(req.url().as_str(), "https://auth.openai.com/oauth/token");
                let form: HashMap<_, _> = url::form_urlencoded::parse(body).into_owned().collect();
                assert_eq!(form["code"], "sample&code");
                assert!(!form.contains_key("state"));
            } else {
                assert_eq!(
                    req.url().as_str(),
                    "https://api.anthropic.com/v1/oauth/token"
                );
                let payload: Value = serde_json::from_slice(body).unwrap();
                assert_eq!(payload["state"], "state");
                assert_eq!(payload["code_verifier"], "verifier");
            }
            for bad in [
                r#"{}"#,
                r#"{"access_token":" "}"#,
                r#"{"access_token":"sample","error":"denied"}"#,
                r#"{"access_token":"sample","expires_in":-1}"#,
            ] {
                assert!(matches!(
                    provider.save(&pool, bad.as_bytes(), None).await,
                    Err(FlowError::Upstream)
                ));
            }
            let public = provider.save(&pool, br#"{"access_token":"sample","refresh_token":"renew","expires_in":3600,"apiKey":"ignored","id_token":"ignored"}"#, None).await.unwrap();
            assert_eq!(public.as_object().unwrap().len(), 2);
            let row =
                crate::db::get_provider_connection_by_id(&pool, public["id"].as_str().unwrap())
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(row["provider"], public["provider"]);
            assert_eq!(row["accessToken"], "sample");
            assert_eq!(row["refreshToken"], "renew");
            assert!(row["expiresAt"].is_string());
            assert!(row["apiKey"].is_null() && row["idToken"].is_null());
        }
        pool.close().await;
        assert!(matches!(
            Provider::Claude
                .save(&pool, br#"{"access_token":"sample"}"#, None)
                .await,
            Err(FlowError::Unavailable)
        ));
    }

    #[tokio::test]
    async fn reconnect_requires_same_identity_and_preserves_settings() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        for provider in [Provider::Codex, Provider::Claude] {
            let response = |address: &str, account: &str, access: &str| {
                let mut value = json!({"access_token":access});
                if provider == Provider::Claude {
                    value["account"] = json!({"uuid":account,"email_address":address});
                } else {
                    let claims = json!({"email":address,"https://api.openai.com/auth":{"chatgpt_account_id":account}});
                    value["id_token"] =
                        json!(format!("h.{}.s", base64url(claims.to_string().as_bytes())));
                }
                serde_json::to_vec(&value).unwrap()
            };
            let initial = response("a@example.org", "one", "old");
            let public = provider.save(&pool, &initial, None).await.unwrap();
            let id = public["id"].as_str().unwrap();
            let mut extra = json!({"proxy":"keep"});
            extra[provider.identity_key()] = json!("one");
            crate::db::update_provider_connection(&pool,id,&json!({"name":"custom","isActive":false,"refreshToken":"keep","providerSpecificData":extra})).await.unwrap();
            let other = if provider == Provider::Claude {
                Provider::Codex
            } else {
                Provider::Claude
            };
            assert!(matches!(
                other.check_target(&pool, id).await,
                Err(FlowError::NotFound)
            ));
            for bad in [
                response("b@example.org", "one", "bad"),
                response("a@example.org", "two", "bad"),
                br#"{"access_token":"bad"}"#.to_vec(),
            ] {
                assert!(matches!(
                    provider.save(&pool, &bad, Some(id)).await,
                    Err(FlowError::Identity)
                ));
            }
            let row = crate::db::get_provider_connection_by_id(&pool, id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row["accessToken"], "old");
            let fresh = response("A@example.org", "one", "new");
            assert_eq!(
                provider.save(&pool, &fresh, Some(id)).await.unwrap(),
                public
            );
            let row = crate::db::get_provider_connection_by_id(&pool, id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row["accessToken"], "new");
            assert_eq!(row["refreshToken"], "keep");
            assert_eq!(row["name"], "custom");
            assert_eq!(row["isActive"], false);
            assert_eq!(row["providerSpecificData"]["proxy"], "keep");
            assert_eq!(
                crate::db::get_provider_connections(&pool, Some(provider.name()), None)
                    .await
                    .unwrap()
                    .len(),
                1
            );
        }
    }

    #[test]
    fn reconnect_binding_cannot_be_swapped() {
        let sessions = Sessions::default();
        let provider = Provider::Claude;
        let owner = [7; 32];
        let auth = sessions
            .authorize(owner, provider, None, Some("first".into()))
            .unwrap();
        let input = |id: &str| {
            serde_json::from_value::<Callback>(json!({"code":"sample","state":auth.state,"redirectUri":auth.redirect_uri,"codeVerifier":auth.code_verifier,"reconnectConnectionId":id})).unwrap()
        };
        assert!(
            sessions
                .consume(owner, provider, input("second"), true)
                .is_err()
        );
        assert!(
            sessions
                .consume([8; 32], provider, input("first"), true)
                .is_err()
        );
        assert!(
            sessions
                .consume(owner, Provider::Codex, input("first"), true)
                .is_err()
        );
        let exchange = sessions
            .consume(owner, provider, input("first"), true)
            .unwrap();
        assert_eq!(exchange.reconnect.as_deref(), Some("first"));
        assert!(
            sessions
                .consume(owner, provider, input("first"), true)
                .is_err()
        );
    }

    #[test]
    fn callback_keeps_reconnect_bound_to_the_original_session() {
        let sessions = Sessions::default();
        let owner = [7; 32];
        for (provider, other) in [
            (Provider::Codex, Provider::Claude),
            (Provider::Claude, Provider::Codex),
        ] {
            for bound in [None, Some("first")] {
                let auth = sessions
                    .authorize(owner, provider, None, bound.map(String::from))
                    .unwrap();
                let input = |id: Option<&str>| Callback {
                    state: Some(auth.state.clone()),
                    code: Some("sample".into()),
                    error: None,
                    code_verifier: None,
                    redirect_uri: None,
                    reconnect_connection_id: id.map(String::from),
                };
                for (caller, target, id) in [
                    ([8; 32], provider, None),
                    (owner, other, None),
                    (owner, provider, Some("second")),
                ] {
                    assert!(matches!(
                        sessions.consume(caller, target, input(id), false),
                        Err(FlowError::Invalid)
                    ));
                }
                let exchange = sessions
                    .consume(owner, provider, input(None), false)
                    .unwrap();
                assert_eq!(exchange.reconnect.as_deref(), bound);
                assert!(matches!(
                    sessions.consume(owner, provider, input(None), false),
                    Err(FlowError::Invalid)
                ));
            }
        }
    }

    #[test]
    fn callback_consumes_state_on_success_and_denial() {
        let sessions = Sessions::default();
        let owner = [1; 32];
        let provider = Provider::Codex;
        for denied in [false, true] {
            let auth = sessions.authorize(owner, provider, None, None).unwrap();
            let callback = || Callback {
                code: Some("sample".into()),
                state: Some(auth.state.clone()),
                error: None,
                code_verifier: None,
                redirect_uri: None,
                reconnect_connection_id: None,
            };
            for error in [None, Some("access_denied".into())] {
                let foreign = Callback {
                    error,
                    ..callback()
                };
                assert!(matches!(
                    sessions.consume([2; 32], provider, foreign, false),
                    Err(FlowError::Invalid)
                ));
            }
            if denied {
                let refusal = Callback {
                    code: None,
                    error: Some("access_denied".into()),
                    ..callback()
                };
                assert!(matches!(
                    sessions.consume(owner, provider, refusal, false),
                    Err(FlowError::Denied)
                ));
            } else {
                let result = sessions
                    .consume(owner, provider, callback(), false)
                    .unwrap();
                assert_eq!(result.code_verifier, auth.code_verifier);
            }
            assert!(matches!(
                sessions.consume(owner, provider, callback(), false),
                Err(FlowError::Invalid)
            ));
            let retry = Callback {
                code_verifier: Some(auth.code_verifier),
                redirect_uri: Some(auth.redirect_uri),
                ..callback()
            };
            assert!(matches!(
                sessions.consume(owner, provider, retry, true),
                Err(FlowError::Invalid)
            ));
        }
    }

    #[test]
    fn pkce_and_one_time_state_are_bound_to_the_attempt() {
        let verifier = b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            base64url(digest(&SHA256, verifier).as_ref()),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let sessions = Sessions::default();
        let owner = [1; 32];
        let provider = Provider::Claude;
        let auth = sessions.authorize(owner, provider, None, None).unwrap();
        let other = sessions.authorize(owner, provider, None, None).unwrap();
        assert_ne!(auth.state, other.state);
        assert_ne!(auth.code_verifier, other.code_verifier);
        assert_eq!(auth.redirect_uri, DEFAULT_CALLBACK);
        assert_eq!(
            auth.code_challenge,
            base64url(digest(&SHA256, auth.code_verifier.as_bytes()).as_ref())
        );
        let input = || Callback {
            code: Some(format!("sample#{}", auth.state)),
            state: None,
            error: None,
            code_verifier: Some(auth.code_verifier.clone()),
            redirect_uri: Some(auth.redirect_uri.clone()),
            reconnect_connection_id: None,
        };
        assert!(sessions.consume([2; 32], provider, input(), true).is_err());
        assert!(
            sessions
                .consume(
                    owner,
                    Provider::Codex,
                    Callback {
                        state: Some(auth.state.clone()),
                        ..input()
                    },
                    true
                )
                .is_err()
        );
        for invalid in [
            Callback {
                code_verifier: Some(other.code_verifier),
                ..input()
            },
            Callback {
                state: Some(other.state.clone()),
                ..input()
            },
            Callback {
                redirect_uri: None,
                ..input()
            },
        ] {
            assert!(sessions.consume(owner, provider, invalid, true).is_err());
        }
        assert_eq!(
            sessions
                .consume(owner, provider, input(), true)
                .unwrap()
                .code,
            "sample"
        );
        assert!(sessions.consume(owner, provider, input(), false).is_err());
        sessions
            .0
            .lock()
            .unwrap()
            .get_mut(&other.state)
            .unwrap()
            .expires = Instant::now();
        let expired = Callback {
            state: Some(other.state),
            code: Some("sample".into()),
            code_verifier: None,
            ..input()
        };
        assert!(matches!(
            sessions.consume(owner, provider, expired, false),
            Err(FlowError::Invalid)
        ));
    }
}
