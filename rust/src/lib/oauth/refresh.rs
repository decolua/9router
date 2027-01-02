use super::*;
use chrono::Utc;
use device::secret;
use sqlx::SqlitePool;
use futures_util::{FutureExt, StreamExt, future::BoxFuture, stream::FuturesUnordered};
use std::sync::{Arc, LazyLock};
use tokio::sync::{Mutex as AsyncMutex, OnceCell, mpsc, oneshot};

const BUFFER: i64 = 5 * 60 * 1000;
const CODEX_MAX_AGE: i64 = 8 * 24 * 60 * 60 * 1000;
const CHATGPT_TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const CHATGPT_RESOURCE: &str = "https://api.openai.com/v1";
const COPILOT_CACHE: &str = "copilot";
const RESULT_TTL: Duration = Duration::from_secs(10);
const LONG_TIMEOUT: Duration = Duration::from_secs(30);
type Fingerprint = [u8; 32];
#[derive(Default)]
struct State {
    completed: Option<Completion>,
}
struct Completion {
    at: Instant,
    before: Fingerprint,
    after: Fingerprint,
    outcome: Result<bool, AttemptError>,
}
type Gate = AsyncMutex<State>;
type CacheKey = (String, Fingerprint);
type Flight = OnceCell<(Instant, Option<Fingerprint>, Result<Grant, FlowError>)>;
static RESULTS: LazyLock<Mutex<HashMap<CacheKey, Arc<Flight>>>> = LazyLock::new(Default::default);

pub(super) enum Grant {
    Tokens(Value),
    NotSent,
    Rejected,
    Reauthorize,
}

pub(super) fn fingerprint(bytes: &[u8]) -> Fingerprint {
    let mut key = [0; 32];
    key.copy_from_slice(digest(&SHA256, bytes).as_ref());
    key
}

fn refresh_provider(row: &Value) -> Result<&str, FlowError> {
    match row["provider"].as_str().ok_or(FlowError::Invalid)? {
        "grok-cli" | "gcli" => Ok(Provider::Xai.name()),
        name => Ok(name),
    }
}

fn group(name: &str) -> &str {
    match name {
        "kimi-coding" => "kimi",
        "clinepass" => "cline",
        "opencode-go" | "opencode-zen" => "opencode-console",
        _ => name,
    }
}

fn reusable(name: &str, at: Instant, result: &Result<Grant, FlowError>) -> bool {
    match result {
        Ok(Grant::NotSent) => false,
        Ok(Grant::Tokens(_)) if matches!(name, "gemini-cli" | "antigravity") => at.elapsed() < LONG_TIMEOUT * 2,
        // Retain only the fingerprint and failure if a grant may have been consumed. Google
        // refresh tokens are reusable, so a transient failure only coalesces a burst and then
        // expires; a verified identity mismatch is stable and stays cached until reconnect.
        Err(FlowError::Identity) => name != COPILOT_CACHE,
        Err(_) if matches!(name, "gemini-cli" | "antigravity") => at.elapsed() < RESULT_TTL,
        Err(_) | Ok(Grant::Reauthorize) => name != COPILOT_CACHE,
        // Rejected also carries transient upstream statuses (5xx/408/429): the short TTL coalesces
        // a burst on one submission, then expires so a later attempt can retry instead of wedging.
        Ok(_) => at.elapsed() < RESULT_TTL,
    }
}

async fn shared(
    name: &str,
    token: &str,
    binding: Option<Fingerprint>,
    request: impl std::future::Future<Output = Result<Grant, FlowError>>,
) -> Result<Value, AttemptError> {
    let key = (group(name).to_owned(), fingerprint(token.as_bytes()));
    let flight = {
        let mut results = RESULTS.lock().map_err(|_| FlowError::Unavailable)?;
        results.retain(|(name, _), cell| match cell.get() {
            Some((at, _, result)) => reusable(name, *at, result),
            None => Arc::strong_count(cell) > 1,
        });
        results.entry(key).or_default().clone()
    };
    let (_, owner, result) = flight
        .get_or_init(|| async {
            let result = request.await;
            (Instant::now(), binding, result)
        })
        .await;
    if *owner != binding {
        return Err(RefreshError::Conflict.into());
    }
    match result.as_ref().map_err(Clone::clone)? {
        Grant::Tokens(value) => Ok(value.clone()),
        Grant::Rejected => Err(FlowError::Upstream.into()),
        Grant::NotSent => Err(AttemptError::Retryable),
        Grant::Reauthorize => Err(RefreshError::Reauthorize.into()),
    }
}
type Connection = (String, String);
static GATES: LazyLock<Mutex<HashMap<Connection, Arc<Gate>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

type Job = BoxFuture<'static, ()>;
struct Worker {
    pool: SqlitePool,
    sender: mpsc::Sender<Job>,
    stop: tokio_util::sync::CancellationToken,
}
static WORKERS: Mutex<Vec<Arc<Worker>>> = Mutex::new(Vec::new());

struct Registration(Arc<Worker>);

impl Drop for Registration {
    fn drop(&mut self) {
        let mut workers = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
        workers.retain(|worker| !Arc::ptr_eq(worker, &self.0));
        if workers.is_empty() {
            RESULTS.lock().unwrap_or_else(|e| e.into_inner()).clear();
            GATES.lock().unwrap_or_else(|e| e.into_inner()).clear();
            return;
        }
        drop(workers);
        prune();
    }
}

fn prune() {
    GATES.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, gate| {
        Arc::strong_count(gate) > 1 || gate.try_lock().is_ok_and(|state| {
            state.completed.as_ref().is_some_and(|done| done.at.elapsed() < RESULT_TTL)
        })
    });
    RESULTS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(name, _), cell| {
        Arc::strong_count(cell) > 1 || cell.get().is_some_and(|(at, _, result)| {
            reusable(name, *at, result)
        })
    });
}

impl crate::lib::auth::AuthState {
    // Allow sequential grants, identity checks and conditional database writes.
    pub const OAUTH_DRAIN_LIMIT: Duration = Duration::from_secs(120);

    pub(crate) fn start_oauth_worker(
        &self,
        stop: tokio_util::sync::CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let (sender, mut jobs) = mpsc::channel::<Job>(MAX_PENDING);
        let registration = Registration(Arc::new(Worker {
            pool: self.pool.clone(), sender, stop: stop.clone(),
        }));
        WORKERS.lock().unwrap_or_else(|e| e.into_inner()).push(registration.0.clone());
        tokio::spawn(async move {
            let _registration = registration;
            let mut pending = FuturesUnordered::new();
            let mut tick = tokio::time::interval(RESULT_TTL);
            loop {
                tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    _ = tick.tick() => prune(),
                    _ = pending.next(), if !pending.is_empty() => (),
                    job = jobs.recv(), if pending.len() < MAX_PENDING => match job {
                        Some(job) => pending.push(job),
                        None => break,
                    },
                }
            }
            drop(jobs);
            while pending.next().await.is_some() {}
        })
    }
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum RefreshError {
    #[error("OAuth login required")]
    Reauthorize,
    #[error("OAuth connection changed")]
    Conflict,
    #[error(transparent)]
    Flow(#[from] FlowError),
}

#[derive(Clone)]
enum AttemptError {
    Retryable,
    Stop(RefreshError),
}

impl From<RefreshError> for AttemptError {
    fn from(error: RefreshError) -> Self {
        Self::Stop(error)
    }
}

impl From<FlowError> for AttemptError {
    fn from(error: FlowError) -> Self {
        Self::Stop(error.into())
    }
}

pub(super) fn time(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(if n < 1_000_000_000_000 {
            n.saturating_mul(1000)
        } else {
            n
        });
    }
    chrono::DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn access_expiry(row: &Value) -> Option<i64> {
    time(&row["expiresAt"]).or_else(|| time(&row["tokenExpiresAt"]))
}

fn refresh_lead(row: &Value) -> i64 {
    match row["provider"].as_str() {
        Some("claude") => 4 * 60 * 60 * 1000,
        Some("codex" | minimax::CN | minimax::GLOBAL) => 10 * 60 * 1000,
        _ => BUFFER,
    }
}

fn due(row: &Value, now: i64) -> bool {
    if access_expiry(row).is_some_and(|t| t < now + refresh_lead(row)) {
        return true;
    }
    row["provider"] == "codex"
        && [
            &row["lastRefreshAt"],
            &row["lastRefresh"],
            &row["providerSpecificData"]["lastRefreshAt"],
        ]
        .into_iter()
        .find(|v| !v.is_null())
        .and_then(time)
        .is_none_or(|t| t <= now - CODEX_MAX_AGE)
}

const BACKGROUND_LEAD_MS: i64 = 30 * 60 * 1000;
const INITIAL_DELAY: Duration = Duration::from_secs(10);
const REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);
const GOOGLE_JITTER_MS: u64 = 4000;

