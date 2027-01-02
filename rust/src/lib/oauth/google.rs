use super::*;
use device::secret;
use reqwest::{Client, RequestBuilder};
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use std::sync::atomic::{AtomicI64, Ordering};

pub(super) const TOKEN: &str = "https://oauth2.googleapis.com/token";
pub(super) const AUTH: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub(super) const GEMINI_SCOPE: &str = concat!(
    "https://www.googleapis.com/auth/cloud-platform ",
    "https://www.googleapis.com/auth/userinfo.email ",
    "https://www.googleapis.com/auth/userinfo.profile"
);
pub(super) const PLAN_SCOPE: &str =
    "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota";
pub(super) const USER: &str = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
pub(super) const PROJECT: &str = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const SKEW: i64 = 60;
const P256_COMPONENT_CHARS: usize = 43;
const JITTER_MS: u64 = 5000;
// Retry delay may exceed the default; capped so four pauses stay within the 120s OAuth budget.
const MAX_RETRY_DELAY_MS: u64 = 20_000;
static PLAN_CLOCK_OFFSET: AtomicI64 = AtomicI64::new(0);

fn proof_time() -> i64 {
    chrono::Utc::now().timestamp() + PLAN_CLOCK_OFFSET.load(Ordering::Relaxed)
}

fn client_secret(provider: Provider) -> Result<String, FlowError> {
    // Reverse-engineered native-app OAuth secret, the same public constant 9router's
    // JS build ships as a literal in open-sse/providers/shared.js / registry/google-ai-plan.js.
    Ok(match provider {
        Provider::Antigravity => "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",
        Provider::Gemini => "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",
        Provider::Plan => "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",
        _ => return Err(FlowError::Invalid),
    }.to_owned())
}

pub(super) fn form(
    client: &Client,
    provider: Provider,
    fields: &[(&str, &str)],
) -> Result<RequestBuilder, FlowError> {
    let password = client_secret(provider)?;
    let mut params: Vec<(&str, &str)> = fields.to_vec();
    params.push(("client_secret", &password));
    Ok(client.post(TOKEN).form(&params))
}

pub(super) fn platform() -> u8 {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => 2,
        ("macos", _) => 1,
        ("linux", "aarch64") => 4,
        ("linux", _) => 3,
        ("windows", _) => 5,
        _ => 0,
    }
}

pub(super) async fn fetch(request: RequestBuilder) -> Result<Value, FlowError> {
    let response = request.send().await.map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() {
        return Err(FlowError::Upstream);
    }
    serde_json::from_slice(&bounded_body(response).await?).map_err(|_| FlowError::Upstream)
}

enum ProjectReply {
    Data(Value),
    Timeout,
    Retry,
}

async fn project_body(mut response: reqwest::Response) -> Result<Option<Vec<u8>>, FlowError> {
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if chunk.len() > MAX_TOKEN_RESPONSE - bytes.len() {
                    return Err(FlowError::Upstream);
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(Some(bytes)),
            Err(error) if error.is_timeout() => return Ok(None),
            Err(_) => return Err(FlowError::Upstream),
        }
    }
}

// Only transient failures allow optional discovery or another onboarding attempt.
async fn project_attempt(request: RequestBuilder) -> Result<ProjectReply, FlowError> {
    let response = match super::refresh::routed(request).await?.send().await {
        Ok(response) => response,
        Err(error) if error.is_timeout() => return Ok(ProjectReply::Timeout),
        Err(error) if error.is_connect() => return Ok(ProjectReply::Retry),
        Err(_) => return Err(FlowError::Upstream),
    };
    match response.status().as_u16() {
        401 | 403 => return Err(FlowError::Denied),
        408 | 429 | 500 | 502 | 503 | 504 => return Ok(ProjectReply::Retry),
        200..=299 => (),
        _ => return Err(FlowError::Upstream),
    }
    let Some(bytes) = project_body(response).await? else {
        return Ok(ProjectReply::Timeout);
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| FlowError::Upstream)?;
    if !value.is_object() || !value["error"].is_null() {
        return Err(FlowError::Upstream);
    }
    Ok(ProjectReply::Data(value))
}

async fn project_request(request: RequestBuilder) -> Result<Option<Value>, FlowError> {
    Ok(match project_attempt(request).await? {
        ProjectReply::Data(value) => Some(value),
        ProjectReply::Timeout | ProjectReply::Retry => None,
    })
}

