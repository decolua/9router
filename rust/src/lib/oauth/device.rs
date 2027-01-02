mod codebuddy;
mod cli;
mod kilocode;
mod glm;
mod opendesign_go;
mod qoder;

use super::{github, *};
use reqwest::{Client, RequestBuilder};
use sqlx::SqlitePool;
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use uuid::Uuid;

const SLOW_STEP: Duration = Duration::from_secs(5);
const SLOW_LIMIT: Duration = Duration::from_secs(30);
#[derive(Default)]
pub(super) struct Devices {
    pending: HashMap<String, Attempt>,
    kiro: HashMap<String, KiroAttempt>,
    running: HashMap<String, Arc<Flight>>,
}
struct Flight {
    provider: &'static str,
    owner: [u8; 32],
    reconnect: Option<String>,
    result: tokio::sync::watch::Sender<Option<Result<Value, FlowError>>>,
}
struct Reservation {
    sessions: Arc<Sessions>,
    key: String,
    flight: Arc<Flight>,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut devices) = self.sessions.1.lock() {
            if devices.current(&self.key, &self.flight) {
                devices.running.remove(&self.key);
            }
        }
    }
}
enum Proof {
    Glm(String),
    MiniMax(minimax::Proof),
    Qoder(qoder::Proof),
    OpenDesign(opendesign_go::Proof),
}

pub(super) struct Attempt {
    pub provider: DeviceProvider,
    pub device_id: Option<Uuid>,
    proof: Option<Proof>,
    pub owner: [u8; 32],
    pub code: String,
    pub expires: Instant,
    pub next: Instant,
    pub interval: Duration,
    pub reconnect: Option<String>,
    pub bound: bool,
    expected: Option<Value>,
}
pub(super) enum Decision {
    Invalid,
    Expired,
    Wait,
    Send(Attempt),
}
impl Devices {
    fn current(&self, key: &str, flight: &Arc<Flight>) -> bool {
        self.running
            .get(key)
            .is_some_and(|f| Arc::ptr_eq(f, flight))
    }

    pub(super) fn prune(&mut self, now: Instant) {
        self.pending.retain(|_, attempt| attempt.expires > now);
        self.kiro.retain(|_, attempt| attempt.expires > now);
    }

    fn available(&mut self, key: &str, now: Instant, limit: usize) -> bool {
        self.prune(now);
        self.pending.len() + self.running.len() + self.kiro.len() < limit
            && !self.pending.contains_key(key) && !self.kiro.contains_key(key)
            && !self.running.contains_key(key)
    }

    pub fn insert(&mut self, key: String, attempt: Attempt, now: Instant, limit: usize) -> bool {
        if attempt.expires <= now || !self.available(&key, now, limit) {
            return false;
        }
        self.pending.insert(key, attempt);
        true
    }
    pub fn take(
        &mut self,
        provider: DeviceProvider,
        key: &str,
        owner: [u8; 32],
        id: Option<String>,
        now: Instant,
    ) -> Decision {
        let Some(p) = self.pending.get_mut(key) else {
            return Decision::Invalid;
        };
        if p.provider != provider || p.owner != owner || (p.bound && p.reconnect != id)
            || (provider.token_identity() && id.is_some()
                && p.expected.as_ref().and_then(|row| row["id"].as_str()) != id.as_deref())
        {
            return Decision::Invalid;
        }
        if now >= p.expires {
            self.pending.remove(key);
            return Decision::Expired;
        }
        if !p.bound {
            p.bound = true;
            p.reconnect = id;
        }
        if now < p.next {
            return Decision::Wait;
        }
        // An in-flight attempt cannot be polled twice, even across awaits.
        match self.pending.remove(key) {
            Some(a) => Decision::Send(a),
            None => Decision::Invalid,
        }
    }
}
impl Attempt {
    pub fn reschedule(&mut self, now: Instant, slow: bool, minimum: u64) {
        // Cap automatic backoff, never the provider's minimum interval.
        if slow && self.interval < SLOW_LIMIT {
            self.interval = (self.interval + SLOW_STEP).min(SLOW_LIMIT);
        }
        self.interval = self.interval.max(Duration::from_secs(minimum));
        self.next = now.checked_add(self.interval).unwrap_or(self.expires);
    }
}

pub(super) const NOUS_CLIENT: &str = "hermes-cli";
const NOUS_SCOPE: &str = "inference:invoke inference:mint_agent_key";
const NOUS_START: &str = "https://portal.nousresearch.com/api/oauth/device/code";
pub(super) const NOUS_TOKEN: &str = "https://portal.nousresearch.com/api/oauth/token";
const NOUS_VERIFY: &str = "https://portal.nousresearch.com/device";
pub(super) const NOUS_AGENT: &str = "https://portal.nousresearch.com/api/oauth/agent-key";
const NOUS_INFERENCE: &str = "https://inference-api.nousresearch.com/v1";
const NOUS_MIN_TTL_SECONDS: u64 = 7200;
pub(super) const KIMI_CLIENT: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
// JS (constants/oauth.js::KIMI_CONFIG) lets an operator override the client id for forks.
fn kimi_client_id() -> std::borrow::Cow<'static, str> {
    for key in ["KIMI_CODING_OAUTH_CLIENT_ID", "KIMI_OAUTH_CLIENT_ID"] {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim();
            if !value.is_empty() {
                return std::borrow::Cow::Owned(value.to_owned());
            }
        }
    }
    std::borrow::Cow::Borrowed(KIMI_CLIENT)
}
const KIMI_START: &str = "https://auth.kimi.com/api/oauth/device_authorization";
pub(super) const KIMI_TOKEN: &str = "https://auth.kimi.com/api/oauth/token";
const KIMI_VERIFY: &str = "https://www.kimi.com/code/authorize_device";
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum DeviceProvider {
    GrokCli,
    Muse,
    KiloCode,
    Glm,
    CodeBuddy(codebuddy::Site),
    Qoder(qoder::Site),
    OpenDesignGo,
    Github,
    MiniMax(minimax::Site),
    Kimi,
    Nous,
    OpenCodeGo,
    OpenCodeZen,
}
impl DeviceProvider {
    pub(crate) fn parse(name: &str) -> Option<Self> {
        match name {
            "grok-cli" => Some(Self::GrokCli),
            "muse" => Some(Self::Muse),
            "glm" => Some(Self::Glm),
            kilocode::PROVIDER => Some(Self::KiloCode),
            codebuddy::CN => Some(Self::CodeBuddy(codebuddy::Site::China)),
            codebuddy::INTL => Some(Self::CodeBuddy(codebuddy::Site::International)),
            "qoder" => Some(Self::Qoder(qoder::Site::Global)),
            "qoder-cn" => Some(Self::Qoder(qoder::Site::China)),
            opendesign_go::PROVIDER => Some(Self::OpenDesignGo),
            github::PROVIDER => Some(Self::Github),
            minimax::CN => Some(Self::MiniMax(minimax::Site::China)),
            minimax::GLOBAL => Some(Self::MiniMax(minimax::Site::Global)),
            "nous" => Some(Self::Nous),
            "opencode-go" => Some(Self::OpenCodeGo),
            "opencode-zen" => Some(Self::OpenCodeZen),
            "kimi" | "kimi-coding" => Some(Self::Kimi),
            _ => None,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::GrokCli => "grok-cli",
            Self::Muse => "muse",
            Self::Glm => "glm",
            Self::KiloCode => kilocode::PROVIDER,
            Self::CodeBuddy(site) => site.name(),
            Self::Qoder(site) => site.name(),
            Self::OpenDesignGo => opendesign_go::PROVIDER,
            Self::Github => github::PROVIDER,
            Self::MiniMax(site) => site.name(),
            Self::Kimi => "kimi",
            Self::Nous => "nous",
            Self::OpenCodeGo => "opencode-go",
            Self::OpenCodeZen => "opencode-zen",
        }
    }
    fn cli(self) -> bool {
        matches!(self, Self::GrokCli | Self::Muse | Self::Glm | Self::KiloCode)
    }
    fn verifier(self) -> bool {
        matches!(self, Self::GrokCli | Self::Muse)
    }
    fn managed_device(self) -> bool {
        self.cli() || matches!(self, Self::CodeBuddy(_) | Self::Qoder(_) | Self::OpenDesignGo)
    }
    async fn check_transport(self, pool: &SqlitePool) -> Result<(), FlowError> {
        if self.managed_device() {
            let settings = crate::db::get_settings(pool).await.map_err(|_| FlowError::Unavailable)?;
            if !RefreshError::direct_probe(&settings, self.name(), &json!({"providerSpecificData":{}})) {
                return Err(FlowError::Unavailable);
            }
        }
        Ok(())
    }
    fn console(self) -> bool {
        matches!(self, Self::OpenCodeGo | Self::OpenCodeZen)
    }
    pub(super) fn token_identity(self) -> bool {
        matches!(self, Self::Kimi | Self::Nous | Self::MiniMax(_))
    }
    fn can_reconnect(self) -> bool {
        self.token_identity() || self.cli() || self == Self::Github || self.console()
            || matches!(self, Self::CodeBuddy(_) | Self::Qoder(_) | Self::OpenDesignGo)
    }
    fn start(self, client: &Client) -> Result<(RequestBuilder, StartData), FlowError> {
        let (request, device_id) = match self {
            Self::CodeBuddy(site) => (site.start(client), None),
            Self::GrokCli | Self::Muse => (cli::start(client, self), None),
            Self::Glm | Self::KiloCode | Self::Qoder(_) | Self::OpenDesignGo => return Err(FlowError::Invalid),
            Self::MiniMax(site) => {
                let (request, proof) = site.start(client)?;
                return Ok((request, StartData::MiniMax(proof)));
            }
            Self::Github => (github::headers(github::start(client)), None),
            Self::Nous => (
                client
                    .post(NOUS_START)
                    .form(&[("client_id", NOUS_CLIENT), ("scope", NOUS_SCOPE)]),
                None,
            ),
            Self::OpenCodeGo | Self::OpenCodeZen => (
                console_post(client, "auth/device/code")
                    .json(&json!({"client_id":CONSOLE_CLIENT,"supports_org_scope":true})),
                None,
            ),
            Self::Kimi => {
                let id = Uuid::new_v4();
                (
                    kimi_request(client, KIMI_START, id).form(&[("client_id", kimi_client_id().as_ref())]),
                    Some(id),
                )
            }
        };
        Ok((request, StartData::Standard(device_id)))
    }
}
pub(super) enum StartData {
    Glm(String),
    Standard(Option<Uuid>),
    Qoder(qoder::Proof),
    OpenDesign(opendesign_go::Proof),
    MiniMax(minimax::Proof),
}
impl From<Option<Uuid>> for StartData {
    fn from(id: Option<Uuid>) -> Self {
        Self::Standard(id)
    }
}
pub(super) fn kimi_request(client: &Client, url: &'static str, id: Uuid) -> RequestBuilder {
    let system = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        os => os,
    };
    let architecture = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        "x86" => "ia32",
        arch => arch,
    };
    client
        .post(url)
        .header("X-Msh-Platform", "9router")
        .header("X-Msh-Version", env!("CARGO_PKG_VERSION"))
        .header("X-Msh-Device-Name", "unknown")
        .header(
            "X-Msh-Device-Model",
            format!("{system} {architecture}"),
        )
        .header("X-Msh-Device-Id", id.to_string())
}
pub(super) fn grant<'a>(client: &'a str, code: &'a str) -> [(&'static str, &'a str); 3] {
    [
        ("client_id", client),
        ("device_code", code),
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
    ]
}
impl Attempt {
    fn poll(&self, client: &Client) -> Result<RequestBuilder, FlowError> {
        Ok(match self.provider {
            DeviceProvider::CodeBuddy(site) => site.poll(client, &self.code),
            DeviceProvider::GrokCli | DeviceProvider::Muse => cli::poll(client, self.provider, &self.code),
            DeviceProvider::Glm | DeviceProvider::KiloCode | DeviceProvider::Qoder(_) | DeviceProvider::OpenDesignGo => return Err(FlowError::Invalid),
            DeviceProvider::MiniMax(site) => {
                let Some(Proof::MiniMax(proof)) = &self.proof else { return Err(FlowError::Invalid) };
                site.poll(client, &self.code, proof)
            }
            DeviceProvider::Github => github::headers(github::poll(client, &self.code)),
            DeviceProvider::Nous => client
                .post(NOUS_TOKEN)
                .form(&grant(NOUS_CLIENT, &self.code)),
            DeviceProvider::OpenCodeGo | DeviceProvider::OpenCodeZen => {
                let fields = grant(CONSOLE_CLIENT, &self.code);
                console_post(client, CONSOLE_TOKEN)
                    .json(&fields.into_iter().collect::<HashMap<_, _>>())
            }
            DeviceProvider::Kimi => kimi_request(
                client,
                KIMI_TOKEN,
                self.device_id.ok_or(FlowError::Invalid)?,
            )
            .form(&grant(kimi_client_id().as_ref(), &self.code)),
        })
    }
}
const LIFETIME: u64 = 900;
const INTERVAL: u64 = 5;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Poll {
    device_code: String,
    reconnect_connection_id: Option<String>,
    extra_data: Option<DeviceExtra>,
    #[serde(default, rename = "codeVerifier")]
    _verifier: Option<String>,
}