fn background_enabled() -> bool {
    use std::env::{var, var_os};
    !cfg!(test)
        && var_os("RUST_TEST_THREADS").is_none()
        && !var("NODE_ENV").is_ok_and(|v| v.eq_ignore_ascii_case("test"))
        && !matches!(var("NEXT_PHASE").as_deref(),
            Ok("phase-production-build" | "phase-export" | "phase-test" | "phase-static"))
        && var("NEXT_RUNTIME").as_deref() != Ok("edge")
        && !["DISABLE_BACKGROUND_TOKEN_REFRESH", "CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"]
            .into_iter().any(|key| var_os(key).is_some_and(|v| {
                v.to_str().is_none_or(|v| matches!(v.trim().to_ascii_lowercase().as_str(),
                    "true" | "1" | "on" | "yes"))
            }))
}

fn background_delay(sensitive: bool) -> Duration {
    let (key, default_ms, jitter) = if sensitive {
        let random = uuid::Uuid::new_v4().as_u128() as u64;
        ("BG_REFRESH_GOOGLE_DELAY_MS", 12_000, random % GOOGLE_JITTER_MS)
    } else {
        ("BG_REFRESH_DELAY_MS", 1_500, 200)
    };
    let base = std::env::var(key).ok().and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|v| *v > 0).unwrap_or(default_ms);
    Duration::from_millis(u64::from(base) + jitter)
}

async fn background_tick(pool: &SqlitePool) {
    if !background_enabled() {
        return;
    }
    let Ok(rows) = crate::db::get_provider_connections(pool, None, Some(true)).await else {
        tracing::warn!("Background OAuth scan failed");
        return;
    };
    let now = Utc::now().timestamp_millis();
    let mut pending = rows.into_iter().filter(|row| {
        row["authType"] == "oauth" && row["isActive"] == true
            && secret(&row["refreshToken"]).is_ok()
            && access_expiry(row).is_some_and(|t| t < now + BACKGROUND_LEAD_MS.max(refresh_lead(row)))
    }).peekable();
    while let Some(row) = pending.next() {
        let sensitive = matches!(row["provider"].as_str(), Some("antigravity" | "gemini-cli"));
        if check_once(pool, &row, true, true).await.is_err() {
            tracing::warn!("Background OAuth refresh failed");
        }
        if pending.peek().is_some() {
            tokio::time::sleep(background_delay(sensitive)).await;
        }
    }
}

impl crate::lib::auth::AuthState {
    pub fn start_background_token_refresh(
        &self,
        stop: tokio_util::sync::CancellationToken,
    ) -> Option<tokio::task::JoinHandle<()>> {
        static RUNNING: AsyncMutex<()> = AsyncMutex::const_new(());
        if !background_enabled() || stop.is_cancelled() {
            return None;
        }
        let guard = RUNNING.try_lock().ok()?;
        let pool = self.pool.clone();
        Some(tokio::spawn(async move {
            let _guard = guard;
            let schedule = async {
                let start = tokio::time::Instant::now();
                tokio::time::sleep(INITIAL_DELAY).await;
                loop {
                    background_tick(&pool).await;
                    // Discard deadlines crossed during a long scan without shifting the cadence.
                    let period = REFRESH_INTERVAL.as_secs();
                    let next = (start.elapsed().as_secs() / period + 1) * period;
                    tokio::time::sleep_until(start + Duration::from_secs(next)).await;
                }
            };
            tokio::select! {
                biased;
                _ = stop.cancelled() => (),
                _ = schedule => (),
            }
        }))
    }
}

fn chatgpt_client(row: &Value) -> Result<&str, FlowError> {
    row["providerSpecificData"]["clientId"].as_str()
        .filter(|id| valid_id(id) && id.strip_prefix("oaiapp_").is_some_and(|s| !s.is_empty()))
        .ok_or(FlowError::Invalid)
}

fn builder(
    client: &reqwest::Client,
    row: &Value,
    token: &str,
) -> Result<reqwest::RequestBuilder, FlowError> {
    let fields = |id: &'static str| {
        [
            ("grant_type", "refresh_token"),
            ("refresh_token", token),
            ("client_id", id),
        ]
    };
    let name = refresh_provider(row)?;
    if name == "cursor" {
        return super::cursor::request(client, row, token);
    }
    if name == Provider::Xai.name() {
        return Ok(client
            .post(Provider::Xai.token_url())
            .form(&fields(Provider::Xai.client_id())));
    }
    if name == "chatgpt" {
        return Ok(client.post(CHATGPT_TOKEN).timeout(LONG_TIMEOUT).form(&[
            ("grant_type", "refresh_token"), ("client_id", chatgpt_client(row)?),
            ("refresh_token", token), ("resource", CHATGPT_RESOURCE),
        ]));
    }
    if let Some(kind) = DeviceProvider::parse(name) {
        return Ok(match kind {
            // Grok CLI is normalized to xAI before device dispatch.
            DeviceProvider::GrokCli => return Err(FlowError::Invalid),
            DeviceProvider::CodeBuddy(_) => {
                let (domain, agent) = match name {
                    "codebuddy-cn" => ("copilot.tencent.com", "CLI/2.63.2 CodeBuddy/2.63.2"),
                    "codebuddy-intl" => ("www.codebuddy.ai", "IDE/2.63.2 CodeBuddy/2.63.2"),
                    _ => return Err(FlowError::Invalid),
                };
                let mut header = reqwest::header::HeaderValue::from_str(token)
                    .map_err(|_| FlowError::Invalid)?;
                header.set_sensitive(true);
                client.post(format!("https://{domain}/v2/plugin/auth/token/refresh"))
                    .header("User-Agent", agent)
                    .header("X-Requested-With", "XMLHttpRequest")
                    .header("X-Domain", domain)
                    .header("X-Refresh-Token", header)
                    .header("X-Auth-Refresh-Source", "plugin")
                    .header("X-Product", "SaaS").json(&json!({}))
            }
            DeviceProvider::Qoder(_) | DeviceProvider::OpenDesignGo
            | DeviceProvider::Muse | DeviceProvider::Glm | DeviceProvider::KiloCode => return Err(FlowError::Invalid),
            DeviceProvider::MiniMax(site) => site.refresh(client, token),
            DeviceProvider::Github => client.post(github::TOKEN).form(&fields(github::CLIENT)),
            DeviceProvider::Kimi => {
                let id = row["providerSpecificData"]["deviceId"]
                    .as_str()
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                    .ok_or(FlowError::Invalid)?;
                device::kimi_request(client, device::KIMI_TOKEN, id)
                    .form(&fields(device::KIMI_CLIENT))
            }
            DeviceProvider::OpenCodeGo | DeviceProvider::OpenCodeZen => {
                let body = fields(device::CONSOLE_CLIENT)
                    .into_iter()
                    .collect::<HashMap<_, _>>();
                device::console_post(client, device::CONSOLE_TOKEN)
                    .timeout(LONG_TIMEOUT)
                    .json(&body)
            }
            DeviceProvider::Nous => {
                let mut header = reqwest::header::HeaderValue::from_str(token)
                    .map_err(|_| FlowError::Invalid)?;
                header.set_sensitive(true);
                client
                    .post(device::NOUS_TOKEN)
                    .timeout(LONG_TIMEOUT)
                    .header("x-nous-refresh-token", header)
                    .form(&fields(device::NOUS_CLIENT))
            }
        });
    }
    let provider = match name {
        "cline" | "clinepass" => return Ok(client.post("https://api.cline.bot/api/v1/auth/refresh")
            .json(&json!({"refreshToken": token, "grantType":"refresh_token", "clientType":cline::CLIENT}))),
        "antigravity" => return google::form(client, Provider::Antigravity, &fields(antigravity::CLIENT)),
        "gemini-cli" => return google::form(client, Provider::Gemini, &fields(Provider::Gemini.client_id())),
        "claude" => Provider::Claude,
        "codex" => Provider::Codex,
        _ => return Err(FlowError::Invalid),
    };
    Ok(client.post(provider.token_url()).json(
        &fields(provider.client_id())
            .into_iter()
            .collect::<HashMap<_, _>>(),
    ))
}