// Only exhausted transient failures return None; denials and invalid replies stay fatal.
pub(super) async fn lookup(request: RequestBuilder) -> Result<Option<Value>, FlowError> {
    let retry = request.try_clone().ok_or(FlowError::Invalid)?;
    if let Some(value) = project_request(request).await? {
        return Ok(Some(value));
    }
    tokio::time::sleep(antigravity::INTERVAL).await;
    project_request(retry).await
}

fn onboard_setting(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|s| s.trim().parse().ok())
        .filter(|n| *n > 0 && *n <= default).unwrap_or(default)
}

fn onboard_delay() -> u64 {
    let default = antigravity::INTERVAL.as_millis() as u64;
    std::env::var("ONBOARD_RETRY_DELAY_MS").ok().and_then(|s| s.trim().parse().ok())
        .filter(|n: &u64| *n > 0)
        .map_or(default, |n: u64| n.min(MAX_RETRY_DELAY_MS))
}

impl Provider {
    pub(crate) fn cloud_project_id(raw: &str) -> Option<&str> {
        let raw = raw.trim();
        let id = raw.strip_prefix("projects/").unwrap_or(raw);
        ((6..=30).contains(&id.len()) && id.as_bytes()[0].is_ascii_lowercase()
            && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !id.ends_with('-')
            && !matches!(id, "default-cli-project" | "outside-of-project" | "agy-sobi-project"))
            .then_some(id)
    }

    pub(crate) fn cloud_project(row: &Value) -> Option<&str> {
        [&row["projectId"], &row["providerSpecificData"]["projectId"]]
            .into_iter().filter_map(Value::as_str).find(|s| !s.trim().is_empty())
            .and_then(Self::cloud_project_id)
    }

    pub(crate) async fn ensure_chat_project(
        pool: &sqlx::SqlitePool, row: &Value,
    ) -> Result<Value, FlowError> {
        // A stored project was written by the verified exchange or this resolver, so it is
        // served as-is: re-running identity discovery on every TTL expiry would fail accounts
        // whose upstream profile no longer echoes an address.
        if !matches!(row["provider"].as_str(), Some("gemini-cli" | "antigravity"))
            || Self::cloud_project(row).is_some()
        {
            return Ok(row.clone());
        }
        // A recent discovery already found nothing for this token; skip the onboarding poll.
        if discovery_key(row).is_some_and(|key| discovery_blocked(&key)) {
            return Err(FlowError::Unavailable);
        }
        resolve_account_project(pool, row, false).await
    }

    pub(crate) async fn refresh_chat_project(
        pool: &sqlx::SqlitePool, row: &Value,
    ) -> Result<Value, FlowError> {
        if !matches!(row["provider"].as_str(), Some("gemini-cli" | "antigravity")) {
            return Err(FlowError::Invalid);
        }
        resolve_account_project(pool, row, true).await
    }
}

// Accounts Google refuses to provision pay one discovery per token, not one per request.
const DISCOVERY_BACKOFF: Duration = Duration::from_secs(5 * 60);
static DISCOVERY_FAILURES: std::sync::LazyLock<Mutex<HashMap<(String, Vec<u8>), Instant>>> =
    std::sync::LazyLock::new(Default::default);

fn discovery_key(row: &Value) -> Option<(String, Vec<u8>)> {
    let id = row["id"].as_str()?.to_owned();
    let token = secret(&row["accessToken"]).ok()?;
    // Keyed by token too, so a reconnect or refresh clears the backoff by itself.
    let token_hash: Vec<u8> = digest(&SHA256, token.as_bytes()).as_ref().to_vec();
    Some((id, token_hash))
}

fn discovery_blocked(key: &(String, Vec<u8>)) -> bool {
    DISCOVERY_FAILURES.lock().unwrap_or_else(|e| e.into_inner())
        .get(key).is_some_and(|until| *until > Instant::now())
}

fn block_discovery(key: (String, Vec<u8>)) {
    let now = Instant::now();
    let mut failures = DISCOVERY_FAILURES.lock().unwrap_or_else(|e| e.into_inner());
    failures.retain(|_, until| *until > now);
    failures.insert(key, now + DISCOVERY_BACKOFF);
}

fn clear_discovery(key: &(String, Vec<u8>)) {
    DISCOVERY_FAILURES.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
}

// Round-robin writes both usage counters and advances updatedAt to lastUsedAt.
fn usage_write(row: &Value, latest: &Value) -> bool {
    latest["lastUsedAt"] != row["lastUsedAt"]
        || latest["consecutiveUseCount"] != row["consecutiveUseCount"]
        || (!latest["updatedAt"].is_null() && latest["updatedAt"] == latest["lastUsedAt"])
}