// The device modal serializes missing Kimi metadata as an empty object.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(untagged)]
enum DeviceExtra {
    Empty {},
    Qoder {
        #[serde(rename = "_qoderNonce")]
        nonce: Option<String>,
        #[serde(rename = "_qoderMachineId")]
        machine: String,
        #[serde(rename = "_qoderVerifier")]
        verifier: Option<String>,
    },
}

// Bind the modal's opaque verifier to the session without exposing upstream PKCE.
fn qoder_key(code: &str, machine: &str, verifier: &str) -> Result<String, FlowError> {
    if Uuid::parse_str(code).is_err() || Uuid::parse_str(machine).is_err()
        || verifier.is_empty() || verifier.len() > MAX_CODE
    {
        return Err(FlowError::Invalid);
    }
    let binding = format!("{code}:{machine}:{verifier}");
    Ok(base64url(digest(&SHA256, binding.as_bytes()).as_ref()))
}

pub(super) async fn request(
    builder: RequestBuilder,
    allow_error: bool,
) -> Result<Value, FlowError> {
    request_json(builder, allow_error, None).await
}

async fn request_json(
    builder: RequestBuilder,
    allow_error: bool,
    poll_provider: Option<DeviceProvider>,
) -> Result<Value, FlowError> {
    let response = builder
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|err| {
            if !allow_error {
                tracing::warn!(target: "OAUTH", timeout = err.is_timeout(), connect = err.is_connect(), "Device authorization transport failed");
            }
            FlowError::Upstream
        })?;
    let ok = response.status().is_success();
    if !ok && !allow_error {
        tracing::warn!(target: "OAUTH", status = response.status().as_u16(), "Device authorization rejected");
    }
    if !ok && matches!(poll_provider, Some(DeviceProvider::CodeBuddy(_))) {
        return Ok(json!({"error":"request_failed"}));
    }
    if !(ok || allow_error && response.status().is_client_error()) {
        return Err(FlowError::Upstream);
    }
    let bytes = bounded_body(response).await?;
    let mut body: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) if allow_error => return Ok(json!({"error":"invalid_response"})),
        Err(_) => return Err(FlowError::Upstream),
    };
    // A failed HTTP response may report device state, never credentials.
    if !ok {
        if matches!(poll_provider, Some(DeviceProvider::MiniMax(_))) {
            minimax::normalize_status(&mut body)?;
        }
        let reason = body["error"].as_str().ok_or(FlowError::Upstream)?;
        return Ok(json!({"error":reason,"interval":body["interval"].as_u64()}));
    }
    if !allow_error && body.get("error").is_some() {
        return Err(FlowError::Upstream);
    }
    Ok(body)
}
pub(super) fn secret(v: &Value) -> Result<&str, FlowError> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_CODE && s.bytes().all(|c| c.is_ascii_graphic()))
        .ok_or(FlowError::Upstream)
}
fn status(reason: &str, pending: bool) -> Value {
    let mut data = json!({"success":false,"error":reason,"pending":pending});
    if !pending {
        data["fatal"] = json!(true);
    }
    data
}
fn expired() -> Value {
    status("expired_token", false)
}
fn check_id(id: Option<&str>) -> Result<(), FlowError> {
    if id.is_some_and(|s| !valid_id(s)) {
        return Err(FlowError::Invalid);
    }
    Ok(())
}
pub(super) const DEVICE_BINDING: &str = "deviceAccountBinding";

// Only inspect tokens delivered directly by the fixed HTTPS endpoint, never client metadata.
fn bind_device_account(data: &mut Value, access: &str) {
    let Some(payload) = claims(access) else { return };
    if let (Ok(issuer), Ok(subject)) = (secret(&payload["iss"]), secret(&payload["sub"])) {
        data["providerSpecificData"][DEVICE_BINDING] = json!([issuer, subject]);
    }
    if payload["email_verified"] == true {
        data["email"] = json!(email(&payload["email"]));
    }
}

fn stored_device_binding(row: &Value) -> Option<&Value> {
    let binding = &row["providerSpecificData"][DEVICE_BINDING];
    binding.as_array()
        .filter(|parts| parts.len() == 2 && parts.iter().all(|part| secret(part).is_ok()))
        .map(|_| binding)
}

const DEVICE_GRANT: &str = "deviceGrantBinding";

fn grant_binding(provider: &str, binding: &Value, refresh_token: &str) -> Value {
    let grant = json!([provider, binding, refresh_token]);
    json!(base64url(&refresh::fingerprint(grant.to_string().as_bytes())))
}

pub(super) fn require_device_grant(row: &Value, token: &str) -> Result<(), FlowError> {
    let provider = DeviceProvider::parse(row["provider"].as_str().ok_or(FlowError::Identity)?)
        .ok_or(FlowError::Identity)?;
    let binding = stored_device_binding(row).ok_or(FlowError::Identity)?;
    if row["providerSpecificData"][DEVICE_GRANT] != grant_binding(provider.name(), binding, token)
        || (!row["email"].is_null() && row["email"] != "" && email(&row["email"]).is_none())
    {
        return Err(FlowError::Identity);
    }
    Ok(())
}

pub(super) fn verify_device_rotation(row: &Value, patch: &mut Value) -> Result<(), FlowError> {
    let mut fresh = json!({});
    bind_device_account(&mut fresh, secret(&patch["accessToken"])?);
    let token = patch.get("refreshToken").unwrap_or(&row["refreshToken"]);
    fresh["refreshToken"] = token.clone();
    verify_device_account(row, &fresh)?;
    let provider = DeviceProvider::parse(row["provider"].as_str().ok_or(FlowError::Identity)?)
        .ok_or(FlowError::Identity)?;
    let binding = stored_device_binding(&fresh).ok_or(FlowError::Identity)?;
    let grant = grant_binding(provider.name(), binding, secret(token)?);
    patch["providerSpecificData"][DEVICE_GRANT] = grant;
    Ok(())
}

