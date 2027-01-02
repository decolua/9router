// Login session lifecycle (port of webLogin.js session map + start/cancel/status).

use super::browser::{self, sanitize_profile_name};
use super::config::get_web_login_config;
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

pub type SharedSession = Arc<Mutex<SessionData>>;
pub type OwnerKey = [u8; 32];
const SESSION_TTL_MS: i64 = 10 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LoginStatus {
    Running,
    Success,
    Error,
    Timeout,
    Cancelled,
}

#[derive(Clone, Debug)]
pub struct SessionData {
    pub provider_id: String,
    pub profile: String,
    pub status: LoginStatus,
    pub started_at: i64,
    pub cancelled: bool,
    pub credential: Option<String>,
    pub error: Option<String>,
    pub saved_connection_id: Option<String>,
    pub account_email: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub provider_id: String,
    pub profile: String,
    pub status: LoginStatus,
    pub started_at: i64,
    pub cancelled: bool,
    pub error: Option<String>,
    pub saved_connection_id: Option<String>,
    pub account_email: Option<String>,
}

impl SessionSnapshot {
    fn from_data(data: &SessionData) -> Self {
        Self {
            provider_id: data.provider_id.clone(),
            profile: data.profile.clone(),
            status: data.status,
            started_at: data.started_at,
            cancelled: data.cancelled,
            error: data.error.clone(),
            saved_connection_id: data.saved_connection_id.clone(),
            account_email: data.account_email.clone(),
        }
    }
}

#[derive(Default)]
struct State {
    sessions: HashMap<(OwnerKey, String), SharedSession>,
    busy: HashMap<String, String>,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();

fn state() -> &'static Mutex<State> {
    STATE.get_or_init(|| Mutex::new(State::default()))
}

fn lock_state() -> MutexGuard<'static, State> {
    state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn lock_session(session: &Mutex<SessionData>) -> MutexGuard<'_, SessionData> {
    session
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn prune(state: &mut State) {
    let now = now_ms();
    state.sessions.retain(|_, session| {
        let data = lock_session(session);
        now.saturating_sub(data.started_at) < SESSION_TTL_MS
    });
}

pub(crate) fn current(owner: &OwnerKey, provider: &str) -> Option<SharedSession> {
    let key = (*owner, provider.to_owned());
    let mut state = lock_state();
    prune(&mut state);
    state.sessions.get(&key).cloned()
}

pub fn get_web_login_status(owner: &OwnerKey, provider: &str) -> Option<SessionSnapshot> {
    let session = current(owner, provider)?;
    let data = lock_session(&session);
    Some(SessionSnapshot::from_data(&data))
}

pub fn cancel_web_login(owner: &OwnerKey, provider: &str) -> bool {
    let Some(session) = current(owner, provider) else {
        return false;
    };
    let mut data = lock_session(&session);
    if data.status != LoginStatus::Running {
        return false;
    }
    data.cancelled = true;
    true
}

pub fn start_web_login(owner: &OwnerKey, provider: &str, profile_name: &str) -> Result<SessionSnapshot, String> {
    let config = get_web_login_config(provider)
        .ok_or_else(|| format!("No web-login config for provider \"{provider}\""))?;
    let profile = sanitize_profile_name(profile_name);
    let key = (*owner, provider.to_owned());
    let (session, snapshot) = {
        let mut state = lock_state();
        prune(&mut state);
        if let Some(existing) = state.sessions.get(&key).cloned() {
            let data = lock_session(&existing);
            if data.status == LoginStatus::Running {
                return Ok(SessionSnapshot::from_data(&data));
            }
        }
        if let Some(other) = state.busy.get(&profile) {
            return Err(format!(
                "Profile \"{profile}\" is already open for {other} — finish that login first or pick another profile"
            ));
        }
        let session: SharedSession = Arc::new(Mutex::new(SessionData {
            provider_id: provider.to_owned(),
            profile: profile.clone(),
            status: LoginStatus::Running,
            started_at: now_ms(),
            cancelled: false,
            credential: None,
            error: None,
            saved_connection_id: None,
            account_email: None,
        }));
        let snapshot = {
            let data = lock_session(&session);
            SessionSnapshot::from_data(&data)
        };
        state.sessions.insert(key, session.clone());
        state.busy.insert(profile.clone(), provider.to_owned());
        (session, snapshot)
    };
    let profile_cleanup = profile;
    let provider_cleanup = provider.to_owned();
    tokio::spawn(async move {
        if let Err(message) = browser::run_login(session.clone(), config).await {
            let mut data = lock_session(&session);
            data.status = LoginStatus::Error;
            data.error = Some(message);
        }
        let mut state = lock_state();
        if state.busy.get(&profile_cleanup).is_some_and(|owner| owner == &provider_cleanup) {
            state.busy.remove(&profile_cleanup);
        }
    });
    Ok(snapshot)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