pub(super) async fn current_project_account(pool: &sqlx::SqlitePool, row: &Value) -> Result<Value, FlowError> {
    let id = row["id"].as_str().ok_or(FlowError::Invalid)?;
    let latest = crate::db::get_provider_connection_by_id(pool, id).await
        .map_err(|_| FlowError::Unavailable)?.ok_or(FlowError::NotFound)?;
    let mut expected = row.clone();
    // Allow usage counters and a project populated by a concurrent lookup only.
    for key in ["lastUsedAt", "consecutiveUseCount", "updatedAt", "projectId"] {
        if let Some(value) = latest.get(key) {
            expected[key] = value.clone();
        }
    }
    if (latest["updatedAt"] != row["updatedAt"] && latest["projectId"] == row["projectId"]
            && !usage_write(row, &latest))
        || expected != latest || latest["isActive"] != true || latest["authType"] != "oauth"
        || RefreshError::chat_access_expired(&latest)
        || (latest["projectId"] != row["projectId"] && (Provider::cloud_project(row).is_some()
            || Provider::cloud_project(&latest).is_none()))
    {
        return Err(FlowError::Identity);
    }
    Ok(latest)
}

async fn resolve_account_project(
    pool: &sqlx::SqlitePool, row: &Value, force: bool,
) -> Result<Value, FlowError> {
    // Fixed stripes keep lock storage bounded even when accounts are deleted.
    static LOCKS: [tokio::sync::Mutex<()>; 256] = [const { tokio::sync::Mutex::const_new(()) }; 256];
    let id = row["id"].as_str().ok_or(FlowError::Invalid)?;
    let index = digest(&SHA256, id.as_bytes()).as_ref()[0] as usize;
    let _guard = LOCKS[index].lock().await;
    let current = current_project_account(pool, row).await?;
    let stored = Provider::cloud_project(&current).is_some();
    // Eager refresh re-discovers rows that already had a project; chat serves the stored one.
    let rediscover = force && Provider::cloud_project(row).is_some();
    if stored && !rediscover {
        return Ok(current);
    }
    let key = discovery_key(&current);
    // Recheck under the stripe: a concurrent request may have just exhausted discovery.
    if key.as_ref().is_some_and(discovery_blocked) {
        return Err(FlowError::Unavailable);
    }
    let project = match discover_project(pool, &current).await {
        Ok(project) => {
            if let Some(key) = &key {
                clear_discovery(key);
            }
            project
        }
        Err(error) => {
            // A refused or un-provisionable account would otherwise repeat the whole poll,
            // including onboarding, on every chat request.
            if let Some(key) = key
                && matches!(&error, FlowError::Identity | FlowError::Denied | FlowError::Upstream)
            {
                block_discovery(key);
            }
            return Err(error);
        }
    };
    let mut expected = current_project_account(pool, &current).await?;
    let mut saved = None;
    for attempt in 0..3 {
        if expected["projectId"] == project {
            saved = Some(expected);
            break;
        }
        if expected["projectId"] != current["projectId"] {
            return Err(FlowError::Identity);
        }
        let written = crate::db::update_provider_connection_if_current(
            pool, id, &json!({"projectId":project.as_str()}), Some(&expected),
        ).await.map_err(|_| FlowError::Unavailable)?;
        match written {
            Some(row) => {
                saved = Some(row);
                break;
            }
            None if attempt < 2 => {
                let latest = current_project_account(pool, &expected).await?;
                expected = latest;
            }
            None => return Err(FlowError::Identity),
        }
    }
    let saved = saved.ok_or(FlowError::Identity)?;
    if Provider::cloud_project(&saved) != Some(project.as_str()) {
        return Err(FlowError::Identity);
    }
    Ok(saved)
}

// Runtime onboarding polls the POST endpoint directly, honoring ONBOARD_* retry settings.
pub(super) async fn onboard_project(
    pool: &sqlx::SqlitePool,
    row: &Value,
    metadata: &Value,
    tier: &str,
    request: impl Fn(&Value) -> RequestBuilder,
) -> Result<String, FlowError> {
    let attempts = onboard_setting("ONBOARD_MAX_ATTEMPTS", antigravity::POLLS as u64);
    let delay = onboard_delay();
    let timeout = Duration::from_millis(onboard_setting(
        "ONBOARD_TIMEOUT_MS", TOKEN_TIMEOUT.as_millis() as u64,
    ));
    let body = json!({"tier_id":tier,"metadata":metadata});
    let mut timed_out = false;
    for attempt in 0..attempts {
        if attempt > 0 {
            // Match the JS flow: an aborted attempt retries after the base delay without jitter.
            let jitter = if timed_out { 0 } else { rand::random::<u64>() % JITTER_MS };
            tokio::time::sleep(Duration::from_millis(delay + jitter)).await;
        }
        let latest = current_project_account(pool, row).await?;
        if latest["projectId"] != row["projectId"] {
            return Err(FlowError::Identity);
        }
        let reply = project_attempt(request(&body).timeout(timeout)).await?;
        timed_out = matches!(&reply, ProjectReply::Timeout);
        let ProjectReply::Data(result) = reply else {
            continue;
        };
        antigravity::eligible(&result, Some(tier))?;
        let response = &result["response"];
        if !response["error"].is_null() {
            return Err(FlowError::Upstream);
        }
        antigravity::eligible(response, Some(tier))?;
        if result["done"] == true
            && let Some(id) = antigravity::project(response)?
        {
            return Ok(id.to_owned());
        }
    }
    Err(FlowError::Upstream)
}