fn verify_device_account(old: &Value, fresh: &Value) -> Result<(), FlowError> {
    let binding = &old["providerSpecificData"][DEVICE_BINDING];
    let address = email(&old["email"]);
    if !old["email"].is_null() && old["email"] != "" && address.is_none() {
        return Err(FlowError::Identity);
    }
    let same_grant = ["accessToken", "refreshToken"].iter().any(|&key| {
        secret(&old[key]).is_ok() && old[key] == fresh[key]
    });
    // An email claim alone cannot establish continuity with a legacy grant.
    if (!binding.is_null() && stored_device_binding(old).is_none())
        || (binding.is_null() && !same_grant)
    {
        return Err(FlowError::Identity);
    }
    if (!binding.is_null() && binding != &fresh["providerSpecificData"][DEVICE_BINDING])
        || address.is_some_and(|a| !email(&fresh["email"]).is_some_and(|b| a.eq_ignore_ascii_case(b)))
        || (secret(&old["refreshToken"]).is_ok() && fresh["refreshToken"].is_null() && !same_grant)
    {
        return Err(FlowError::Identity);
    }
    Ok(())
}

async fn reconnect_target(
    pool: &SqlitePool,
    provider: DeviceProvider,
    target: &str,
) -> Result<Value, FlowError> {
    if !provider.can_reconnect() {
        return Err(FlowError::Identity);
    }
    let row = crate::db::get_provider_connection_by_id(pool, target)
        .await
        .map_err(|_| FlowError::Unavailable)?
        .filter(|v| v["provider"] == provider.name() && v["authType"] == "oauth")
        .ok_or(FlowError::NotFound)?;
    let meta = &row["providerSpecificData"];
    if matches!(provider, DeviceProvider::CodeBuddy(_)) {
        if secret(&row["refreshToken"]).is_err() && secret(&row["accessToken"]).is_err() {
            return Err(FlowError::Identity);
        }
    } else if provider.cli() {
        cli::identity(&row, &row)?;
        let settings = crate::db::get_settings(pool).await.map_err(|_| FlowError::Unavailable)?;
        if !RefreshError::direct_probe(&settings, provider.name(), &row) {
            return Err(FlowError::Unavailable);
        }
    } else if provider.console() {
        console_identity(meta)?;
    } else if provider == DeviceProvider::Github {
        github::account_id(&meta["githubUserId"])?;
    } else if provider.token_identity() {
        // Legacy rows must still prove an exact token match at completion.
        if stored_device_binding(&row).is_none()
            && (!meta[DEVICE_BINDING].is_null() || email(&row["email"]).is_none()
                || (secret(&row["accessToken"]).is_err() && secret(&row["refreshToken"]).is_err()))
        {
            return Err(FlowError::Identity);
        }
    } else if email(&row["email"]).is_none()
        && !(matches!(provider, DeviceProvider::Qoder(_))
            && meta["userId"].as_str().is_some_and(|id| !id.trim().is_empty()))
    {
        return Err(FlowError::Identity);
    }
    Ok(row)
}