async fn exchange(
    client: &reqwest::Client,
    name: &str,
    request: reqwest::RequestBuilder,
) -> Result<Grant, FlowError> {
    // Only connection establishment failures prove the grant was not submitted.
    let response = match request.header("Accept", "application/json").send().await {
        Ok(response) => response,
        Err(error) if error.is_connect() => return Ok(Grant::NotSent),
        Err(_) => return Err(FlowError::Upstream),
    };
    let status = response.status();
    // Transient statuses never prove the grant was revoked, even if the body echoes a code.
    // Cache them as a rejection for the short TTL: callers coalesce on that flight instead of
    // resubmitting a rotating token in a burst, and a later attempt can still recover.
    if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
        return Ok(Grant::Rejected);
    }
    let bytes = bounded_body(response).await?;
    let mut result: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if !status.is_success() || !result["error"].is_null() {
        let code = result["error"].as_str()
            .or_else(|| result["error"]["code"].as_str())
            .or_else(|| result["error"]["type"].as_str())
            .or_else(|| result["error_code"].as_str());
        let permanent = match name {
            "claude" => matches!(status.as_u16(), 400 | 401 | 403) && matches!(code,
                Some("invalid_grant" | "invalid_refresh_token" | "refresh_token_expired"
                    | "refresh_token_reused" | "refresh_token_invalidated" | "refresh_token_revoked")),
            "chatgpt" => matches!(code, Some("invalid_grant" | "invalid_refresh_token"
                | "token_expired" | "refresh_token_expired" | "refresh_token_invalidated"
                | "refresh_token_reused" | "invalid_client")),
            "xai" => matches!(
                code,
                Some("invalid_grant" | "invalid_request")
            ),
            "codex" => {
                let text = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
                [
                    "invalid_grant",
                    "refresh_token_expired",
                    "refresh_token_reused",
                    "refresh_token_invalidated",
                    "unrecoverable_refresh_error",
                ]
                .iter()
                .any(|marker| text.contains(*marker))
                    || result["error"] == "invalid_request"
                    || result["error"]["code"] == "invalid_request"
            }
            "antigravity" | "gemini-cli" => {
                matches!(status.as_u16(), 400 | 401) && result["error"] == "invalid_grant"
            }
            minimax::CN | minimax::GLOBAL | "opencode-go" | "opencode-zen" => {
                status.as_u16() == 400 && result["error"] == "invalid_grant"
            }
            _ => false,
        };
        return Ok(if permanent {
            Grant::Reauthorize
        } else {
            Grant::Rejected
        });
    }
    let now = Utc::now();
    if matches!(name, "codebuddy-cn" | "codebuddy-intl") {
        if result["code"] != 0 {
            return Ok(Grant::Rejected);
        }
        let data = &result["data"];
        result = json!({"access_token":data["accessToken"],"refresh_token":data["refreshToken"],
            "expires_in":data["expiresIn"]});
    }
    if group(name) == "cline" {
        let body = result
            .get("data")
            .filter(|data| !data.is_null())
            .unwrap_or(&result);
        let seconds = cline::lifetime(body, now.timestamp_millis())?.max(1);
        result = json!({"access_token":body["accessToken"],"refresh_token":body["refreshToken"],"expires_in":seconds});
    }
    if name == "cursor" {
        super::cursor::normalize(&mut result, now.timestamp())?;
    }
    if secret(&result["access_token"]).is_err() {
        return Err(FlowError::Upstream);
    }
    let tokens: Tokens = serde_json::from_value(result.clone()).map_err(|_| FlowError::Upstream)?;
    if name == "antigravity" {
        antigravity::validate_expiry(tokens.expires_in)?;
    }
    let access = secret(&result["access_token"])?;
    if tokens
        .token_type
        .as_deref()
        .is_some_and(|s| !s.eq_ignore_ascii_case("bearer"))
    {
        return Err(FlowError::Upstream);
    }
    let mut patch = json!({"accessToken":access,
        "lastRefreshAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    set_expiry(&mut patch, tokens.expires_in, now)?;
    if tokens
        .refresh_token
        .as_deref()
        .is_some_and(|s| !s.is_empty())
    {
        patch["refreshToken"] = json!(secret(&result["refresh_token"])?);
    }
    if name == "claude" && tokens.refresh_token_expires_in.is_some() {
        google::refresh_expiry(&mut patch, tokens.refresh_token_expires_in, now)?;
    }
    if matches!(name, "antigravity" | "gemini-cli") {
        if tokens.expires_in.is_none() {
            return Err(FlowError::Upstream);
        }
        if tokens.refresh_token_expires_in.is_some() {
            google::refresh_expiry(&mut patch, tokens.refresh_token_expires_in, now)?;
        }
    }
    if name == "antigravity" {
        if let Some(scope) = tokens.scope.as_deref() {
            antigravity::apply_scope(&mut patch, scope);
        }
    }
    if group(name) == "opencode-console" && !result["org_id"].is_null() {
        let org = result["org_id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or(FlowError::Upstream)?;
        patch["providerSpecificData"] = json!({"orgId":org});
    }
    if group(name) == "cline" {
        patch["identity"] = cline::identity(client, access).await?;
    }
    if name == "chatgpt" {
        if tokens.expires_in.is_none() {
            return Err(FlowError::Upstream);
        }
        let earliest = &result["earliest_refresh_at"];
        if !earliest.is_null() && time(earliest).is_none() {
            return Err(FlowError::Upstream);
        }
        patch["providerSpecificData"] = json!({"earliestRefreshAt":earliest});
        if let Some(scope) = tokens.scope.as_deref() {
            patch["providerSpecificData"]["scopes"] = json!(scope.split_whitespace().collect::<Vec<_>>());
        }
        if tokens.id_token.is_some() {
            patch["idToken"] = json!(secret(&result["id_token"])?);
        }
    }
    if matches!(name, "codex" | "claude" | "xai") {
        if matches!(name, "codex" | "xai") && tokens.id_token.is_some() {
            patch["idToken"] = json!(secret(&result["id_token"])?);
        }
        let provider = match name {
            "codex" => Provider::Codex,
            "xai" => Provider::Xai,
            _ => Provider::Claude,
        };
        let mut identity = json!({});
        provider.identity(&tokens, &mut identity)?;
        patch["identity"] = identity;
    }
    Ok(Grant::Tokens(patch))
}

// Cache a timeout inside the flight: the upstream may already have rotated the token.
async fn bounded_grant(
    request: impl std::future::Future<Output = Result<Grant, FlowError>>,
) -> Result<Grant, FlowError> {
    tokio::time::timeout(TOKEN_TIMEOUT, request).await.map_err(|_| FlowError::Upstream)?
}

fn grant_group(row: &Value, name: &str) -> Result<String, FlowError> {
    Ok(match name {
        "chatgpt" => format!("{name}:{}", chatgpt_client(row)?),

        "kiro" => {
            let binding = fingerprint(row["providerSpecificData"].to_string().as_bytes());
            format!("{name}:{}", base64url(&binding))
        }
        _ => group(name).to_owned(),
    })
}

fn forget_committed(name: String, token: &str, saved: &Value) {
    let copilot = name == COPILOT_CACHE;
    let key = (name, fingerprint(token.as_bytes()));
    if let Ok(mut cache) = RESULTS.lock()
        && cache.get(&key).and_then(|cell| cell.get()).is_some_and(|(_, _, result)| {
            let Ok(Grant::Tokens(value)) = result else { return false };
            if copilot {
                value["providerSpecificData"]["copilotToken"] == saved["providerSpecificData"]["copilotToken"]
            } else {
                value["accessToken"] == saved["accessToken"]
            }
        })
    {
        cache.remove(&key);
    }
}

async fn rotate(client: &reqwest::Client, identity: &reqwest::Client, row: &Value, token: &str, relay: Option<reqwest::RequestBuilder>) -> Result<Value, AttemptError> {
    let name = refresh_provider(row)?;
    if name == "kiro" {
        let extra = &row["providerSpecificData"];
        let group = grant_group(row, name)?;
        return shared(&group, token, Some(fingerprint(row["id"].to_string().as_bytes())),
            bounded_grant(kiro::refresh(client, extra, token, relay))).await;
    }
    // Grok CLI / Grok Build rows use the xAI OAuth client but store no `sub`.
    if name == Provider::Xai.name()
        && matches!(row["provider"].as_str(), Some("xai"))
        && !row["providerSpecificData"][Provider::Xai.identity_key()]
            .as_str()
            .is_some_and(valid_id)
    {
        return Err(FlowError::Identity.into());
    }
    let device_grant = DeviceProvider::parse(name).is_some_and(DeviceProvider::token_identity);
    if device_grant {
        device::require_device_grant(row, token)?;
    }
    let request = match relay {
        Some(request) => request,
        None => routed(builder(client, row, token)?).await?,
    };
    let cache_name = grant_group(row, name)?;
    // Coalesce by old token, but never transfer a grant to another account or client.
    let binding = Some({
            let extra = &row["providerSpecificData"];
            fingerprint(json!([row["id"], row["email"], extra["accountUuid"], extra["clientId"],
                extra["chatgptAccountId"], extra["accountId"], extra["sub"], extra["subject"]]).to_string().as_bytes())
        });
    let anchor = match group(name) {
        "cline" => Some(Provider::Cline),
        "codex" => Some(Provider::Codex),
        "claude" => Some(Provider::Claude),
        _ => None,
    };
    let old_id = anchor.and_then(|provider| {
        row["providerSpecificData"][provider.identity_key()].as_str().filter(|id| valid_id(id))
    });
    let old_email = email(&row["email"]);
    if anchor.is_some() && old_id.is_none() && old_email.is_none() {
        return Err(FlowError::Identity.into());
    }
    // Cache an unverifiable rotation as a failure rather than replaying a consumed token.
    let grant = async move {
        let mut result = exchange(identity, name, request).await?;
        if device_grant && let Grant::Tokens(patch) = &mut result {
            device::verify_device_rotation(row, patch)?;
            if name == "nous" {
                let access = secret(&patch["accessToken"])?;
                let mut credentials = json!({});
                device::nous_credentials(identity, access, &Value::Null, &mut credentials).await?;
                patch["apiKey"] = credentials["apiKey"].take();
                patch["providerSpecificData"].as_object_mut().ok_or(FlowError::Identity)?
                    .extend(credentials["providerSpecificData"].as_object().ok_or(FlowError::Identity)?.clone());
            }
        }
        if let (Some(provider), Grant::Tokens(patch)) = (anchor, &result) {
            let info = &patch["identity"];
            let id = info["providerSpecificData"][provider.identity_key()].as_str();
            if old_id.zip(id).is_none() && old_email.zip(email(&info["email"])).is_none() {
                return Err(FlowError::Identity);
            }
        }
        Ok(result)
    };
    let google_key = match name {
        "antigravity" => Some(antigravity::BINDING),
        "gemini-cli" => Some("sub"),
        _ => None,
    };
    if let Some(key) = google_key {
        google::require_google_anchor(row, key)?;
    }
    let binding = if device_grant || anchor.is_some() || google_key.is_some() {
        Some(revision(row))
    } else if name == "cursor" {
        Some(fingerprint(json!([row["id"], row["providerSpecificData"]]).to_string().as_bytes()))
    } else {
        binding
    };
    let mut patch = if matches!(name, "gemini-cli" | "codex" | "antigravity" | "cursor" | "claude") {
        shared(&cache_name, token, binding, bounded_grant(grant)).await?
    } else {
        let grant = tokio::time::timeout(LONG_TIMEOUT, grant).map(|result| result.unwrap_or(Err(FlowError::Upstream)));
        shared(&cache_name, token, binding, grant).await?
    };
    if matches!(name, "antigravity" | "gemini-cli" | "claude")
        && !patch["refreshToken"].is_null()
        && patch["refreshToken"] != token
        && patch["providerSpecificData"]["refreshExpiresAt"].is_null()
    {
        patch["providerSpecificData"]["refreshExpiresAt"] = Value::Null;
    }
    // Keep the grant available for identity retries without submitting the old token again.
    // A transient profile failure only expires the cached flight, so the account is retried
    // with the still-reusable Google refresh token instead of staying wedged.
    if let Some(key) = google_key {
        let access = secret(&patch["accessToken"])?;
        let info = if name == "antigravity" {
            antigravity::identity(identity, access).await?
        } else {
            google::gemini_identity(identity, access).await?
        };
        google::verify_google_account(row, &info, key)?;
        patch["providerSpecificData"][key] = info["providerSpecificData"][key].clone();
    }
    let org = &patch["providerSpecificData"]["orgId"];
    let old = &row["providerSpecificData"]["orgId"];
    if !org.is_null() && !old.is_null() && old != org {
        return Err(FlowError::Identity.into());
    }
    if matches!(
        group(name),
        "codex" | "claude" | "cline" | "xai"
    ) {
        let info = patch
            .as_object_mut()
            .and_then(|obj| obj.remove("identity"))
            .ok_or(FlowError::Identity)?;
        let provider = match group(name) {
            "cline" => Provider::Cline,
            "xai" => Provider::Xai,
            "codex" => Provider::Codex,
            _ => Provider::Claude,
        };
        let key = provider.identity_key();
        let previous = &row["providerSpecificData"][key];
        let next = &info["providerSpecificData"][key];
        if (!previous.is_null() && !next.is_null() && previous != next)
            || email(&row["email"])
                .zip(email(&info["email"]))
                .is_some_and(|(a, b)| !a.eq_ignore_ascii_case(b))
        {
            return Err(FlowError::Identity.into());
        }
    }
    Ok(patch)
}

async fn save(pool: &SqlitePool, row: &Value, patch: Value) -> Result<Value, RefreshError> {
    let id = row["id"].as_str().ok_or(FlowError::Invalid)?;
    let mut expected = row.clone();
    for attempt in 0..3 {
        if let Some(saved) = crate::db::update_provider_connection_if_current(
            pool, id, &patch, Some(&expected),
        )
        .await
        .map_err(|_| FlowError::Unavailable)?
        {
            return Ok(saved);
        }
        if attempt == 2 {
            break;
        }
        let latest = crate::db::get_provider_connection_by_id(pool, id)
            .await
            .map_err(|_| FlowError::Unavailable)?
            .ok_or(RefreshError::Conflict)?;
        if revision(&latest) != revision(row) {
            return Err(RefreshError::Conflict);
        }
        expected = latest;
    }
    Err(RefreshError::Conflict)
}

async fn copilot(client: &reqwest::Client, row: &Value) -> Result<Grant, FlowError> {
    let access = secret(&row["accessToken"])?;
    let mut auth = reqwest::header::HeaderValue::from_str(&format!("token {access}"))
        .map_err(|_| FlowError::Invalid)?;
    auth.set_sensitive(true);
    let request = client
        .get(github::COPILOT)
        .header(reqwest::header::AUTHORIZATION, auth)
        .header("User-Agent", "GitHubCopilotChat/0.38.0")
        .header("Editor-Version", "vscode/1.110.0")
        .header("Editor-Plugin-Version", "copilot-chat/0.38.0")
        .header("X-GitHub-Api-Version", "2025-04-01");
    let response = routed(request.header("Accept", "application/json")).await?.send().await
        .map_err(|_| FlowError::Upstream)?;
    if matches!(response.status().as_u16(), 401 | 403) {
        return Ok(Grant::Reauthorize);
    }
    if !response.status().is_success() {
        return Err(FlowError::Upstream);
    }
    let result: Value = serde_json::from_slice(&bounded_body(response).await?)
        .map_err(|_| FlowError::Upstream)?;
    let expiry = result["expires_at"]
        .as_i64()
        .filter(|t| *t > Utc::now().timestamp())
        .ok_or(FlowError::Upstream)?;
    Ok(Grant::Tokens(json!({"providerSpecificData":{
        "copilotToken":secret(&result["token"])?, "copilotTokenExpiresAt":expiry
    }})))
}

// Round-robin usage writes advance these fields without changing credentials or settings.
fn revision(row: &Value) -> Fingerprint {
    let mut copy = row.clone();
    if let Some(fields) = copy.as_object_mut() {
        for key in ["lastUsedAt", "consecutiveUseCount", "updatedAt"] {
            fields.remove(key);
        }
    }
    fingerprint(copy.to_string().as_bytes())
}

fn newer_pair(snapshot: &Value, row: &Value) -> bool {
    // Only the gate's own committed rotation proves continuity for device grants.
    if snapshot["provider"].as_str().and_then(DeviceProvider::parse).is_some_and(DeviceProvider::token_identity) {
        return false;
    }
    let Some(stamp) = time(&row["lastRefreshAt"]) else {
        return false;
    };
    if access_expiry(row).is_some_and(|expiry| expiry <= Utc::now().timestamp_millis())
        || time(&snapshot["lastRefreshAt"]).is_some_and(|old| stamp <= old)
        || secret(&row["accessToken"]).is_err()
        || secret(&row["refreshToken"]).is_err()
        || secret(&snapshot["refreshToken"]).is_err()
        || row["refreshToken"] == snapshot["refreshToken"]
    {
        return false;
    }
    // A token rotation must not silently adopt changes to account identity or routing.
    let stable = |record: &Value| {
        let mut copy = record.clone();
        if let Some(fields) = copy.as_object_mut() {
            for key in [
                "accessToken",
                "refreshToken",
                "idToken",
                "expiresIn",
                "expiresAt",
                "tokenExpiresAt",
                "lastRefreshAt",
                "updatedAt",
                "lastUsedAt",
                "consecutiveUseCount",
            ] {
                fields.remove(key);
            }
        }
        copy
    };
    stable(snapshot) == stable(row)
}

// Pass the original DB snapshot; callers reload credentials after a successful write.
pub async fn check_and_refresh_token(
    pool: &SqlitePool,
    snapshot: &Value,
    force: bool,
) -> Result<bool, RefreshError> {
    check_once(pool, snapshot, force, false).await.map_err(|error| match error {
        AttemptError::Retryable => FlowError::Upstream.into(),
        AttemptError::Stop(error) => error,
    })
}

impl RefreshError {
    pub(crate) fn committed_rotation(before: &Value, after: &Value) -> bool {
        let (Some(name), Some(id)) = (before["provider"].as_str(), before["id"].as_str()) else { return false; };
        if after["provider"] != name || after["id"] != id || after["isActive"] != true
            || before["authType"] != "oauth" || after["authType"] != "oauth" { return false; }
        let Some(gate) = GATES.lock().ok().and_then(|gates| gates.get(&(name.to_owned(), id.to_owned())).cloned()) else { return false; };
        let Ok(state) = gate.try_lock() else { return false; };
        state.completed.as_ref().is_some_and(|done| matches!(&done.outcome, Ok(true))
            && done.at.elapsed() < RESULT_TTL && done.before == revision(before) && done.after == revision(after))
    }

    // Device rotations require the exact committed pair, not just matching public claims.
    pub(crate) fn device_rotation(before: &Value, after: &Value) -> Option<bool> {
        let name = before["provider"].as_str()?;
        if !DeviceProvider::parse(name)?.token_identity() {
            return None;
        }
        let verified = || -> Option<()> {
            let id = before["id"].as_str()?;
            if after["id"] != id || after["provider"] != name || after["isActive"] != true
                || before["authType"] != "oauth" || after["authType"] != "oauth"
                || before["providerSpecificData"][device::DEVICE_BINDING]
                    != after["providerSpecificData"][device::DEVICE_BINDING]
            {
                return None;
            }
            for row in [before, after] {
                device::require_device_grant(row, secret(&row["refreshToken"]).ok()?).ok()?;
            }
            Self::committed_rotation(before, after).then_some(())
        };
        Some(verified().is_some())
    }

    fn unresolved_proxy(data: &Value) -> bool {
        !data.is_object()
            || ["connectionProxyEnabled", "outboundProxyEnabled", "strictProxy", "proxyEnabled"]
                .into_iter()
                .any(|key| data.get(key).is_some_and(|v| v.as_bool() != Some(false)))
            || ["proxyPoolId", "connectionProxyPoolId"].into_iter().any(|key| {
                !data[key].is_null() && !matches!(data[key].as_str(), Some("" | "__none__"))
            })
            || !(data["proxyPoolIds"].is_null()
                || data["proxyPoolIds"].as_array().is_some_and(Vec::is_empty))
            || ["vercelRelayUrl", "connectionProxyUrl", "outboundProxyUrl", "proxyUrl", "proxyPool"]
                .into_iter()
                .any(|key| !data[key].is_null() && data[key] != "")
    }

    pub(crate) fn direct_probe(settings: &Value, provider: &str, body: &Value) -> bool {
        Self::direct_config(settings, provider, body) && Self::direct_environment()
    }

    fn direct_config(settings: &Value, provider: &str, body: &Value) -> bool {
        if settings["outboundProxyEnabled"] != false
            || [settings, body, &body["providerSpecificData"]].into_iter().any(Self::unresolved_proxy)
        {
            return false;
        }
        for key in ["providerStrategies", "providerOverrides"] {
            let Some(entries) = settings[key].as_object() else {
                return false;
            };
            if entries.get(provider).is_some_and(Self::unresolved_proxy) {
                return false;
            }
        }
        true
    }

    fn direct_environment() -> bool {
        // Without a target host this transport cannot safely infer a bypass.
        !["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
            .into_iter()
            .any(|key| std::env::var_os(key).is_some_and(|v| !v.is_empty()))
    }

    pub(crate) async fn saved_proxy(pool: &SqlitePool, row: &Value, provider: &str) -> Result<Option<String>, &'static str> {
        use crate::open_sse::lib::ProxyRoute;
        const BLOCKED: &str = "Connection proxy unavailable";
        fn text(value: &Value) -> Result<&str, &'static str> {
            if value.is_null() { return Ok(""); }
            value.as_str().filter(|s| !s.contains(char::is_control)).map(str::trim).ok_or(BLOCKED)
        }
        fn flag(value: &Value) -> Result<bool, &'static str> {
            if value.is_null() { return Ok(false); }
            value.as_bool().ok_or(BLOCKED)
        }
        let mut settings = crate::db::get_settings(pool).await.map_err(|_| BLOCKED)?;
        let mut account = row.clone();
        if !account.is_object() || !settings["outboundProxyEnabled"].is_boolean() {
            return Err(BLOCKED);
        }
        let extra = &mut account["providerSpecificData"];
        if extra.is_null() { *extra = json!({}); }
        let mut relay = None;
        let mut route = ProxyRoute::default();
        let enabled = flag(&extra["connectionProxyEnabled"])?;
        route.strict = flag(&extra["strictProxy"])?;
        let id = text(&extra["proxyPoolId"])?;
        let alias = text(&extra["connectionProxyPoolId"])?;
        let id = match (id, alias) {
            ("" | "__none__", other) | (other, "" | "__none__") => other,
            (a, b) if a == b => a,
            _ => return Err(BLOCKED),
        };
        if !matches!(id, "" | "__none__") {
            let raw: String = sqlx::query_scalar("SELECT data FROM proxyPools WHERE id=? AND isActive=1")
                .bind(id).fetch_one(pool).await.map_err(|_| BLOCKED)?;
            let entry: Value = serde_json::from_str(&raw).map_err(|_| BLOCKED)?;
            match entry["type"].as_str() {
                Some(kind @ ("vercel" | "cloudflare" | "deno" | "netlify")) => {
                    if row["provider"] != provider || row["isActive"] != true || enabled { return Err(BLOCKED); }
                    relay = Some(crate::open_sse::lib::relay_route(kind, text(&entry["proxyUrl"])?)
                        .map_err(|_| BLOCKED)?);
                }
                Some("http" | "https" | "proxy") => {
                    route.strict |= flag(&entry["strictProxy"])?;
                    route.connection = Some(text(&entry["proxyUrl"])?.to_owned());
                    route.no_proxy = text(&entry["noProxy"])?.to_owned();
                }
                _ => return Err(BLOCKED),
            }
        } else if enabled {
            route.connection = Some(text(&extra["connectionProxyUrl"])?.to_owned());
            route.no_proxy = text(&extra["connectionNoProxy"])?.to_owned();
        }
        if route.connection.as_deref() == Some("") { return Err(BLOCKED); }
        if settings["outboundProxyEnabled"] == true {
            let outbound = text(&settings["outboundProxyUrl"])?;
            if !outbound.is_empty() { route.outbound = Some(outbound.to_owned()); }
            route.outbound_no_proxy = text(&settings["outboundNoProxy"])?.to_owned();
            if route.outbound.is_none() && route.connection.is_none() {
                if !["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].into_iter()
                    .any(|key| std::env::var_os(key).is_some_and(|v| !v.is_empty()))
                {
                    return Err(BLOCKED);
                }
            }
        }
        // Exclude only understood fields; unsupported relay and provider overrides must still block.
        for key in ["proxyPoolId", "connectionProxyPoolId", "connectionProxyEnabled", "connectionProxyUrl", "strictProxy"] {
            extra.as_object_mut().ok_or(BLOCKED)?.remove(key);
        }
        settings["outboundProxyEnabled"] = json!(false);
        settings["outboundProxyUrl"] = Value::Null;
        if !Self::direct_config(&settings, provider, &account) { return Err(BLOCKED); }
        if relay.is_some() { return Ok(relay); }
        route.encode().map_err(|_| BLOCKED)
    }

    pub(crate) fn supports_connection_refresh_proxy(row: &Value) -> bool {
        let Ok(provider) = refresh_provider(row) else { return false; };
        supports_refresh_proxy(provider) && (provider != "kiro" || matches!(
            row["providerSpecificData"]["authMethod"].as_str(),
            Some("builder-id" | "idc" | "google" | "github" | "imported")
        ))
    }

    pub(crate) fn chat_access_expired(row: &Value) -> bool {
        matches!(row["provider"].as_str(), Some("claude" | "antigravity" | "gemini-cli" | "codex"
            | "cursor" | "chatgpt" | "xai" | "grok-cli" | "gcli" | "kimi" | "kimi-coding"
            | "codebuddy-cn" | "codebuddy-intl" | "cline" | "clinepass"
            | minimax::CN | minimax::GLOBAL | "opencode-go" | "opencode-zen"))
            && (secret(&row["accessToken"]).is_err()
                || access_expiry(row).is_some_and(|t| t <= Utc::now().timestamp_millis()))
    }

    // Chat reloads the account even when no refresh was needed.
    pub(crate) async fn chat_retry_needed(
        pool: &SqlitePool,
        snapshot: &Value,
        force: bool,
    ) -> Result<bool, Self> {
        match check_once(pool, snapshot, force, false).await {
            Ok(_) => Ok(false),
            Err(AttemptError::Retryable) => Ok(true),
            Err(AttemptError::Stop(error)) => Err(error),
        }
    }
}

async fn check_once(
    pool: &SqlitePool,
    snapshot: &Value,
    force: bool,
    background: bool,
) -> Result<bool, AttemptError> {
    let id = snapshot["id"]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or(FlowError::Invalid)?;
    let provider = snapshot["provider"].as_str().ok_or(FlowError::Invalid)?;
    let started = Instant::now();
    let gate = {
        let mut gates = GATES.lock().map_err(|_| FlowError::Unavailable)?;
        gates.entry((provider.to_owned(), id.to_owned())).or_default().clone()
    };
    let guard = gate.lock_owned().await;
    let before = revision(snapshot);
    let row = crate::db::get_provider_connection_by_id(pool, id)
        .await
        .map_err(|_| FlowError::Unavailable)?
        .filter(|r| r["authType"] == "oauth" && r["isActive"] == true)
        .ok_or(FlowError::NotFound)?;
    if provider == Provider::Plan.name() && !google::has_plan_session(&row) {
        return Err(RefreshError::Reauthorize.into());
    }
    let current = revision(&row);
    if let Some(done) = &guard.completed {
        if done.before == before && done.after == current {
            if started <= done.at {
                return done.outcome.clone();
            }
            if current != before && done.at.elapsed() < RESULT_TTL {
                if done.outcome.is_err() {
                    return Err(RefreshError::Conflict.into());
                }
                return Ok(true);
            }
        }
    }
    if current != before {
        if provider != github::PROVIDER && newer_pair(snapshot, &row) {
            return Ok(true);
        }
        return Err(RefreshError::Conflict.into());
    }
    let extra = &row["providerSpecificData"];
    if matches!(provider, "zed" | kimchi::NAME)
        || (row["provider"] == "kiro" && extra["authMethod"] == "api_key")
    {
        return Ok(false);
    }
    let now = Utc::now().timestamp_millis();
    let missing_access = (matches!(provider, "claude" | "antigravity")
        || secret(&row["refreshToken"]).is_ok()) && secret(&row["accessToken"]).is_err();
    let needs_refresh = force
        || missing_access
        || due(&row, now);
    // Device grants without a refresh exchange remain usable until actual expiry.
    if matches!(DeviceProvider::parse(provider), Some(DeviceProvider::Qoder(_) | DeviceProvider::OpenDesignGo
            | DeviceProvider::Muse | DeviceProvider::Glm | DeviceProvider::KiloCode)) {
        if force || secret(&row["accessToken"]).is_err() || access_expiry(&row).is_some_and(|t| t <= now) {
            return Err(RefreshError::Reauthorize.into());
        }
        return Ok(false);
    }
    if needs_refresh && provider == "chatgpt" {
        if chatgpt_client(&row).is_err() || secret(&row["refreshToken"]).is_err() {
            return Err(RefreshError::Reauthorize.into());
        }
        if !extra["earliestRefreshAt"].is_null() {
            let earliest = time(&extra["earliestRefreshAt"]).ok_or(FlowError::Invalid)?;
            if earliest > now {
                if secret(&row["accessToken"]).is_ok() && access_expiry(&row).is_some_and(|t| t > now) {
                    return Ok(false);
                }
                return Err(FlowError::Unavailable.into());
            }
        }
    }
    let refresh_expiry = &extra["refreshExpiresAt"];
    if needs_refresh
        && ((provider == "kiro" && extra["authMethod"] == "builder-id")
            || matches!(
                row["provider"].as_str(),
                Some("antigravity" | "gemini-cli" | "google-ai-plan" | "claude" | "codebuddy-cn" | "codebuddy-intl")
            ))
        && (secret(&row["refreshToken"]).is_err()
            || time(refresh_expiry).is_some_and(|t| t <= now))
    {
        if force || missing_access || access_expiry(&row).is_none_or(|t| t <= now) {
            return Err(RefreshError::Reauthorize.into());
        }
        return Ok(false);
    }
    let github = provider == github::PROVIDER;
    if !github && needs_refresh && secret(&row["refreshToken"]).is_err()
        && (force || RefreshError::chat_access_expired(&row))
    {
        return Err(RefreshError::Reauthorize.into());
    }
    let rotate_main = secret(&row["refreshToken"]).is_ok()
        && if github { background || due(&row, now) || secret(&row["accessToken"]).is_err() } else { needs_refresh };
    let rotate_copilot = github
        && (force || secret(&extra["copilotToken"]).is_err()
            || time(&extra["copilotTokenExpiresAt"]).is_none_or(|t| t < now + BUFFER));
    if !rotate_main && !rotate_copilot {
        return Ok(false);
    }
    if !supports_refresh_proxy(provider)
        && (["strictProxy", "connectionProxyEnabled"]
        .iter()
        .any(|&k| !extra[k].is_null() && extra[k] != false)
        || (!extra["proxyPoolId"].is_null()
            && !matches!(extra["proxyPoolId"].as_str(), Some("" | "__none__")))
        || (!extra["proxyPoolIds"].is_null()
            && !extra["proxyPoolIds"].as_array().is_some_and(Vec::is_empty)))
    {
        return Err(FlowError::Unavailable.into());
    }
    // Queue only a reservation: a stopped worker can lose it without losing the locked job.
    let slot = loop {
        let (ready, reserved) = oneshot::channel();
        {
            let workers = WORKERS.lock().map_err(|_| FlowError::Unavailable)?;
            let worker = workers.iter().find(|w| {
                std::ptr::eq(w.pool.options(), pool.options())
                    && !w.stop.is_cancelled()
                    && !w.sender.is_closed()
                    && w.sender.capacity() > 0
            }).ok_or(FlowError::Unavailable)?;
            let stop = worker.stop.clone();
            let reservation = async move {
                if stop.is_cancelled() {
                    return;
                }
                let (slot, assigned) = oneshot::channel::<Job>();
                if ready.send(slot).is_ok() {
                    if let Ok(job) = assigned.await {
                        job.await;
                    }
                }
            };
            if let Err(error) = worker.sender.try_send(reservation.boxed()) {
                if matches!(error, mpsc::error::TrySendError::Closed(_)) {
                    continue;
                }
                return Err(FlowError::Unavailable.into());
            }
        }
        if let Ok(slot) = reserved.await {
            break slot;
        }
    };
    let (reply, result) = oneshot::channel();
    let pool = pool.clone();
    // Once handed off, never retry a refresh with an unknown outcome.
    let job = async move {
        let outcome = finish_refresh(&pool, row, rotate_main, rotate_copilot, guard, before, background).await;
        let _ = reply.send(outcome);
    };
    slot.send(job.boxed()).map_err(|_| FlowError::Unavailable)?;
    result.await.map_err(|_| FlowError::Unavailable)?
}

async fn finish_refresh(
    pool: &SqlitePool,
    row: Value,
    rotate_main: bool,
    rotate_copilot: bool,
    mut guard: tokio::sync::OwnedMutexGuard<State>,
    before: Fingerprint,
    background: bool,
) -> Result<bool, AttemptError> {
    // A reservation may have waited behind other providers before dispatch.
    let id = row["id"].as_str().ok_or(FlowError::Invalid)?;
    let mut current = crate::db::get_provider_connection_by_id(pool, id)
        .await
        .map_err(|_| FlowError::Unavailable)?
        .ok_or(FlowError::NotFound)?;
    if revision(&current) != before {
        return Err(RefreshError::Conflict.into());
    }
    if background {
        if !background_enabled() {
            return Err(FlowError::Unavailable.into());
        }
        let name = refresh_provider(&current)?;
        if !supports_refresh_proxy(name) {
            let settings = crate::db::get_settings(pool).await.map_err(|_| FlowError::Unavailable)?;
            let mut account = current.clone();
            if account["providerSpecificData"].is_null() {
                account["providerSpecificData"] = json!({});
            }
            if !RefreshError::direct_probe(&settings, name, &account)
                || (current["provider"] != name && !RefreshError::direct_probe(
                    &settings, current["provider"].as_str().ok_or(FlowError::Invalid)?, &account))
            {
                return Err(FlowError::Unavailable.into());
            }
        }
    }
    let mut outcome = refresh_current(pool, &mut current, rotate_main, rotate_copilot).await;
    if (matches!(&outcome, Err(AttemptError::Stop(RefreshError::Reauthorize)))
        || (outcome.is_err() && matches!(current["provider"].as_str(), Some("gemini-cli" | "antigravity"))))
        && current["provider"] != github::PROVIDER && current["provider"] != Provider::Plan.name()
    {
        // A concurrent writer may already have saved the replacement pair.
        let latest = crate::db::get_provider_connection_by_id(pool, id)
            .await.map_err(|_| FlowError::Unavailable)?.ok_or(FlowError::NotFound)?;
        if newer_pair(&current, &latest) {
            current = latest;
            outcome = Ok(true);
        } else if revision(&latest) != before {
            return Err(RefreshError::Conflict.into());
        }
    }
    // GitHub may have committed its rotation before the Copilot exchange failed.
    guard.completed = Some(Completion {
        at: Instant::now(),
        before,
        after: revision(&current),
        outcome: outcome.clone(),
    });
    outcome
}

fn supports_refresh_proxy(provider: &str) -> bool {
    matches!(provider, github::PROVIDER | "gemini-cli" | "antigravity" | "google-ai-plan" | "kiro" | "claude" | "codex"
        | "cursor" | "chatgpt" | "xai" | "grok-cli" | "gcli" | "kimi" | "kimi-coding"
        | "codebuddy-cn" | "codebuddy-intl" | "cline" | "clinepass" | "nous"
        | minimax::CN | minimax::GLOBAL | "opencode-go" | "opencode-zen")
}

tokio::task_local! {
    pub(super) static REFRESH_ROUTE: Option<String>;
}

// The route exists only within the refresh future; ordinary login requests keep their own transport.
pub(super) async fn routed(request: reqwest::RequestBuilder) -> Result<reqwest::RequestBuilder, FlowError> {
    let Some(route) = REFRESH_ROUTE.try_with(Clone::clone).ok().flatten() else { return Ok(request) };
    let mut grant = request.build().map_err(|_| FlowError::Invalid)?;
    if !matches!(grant.method().as_str(), "GET" | "POST") { return Err(FlowError::Invalid); }
    let mut outbound = crate::open_sse::lib::refresh_endpoint(&route, grant.url(), grant.method().clone()).await
        .map_err(|_| FlowError::Unavailable)?;
    let deadline = grant.timeout().copied().unwrap_or(TOKEN_TIMEOUT);
    if let Some(body) = grant.body_mut().take() { outbound = outbound.body(body); }
    let mut headers = std::mem::take(grant.headers_mut());
    for name in ["host", "content-length", "transfer-encoding", "x-relay-target", "x-relay-path", "x-9r-relay-key"] {
        headers.remove(name);
    }
    Ok(outbound.headers(headers).timeout(deadline))
}

async fn refresh_clients(pool: &SqlitePool, row: &Value) -> Result<(reqwest::Client, reqwest::Client, Option<reqwest::RequestBuilder>, Option<String>), FlowError> {
    use crate::open_sse::lib::{NetworkPolicy, client};
    let provider = refresh_provider(row)?;
    if !supports_refresh_proxy(provider) {
        let settings = crate::db::get_settings(pool).await.map_err(|_| FlowError::Unavailable)?;
        let mut account = row.clone();
        if account["providerSpecificData"].is_null() {
            account["providerSpecificData"] = json!({});
        }
        if !RefreshError::direct_probe(&settings, provider, &account) {
            return Err(FlowError::Unavailable);
        }
        return oauth_client().map(|client| (client.clone(), client, None, None));
    }
    let alias = row["provider"].as_str().ok_or(FlowError::Invalid)?;
    let proxy = RefreshError::saved_proxy(pool, row, provider).await.map_err(|_| FlowError::Unavailable)?;
    if alias != provider && RefreshError::saved_proxy(pool, row, alias).await
        .map_err(|_| FlowError::Unavailable)? != proxy
    {
        return Err(FlowError::Unavailable);
    }
    let Some(proxy) = proxy else {
        return oauth_client().map(|client| (client.clone(), client, None, None));
    };
    if provider == "kiro" && crate::open_sse::lib::is_relay(&proxy) {
        let extra = &row["providerSpecificData"];
        let url = match extra["authMethod"].as_str() {
            Some("builder-id") => {
                device::builder_registration(row)?;
                reqwest::Url::parse(BUILDER_TOKEN).map_err(|_| FlowError::Invalid)?
            }
            Some("idc") => kiro::idc_endpoint(extra)?,
            Some("google" | "github" | "imported") => kiro::social_endpoint()?,
            _ => return Err(FlowError::Unavailable),
        };
        let request = crate::open_sse::lib::refresh_request(&proxy, &url).await.map_err(|_| FlowError::Unavailable)?;
        let client = oauth_client()?;
        return Ok((client.clone(), client, Some(request.timeout(TOKEN_TIMEOUT)), None));
    }
    if crate::open_sse::lib::is_relay(&proxy) {
        let secondary = match provider {
            "gemini-cli" => Some((reqwest::Method::GET, google::USER)),
            "antigravity" => Some((reqwest::Method::GET, antigravity::USER)),
            github::PROVIDER => Some((reqwest::Method::GET, github::COPILOT)),
            "cline" | "clinepass" => Some((reqwest::Method::GET, cline::ME)),
            "nous" => Some((reqwest::Method::POST, device::NOUS_AGENT)),
            "google-ai-plan" | "codebuddy-cn" | "codebuddy-intl" | "kimi" | "kimi-coding"
            | "codex" | "claude" | "xai" | "grok-cli" | "gcli" | "chatgpt"
            | minimax::CN | minimax::GLOBAL | "opencode-go" | "opencode-zen" => None,
            _ => return Err(FlowError::Unavailable),
        };
        if let Some((method, endpoint)) = secondary {
            let url = reqwest::Url::parse(endpoint).map_err(|_| FlowError::Invalid)?;
            let _approved = crate::open_sse::lib::refresh_endpoint(&proxy, &url, method).await
                .map_err(|_| FlowError::Unavailable)?;
        }
        if provider == "google-ai-plan" {
            let url = reqwest::Url::parse(google::TOKEN).map_err(|_| FlowError::Invalid)?;
            let _approved = crate::open_sse::lib::refresh_request(&proxy, &url).await
                .map_err(|_| FlowError::Unavailable)?;
        }
        let client = oauth_client()?;
        return Ok((client.clone(), client, None, Some(proxy)));
    }
    // CONNECT permits fixed origins and validated AWS regions, not external IdP endpoints.
    let endpoint = match provider {
        github::PROVIDER => github::TOKEN,
        "claude" => Provider::Claude.token_url(),
        "codex" => Provider::Codex.token_url(),
        "gemini-cli" | "antigravity" | "google-ai-plan" => google::TOKEN,
        "kiro" if row["providerSpecificData"]["authMethod"] == "builder-id" => {
            device::builder_registration(row)?;
            BUILDER_TOKEN
        }
        "kiro" if matches!(row["providerSpecificData"]["authMethod"].as_str(),
            Some("google" | "github" | "imported")) => "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken",
        "kiro" if row["providerSpecificData"]["authMethod"] == "idc" => {
            let url = kiro::idc_endpoint(&row["providerSpecificData"])?;
            let policy = NetworkPolicy { proxy: Some(&proxy), ..Default::default() };
            let main = client(&url, &policy, true).await.map_err(|_| FlowError::Unavailable)?;
            return Ok((main.clone(), main, None, None));
        }
        "kiro" => return Err(FlowError::Unavailable),
        // Only fixed-origin builders are admitted by supports_refresh_proxy.
        _ => {
            let request = builder(&oauth_client()?, row, secret(&row["refreshToken"])?)?
                .build().map_err(|_| FlowError::Invalid)?;
            let policy = NetworkPolicy { proxy: Some(&proxy), ..Default::default() };
            let main = client(request.url(), &policy, true).await.map_err(|_| FlowError::Unavailable)?;
            return Ok((main.clone(), main, None, None));
        }
    };
    let url = reqwest::Url::parse(endpoint).map_err(|_| FlowError::Invalid)?;
    let policy = NetworkPolicy { proxy: Some(&proxy), ..Default::default() };
    let main = client(&url, &policy, true).await.map_err(|_| FlowError::Unavailable)?;
    // Resolve the second origin independently before rotating either token.
    let secondary = match provider {
        "antigravity" | "gemini-cli" => "https://www.googleapis.com/",
        github::PROVIDER => github::COPILOT,
        _ => return Ok((main.clone(), main, None, None)),
    };
    let url = reqwest::Url::parse(secondary).map_err(|_| FlowError::Invalid)?;
    let secondary = client(&url, &policy, true).await.map_err(|_| FlowError::Unavailable)?;
    Ok((main, secondary, None, None))
}

const BUILDER_TOKEN: &str = "https://oidc.us-east-1.amazonaws.com/token";

async fn refresh_builder(
    pool: &SqlitePool, client: &reqwest::Client, row: &Value, token: &str,
    relay: Option<reqwest::RequestBuilder>,
) -> Result<Value, AttemptError> {
    let (id, key) = device::builder_registration(row).map_err(|_| RefreshError::Reauthorize)?;
    let extra = &row["providerSpecificData"];
    let request = relay.unwrap_or_else(|| client.post(BUILDER_TOKEN)).json(&json!({
        "clientId":id, "clientSecret":key, "refreshToken":token, "grantType":"refresh_token"
    }));
    // Reserve before dispatch so ambiguity survives cancellation, save conflicts and restarts.
    let pending = save(pool, row, json!({"providerSpecificData":{"kiroRefreshPending":true}})).await?;
    let body = tokio::time::timeout(TOKEN_TIMEOUT, device::request(request, false))
        .await.map_err(|_| FlowError::Upstream)??;
    let access = secret(&body["accessToken"])?;
    let identity = claims(access).ok_or(FlowError::Identity)?;
    if extra["kiroAccountBinding"] != device::kiro_binding(&extra["authMethod"], &identity)? {
        return Err(FlowError::Identity.into());
    }
    let now = Utc::now();
    let mut patch = json!({"accessToken":access, "providerSpecificData":{"kiroRefreshPending":false},
        "lastRefreshAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)});
    if !body["refreshToken"].is_null() && body["refreshToken"] != "" {
        patch["refreshToken"] = json!(secret(&body["refreshToken"])?);
    }
    if !body["profileArn"].is_null() && body["profileArn"] != "" {
        let arn = secret(&body["profileArn"])?;
        let old = &extra["profileArn"];
        if !old.is_null() && old != "" && old != arn {
            return Err(FlowError::Identity.into());
        }
        patch["providerSpecificData"]["profileArn"] = json!(arn);
    }
    set_expiry(&mut patch, Some(body["expiresIn"].as_i64().ok_or(FlowError::Upstream)?), now)?;
    save(pool, &pending, patch).await.map_err(Into::into)
}

fn queue_project_refresh(pool: &SqlitePool, row: &Value) {
    use std::env::{var, var_os};
    if !matches!(row["provider"].as_str(), Some("gemini-cli" | "antigravity"))
        || var("EAGER_PROJECT_ID_REFRESH").as_deref() != Ok("true")
        || cfg!(test) || var_os("RUST_TEST_THREADS").is_some()
        || var("NODE_ENV").is_ok_and(|v| v.eq_ignore_ascii_case("test"))
        || matches!(var("NEXT_PHASE").as_deref(),
            Ok("phase-production-build" | "phase-export" | "phase-test" | "phase-static"))
        || ["CARGO_NET_OFFLINE", "OFFLINE", "npm_config_offline"].iter().any(|key| {
            var(key).is_ok_and(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "1" | "on"))
        })
    {
        return;
    }
    let Ok(workers) = WORKERS.lock() else { return };
    let Some(worker) = workers.iter().find(|w| {
        std::ptr::eq(w.pool.options(), pool.options()) && !w.stop.is_cancelled() && !w.sender.is_closed()
    }) else { return };
    let stop = worker.stop.clone();
    let pool = pool.clone();
    let row = row.clone();
    let job = async move {
        let _ = Provider::refresh_chat_project(&pool, &row).await;
    };
    // Optional discovery shares the bounded OAuth queue and stops with its worker.
    let _ = worker.sender.try_send(async move {
        tokio::select! {
            biased;
            _ = stop.cancelled() => (),
            _ = tokio::time::timeout(crate::lib::auth::AuthState::OAUTH_DRAIN_LIMIT, job) => (),
        }
    }.boxed());
}

async fn refresh_current(
    pool: &SqlitePool,
    row: &mut Value,
    rotate_main: bool,
    rotate_copilot: bool,
) -> Result<bool, AttemptError> {
    let (client, secondary, relay, route) = tokio::time::timeout(TOKEN_TIMEOUT, refresh_clients(pool, row)).await
        .map_err(|_| FlowError::Unavailable)??;
    REFRESH_ROUTE.scope(route, async move {
    if rotate_main {
        let token = secret(&row["refreshToken"])?;
        if row["provider"] == "kiro" && row["providerSpecificData"]["authMethod"] == "builder-id" {
            *row = refresh_builder(pool, &client, row, token, relay).await?;
        } else if row["provider"] == Provider::Plan.name() {
            // The per-connection gate serializes refresh; never replay a cached grant.
            let reservation = google::take_plan(row).ok_or(RefreshError::Reauthorize)?;
            let patch = match google::refresh_plan(&client, &row["providerSpecificData"], token).await? {
                Grant::Tokens(patch) => patch,
                Grant::Reauthorize => return Err(RefreshError::Reauthorize.into()),
                _ => return Err(FlowError::Upstream.into()),
            };
            let scope = &patch["providerSpecificData"]["scope"];
            // An omitted scope inherits the verified grant; explicit changes require login.
            if !scope.is_null() && !google::same_plan_scope(scope, &row["scope"]) {
                return Err(RefreshError::Reauthorize.into());
            }
            let mut expected = row.clone();
            for field in ["accessToken", "refreshToken", "expiresAt", "lastRefreshAt"] {
                expected[field] = patch[field].clone();
            }
            *row = save(pool, row, patch).await?;
            reservation.commit(&expected, row)?;
        } else {
            let patch = rotate(&client, &secondary, row, token, relay).await?;
            let saved = save(pool, row, patch).await?;
            // A committed non-rotating grant must not mask a subsequent forced refresh.
            if saved["refreshToken"] == token {
                forget_committed(grant_group(row, refresh_provider(row)?)?, token, &saved);
            }
            *row = saved;
            queue_project_refresh(pool, row);
        }
    }
    if rotate_copilot {
        let owner = Some(fingerprint(row["id"].as_str().ok_or(FlowError::Invalid)?.as_bytes()));
        let access = secret(&row["accessToken"])?;
        let patch = match shared(COPILOT_CACHE, access, owner, copilot(&secondary, row)).await {
            Ok(patch) => patch,
            // Only an explicit denial permits a single GitHub rotation before exchanging again.
            Err(AttemptError::Stop(RefreshError::Reauthorize)) if !rotate_main => {
                let token = secret(&row["refreshToken"]).map_err(|_| RefreshError::Reauthorize)?;
                let replacement = rotate(&client, &secondary, row, token, None).await?;
                let unchanged = replacement["accessToken"] == access;
                *row = save(pool, row, replacement).await?;
                if unchanged {
                    return Err(RefreshError::Reauthorize.into());
                }
                shared(COPILOT_CACHE, secret(&row["accessToken"])?, owner, copilot(&secondary, row)).await?
            }
            Err(error) => return Err(error),
        };
        *row = save(pool, row, patch).await?;
        forget_committed(COPILOT_CACHE.to_owned(), secret(&row["accessToken"])?, row);
    }
    Ok(true)
    }).await
}