pub(super) fn require_google_anchor(row: &Value, key: &str) -> Result<(), FlowError> {
    if email(&row["email"]).is_none() && secret(&row["providerSpecificData"][key]).is_err() {
        return Err(FlowError::Identity);
    }
    Ok(())
}

pub(super) fn verify_google_account(row: &Value, user: &Value, key: &str) -> Result<(), FlowError> {
    let stored = &row["providerSpecificData"][key];
    let next = &user["providerSpecificData"][key];
    let address = email(&user["email"]).ok_or(FlowError::Identity)?;
    if secret(next).is_err() || (!stored.is_null() && stored != next)
        || email(&row["email"]).is_some_and(|old| !old.eq_ignore_ascii_case(address))
    {
        return Err(FlowError::Identity);
    }
    Ok(())
}

async fn discover_project(pool: &sqlx::SqlitePool, row: &Value) -> Result<String, FlowError> {
    use crate::open_sse::lib::{NetworkPolicy, client};
    let provider = row["provider"].as_str().ok_or(FlowError::Invalid)?;
    let (user_url, binding) = match provider {
        "antigravity" => (antigravity::USER, antigravity::BINDING),
        "gemini-cli" => (USER, "sub"),
        _ => return Err(FlowError::Invalid),
    };
    require_google_anchor(row, binding)?;
    let token = secret(&row["accessToken"])?;
    let proxy = RefreshError::saved_proxy(pool, row, provider).await.map_err(|_| FlowError::Unavailable)?;
    let user_url = reqwest::Url::parse(user_url).map_err(|_| FlowError::Invalid)?;
    let url = reqwest::Url::parse(PROJECT).map_err(|_| FlowError::Invalid)?;
    let (user_http, http, route) = if proxy.as_deref().is_some_and(crate::open_sse::lib::is_relay) {
        // The worker re-resolves the saved route; each operation requires its own endpoint approval.
        let transport = oauth_client()?;
        (transport.clone(), transport, proxy)
    } else {
        let policy = NetworkPolicy { proxy: proxy.as_deref(), ..Default::default() };
        let user = client(&user_url, &policy, true).await.map_err(|_| FlowError::Unavailable)?;
        let project = client(&url, &policy, true).await.map_err(|_| FlowError::Unavailable)?;
        (user, project, None)
    };
    super::refresh::REFRESH_ROUTE.scope(route, async move {
    let user = if provider == "antigravity" {
        antigravity::identity(&user_http, token).await?
    } else {
        gemini_identity(&user_http, token).await?
    };
    verify_google_account(row, &user, binding)?;
    if provider == "antigravity" {
        return antigravity::resolve(&http, token, Some((pool, row))).await;
    }
    let metadata = json!({"ideType":9,"platform":platform(),"pluginType":2});
    let request = |endpoint: &'static str| {
        http.post(endpoint).bearer_auth(token).timeout(TOKEN_TIMEOUT)
            .header("User-Agent", "google-api-nodejs-client/9.15.1")
            .header("X-Goog-Api-Client", "google-cloud-sdk vscode_cloudshelleditor/0.1")
            .header("Client-Metadata", metadata.to_string())
    };
    let loaded = lookup(request(PROJECT).json(&json!({"metadata":metadata})))
        .await?.unwrap_or_default();
    let tier = loaded["allowedTiers"].as_array().into_iter().flatten()
        .filter(|tier| tier["isDefault"] == true)
        .filter_map(|tier| tier["id"].as_str().map(str::trim))
        .find(|id| valid_id(id)).unwrap_or("legacy-tier");
    let selected = antigravity::tier(&loaded)?.1.unwrap_or(tier);
    antigravity::eligible(&loaded, Some(selected))?;
    if let Some(id) = antigravity::project(&loaded)? {
        return Ok(id.to_owned());
    }
    antigravity::eligible(&loaded, Some(tier))?;
    onboard_project(pool, row, &metadata, tier, |body: &Value| {
        request(antigravity::ONBOARD).json(body)
    }).await
    }).await
}