impl Sessions {
    pub(crate) async fn device_start(
        &self,
        pool: &SqlitePool,
        owner: [u8; 32],
        provider: DeviceProvider,
        id: Option<String>,
    ) -> Result<Value, FlowError> {
        check_id(id.as_deref())?;
        let target = match id {
            Some(id) => {
                let row = reconnect_target(pool, provider, &id).await?;
                Some((id, row))
            }
            None => None,
        };
        let started = Instant::now();
        provider.check_transport(pool).await?;
        let client = oauth_client()?;
        let (start, mut response) = match provider {
            DeviceProvider::Glm => glm::start(&client).await?,
            DeviceProvider::KiloCode => (StartData::Standard(None), kilocode::start(&client).await?),
            DeviceProvider::Qoder(site) => {
                let (proof, response) = site.start()?;
                (StartData::Qoder(proof), response)
            }
            DeviceProvider::OpenDesignGo => {
                let (response, proof) = opendesign_go::start(&client).await?;
                (StartData::OpenDesign(proof), response)
            }
            _ => {
                let (builder, start) = provider.start(&client)?;
                let response = request(builder, false).await.inspect_err(|_| {
                    if provider.console() { tracing::warn!(target: "OAUTH", "OpenCode: device code request failed"); }
                })?;
                (start, response)
            }
        };
        let verification = match provider {
            DeviceProvider::OpenCodeGo | DeviceProvider::OpenCodeZen => Some(CONSOLE_VERIFY),
            DeviceProvider::OpenDesignGo => Some(opendesign_go::VERIFY),
            DeviceProvider::Github => Some(github::VERIFY),
            DeviceProvider::Nous => Some(NOUS_VERIFY),
            DeviceProvider::Kimi => Some(KIMI_VERIFY),
            _ => None,
        };
        if let Some(expected) = verification {
            normalize_verification(&mut response, expected, provider.console()).inspect_err(|_| {
                tracing::warn!(target: "OAUTH", provider = provider.name(), "Invalid device verification response");
            })?;
        }
        self.register_device(provider, start, owner, target, started, response).inspect_err(|_| {
            tracing::warn!(target: "OAUTH", provider = provider.name(), "Device registration failed");
        })
    }
    pub(super) fn register_device(
        &self,
        provider: DeviceProvider,
        start: impl Into<StartData>,
        owner: [u8; 32],
        target: Option<(String, Value)>,
        started: Instant,
        mut response: Value,
    ) -> Result<Value, FlowError> {
        let (device_id, proof) = match (provider, start.into()) {
            (DeviceProvider::Glm, StartData::Glm(token)) => (None, Some(Proof::Glm(token))),
            (DeviceProvider::GrokCli | DeviceProvider::Muse | DeviceProvider::KiloCode, StartData::Standard(None)) => (None, None),
            (DeviceProvider::MiniMax(site), StartData::MiniMax(mut proof)) => {
                site.normalize(&mut response, &mut proof)?;
                (None, Some(Proof::MiniMax(proof)))
            }
            (DeviceProvider::Qoder(_), StartData::Qoder(proof)) => (None, Some(Proof::Qoder(proof))),
            (DeviceProvider::OpenDesignGo, StartData::OpenDesign(proof)) => {
                (None, Some(Proof::OpenDesign(proof)))
            }
            (DeviceProvider::CodeBuddy(site), StartData::Standard(None)) => {
                site.normalize(&mut response)?;
                (None, None)
            }
            (DeviceProvider::Github | DeviceProvider::Kimi | DeviceProvider::Nous
                | DeviceProvider::OpenCodeGo | DeviceProvider::OpenCodeZen, StartData::Standard(id)) => (id, None),
            _ => return Err(FlowError::Invalid),
        };
        let codebuddy = matches!(provider, DeviceProvider::CodeBuddy(_));
        let optional_user = provider.console() || provider == DeviceProvider::OpenDesignGo;
        let user = if codebuddy || provider == DeviceProvider::Glm
            || (optional_user && (response["user_code"].is_null() || response["user_code"] == ""))
        { "" } else { secret(&response["user_code"])? };
        let code = secret(&response["device_code"])?;
        // JS (opencode-console.js, opendesign.js) falls back to a sane default when the field is
        // missing and never caps a large upstream value — only an explicitly present-but-invalid
        // expires_in (e.g. 0, tampered input) still fails outright.
        let ttl = match &response["expires_in"] {
            Value::Null => LIFETIME,
            v => v.as_u64().filter(|n| *n > 0).ok_or(FlowError::Upstream)?,
        };
        let interval = match response.get("interval") {
            None => INTERVAL,
            Some(v)
                if provider == DeviceProvider::Kimi && (v.is_null() || v.as_u64() == Some(0)) =>
            {
                INTERVAL
            }
            Some(v) => v
                .as_u64()
                .filter(|n| *n > 0 && *n < ttl)
                .ok_or(FlowError::Upstream)?,
        };
        let verify = match provider {
            DeviceProvider::GrokCli | DeviceProvider::Muse | DeviceProvider::Glm | DeviceProvider::KiloCode => {
                cli::verify(provider, &response["verification_uri"])?
            }
            DeviceProvider::CodeBuddy(_) | DeviceProvider::Qoder(_) => secret(&response["verification_uri"])?,
            DeviceProvider::OpenDesignGo => opendesign_go::VERIFY,
            DeviceProvider::Github => github::VERIFY,
            DeviceProvider::MiniMax(_) => secret(&response["verification_uri"])?,
            DeviceProvider::Kimi => KIMI_VERIFY,
            DeviceProvider::Nous => NOUS_VERIFY,
            DeviceProvider::OpenCodeGo | DeviceProvider::OpenCodeZen => CONSOLE_VERIFY,
        };
        let complete = if provider.cli() {
            match response.get("verification_uri_complete") {
                Some(link) if !link.is_null() => cli::verify(provider, link)?.to_owned(),
                _ => verify.to_owned(),
            }
        } else if codebuddy {
            verify.to_owned()
        } else if optional_user || matches!(provider, DeviceProvider::Qoder(_)) {
            secret(&response["verification_uri_complete"])?.to_owned()
        } else {
            format!("{verify}?user_code={user}")
        };
        let optional_link = |name: &str| response.get(name).filter(|value| {
            provider != DeviceProvider::Kimi || !(value.is_null() || value.as_str() == Some(""))
        });
        if optional_link("verification_uri")
            .map_or(provider != DeviceProvider::Kimi, |uri| uri != verify)
            || (!provider.cli() && optional_link("verification_uri_complete")
                .is_some_and(|uri| uri != complete.as_str()))
            || (user == code && !matches!(provider, DeviceProvider::MiniMax(_) | DeviceProvider::KiloCode))
            || user.len() > 32
            || !user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(FlowError::Upstream);
        }
        let mut output = json!({});
        let key = if matches!(provider, DeviceProvider::Qoder(_)) {
            let url = Url::parse(&complete).map_err(|_| FlowError::Upstream)?;
            let machine = url.query_pairs().find(|(name, _)| name == "machine_id")
                .map(|(_, value)| value.into_owned()).ok_or(FlowError::Upstream)?;
            let verifier = nonce()?;
            let key = qoder_key(code, &machine, &verifier)?;
            output["device_code"] = json!(code);
            output["_qoderNonce"] = json!(code);
            output["_qoderMachineId"] = json!(machine);
            output["codeVerifier"] = json!(verifier);
            key
        } else if provider.verifier() {
            let ticket = nonce()?;
            let verifier = nonce()?;
            output["device_code"] = json!(ticket);
            output["codeVerifier"] = json!(verifier);
            cli::binding(&ticket, &verifier)?
        } else {
            let key = nonce()?;
            output["device_code"] = json!(key);
            key
        };
        let now = Instant::now();
        let expires = started + Duration::from_secs(ttl);
        let remaining = expires.saturating_duration_since(now).as_secs();
        if remaining < interval {
            return Err(FlowError::Invalid);
        }
        let (id, row) = target.unzip();
        let attempt = Attempt {
            provider,
            device_id,
            proof,
            owner,
            code: code.into(),
            expires,
            next: now + Duration::from_secs(interval),
            interval: Duration::from_secs(interval),
            bound: !provider.can_reconnect() || id.is_some(),
            reconnect: id,
            expected: row.filter(|_| provider.can_reconnect()),
        };
        if !self.1.lock().map_err(|_| FlowError::Unavailable)?.insert(
            key,
            attempt,
            now,
            MAX_PENDING,
        ) {
            return Err(FlowError::Unavailable);
        }
        output["user_code"] = json!(user);
        output["verification_uri"] = json!(verify);
        output["expires_in"] = json!(remaining);
        output["interval"] = json!(interval);
        if codebuddy {
            output["_isCodeBuddy"] = json!(true);
        } else if provider == DeviceProvider::Kimi
            || provider.managed_device()
            || provider.console()
            || (provider == DeviceProvider::Nous
                && response.get("verification_uri_complete").is_some())
        {
            output["verification_uri_complete"] = json!(complete);
        }
        Ok(output)
    }
    pub(crate) async fn device_poll(
        self: &Arc<Self>,
        pool: &SqlitePool,
        owner: [u8; 32],
        provider: DeviceProvider,
        input: Poll,
    ) -> Result<Value, FlowError> {
        check_id(input.reconnect_connection_id.as_deref())?;
        let key = if provider.verifier() {
            if matches!(input.extra_data, Some(DeviceExtra::Qoder { .. })) {
                return Err(FlowError::Invalid);
            }
            cli::binding(&input.device_code, input._verifier.as_deref().ok_or(FlowError::Invalid)?)?
        } else if matches!(provider, DeviceProvider::Qoder(_)) {
            let Some(DeviceExtra::Qoder { nonce, machine, verifier }) = input.extra_data else {
                return Err(FlowError::Invalid);
            };
            let supplied = input._verifier.as_deref().ok_or(FlowError::Invalid)?;
            if nonce.is_some_and(|n| n != input.device_code)
                || verifier.is_some_and(|v| v != supplied)
            {
                return Err(FlowError::Invalid);
            }
            qoder_key(&input.device_code, &machine, supplied)?
        } else {
            if matches!(input.extra_data, Some(DeviceExtra::Qoder { .. }))
                || ((provider.managed_device() || matches!(provider, DeviceProvider::MiniMax(_)))
                    && input._verifier.is_some())
            {
                return Err(FlowError::Invalid);
            }
            input.device_code
        };
        let id = input.reconnect_connection_id;
        // Some clients first supply the target on a throttled poll.
        let mut expected = None;
        if let Some(target) = id.as_deref().filter(|_| provider.can_reconnect()) {
            let unbound = self.1.lock().map_err(|_| FlowError::Unavailable)?
                .pending.get(&key).is_some_and(|p| {
                    p.owner == owner && p.provider == provider && !p.bound && p.expires > Instant::now()
                });
            if unbound {
                expected = Some(reconnect_target(pool, provider, target).await?);
            }
        }
        let mut result = {
            let mut devices = self.1.lock().map_err(|_| FlowError::Unavailable)?;
            if let Some(row) = expected {
                if let Some(p) = devices.pending.get_mut(&key).filter(|p| {
                    p.owner == owner && p.provider == provider && !p.bound
                }) {
                    p.expected = Some(row);
                }
            }
            if let Some(flight) = devices.running.get(&key) {
                if flight.provider != provider.name() || flight.owner != owner || flight.reconnect != id {
                    return Err(FlowError::Invalid);
                }
                if flight.result.is_closed() {
                    return Err(FlowError::Invalid);
                }
                flight.result.subscribe()
            } else {
                let attempt = match devices.take(provider, &key, owner, id, Instant::now()) {
                    Decision::Invalid => return Err(FlowError::Invalid),
                    Decision::Expired => return Ok(expired()),
                    Decision::Wait => return Ok(status("authorization_pending", true)),
                    Decision::Send(a) => a,
                };
                let (tx, rx) = tokio::sync::watch::channel(None);
                let flight = Arc::new(Flight {
                    provider: provider.name(),
                    owner,
                    reconnect: attempt.reconnect.clone(),
                    result: tx,
                });
                devices.running.insert(key.clone(), flight.clone());
                let reservation = Reservation {
                    sessions: self.clone(),
                    key,
                    flight,
                };
                let pool = pool.clone();
                // Only HTTP waiters hold receivers; one disconnect cannot cancel another.
                tokio::spawn(async move {
                    let reply = reservation
                        .sessions
                        .run_poll(&pool, &reservation, attempt)
                        .await;
                    reservation.flight.result.send_replace(Some(reply));
                });
                rx
            }
        };
        let reply = result
            .wait_for(Option::is_some)
            .await
            .map_err(|_| FlowError::Unavailable)?;
        (*reply).clone().ok_or(FlowError::Unavailable)?
    }
    async fn run_poll(
        &self,
        pool: &SqlitePool,
        reservation: &Reservation,
        attempt: Attempt,
    ) -> Result<Value, FlowError> {
        if Instant::now() >= attempt.expires {
            return Ok(expired());
        }
        let provider = attempt.provider;
        let result = self.poll_once(pool, reservation, attempt).await;
        if !provider.managed_device() && !matches!(provider, DeviceProvider::Kimi | DeviceProvider::Nous | DeviceProvider::MiniMax(_)) {
            return result;
        }
        let mut reply = match result {
            Err(FlowError::Upstream) => status("poll_failed", false),
            other => other?,
        };
        if reply["fatal"] == true {
            // Never forward arbitrary upstream text or credentials to the dashboard.
            let description = match reply["error"].as_str() {
                Some("access_denied") => "Access denied",
                Some("expired_token") => "Device code expired",
                Some("no_access_token") => "No access token received",
                Some("invalid_response") if provider == DeviceProvider::Kimi => {
                    "non-json token response"
                }
                Some("invalid_response") => "Invalid token response",
                Some("unexpected_status") => "Unexpected device authorization status",
                Some("exchange_failed") => "Token exchange failed",
                _ => "Device authorization failed",
            };
            reply["errorDescription"] = json!(description);
        }
        Ok(reply)
    }
    async fn poll_once(
        &self,
        pool: &SqlitePool,
        reservation: &Reservation,
        attempt: Attempt,
    ) -> Result<Value, FlowError> {
        let provider = attempt.provider;
        let client = oauth_client()?;
        let poll = async {
            provider.check_transport(pool).await?;
            match (provider, &attempt.proof) {
                (DeviceProvider::Glm, Some(Proof::Glm(token))) => glm::poll(&client, &attempt.code, token).await,
                (DeviceProvider::KiloCode, None) => kilocode::poll(&client, &attempt.code).await,
                (DeviceProvider::Qoder(site), Some(Proof::Qoder(proof))) => {
                    site.poll(&client, proof, &attempt.code).await
                }
                (DeviceProvider::OpenDesignGo, Some(Proof::OpenDesign(proof))) => {
                    opendesign_go::poll(&client, &attempt.code, proof).await
                }
                _ => request_json(
                    attempt.poll(&client)?, true, Some(provider),
                ).await,
            }
        };
        let response = tokio::select! {
            biased;
            _ = reservation.flight.result.closed() => return Err(FlowError::Invalid),
            response = tokio::time::timeout_at(attempt.expires.into(), poll) => response,
        };
        let mut result = match response {
            Ok(Err(FlowError::Upstream)) if provider.console() => {
                return Ok(status("poll_failed", false));
            }
            Ok(result) => result?,
            Err(_) => return Ok(expired()),
        };
        if matches!(provider, DeviceProvider::CodeBuddy(_)) {
            codebuddy::normalize_status(&mut result)?;
        }
        if matches!(provider, DeviceProvider::MiniMax(_)) {
            if minimax::normalize_status(&mut result).is_err() {
                return Ok(status("unexpected_status", false));
            }
        }
        self.finish_poll(
            pool,
            &client,
            &reservation.key,
            Some(&reservation.flight),
            attempt,
            result,
        )
        .await
    }
    #[cfg(test)]
    pub(super) async fn resolve(
        &self,
        pool: &SqlitePool,
        client: &Client,
        key: String,
        attempt: Attempt,
        result: Value,
    ) -> Result<Value, FlowError> {
        self.finish_poll(pool, client, &key, None, attempt, result)
            .await
    }
    async fn finish_poll(
        &self,
        pool: &SqlitePool,
        client: &Client,
        key: &str,
        flight: Option<&Arc<Flight>>,
        mut attempt: Attempt,
        result: Value,
    ) -> Result<Value, FlowError> {
        let provider = attempt.provider;
        let now = Instant::now();
        if now >= attempt.expires {
            return Ok(expired());
        }
        if flight.is_some_and(|f| f.result.is_closed()) {
            return Err(FlowError::Invalid);
        }
        if let Some(error) = result.get("error") {
            return match error.as_str() {
                Some(reason @ ("authorization_pending" | "slow_down")) => {
                    attempt.reschedule(
                        now,
                        reason == "slow_down",
                        result["interval"].as_u64().unwrap_or_default(),
                    );
                    if attempt.next >= attempt.expires {
                        return Ok(expired());
                    }
                    let interval = attempt.interval.as_secs();
                    let mut devices = self.1.lock().map_err(|_| FlowError::Unavailable)?;
                    if let Some(flight) = flight {
                        if !devices.current(key, flight) || flight.result.is_closed() {
                            return Err(FlowError::Invalid);
                        }
                        devices.running.remove(key);
                    }
                    if !devices.insert(key.to_owned(), attempt, Instant::now(), MAX_PENDING) {
                        return Err(FlowError::Unavailable);
                    }
                    let mut data = status(reason, true);
                    data["interval"] = json!(interval);
                    Ok(data)
                }
                Some(reason @ ("access_denied" | "expired_token" | "invalid_grant"
                    | "invalid_response" | "invalid_client" | "invalid_request"
                    | "unsupported_grant_type" | "unauthorized_client" | "invalid_scope")) => {
                    Ok(status(reason, false))
                }
                Some("canceled" | "cancelled" | "denied" | "rejected") => {
                    Ok(status("access_denied", false))
                }
                Some("expired") => Ok(expired()),
                Some("no_runtime_key") if provider == DeviceProvider::OpenDesignGo => {
                    Ok(status("no_runtime_key", false))
                }
                Some(reason @ ("request_failed" | "unknown_error"))
                    if matches!(provider, DeviceProvider::CodeBuddy(_)) => Ok(status(reason, false)),
                Some(reason @ ("incorrect_device_code" | "incorrect_client_credentials"
                    | "device_flow_disabled"))
                    if attempt.provider == DeviceProvider::Github => Ok(status(reason, false)),
                _ => Err(FlowError::Upstream),
            };
        }
        if result.get("access_token").is_none_or(Value::is_null) || result["access_token"] == "" {
            return Ok(status("no_access_token", false));
        }
        let access = secret(&result["access_token"])?;
        if (attempt.provider == DeviceProvider::Github || result.get("token_type").is_some())
            && !result["token_type"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
        {
            return Err(FlowError::Upstream);
        }
        let profile = async {
            if provider.cli() {
                provider.check_transport(pool).await?;
            }
            let data = match attempt.provider {
                DeviceProvider::KiloCode => kilocode::credentials(client, access, &result).await?,
                DeviceProvider::Glm => glm::credentials(client, access, &result, attempt.expected.as_ref()).await?,
                DeviceProvider::Muse => cli::muse(client, access).await?,
                DeviceProvider::GrokCli => cli::grok(client, access, &result).await?,
                DeviceProvider::CodeBuddy(site) => site.credentials(access, &result)?,
                DeviceProvider::Qoder(site) => {
                    let Some(Proof::Qoder(proof)) = &attempt.proof else { return Err(FlowError::Invalid) };
                    provider.check_transport(pool).await?;
                    site.credentials(client, proof, &attempt.code, &result).await?
                }
                DeviceProvider::OpenDesignGo => {
                    if !matches!(&attempt.proof, Some(Proof::OpenDesign(_))) {
                        return Err(FlowError::Invalid);
                    }
                    provider.check_transport(pool).await?;
                    opendesign_go::credentials(client, access, &result).await?
                }
                DeviceProvider::MiniMax(site) => minimax::credentials(site, access, &result)?,
                DeviceProvider::Github => github::profile(client, access, &result).await?,
                DeviceProvider::Kimi
                | DeviceProvider::Nous
                | DeviceProvider::OpenCodeGo
                | DeviceProvider::OpenCodeZen => {
                    let mut data = json!({"provider":attempt.provider.name(), "authType":"oauth", "allowOverwrite":false,
                        "testStatus":"active", "accessToken":access});
                    if !result["refresh_token"].is_null() && result["refresh_token"] != "" {
                        data["refreshToken"] = json!(secret(&result["refresh_token"])?);
                    }
                    let expires_in = if attempt.provider.console() && result["expires_in"].is_null() {
                        None
                    } else {
                        Some(result["expires_in"].as_i64().ok_or(FlowError::Upstream)?)
                    };
                    set_expiry(&mut data, expires_in, chrono::Utc::now())?;
                    if attempt.provider.console() {
                        console_profile(client, access, &result, &mut data).await;
                    } else if attempt.provider == DeviceProvider::Nous {
                        nous_credentials(client, access, &result, &mut data).await?;
                    } else {
                        data["providerSpecificData"] = json!({"authMethod":"device_code",
                            "deviceId":attempt.device_id.ok_or(FlowError::Invalid)?.to_string()});
                    }
                    data
                }
            };
            Ok::<_, FlowError>(data)
        };
        // Cancel late upstream work, but never interrupt a database commit.
        let profile = tokio::time::timeout_at(attempt.expires.into(), profile);
        let response = if let Some(flight) = flight {
            tokio::select! {
                biased;
                _ = flight.result.closed() => return Err(FlowError::Invalid),
                response = profile => response,
            }
        } else {
            profile.await
        };
        let mut data = match response {
            // A one-shot grant cannot be polled again after a failed profile exchange.
            Ok(Err(FlowError::Upstream)) if !attempt.provider.console() => {
                return Ok(status("exchange_failed", false));
            }
            Ok(result) => result?,
            Err(_) => return Ok(expired()),
        };
        if provider.token_identity() {
            bind_device_account(&mut data, access);
            if attempt.reconnect.is_some() {
                let row = attempt.expected.as_ref().ok_or(FlowError::Identity)?;
                verify_device_account(row, &data)?;
            }
            if let (Some(binding), Ok(token)) = (stored_device_binding(&data), secret(&data["refreshToken"])) {
                let grant = grant_binding(provider.name(), binding, token);
                data["providerSpecificData"][DEVICE_GRANT] = grant;
            }
            // Do not change the stored email or trigger implicit merging on first login.
            data.as_object_mut().ok_or(FlowError::Invalid)?.remove("email");
        }
        if Instant::now() >= attempt.expires {
            return Ok(expired());
        }
        if let Some(flight) = flight {
            let devices = self.1.lock().map_err(|_| FlowError::Unavailable)?;
            if !devices.current(key, flight) || flight.result.is_closed() || devices.pending.contains_key(key) {
                return Err(FlowError::Invalid);
            }
        }
        if let Some(id) = attempt.reconnect.as_deref().filter(|_| provider.cli()) {
            let row = attempt.expected.as_ref().ok_or(FlowError::Identity)?;
            save_relogin(pool, id, provider.name(), data, Some(row), |_, old, fresh| {
                cli::identity(old, fresh)
            }).await?;
            return Ok(saved_connection(provider, id));
        }
        if let (DeviceProvider::Github, Some(id)) = (provider, attempt.reconnect.as_deref()) {
            let row = attempt.expected.as_ref().ok_or(FlowError::Identity)?;
            save_relogin(pool, id, github::PROVIDER, data, Some(row), |_, old, fresh| {
                if github::account_id(&old["providerSpecificData"]["githubUserId"])?
                    != github::account_id(&fresh["providerSpecificData"]["githubUserId"])?
                {
                    return Err(FlowError::Identity);
                }
                Ok(())
            }).await?;
            return Ok(saved_connection(provider, id));
        }
        if let Some(id) = attempt.reconnect.as_deref().filter(|_| provider.console()) {
            let row = attempt.expected.as_ref().ok_or(FlowError::Identity)?;
            save_relogin(pool, id, provider.name(), data, Some(row), |address, old, fresh| {
                if console_identity(&old["providerSpecificData"])?
                    != console_identity(&fresh["providerSpecificData"])?
                    || address.is_some_and(|stored| {
                        !email(&fresh["email"]).is_some_and(|new| new.eq_ignore_ascii_case(stored.trim()))
                    })
                    || (!old["refreshToken"].is_null() && fresh["refreshToken"].is_null())
                {
                    return Err(FlowError::Identity);
                }
                Ok(())
            }).await?;
            return Ok(saved_connection(provider, id));
        }
        if let Some(id) = attempt.reconnect.as_deref().filter(|_| {
            provider.token_identity() || matches!(provider, DeviceProvider::CodeBuddy(_) | DeviceProvider::Qoder(_) | DeviceProvider::OpenDesignGo)
        }) {
            let row = attempt.expected.as_ref().ok_or(FlowError::Identity)?;
            if row["id"] != id || row["provider"] != provider.name() || row["authType"] != "oauth" {
                return Err(FlowError::NotFound);
            }
            // Preserve provider-specific credentials, including the Nous agent key.
            let mut patch = data;
            let fields = patch.as_object_mut().ok_or(FlowError::Invalid)?;
            fields.remove("allowOverwrite");
            fields.entry("expiresAt").or_insert(Value::Null);
            crate::db::update_provider_connection_if_current(pool, id, &patch, Some(row))
                .await
                .map_err(|err| match err {
                    sqlx::Error::Protocol(reason) if reason == "OAuth account mismatch" => FlowError::Identity,
                    _ => FlowError::Unavailable,
                })?
                .ok_or(FlowError::NotFound)?;
            return Ok(saved_connection(provider, id));
        }
        save(provider, pool, attempt.reconnect.as_deref(), data).await
    }
}
const CONSOLE: &str = "https://opencode.ai/console";
const CONSOLE_VERIFY: &str = "https://opencode.ai/console/device";
const DEFAULT_DEVICE_TTL: u64 = 600;
pub(super) const CONSOLE_CLIENT: &str = "opencode-cli";
pub(super) const CONSOLE_TOKEN: &str = "auth/device/token";
const CONSOLE_AGENT: &str = "opencode/1.18.31";

const KIRO: &str = "kiro";
const BUILDER_START: &str = "https://view.awsapps.com/start";
const AWS_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

struct KiroAttempt {
    owner: [u8; 32],
    reconnect: Option<String>,
    expires: Instant,
    interval: Duration,
    next: Instant,
    code: String,
    registration: Value,
    endpoint: String,
}

fn kiro_region(region: &str) -> Result<&str, FlowError> {
    let region = match region.trim() { "" => "us-east-1", value => value };
    let mut parts = region.split('-');
    let prefix = parts.next().unwrap_or_default();
    let area = parts.next().unwrap_or_default();
    let number = parts.next().unwrap_or_default();
    if region.len() > 63 || prefix.len() != 2 || area.is_empty() || parts.next().is_some()
        || !prefix.bytes().chain(area.bytes()).all(|b| b.is_ascii_lowercase())
        || !(1..=2).contains(&number.len()) || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(FlowError::Invalid);
    }
    Ok(region)
}

fn kiro_start_url(raw: &str, method: &str) -> Result<String, FlowError> {
    let start = raw.trim().trim_end_matches('/');
    if method == "builder-id" && (raw.trim().is_empty() || start == BUILDER_START) {
        return Ok(BUILDER_START.to_owned());
    }
    let tenant = start.strip_prefix("https://").and_then(|s| s.strip_suffix(".awsapps.com/start"))
        .ok_or(FlowError::Invalid)?;
    if method != "idc" || tenant == "view" || tenant.is_empty() || tenant.len() > 63
        || tenant.starts_with('-') || tenant.ends_with('-')
        || !tenant.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(FlowError::Invalid);
    }
    Ok(start.to_owned())
}