pub(super) async fn gemini_identity(client: &Client, token: &str) -> Result<Value, FlowError> {
    let user = fetch(super::refresh::routed(client.get(USER).bearer_auth(token).timeout(TOKEN_TIMEOUT)).await?).await?;
    if !user["error"].is_null() || user["verified_email"] != true {
        return Err(FlowError::Identity);
    }
    let address = email(&user["email"]).ok_or(FlowError::Identity)?;
    let id = user["id"]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or(FlowError::Identity)?;
    Ok(json!({"email":address,"providerSpecificData":{"sub":id}}))
}

pub(super) async fn gemini(data: &mut Value) -> Result<(), FlowError> {
    let client = oauth_client()?;
    let token = secret(&data["accessToken"])?;
    secret(&data["refreshToken"])?;
    let mut user = gemini_identity(&client, token).await?;
    let request = client.post(PROJECT).bearer_auth(token).json(&json!({
        "metadata":{"ideType":9,"platform":platform(),"pluginType":2},"mode":1
    }));
    data["email"] = user["email"].take();
    data["providerSpecificData"] = user["providerSpecificData"].take();
    // Project discovery is optional for accounts not yet onboarded to Code Assist.
    if let Some(result) = lookup(request.timeout(TOKEN_TIMEOUT)).await? {
        antigravity::eligible(&result, antigravity::tier(&result)?.1)?;
        if let Some(id) = antigravity::project(&result)? {
            data["projectId"] = json!(id);
        }
    }
    Ok(())
}

fn hash(value: &str) -> String {
    base64url(digest(&SHA256, value.as_bytes()).as_ref())
}

pub(super) fn oidc_nonce(challenge: &str) -> String {
    hash(&format!("nonce:{challenge}"))
}

fn key_pair(key: &Value) -> Result<EcdsaKeyPair, FlowError> {
    let rng = SystemRandom::new();
    let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let decode = |v: &Value| {
        let text = v.as_str().filter(|s| s.len() == P256_COMPONENT_CHARS)?;
        decode_url(text).filter(|bytes| bytes.len() == 32)
    };
    if let Some(encoded) = key.get("pkcs8") {
        let doc = encoded
            .as_str()
            .filter(|s| s.len() <= MAX_CODE)
            .and_then(decode_url)
            .ok_or(FlowError::Identity)?;
        return EcdsaKeyPair::from_pkcs8(alg, &doc, &rng).map_err(|_| FlowError::Identity);
    }
    if key["kty"] != "EC" || key["crv"] != "P-256" {
        return Err(FlowError::Identity);
    }
    let mut public = vec![4];
    public.extend(decode(&key["x"]).ok_or(FlowError::Identity)?);
    public.extend(decode(&key["y"]).ok_or(FlowError::Identity)?);
    let private = decode(&key["d"]).ok_or(FlowError::Identity)?;
    EcdsaKeyPair::from_private_key_and_public_key(alg, &private, &public, &rng)
        .map_err(|_| FlowError::Identity)
}

fn proof(
    key: &EcdsaKeyPair,
    jti: String,
    iat: i64,
    nonce: Option<&str>,
) -> Result<reqwest::header::HeaderValue, FlowError> {
    let point = key.public_key().as_ref();
    let header = json!({"typ":"dpop+jwt","alg":"ES256","jwk":{
        "kty":"EC","crv":"P-256","x":base64url(&point[1..33]),"y":base64url(&point[33..])
    }});
    let mut payload = json!({"htm":"POST","htu":TOKEN,"jti":jti,"iat":iat});
    if let Some(value) = nonce {
        payload["nonce"] = json!(value);
    }
    let input = format!(
        "{}.{}",
        base64url(header.to_string().as_bytes()),
        base64url(payload.to_string().as_bytes())
    );
    let signature = key
        .sign(&SystemRandom::new(), input.as_bytes())
        .map_err(|_| FlowError::Unavailable)?;
    let mut value = reqwest::header::HeaderValue::from_str(&format!(
        "{input}.{}",
        base64url(signature.as_ref())
    ))
    .map_err(|_| FlowError::Unavailable)?;
    value.set_sensitive(true);
    Ok(value)
}