impl Sessions {
    pub(crate) fn verify_kiro_builder(row: &Value) -> Result<(), FlowError> {
        if row["provider"] != KIRO || row["authType"] != "oauth"
            || (!row["apiKey"].is_null() && row["apiKey"] != "") || row["isActive"] != true
        {
            return Err(FlowError::Identity);
        }
        builder_registration(row).map(|_| ())
    }

    pub(crate) async fn kiro_start(
        &self, pool: &SqlitePool, owner: [u8; 32], reconnect: Option<String>,
        region: &str, start_url: &str, method: &str,
    ) -> Result<Value, FlowError> {
        let region = kiro_region(region)?;
        let start = kiro_start_url(start_url, method)?;
        check_id(reconnect.as_deref())?;
        if let Some(id) = reconnect.as_deref() {
            crate::db::get_provider_connection_by_id(pool, id).await.map_err(|_| FlowError::Unavailable)?
                .filter(|row| row["provider"] == KIRO && row["authType"] == "oauth"
                    && row["providerSpecificData"]["authMethod"] == method
                    && secret(&row["providerSpecificData"]["kiroAccountBinding"]).is_ok())
                .ok_or(FlowError::Identity)?;
        }
        let client = oauth_client()?;
        let endpoint = format!("https://oidc.{region}.amazonaws.com");
        let registered = request(client.post(format!("{endpoint}/client/register")).json(&json!({
            "clientName":"kiro-oauth-client", "clientType":"public",
            "scopes":["codewhisperer:completions","codewhisperer:analysis","codewhisperer:conversations"],
            "grantTypes":[AWS_GRANT,"refresh_token"],
            "issuerUrl":"https://identitycenter.amazonaws.com/ssoins-722374e8c3c8e6c6"
        })), false).await?;
        let id = secret(&registered["clientId"])?;
        let key = secret(&registered["clientSecret"])?;
        let started = Instant::now();
        let registration_ttl = match (method, &registered["clientSecretExpiresAt"]) {
            ("builder-id", expiry) if !expiry.is_null() => {
                let deadline = expiry.as_i64()
                    .and_then(|t| chrono::DateTime::<chrono::Utc>::from_timestamp(t, 0))
                    .ok_or(FlowError::Upstream)?;
                (deadline - chrono::Utc::now()).to_std().map_err(|_| FlowError::Upstream)?
            }
            _ => Duration::from_secs(LIFETIME),
        };
        let data = request(client.post(format!("{endpoint}/device_authorization")).json(&json!({
            "clientId":id,"clientSecret":key,"startUrl":start
        })), false).await?;
        let code = secret(&data["deviceCode"])?;
        let user = secret(&data["userCode"])?;
        let verify = secret(&data["verificationUri"])?;
        let regional = format!("https://device.sso.{region}.amazonaws.com/");
        if !matches!(verify, "https://device.awsapps.com/" | "https://device.awsapps.com")
            && verify != regional && verify != regional.trim_end_matches('/')
            || code == user || user.len() > 32
            || !user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(FlowError::Upstream);
        }
        let complete = format!("{verify}?user_code={user}");
        if !data["verificationUriComplete"].is_null() && data["verificationUriComplete"] != complete {
            return Err(FlowError::Upstream);
        }
        let ttl = data["expiresIn"].as_u64().filter(|v| *v > 0).ok_or(FlowError::Upstream)?.min(LIFETIME);
        let interval = match &data["interval"] {
            Value::Null => INTERVAL,
            v if v.as_u64() == Some(0) => INTERVAL,
            v => v.as_u64().ok_or(FlowError::Upstream)?,
        };
        let expires = started + Duration::from_secs(ttl).min(registration_ttl);
        let now = Instant::now();
        let remaining = expires.saturating_duration_since(now).as_secs();
        if remaining <= interval { return Err(FlowError::Upstream); }
        let ticket = nonce()?;
        let mut attempt = KiroAttempt {
            owner, reconnect, expires, interval: Duration::from_secs(interval),
            next: now + Duration::from_secs(interval), code: code.to_owned(), endpoint,
            registration: json!({"clientId":id,"clientSecret":key,"startUrl":start,"region":region,
                "authMethod":method,"provider":if method == "idc" { "Enterprise" } else { "Builder ID" }}),
        };
        let mut devices = self.1.lock().map_err(|_| FlowError::Unavailable)?;
        if !devices.available(&ticket, now, MAX_PENDING) { return Err(FlowError::Unavailable); }
        if method == "builder-id" {
            attempt.registration["clientSecretExpiresAt"] = registered["clientSecretExpiresAt"].clone();
        }
        devices.kiro.insert(ticket.clone(), attempt);
        Ok(json!({"device_code":ticket,"user_code":user,"verification_uri":verify,
            "verification_uri_complete":complete,"expires_in":remaining,"interval":interval}))
    }

    pub(crate) async fn kiro_poll(
        self: &Arc<Self>, pool: &SqlitePool, owner: [u8; 32], input: Poll,
    ) -> Result<Value, FlowError> {
        check_id(input.reconnect_connection_id.as_deref())?;
        if input._verifier.is_some() || matches!(input.extra_data, Some(DeviceExtra::Qoder { .. })) {
            return Err(FlowError::Invalid);
        }
        let key = input.device_code;
        let mut rx = {
            let mut devices = self.1.lock().map_err(|_| FlowError::Unavailable)?;
            if let Some(flight) = devices.running.get(&key) {
                if flight.provider != KIRO || flight.owner != owner || flight.result.is_closed()
                    || flight.reconnect != input.reconnect_connection_id {
                    return Err(FlowError::Invalid);
                }
                flight.result.subscribe()
            } else {
                let pending = devices.kiro.get_mut(&key).ok_or(FlowError::Invalid)?;
                if pending.owner != owner || pending.reconnect != input.reconnect_connection_id {
                    return Err(FlowError::Invalid);
                }
                let now = Instant::now();
                if now >= pending.expires {
                    devices.kiro.remove(&key);
                    return Ok(expired());
                }
                if now < pending.next { return Ok(status("authorization_pending", true)); }
                let attempt = devices.kiro.remove(&key).ok_or(FlowError::Invalid)?;
                let (tx, rx) = tokio::sync::watch::channel(None);
                let flight = Arc::new(Flight { provider: KIRO, owner, reconnect: attempt.reconnect.clone(), result: tx });
                devices.running.insert(key.clone(), flight.clone());
                let reservation = Reservation { sessions: self.clone(), key, flight };
                let pool = pool.clone();
                tokio::spawn(async move {
                    let reply = attempt.poll(&pool, &reservation).await;
                    reservation.flight.result.send_replace(Some(reply));
                });
                rx
            }
        };
        let reply = rx.wait_for(Option::is_some).await.map_err(|_| FlowError::Unavailable)?;
        (*reply).clone().ok_or(FlowError::Unavailable)?
    }
}

pub(super) fn kiro_binding(method: &Value, identity: &Value) -> Result<String, FlowError> {
    let issuer = secret(&identity["iss"]).map_err(|_| FlowError::Identity)?;
    let subject = secret(&identity["sub"]).map_err(|_| FlowError::Identity)?;
    let binding = json!([method, issuer, subject]).to_string();
    Ok(base64url(digest(&SHA256, binding.as_bytes()).as_ref()))
}

pub(super) fn builder_registration(row: &Value) -> Result<(&str, &str), FlowError> {
    let extra = &row["providerSpecificData"];
    let expiry = &extra["clientSecretExpiresAt"];
    if extra["authMethod"] != "builder-id" || extra["provider"] != "Builder ID"
        || extra["startUrl"] != BUILDER_START || extra["region"] != "us-east-1"
        || !matches!(extra.get("kiroRefreshPending"), None | Some(Value::Bool(false)))
        || (!expiry.is_null() && expiry.as_i64().is_none_or(|t| t <= chrono::Utc::now().timestamp()))
    {
        return Err(FlowError::Identity);
    }
    let identity = claims(secret(&row["accessToken"])?).ok_or(FlowError::Identity)?;
    if extra["kiroAccountBinding"] != kiro_binding(&extra["authMethod"], &identity)? {
        return Err(FlowError::Identity);
    }
    Ok((secret(&extra["clientId"])?, secret(&extra["clientSecret"])?))
}