fn plan_form(client: &Client, fields: &[(&str, &str)]) -> Result<RequestBuilder, FlowError> {
    let mut fields = fields.to_vec();
    fields.push(("client_id", Provider::Plan.client_id()));
    Ok(form(client, Provider::Plan, &fields)?
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(30)))
}

fn plan_scope(scope: &Value) -> Option<String> {
    let raw = scope.as_str().filter(|s| s.len() <= MAX_TOKEN_RESPONSE)?;
    let mut scopes: Vec<_> = raw.split_ascii_whitespace().collect();
    let required = PLAN_SCOPE.split_ascii_whitespace().next_back()?;
    if !scopes.contains(&required) {
        return None;
    }
    scopes.sort_unstable();
    scopes.dedup();
    Some(scopes.join(" "))
}

pub(super) fn same_plan_scope(left: &Value, right: &Value) -> bool {
    plan_scope(left).is_some_and(|scope| Some(scope) == plan_scope(right))
}

const PLAN_SESSION_LIMIT: Duration = Duration::from_secs(24 * 60 * 60);
type PlanDigest = [u8; 32];
struct PlanGrant {
    binding: PlanDigest,
    access_until: Instant,
    session_until: Instant,
}
#[derive(Default)]
struct PlanSlot {
    active: Option<PlanGrant>,
    pending: bool,
}
static PLAN_GRANTS: std::sync::LazyLock<Mutex<HashMap<PlanDigest, PlanSlot>>> =
    std::sync::LazyLock::new(Default::default);

fn plan_subject(row: &Value) -> Option<&str> {
    row["providerSpecificData"]["sub"].as_str().filter(|s| valid_id(s))
}

fn plan_binding(row: &Value) -> Option<(PlanDigest, PlanDigest)> {
    let extra = &row["providerSpecificData"];
    let scope = plan_scope(&row["scope"])?;
    if row["provider"] != Provider::Plan.name() || row["authType"] != "oauth"
        || scope != plan_scope(&extra["scope"])?
    {
        return None;
    }
    let id = row["id"].as_str().filter(|s| valid_id(s))?;
    let sub = plan_subject(row)?;
    let mut context = ring::digest::Context::new(&SHA256);
    for field in [id, sub, row["email"].as_str()?, row["lastRefreshAt"].as_str()?, secret(&row["accessToken"]).ok()?,
        secret(&row["refreshToken"]).ok()?, secret(&extra["dpopJwk"]["pkcs8"]).ok()?,
        scope.as_str(), row["expiresAt"].as_str()?]
    {
        if field.is_empty() || field.len() > MAX_TOKEN_RESPONSE {
            return None;
        }
        context.update(&field.len().to_be_bytes());
        context.update(field.as_bytes());
    }
    Some((refresh::fingerprint(sub.as_bytes()), context.finish().as_ref().try_into().ok()?))
}

pub(super) struct PlanReservation {
    subject: PlanDigest,
    previous_session: Option<Instant>,
}

impl Drop for PlanReservation {
    fn drop(&mut self) {
        let Ok(mut grants) = PLAN_GRANTS.lock() else { return };
        if let Some(slot) = grants.get_mut(&self.subject) {
            slot.pending = false;
            if slot.active.is_none() {
                grants.remove(&self.subject);
            }
        }
    }
}

pub(super) fn reserve_plan(row: &Value) -> Result<PlanReservation, FlowError> {
    let subject = refresh::fingerprint(plan_subject(row).ok_or(FlowError::Identity)?.as_bytes());
    let mut grants = PLAN_GRANTS.lock().map_err(|_| FlowError::Unavailable)?;
    let now = Instant::now();
    grants.retain(|_, slot| {
        slot.pending || slot.active.as_ref().is_some_and(|grant| grant.session_until > now)
    });
    if grants.len() >= MAX_PENDING && !grants.contains_key(&subject) {
        return Err(FlowError::Unavailable);
    }
    let slot = grants.entry(subject).or_default();
    if slot.pending {
        return Err(FlowError::Unavailable);
    }
    slot.pending = true;
    Ok(PlanReservation { subject, previous_session: None })
}

impl PlanReservation {
    pub(super) fn commit(self, expected: &Value, row: &Value) -> Result<(), FlowError> {
        let (subject, binding) = plan_binding(expected).ok_or(FlowError::Identity)?;
        if subject != self.subject || plan_binding(row) != Some((subject, binding)) {
            return Err(FlowError::Identity);
        }
        let mut grants = PLAN_GRANTS.lock().map_err(|_| FlowError::Unavailable)?;
        let slot = grants.get_mut(&subject).ok_or(FlowError::Unavailable)?;
        let now = Instant::now();
        let session_until = self.previous_session.unwrap_or(now + PLAN_SESSION_LIMIT);
        let remaining = refresh::time(&row["expiresAt"]).ok_or(FlowError::Identity)?
            .saturating_sub(chrono::Utc::now().timestamp_millis());
        if remaining <= 0 || session_until <= now {
            return Err(FlowError::Identity);
        }
        let access_until = now + Duration::from_millis(remaining as u64).min(PLAN_SESSION_LIMIT);
        slot.active = Some(PlanGrant { binding, access_until, session_until });
        Ok(())
    }
}