impl KiroAttempt {
    async fn poll(mut self, pool: &SqlitePool, reservation: &Reservation) -> Result<Value, FlowError> {
        let flight = &reservation.flight;
        let client = oauth_client()?;
        let builder = client.post(format!("{}/token", self.endpoint)).json(&json!({
            "clientId":self.registration["clientId"], "clientSecret":self.registration["clientSecret"],
            "deviceCode":self.code, "grantType":AWS_GRANT
        }));
        let result = tokio::select! {
            biased;
            _ = flight.result.closed() => return Err(FlowError::Invalid),
            response = tokio::time::timeout_at(self.expires.into(), request(builder, true)) => match response {
                Ok(Ok(value)) => value,
                Ok(Err(_)) => return Ok(status("poll_failed", false)),
                Err(_) => return Ok(expired()),
            },
        };
        let now = Instant::now();
        if now >= self.expires { return Ok(expired()); }
        if let Some(error) = result.get("error") {
            let reason = match error.as_str() {
                Some(reason @ ("authorization_pending" | "slow_down")) => reason,
                Some("expired_token") => return Ok(expired()),
                Some("access_denied") => return Ok(status("access_denied", false)),
                _ => return Ok(status("poll_failed", false)),
            };
            if reason == "slow_down" && self.interval < SLOW_LIMIT {
                self.interval = (self.interval + SLOW_STEP).min(SLOW_LIMIT);
            }
            let interval = self.interval.as_secs().max(result["interval"].as_u64().unwrap_or_default());
            if interval >= self.expires.saturating_duration_since(now).as_secs() { return Ok(expired()); }
            self.interval = Duration::from_secs(interval);
            self.next = now + self.interval;
            let mut devices = reservation.sessions.1.lock().map_err(|_| FlowError::Unavailable)?;
            if !devices.current(&reservation.key, flight) || flight.result.is_closed() {
                return Err(FlowError::Invalid);
            }
            devices.running.remove(&reservation.key);
            devices.kiro.insert(reservation.key.clone(), self);
            let mut reply = status(reason, true);
            reply["interval"] = json!(interval);
            return Ok(reply);
        }
        let access = secret(&result["accessToken"])?;
        let refresh = secret(&result["refreshToken"])?;
        let identity = claims(access).ok_or(FlowError::Identity)?;
        self.registration["kiroAccountBinding"] = json!(kiro_binding(&self.registration["authMethod"], &identity)?);
        if self.registration["authMethod"] == "builder-id" {
            self.registration["kiroRefreshPending"] = json!(false);
        }
        if !result["profileArn"].is_null() {
            self.registration["profileArn"] = json!(secret(&result["profileArn"])?);
        }
        let address = ["email", "preferred_username", "sub"].iter().find_map(|key| email(&identity[*key]));
        let mut data = json!({"provider":KIRO,"authType":"oauth","testStatus":"active",
            "accessToken":access,"refreshToken":refresh,"email":address,"providerSpecificData":self.registration});
        set_expiry(&mut data, Some(result["expiresIn"].as_i64().ok_or(FlowError::Upstream)?), chrono::Utc::now())?;
        {
            let devices = reservation.sessions.1.lock().map_err(|_| FlowError::Unavailable)?;
            if !devices.current(&reservation.key, flight) || flight.result.is_closed() {
                return Err(FlowError::Invalid);
            }
            if Instant::now() >= self.expires { return Ok(expired()); }
        }
        let saved = crate::db::save_kiro_social(pool, &data, self.reconnect.as_deref()).await
            .map_err(|_| FlowError::Unavailable)?.ok_or(FlowError::Identity)?;
        let id = saved["id"].as_str().filter(|id| valid_id(id)).ok_or(FlowError::Unavailable)?;
        Ok(json!({"success":true,"connection":{"id":id,"provider":KIRO,"email":saved["email"]}}))
    }
}

pub(super) fn console_post(client: &Client, path: &'static str) -> RequestBuilder {
    client
        .post(format!("{CONSOLE}/{path}"))
        .header("User-Agent", CONSOLE_AGENT)
        .timeout(Duration::from_secs(20))
}

// JS (absoluteUrl in opencode-console.js/opendesign.js, or a straight passthrough in
// github.js/nous.js/kimi.js) just resolves whatever the upstream sends against the known
// provider host and trusts it outright — no exact path/query shape is enforced. Only the
// origin is still checked here, to stop a compromised upstream from redirecting the user's
// browser to a different domain while riding on this app's device-code trust.
fn resolve_verification_uri(body: &Value, key: &str, base: &Url) -> Result<Option<String>, FlowError> {
    if body[key].is_null() {
        return Ok(None);
    }
    let raw = body[key].as_str().ok_or(FlowError::Upstream)?.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let url = base.join(raw).map_err(|_| FlowError::Upstream)?;
    if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
        tracing::warn!(target: "OAUTH", "Unexpected device verification origin");
        return Err(FlowError::Upstream);
    }
    Ok(Some(url.to_string()))
}

fn normalize_verification(body: &mut Value, expected: &str, console: bool) -> Result<(), FlowError> {
    if !body.is_object() { return Err(FlowError::Upstream); }
    let user = body["user_code"].as_str().unwrap_or_default().trim().to_owned();
    let base = Url::parse(expected).map_err(|_| FlowError::Upstream)?;
    let verification_uri = resolve_verification_uri(body, "verification_uri", &base)?;
    let verification_uri_complete = resolve_verification_uri(body, "verification_uri_complete", &base)?;
    if verification_uri.is_none() && verification_uri_complete.is_none() && expected != KIMI_VERIFY {
        return Err(FlowError::Upstream);
    }
    body["user_code"] = json!(user);
    body["verification_uri"] = json!(verification_uri.unwrap_or_else(|| expected.to_owned()));
    match verification_uri_complete.or_else(|| console.then(|| expected.to_owned())) {
        Some(link) => body["verification_uri_complete"] = json!(link),
        None => {
            if let Some(fields) = body.as_object_mut() {
                fields.remove("verification_uri_complete");
            }
        }
    }
    for (key, default) in [("expires_in", DEFAULT_DEVICE_TTL), ("interval", INTERVAL)] {
        if !console && body[key].is_null() { continue; }
        let n = match &body[key] {
            Value::Null => default,
            Value::String(s) if s.trim().is_empty() => default,
            Value::String(s) => s.trim().parse::<u64>().map_err(|_| FlowError::Upstream)?,
            n => n.as_u64().ok_or(FlowError::Upstream)?,
        };
        body[key] = json!(if n == 0 { default } else { n });
    }
    Ok(())
}

async fn console_profile(client: &Client, access: &str, tokens: &Value, data: &mut Value) {
    let fetch = |path: &'static str| {
        request(
            client
                .get(format!("{CONSOLE}/api/{path}"))
                .header("User-Agent", CONSOLE_AGENT)
                .bearer_auth(access)
                .timeout(Duration::from_secs(10)),
            false,
        )
    };
    let (user, orgs) = tokio::join!(fetch("user"), fetch("orgs"));
    let mut meta = json!({"authMethod":"oauth","server":CONSOLE});
    if let Ok(user) = user {
        if let Some(id) = user["id"].as_str().filter(|id| valid_id(id)) {
            meta["accountId"] = json!(id);
        }
        if let Some(address) = email(&user["email"]) {
            data["email"] = json!(address);
        }
    }
    if let Ok(Value::Array(orgs)) = orgs {
        let mut list = orgs
            .iter()
            .filter(|org| org["id"].as_str().is_some_and(valid_id));
        let selected = if tokens["org_id"].is_null() {
            list.min_by_key(|org| (org["name"].as_str().unwrap_or_default(), org["id"].as_str()))
        } else {
            list.find(|org| org["id"] == tokens["org_id"])
        };
        if let Some(org) = selected {
            meta["orgId"] = org["id"].clone();
            if let Some(name) = org["name"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            {
                meta["orgName"] = json!(name);
            }
        }
    }
    data["providerSpecificData"] = meta;
}

pub(super) async fn nous_credentials(
    client: &Client,
    access: &str,
    tokens: &Value,
    data: &mut Value,
) -> Result<(), FlowError> {
    if !tokens["scope"].is_null() {
        let scope = tokens["scope"]
            .as_str()
            .filter(|s| s.len() <= MAX_CODE && !s.chars().any(char::is_control))
            .ok_or(FlowError::Upstream)?;
        data["scope"] = json!(scope);
    }
    data["providerSpecificData"] = json!({"inferenceBaseUrl":NOUS_INFERENCE});
    // The portal accepts the access token when optional agent-key minting fails.
    data["apiKey"] = json!(access);
    let mint = super::refresh::routed(client.post(NOUS_AGENT)).await?
        .bearer_auth(access)
        .json(&json!({"min_ttl_seconds":NOUS_MIN_TTL_SECONDS}));
    let Ok(agent) = request(mint, false).await else {
        return Ok(());
    };
    let Ok(key) = secret(&agent["api_key"]) else {
        return Ok(());
    };
    data["apiKey"] = json!(key);
    for (source, target) in [
        ("key_id", "agentKeyId"),
        ("expires_at", "agentKeyExpiresAt"),
    ] {
        let value = &agent[source];
        if value.is_u64() || secret(value).is_ok() {
            data["providerSpecificData"][target] = value.clone();
        }
    }
    Ok(())
}