pub(super) fn has_plan_session(row: &Value) -> bool {
    let Some((subject, binding)) = plan_binding(row) else {
        return false;
    };
    PLAN_GRANTS.lock().is_ok_and(|grants| {
        grants.get(&subject).and_then(|slot| slot.active.as_ref()).is_some_and(|grant| {
            grant.binding == binding && grant.session_until > Instant::now()
        })
    })
}

// Consume the previous grant before rotation, including on rejection or a lost reply.
pub(super) fn take_plan(row: &Value) -> Option<PlanReservation> {
    let (subject, binding) = plan_binding(row)?;
    let mut grants = PLAN_GRANTS.lock().ok()?;
    let slot = grants.get_mut(&subject)?;
    let grant = slot.active.as_ref()?;
    if slot.pending || grant.binding != binding || grant.session_until <= Instant::now() {
        return None;
    }
    let previous_session = Some(slot.active.take()?.session_until);
    slot.pending = true;
    Some(PlanReservation { subject, previous_session })
}

impl Provider {
    pub(crate) fn plan_session_missing(row: &Value) -> bool {
        let Some(sub) = plan_subject(row) else { return true };
        let subject = refresh::fingerprint(sub.as_bytes());
        let Ok(grants) = PLAN_GRANTS.lock() else { return true };
        // A GET snapshot can predate rotation, so a changed binding alone is inconclusive.
        grants.get(&subject).is_none_or(|slot| {
            !slot.pending && slot.active.as_ref().is_none_or(|grant| grant.session_until <= Instant::now())
        })
    }

    pub(crate) fn verified_plan_token(row: &Value) -> Option<&str> {
        let (subject, binding) = plan_binding(row)?;
        let grants = PLAN_GRANTS.lock().ok()?;
        let grant = grants.get(&subject)?.active.as_ref()?;
        let now = Instant::now();
        if grant.binding != binding || now >= grant.access_until || now >= grant.session_until
            || refresh::time(&row["expiresAt"])? <= chrono::Utc::now().timestamp_millis()
        {
            return None;
        }
        row["accessToken"].as_str()
    }
}

fn validate(result: &Value) -> Result<(), FlowError> {
    secret(&result["access_token"])?;
    if !result["error"].is_null() || !result["expires_in"].as_i64().is_some_and(|s| s > 0) {
        return Err(FlowError::Upstream);
    }
    Ok(())
}