fn console_identity(meta: &Value) -> Result<(&str, &str), FlowError> {
    if meta["server"] != CONSOLE || meta["authMethod"] != "oauth" {
        return Err(FlowError::Identity);
    }
    let account = meta["accountId"].as_str().filter(|s| valid_id(s)).ok_or(FlowError::Identity)?;
    let org = meta["orgId"].as_str().filter(|s| valid_id(s)).ok_or(FlowError::Identity)?;
    Ok((account, org))
}

pub(super) async fn save(
    provider: DeviceProvider,
    pool: &SqlitePool,
    reconnect: Option<&str>,
    data: Value,
) -> Result<Value, FlowError> {
    let id = if let Some(id) = reconnect {
        if provider == DeviceProvider::Github {
            github::reconnect(pool, id, data).await?;
        } else {
            return Err(FlowError::Identity);
        }
        id.to_owned()
    } else {
        let saved = crate::db::create_provider_connection(pool, &data)
            .await
            .map_err(|_| FlowError::Unavailable)?;
        saved["id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or(FlowError::Unavailable)?
            .to_owned()
    };
    Ok(saved_connection(provider, &id))
}
fn saved_connection(provider: DeviceProvider, id: &str) -> Value {
    json!({"success":true,"connection":{"id":id,"provider":provider.name()}})
}
#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (Devices, Instant) {
        let mut d = Devices::default();
        let now = Instant::now();
        assert!(d.insert(
            "sample".into(),
            Attempt {
                provider: DeviceProvider::Github,
                device_id: None,
                proof: None,
                owner: [1; 32],
                code: "synthetic".into(),
                expires: now + Duration::from_secs(60),
                next: now + SLOW_STEP,
                interval: SLOW_STEP,
                reconnect: None,
                bound: false,
                expected: None,
            },
            now,
            1
        ));
        (d, now)
    }
    #[test]
    fn ownership_throttle_and_replay() {
        let (mut d, t) = setup();
        let id = Some("a".to_string());
        assert!(matches!(
            d.take(DeviceProvider::Github, "sample", [2; 32], None, t),
            Decision::Invalid
        ));
        assert!(matches!(
            d.take(DeviceProvider::Github, "sample", [1; 32], id.clone(), t),
            Decision::Wait
        ));
        assert!(matches!(
            d.take(
                DeviceProvider::Github,
                "sample",
                [1; 32],
                None,
                t + SLOW_STEP
            ),
            Decision::Invalid
        ));
        let Decision::Send(mut a) = d.take(
            DeviceProvider::Github,
            "sample",
            [1; 32],
            id.clone(),
            t + SLOW_STEP,
        ) else {
            panic!()
        };
        assert_eq!(a.code, "synthetic");
        assert!(matches!(
            d.take(DeviceProvider::Github, "sample", [1; 32], id, t + SLOW_STEP),
            Decision::Invalid
        ));
        a.reschedule(t, false, 0);
        assert_eq!(a.next, t + SLOW_STEP);
        a.reschedule(t, true, 0);
        assert_eq!(a.next, t + SLOW_STEP * 2);
        a.reschedule(t, true, 20);
        assert_eq!(a.next, t + SLOW_STEP * 4);
    }
    #[test]
    fn deadline_is_exclusive() {
        let (mut d, t) = setup();
        assert!(matches!(
            d.take(
                DeviceProvider::Github,
                "sample",
                [1; 32],
                None,
                t + Duration::from_secs(60)
            ),
            Decision::Expired
        ));
        assert!(matches!(
            d.take(DeviceProvider::Github, "sample", [1; 32], None, t),
            Decision::Invalid
        ));
    }

    #[test]
    fn kimi_defaults_null_or_zero_poll_interval_only_for_kimi() {
        let sessions = Sessions::default();
        for interval in [Value::Null, json!(0)] {
            for provider in [
                DeviceProvider::Kimi,
                DeviceProvider::Github,
                DeviceProvider::Nous,
            ] {
                let (id, uri) = match provider {
                    DeviceProvider::Kimi => (Some(Uuid::new_v4()), KIMI_VERIFY),
                    DeviceProvider::Github => (None, github::VERIFY),
                    DeviceProvider::Nous => (None, NOUS_VERIFY),
                    DeviceProvider::GrokCli
                    | DeviceProvider::Muse
                    | DeviceProvider::KiloCode
                    | DeviceProvider::Glm
                    | DeviceProvider::CodeBuddy(_)
                    | DeviceProvider::Qoder(_)
                    | DeviceProvider::OpenDesignGo
                    | DeviceProvider::MiniMax(_)
                    | DeviceProvider::OpenCodeGo
                    | DeviceProvider::OpenCodeZen => unreachable!(),
                };
                let result = sessions.register_device(
                    provider,
                    id,
                    [1; 32],
                    None,
                    Instant::now(),
                    json!({"user_code":"TEST", "device_code":"sample", "expires_in":90,
                        "verification_uri":uri, "interval":interval}),
                );
                match provider {
                    DeviceProvider::Kimi => assert_eq!(result.unwrap()["interval"], INTERVAL),
                    _ => {
                        assert!(matches!(result, Err(FlowError::Upstream)))
                    }
                }
            }
        }
    }

    #[test]
    fn kimi_rejects_untrusted_metadata_and_links() {
        assert!(
            serde_json::from_value::<Poll>(json!({"deviceCode":"sample","extraData":{}})).is_ok()
        );
        for input in [
            json!({"deviceCode":"sample","extraData":{"_kimiDeviceId":"fake"}}),
            json!({"deviceCode":"sample","scope":"admin"}),
            json!({"deviceCode":"sample","allowOverwrite":true}),
        ] {
            assert!(serde_json::from_value::<Poll>(input).is_err());
        }
        let sessions = Sessions::default();
        for (field, value) in [
            (
                "verification_uri",
                json!("https://www.kimi.com.example.org/code/authorize_device"),
            ),
            (
                "verification_uri_complete",
                json!(format!("{KIMI_VERIFY}?user_code=OTHER")),
            ),
            ("user_code", json!("TEST&next=other")),
            ("expires_in", json!(0)),
            ("interval", json!(90)),
        ] {
            let mut body = json!({"user_code":"TEST","device_code":"private","expires_in":90});
            body[field] = value;
            assert!(
                sessions
                    .register_device(
                        DeviceProvider::Kimi,
                        Some(Uuid::new_v4()),
                        [1; 32],
                        None,
                        Instant::now(),
                        body
                    )
                    .is_err()
            );
        }
    }
    #[tokio::test]
    async fn kimi_alias_keeps_server_identity_and_private_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let sessions = Sessions::default();
        let owner = [2; 32];
        let client = oauth_client().unwrap();
        let kind = DeviceProvider::parse("kimi-coding").unwrap();
        assert_eq!(Some(kind), DeviceProvider::parse("kimi"));
        let (start, StartData::Standard(id)) = kind.start(&client).unwrap() else {
            unreachable!()
        };
        let (_, StartData::Standard(next)) = kind.start(&client).unwrap() else {
            unreachable!()
        };
        assert_ne!(id, next);
        let device = id.unwrap().to_string();
        let start = start.build().unwrap();
        assert_eq!(start.url().as_str(), KIMI_START);
        assert_eq!(start.headers()["x-msh-device-id"], device.as_str());
        assert_eq!(
            start.body().unwrap().as_bytes().unwrap(),
            format!("client_id={KIMI_CLIENT}").as_bytes()
        );
        let out = sessions
            .register_device(
                kind,
                id,
                owner,
                None,
                Instant::now(),
                json!({"user_code":"TEST","device_code":"private-code","expires_in":90}),
            )
            .unwrap();
        assert_eq!(
            out["verification_uri_complete"],
            format!("{KIMI_VERIFY}?user_code=TEST")
        );
        assert!(!out.to_string().contains(device.as_str()));
        assert!(!out.to_string().contains("private"));
        let key = out["device_code"].as_str().unwrap();
        let take = |provider, target| {
            sessions.1.lock().unwrap().take(
                provider,
                key,
                owner,
                target,
                Instant::now() + Duration::from_secs(30),
            )
        };
        assert!(matches!(
            take(DeviceProvider::Github, None),
            Decision::Invalid
        ));
        assert!(matches!(
            take(kind, Some("existing".into())),
            Decision::Invalid
        ));
        let Decision::Send(a) = take(kind, None) else {
            panic!()
        };
        let pending = sessions
            .resolve(
                &pool,
                &client,
                key.into(),
                a,
                json!({"error":"slow_down","error_description":"private"}),
            )
            .await
            .unwrap();
        assert_eq!(pending["pending"], true);
        assert!(!pending.to_string().contains("private"));
        let Decision::Send(a) = take(kind, None) else {
            panic!()
        };
        let poll = a.poll(&client).unwrap().build().unwrap();
        assert_eq!(poll.url().as_str(), KIMI_TOKEN);
        assert_eq!(poll.headers()["x-msh-device-id"], device.as_str());
        let reply = sessions.resolve(&pool,&client,key.into(),a,json!({"access_token":"private-access","refresh_token":"private-refresh","expires_in":3600,"_kimiDeviceId":"fake"})).await.unwrap();
        let saved = reply["connection"]["id"].as_str().unwrap();
        assert_eq!(
            reply,
            json!({"success":true,"connection":{"id":saved,"provider":"kimi"}})
        );
        assert!(matches!(take(kind, None), Decision::Invalid));
        let row = crate::db::get_provider_connection_by_id(&pool, saved)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            row["providerSpecificData"],
            json!({"authMethod":"device_code","deviceId":device})
        );
        assert_eq!(row["refreshToken"], "private-refresh");
        assert_eq!(row["accessToken"], "private-access");
        assert!(row["expiresAt"].is_string());
    }
}