pub(super) fn refresh_expiry(
    data: &mut Value,
    seconds: Option<i64>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<(), FlowError> {
    let mut expiry = json!({});
    set_expiry(&mut expiry, seconds, now)?;
    data["providerSpecificData"]["refreshExpiresAt"] = expiry["expiresAt"].take();
    Ok(())
}

pub(super) async fn refresh_plan(
    client: &Client,
    extra: &Value,
    token: &str,
) -> Result<refresh::Grant, FlowError> {
    use refresh::Grant;
    let Ok(key) = key_pair(&extra["dpopJwk"]) else {
        return Ok(Grant::Reauthorize);
    };
    let mut challenge = extra["dpopNonce"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_CODE)
        .map(str::to_owned);
    let mut used_nonce = false;
    let mut clock_retried = false;
    loop {
        let response = refresh::routed(plan_form(
            client,
            &[("grant_type", "refresh_token"), ("refresh_token", token)],
        )?
        .header(
            "DPoP",
            proof(&key, nonce()?, proof_time(), challenge.as_deref())?,
        )).await?
        .send()
        .await
        .map_err(|_| FlowError::Upstream)?;
        let status = response.status();
        let next = response
            .headers()
            .get("dpop-nonce")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty() && s.len() <= MAX_CODE)
            .map(str::to_owned);
        let offset = response
            .headers()
            .get("date")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| chrono::DateTime::parse_from_rfc2822(s).ok())
            .map(|d| d.timestamp() - chrono::Utc::now().timestamp());
        let body: Value = serde_json::from_slice(&bounded_body(response).await?)
            .map_err(|_| FlowError::Upstream)?;
        if status.is_success() {
            validate(&body)?;
            let scope = body.get("scope");
            if scope.is_some_and(|value| plan_scope(value).is_none()) {
                return Ok(Grant::Reauthorize);
            }
            let rotated = body
                .get("refresh_token")
                .map(secret)
                .transpose()?
                .unwrap_or(token);
            let now = chrono::Utc::now();
            let mut patch = json!({"accessToken":body["access_token"],"refreshToken":rotated,
                "lastRefreshAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
                "providerSpecificData":{"dpopNonce":next.or(challenge)}});
            if let Some(scope) = scope {
                patch["providerSpecificData"]["scope"] = scope.clone();
            }
            if rotated != token || !body["refresh_token_expires_in"].is_null() {
                let lifetime = body.get("refresh_token_expires_in").filter(|v| !v.is_null())
                    .map(|v| v.as_i64().ok_or(FlowError::Upstream)).transpose()?;
                refresh_expiry(&mut patch, lifetime, now)?;
            }
            set_expiry(&mut patch, body["expires_in"].as_i64(), now)?;
            return Ok(Grant::Tokens(patch));
        }
        match (status.as_u16(), body["error"].as_str()) {
            (400, Some("use_dpop_nonce")) if !used_nonce && next.is_some() && next != challenge => {
                challenge = next;
                used_nonce = true;
            }
            (400, Some("invalid_dpop_proof")) if !clock_retried => {
                let Some(offset) = offset else {
                    return Ok(Grant::Rejected);
                };
                PLAN_CLOCK_OFFSET.store(offset, Ordering::Relaxed);
                clock_retried = true;
            }
            (400 | 401, Some("invalid_grant" | "unauthorized_client")) => {
                return Ok(Grant::Reauthorize);
            }
            _ => return Ok(Grant::Rejected),
        }
    }
}

pub(super) async fn plan(client: &Client, attempt: &Exchange) -> Result<Value, FlowError> {
    let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
        .map_err(|_| FlowError::Unavailable)?;
    let mut extra = json!({"dpopJwk":{"pkcs8":base64url(doc.as_ref())}});
    let key = key_pair(&extra["dpopJwk"])?;
    let now = chrono::Utc::now();
    let request = plan_form(
        client,
        &[
            ("grant_type", "authorization_code"),
            ("code", &attempt.code),
            ("code_verifier", &attempt.code_verifier),
            ("redirect_uri", &attempt.redirect_uri),
        ],
    )?
    .header(
        "DPoP",
        proof(&key, hash(&attempt.code), proof_time(), None)?,
    );
    let result = fetch(request).await?;
    validate(&result)?;
    let identity = claims(secret(&result["id_token"])?).ok_or(FlowError::Identity)?;
    let sub = identity["sub"]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or(FlowError::Identity)?;
    let address = email(&identity["email"]).ok_or(FlowError::Identity)?;
    if !matches!(
        identity["iss"].as_str(),
        Some("https://accounts.google.com" | "accounts.google.com")
    ) || identity["aud"] != Provider::Plan.client_id()
        || identity["email_verified"] != true
        || identity["nonce"].as_str() != Some(attempt.plan_nonce.as_deref().ok_or(FlowError::Identity)?)
        || identity["exp"]
            .as_i64()
            .is_none_or(|s| s < chrono::Utc::now().timestamp() - SKEW)
        || plan_scope(&result["scope"]).is_none()
    {
        return Err(FlowError::Identity);
    }
    let refresh = secret(&result["refresh_token"])?;
    let refresh::Grant::Tokens(mut data) = refresh_plan(client, &extra, refresh).await? else {
        return Err(FlowError::Upstream);
    };
    if data["refreshToken"] == refresh && data["providerSpecificData"]["refreshExpiresAt"].is_null()
    {
        refresh_expiry(&mut data, result["refresh_token_expires_in"].as_i64(), now)?;
    }
    // A refresh may omit scope; only inherit from this code exchange.
    if data["providerSpecificData"]["scope"].is_null() {
        data["providerSpecificData"]["scope"] = result["scope"].clone();
    } else if !same_plan_scope(&data["providerSpecificData"]["scope"], &result["scope"]) {
        return Err(FlowError::Identity);
    }
    data["providerSpecificData"]["sub"] = json!(sub);
    data["providerSpecificData"]["dpopJwk"] = extra["dpopJwk"].take();
    data["email"] = json!(address);
    data["scope"] = data["providerSpecificData"]["scope"].clone();
    data["provider"] = json!(Provider::Plan.name());
    data["authType"] = json!("oauth");
    data["testStatus"] = json!("active");
    Ok(data)
}
