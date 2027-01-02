use super::{FlowError, MAX_CODE, bounded_body, email, oauth_client, valid_id};
use serde::Deserialize;
use serde_json::{Value, json};

const ZED_USER: &str = "https://cloud.zed.dev/client/users/me";
const DEFAULT_REGION: &str = "us-east-1";
const KIRO_IDE: &str = "1.4.154";
const KIRO_SDK: &str = "1.0.0";
const KEY_LIFETIME: chrono::TimeDelta = chrono::TimeDelta::days(365);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Zed {
    access_token: Option<String>,
    user_id: Option<Value>,
    system_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Kiro {
    #[serde(default)]
    api_key: Value,
    region: Option<String>,
}

pub(crate) enum Error {
    Bad(&'static str),
    Rejected(&'static str),
    Rotation(&'static str),
    Flow(FlowError),
}

impl From<FlowError> for Error {
    fn from(err: FlowError) -> Self {
        Self::Flow(err)
    }
}

fn secret<'a>(value: Option<&'a str>, missing: &'static str) -> Result<&'a str, Error> {
    let token = value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or(Error::Bad(missing))?;
    if token.len() > MAX_CODE || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(Error::Bad("Invalid credential"));
    }
    Ok(token)
}

async fn verify(request: reqwest::RequestBuilder, message: &'static str) -> Result<Value, Error> {
    let response = request
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() {
        return Err(Error::Rejected(message));
    }
    serde_json::from_slice(&bounded_body(response).await?)
        .map_err(|_| Error::Flow(FlowError::Upstream))
}

pub(super) async fn save(pool: &sqlx::SqlitePool, mut data: Value) -> Result<Value, Error> {
    data["allowOverwrite"] = json!(false);
    data["testStatus"] = json!("active");
    let saved = crate::db::create_provider_connection(pool, &data)
        .await
        .map_err(|_| FlowError::Unavailable)?;
    let id = saved["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(FlowError::Unavailable)?;
    Ok(saved_result(&data, id))
}

pub(super) fn saved_result(data: &Value, id: &str) -> Value {
    let mut result = json!({"success":true});
    result["connection"] = json!({"id":id,"provider":data["provider"],"email":data["email"]});
    if data["provider"] == "zed" {
        result["connection"]["displayName"] = data["displayName"].clone();
    }
    result
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Cursor {
    access_token: Option<String>,
    machine_id: Option<String>,
    refresh_token: Option<String>,
    dpop_jwk: Option<CursorJwk>,
}

#[derive(Deserialize)]
struct CursorJwk {
    kty: String,
    crv: String,
    x: String,
    y: String,
    d: String,
}

impl CursorJwk {
    fn validated(&self) -> Result<Value, Error> {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair};

        const INVALID: &str = "Cursor DPoP key must be a P-256 private JWK";
        if self.kty != "EC" || self.crv != "P-256" {
            return Err(Error::Bad(INVALID));
        }
        let decode = |part: &str| {
            let mut bytes = [0u8; 32];
            if part.len() != 43 || URL_SAFE_NO_PAD.decode_slice(part, &mut bytes).ok() != Some(bytes.len()) {
                return Err(Error::Bad(INVALID));
            }
            Ok(bytes)
        };
        let mut public = vec![0x04];
        public.extend_from_slice(&decode(&self.x)?);
        public.extend_from_slice(&decode(&self.y)?);
        EcdsaKeyPair::from_private_key_and_public_key(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            &decode(&self.d)?,
            &public,
            &ring::rand::SystemRandom::new(),
        ).map_err(|_| Error::Bad(INVALID))?;
        Ok(json!({"kty":self.kty,"crv":self.crv,"x":self.x,"y":self.y,"d":self.d}))
    }
}

pub(crate) fn valid_cursor_machine(machine: &str) -> bool {
    const MIN_MACHINE_HEX: usize = 32;
    machine.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && machine.bytes().filter(u8::is_ascii_hexdigit).count() >= MIN_MACHINE_HEX
}

pub(crate) async fn cursor(pool: &sqlx::SqlitePool, input: Cursor) -> Result<Value, Error> {
    const MIN_TOKEN: usize = 50;
    const LIFETIME: i64 = 86_400;
    const REFRESH_PREFIX: &str = "session_rt_";
    let access = secret(input.access_token.as_deref(), "Access token is required")?;
    let machine = secret(input.machine_id.as_deref(), "Machine ID is required")?;
    if access.starts_with("cursor-safe-storage:") || access.len() < MIN_TOKEN {
        return Err(Error::Bad("Invalid Cursor access token format"));
    }
    if !valid_cursor_machine(machine) {
        return Err(Error::Bad("Invalid machine ID format. Expected UUID format."));
    }
    let refresh = input.refresh_token.as_deref().map(|raw| {
        let token = secret(Some(raw), "Invalid Cursor refresh token")?;
        if !token.starts_with(REFRESH_PREFIX) || token.len() == REFRESH_PREFIX.len() {
            return Err(Error::Bad("Invalid Cursor refresh token"));
        }
        Ok(token)
    }).transpose()?;
    let mut extra = json!({"machineId":machine,"authMethod":"imported","provider":"Imported"});
    if let Some(key) = input.dpop_jwk {
        extra["dpopJwk"] = key.validated()?;
        extra["tokenType"] = json!("DPoP");
    }
    // Offline checks cannot establish account identity or a successful provider test.
    let mut data = json!({"provider":"cursor","authType":"oauth","accessToken":access,
        "refreshToken":refresh,"providerSpecificData":extra,"allowOverwrite":false,
        "testStatus":"unknown"});
    super::set_expiry(&mut data, Some(LIFETIME), chrono::Utc::now())?;
    let saved = crate::db::create_provider_connection(pool, &data)
        .await
        .map_err(|_| FlowError::Unavailable)?;
    let id = saved["id"].as_str().filter(|s| !s.is_empty()).ok_or(FlowError::Unavailable)?;
    Ok(json!({"success":true,"connection":{"id":id,"provider":"cursor","email":null}}))
}

type GrokKey = [u8; 32];
const MAX_GROK_CLAIMS: usize = 8192;
const MAX_GROK_ROWS: usize = 100;

#[derive(Default)]
pub(crate) struct GrokImports {
    // No deadline while in flight or when a rotated credential could not be saved.
    claims: std::sync::Mutex<std::collections::HashMap<GrokKey, Option<std::time::Instant>>>,
}

struct GrokClaim<'a> {
    imports: &'a GrokImports,
    key: GrokKey,
    quarantine: bool,
}

impl GrokImports {
    fn claim(&self, key: GrokKey) -> Result<GrokClaim<'_>, Error> {
        const MAX_CLAIMS: usize = MAX_GROK_CLAIMS;
        let busy = || Error::Bad("Grok import temporarily unavailable");
        let mut claims = self.claims.lock().map_err(|_| busy())?;
        if claims.contains_key(&key) {
            return Err(Error::Rotation("Duplicate Grok refresh token"));
        }
        if claims.len() >= MAX_CLAIMS {
            return Err(busy());
        }
        claims.insert(key, None);
        Ok(GrokClaim { imports: self, key, quarantine: false })
    }
}

impl Drop for GrokClaim<'_> {
    fn drop(&mut self) {
        const REPLAY_WINDOW: std::time::Duration = std::time::Duration::from_secs(600);
        if !self.quarantine {
            if let Ok(mut claims) = self.imports.claims.lock() {
                claims.insert(self.key, Some(std::time::Instant::now() + REPLAY_WINDOW));
            }
        }
    }
}

pub(crate) async fn grok_bulk(
    pool: &sqlx::SqlitePool,
    input: Value,
    imports: &GrokImports,
) -> Result<Value, Error> {
    let accounts = match &input {
        Value::Array(items) => items.as_slice(),
        Value::Object(obj) => match obj.get("accounts") {
            Some(Value::Array(items)) => items.as_slice(),
            _ => std::slice::from_ref(&input),
        },
        _ => return Err(Error::Bad("No accounts provided")),
    };
    if accounts.is_empty() {
        return Err(Error::Bad("No accounts provided"));
    }
    let client = oauth_client()?;
    // Bound response amplification even for arrays of tiny invalid items.
    if accounts.len() > MAX_GROK_ROWS { return Err(Error::Bad("Too many accounts")); }
    {
        let mut claims = imports.claims.lock().map_err(|_| Error::Bad("Grok import temporarily unavailable"))?;
        let now = std::time::Instant::now();
        claims.retain(|_, until| until.is_none_or(|deadline| deadline > now));
    }
    let mut results = Vec::with_capacity(accounts.len());
    let mut success = 0usize;
    // Reserve the entire batch before the first await, including slow trailing rows.
    let mut batch: Vec<_> = accounts.iter().map(|item| {
        if !item.is_object() { return Err(Error::Bad("Item is not an object")); }
        let access_only=["refresh_token","refreshToken"].iter().all(|k|item[*k].is_null() || item[*k]=="");
        let token=if access_only {
            secret(item["access_token"].as_str().filter(|s|!s.is_empty()).or_else(||item["accessToken"].as_str()),"Missing access_token / accessToken")?
        }else{grok_refresh(item)?};
        let mut key = [0; 32];
        key.copy_from_slice(ring::digest::digest(&ring::digest::SHA256, token.as_bytes()).as_ref());
        Ok::<_, Error>((token, imports.claim(key)?,access_only))
    }).collect();
    for (index, entry) in batch.iter_mut().enumerate() {
        let outcome = match entry {
            Ok((token, _, true)) => grok_access_only(pool,&client,token,&accounts[index]).await,
            Ok((refresh, claim, false)) => grok_account(pool, &client, refresh, claim).await,
            Err(err) => Err(match err {
                Error::Rotation(reason) => Error::Rotation(*reason),
                Error::Bad(reason) => Error::Bad(*reason),
                _ => Error::Bad("Invalid Grok account"),
            }),
        };
        match outcome {
            Ok(saved) => {
                success += 1;
                let row = &saved["connection"];
                results.push(json!({"index":index,"ok":true,"id":row["id"],"email":row["email"]}));
            }
            Err(Error::Rotation(message)) => {
                results.push(json!({"index":index,"ok":false,"retryable":false,"error":message}));
            }
            Err(err) => {
                let message = match err {
                    Error::Bad(reason) => reason,
                    Error::Flow(FlowError::Unavailable) => "Unable to save account",
                    _ => "Unable to verify Grok account",
                };
                results.push(json!({"index":index,"ok":false,"error":message}));
            }
        }
    }
    Ok(json!({"total":accounts.len(),"success":success,"failed":accounts.len()-success,"results":results}))
}

async fn grok_access_only(pool:&sqlx::SqlitePool,client:&reqwest::Client,token:&str,item:&Value)->Result<Value,Error>{
    let settings=crate::db::get_settings(pool).await.map_err(|_|FlowError::Unavailable)?;
    if !super::RefreshError::direct_probe(&settings,"grok-cli",item){return Err(FlowError::Unavailable.into());}
    let profile=super::device::request(client.get("https://cli-chat-proxy.grok.com/v1/user?include=subscription").bearer_auth(token).header("accept","application/json"),false).await?;
    let email=[&profile["email"],&profile["user"]["email"]].into_iter().find_map(email).filter(|s|!s.contains(token)).ok_or(FlowError::Identity)?;
    let mut data=json!({"provider":"grok-cli","authType":"access_token","accessToken":token,"email":email,"providerSpecificData":{"authMethod":"imported"}});
    let now=chrono::Utc::now();
    let expiry = ["expires_at", "expiresAt"].into_iter().map(|field| &item[field])
        .find(|v| !v.is_null() && v.as_str() != Some(""));
    if let Some(value) = expiry {
        let at = if let Some(epoch) = value.as_i64().or_else(|| value.as_str()?.parse::<i64>().ok()) {
            const MILLIS_THRESHOLD: i64 = 100_000_000_000;
            if epoch >= MILLIS_THRESHOLD { chrono::DateTime::<chrono::Utc>::from_timestamp_millis(epoch) }
            else { chrono::DateTime::<chrono::Utc>::from_timestamp(epoch, 0) }
        } else {
            value.as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|at| at.to_utc())
        }.filter(|at| *at > now && at.timestamp() <= 253_402_300_799).ok_or(FlowError::Invalid)?;
        data["expiresAt"] = json!(at.to_rfc3339());
    } else if let Some(value) = ["expires_in", "expiresIn"].into_iter().map(|field| &item[field]).find(|v| !v.is_null()) {
        let ttl = value.as_i64().filter(|n| *n > 0).ok_or(FlowError::Invalid)?;
        super::set_expiry(&mut data, Some(ttl), now)?;
    }
    static WRITE:tokio::sync::Mutex<()>=tokio::sync::Mutex::const_new(());
    let _guard=WRITE.lock().await;
    let rows=crate::db::get_provider_connections(pool,Some("grok-cli"),None).await.map_err(|_|FlowError::Unavailable)?;
    if let Some(row)=rows.iter().find(|r|r["email"]==data["email"]||r["accessToken"]==token){
        if row["accessToken"]!=token || row["email"]!=data["email"] {return Err(FlowError::Identity.into());}
        return Ok(saved_result(row,row["id"].as_str().ok_or(FlowError::Unavailable)?));
    }
    save(pool,data).await
}

fn grok_refresh(item: &Value) -> Result<&str, Error> {
    if !item.is_object() {
        return Err(Error::Bad("Item is not an object"));
    }
    let field = |snake: &str, camel: &str| {
        item[snake].as_str().filter(|s| !s.is_empty()).or_else(|| item[camel].as_str())
    };
    secret(field("access_token", "accessToken"), "Missing access_token / accessToken")?;
    secret(field("refresh_token", "refreshToken"), "Refresh token is required")
}

async fn grok_account(
    pool: &sqlx::SqlitePool,
    client: &reqwest::Client,
    refresh: &str,
    claim: &mut GrokClaim<'_>,
) -> Result<Value, Error> {
    const NOT_SAVED: &str = "Grok token changed but could not be saved. Sign in again.";
    let provider = super::Provider::Xai;
    // Only use credentials and identity from the fixed HTTPS refresh endpoint.
    let request = client.post(provider.token_url()).form(&[
        ("grant_type", "refresh_token"),
        ("client_id", provider.client_id()),
        ("refresh_token", refresh),
    ]);
    let response = super::device::request(request, false).await.map_err(|_| {
        Error::Rotation("Grok refresh could not be confirmed. Sign in again.")
    })?;
    claim.quarantine = response.get("refresh_token").is_some_and(|token| token != refresh);
    let result = save_grok(pool, provider, refresh, response).await;
    if claim.quarantine && result.is_err() {
        return Err(Error::Rotation(NOT_SAVED));
    }
    claim.quarantine = false;
    result
}

async fn save_grok(
    pool: &sqlx::SqlitePool,
    provider: super::Provider,
    refresh: &str,
    response: Value,
) -> Result<Value, Error> {
    let access = super::device::secret(&response["access_token"])?;
    let rotated = match response.get("refresh_token") {
        Some(value) => super::device::secret(value)?,
        None => refresh,
    };
    super::device::secret(&response["id_token"])?;
    let mut data = json!({"provider":"grok-cli","authType":"oauth","accessToken":access,
        "refreshToken":rotated,"idToken":response["id_token"]});
    let tokens: super::Tokens = serde_json::from_value(response).map_err(|_| FlowError::Upstream)?;
    if tokens.token_type.as_deref().is_some_and(|v| !v.eq_ignore_ascii_case("bearer")) {
        return Err(FlowError::Upstream.into());
    }
    provider.identity(&tokens, &mut data)?;
    if !data["providerSpecificData"][provider.identity_key()].as_str().is_some_and(valid_id) {
        return Err(FlowError::Identity.into());
    }
    data["providerSpecificData"]["authMethod"] = json!("device_code");
    super::set_expiry(&mut data, tokens.expires_in, chrono::Utc::now())?;
    save(pool, data).await
}

fn identifier(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| valid_id(s))
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|n| n.to_string()))
}

fn organization(user: &Value) -> Option<String> {
    let orgs = user["organizations"].as_array();
    let org = orgs.and_then(|rows| {
        rows.iter()
            .find(|v| v["is_personal"] == true)
            .or_else(|| rows.first())
    });
    [
        Some(&user["default_organization_id"]),
        Some(&user["defaultOrganizationId"]),
        org.map(|v| &v["id"]),
    ]
    .into_iter()
    .flatten()
    .find_map(|v| {
        identifier(v)
            .or_else(|| identifier(&v[0]))
            .or_else(|| identifier(&v["id"]))
    })
}

pub(crate) async fn zed(pool: &sqlx::SqlitePool, input: Zed) -> Result<Value, Error> {
    save(pool, verified_zed(input).await?).await
}

pub(super) async fn verified_zed(input: Zed) -> Result<Value, Error> {
    let token = secret(input.access_token.as_deref(), "Access token is required")?;
    let uid = input
        .user_id
        .as_ref()
        .and_then(identifier)
        .ok_or(Error::Bad("User id is required"))?;
    let system = input
        .system_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if !valid_id(&system) {
        return Err(Error::Bad("Invalid system id"));
    }
    let rejected = "Zed token validation failed";
    let user = verify(
        oauth_client()?
            .get(ZED_USER)
            .header("authorization", format!("{uid} {token}"))
            .header("x-zed-system-id", system.as_str()),
        rejected,
    )
    .await?;
    {
        let mut ids = ["id", "user_id", "userId"]
            .into_iter()
            .filter_map(|key| user.get(key))
            .peekable();
        if ids.peek().is_none() || ids.any(|v| identifier(v).as_ref() != Some(&uid)) {
            return Err(Error::Rejected(rejected));
        }
    }
    let address = email(&user["email"]);
    let name = ["name", "display_name", "username"]
        .into_iter()
        .find_map(|key| user[key].as_str().map(str::trim).filter(|s| !s.is_empty()));
    let display = name
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Zed {uid}"));
    Ok(json!({"provider":"zed","authType":"oauth","testStatus":"active","accessToken":token,"email":address,"displayName":display,
        "providerSpecificData":{"authMethod":"imported","userId":uid,"systemId":system,"organizationId":organization(&user).unwrap_or_default()}}))
}

// Display only after upstream accepts the key; never bind accounts by these claims.
fn kiro_email(token: &str) -> Option<String> {
    let mut parts = token.split('.');
    let header = parts.next()?;
    let payload = parts.next()?;
    if header.is_empty() || parts.next()?.is_empty() || parts.next().is_some() {
        return None;
    }
    let data: Value = serde_json::from_slice(&super::decode_url(payload)?).ok()?;
    ["email", "preferred_username", "sub"]
        .into_iter()
        .find_map(|key| email(&data[key]).filter(|s| s.len() <= 254))
        .map(str::to_owned)
}

fn aws_region(region: Option<&str>) -> Result<&str, Error> {
    let region = region.filter(|s| !s.is_empty()).unwrap_or(DEFAULT_REGION);
    let mut parts = region.split('-');
    let prefix = parts.next().unwrap_or_default();
    let number = parts.next_back().unwrap_or_default();
    if region.len() > 63
        || prefix.len() != 2
        || !prefix.bytes().all(|b| b.is_ascii_lowercase())
        || number.is_empty()
        || !number.bytes().all(|b| b.is_ascii_digit())
        || parts.clone().next().is_none()
        || !parts.all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase()))
    {
        return Err(Error::Bad("Invalid AWS region"));
    }
    Ok(region)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct KiroImport {
    #[serde(default)]
    refresh_token: Value,
    client_id: Option<String>,
    client_secret: Option<String>,
    region: Option<String>,
    #[serde(rename = "authMethod")]
    _auth_method: Option<String>,
    profile_arn: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KiroTokens {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    profile_arn: Option<String>,
}

pub(crate) async fn kiro_import(
    pool: &sqlx::SqlitePool,
    input: KiroImport,
) -> Result<Value, Error> {
    const REFRESH: &str = "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken";
    const DEFAULT_EXPIRY: i64 = 3600;
    let refresh = secret(input.refresh_token.as_str(), "Refresh token is required")?;
    let clients = (input.client_id.as_deref(), input.client_secret.as_deref());
    let (endpoint, body, mut extra) = match clients {
        (None, None) => (
            REFRESH.to_owned(),
            json!({"refreshToken":refresh}),
            json!({"authMethod":"imported","provider":"Imported"}),
        ),
        (Some(id), Some(key)) => {
            let id = secret(Some(id), "Client ID is required")?;
            let key = secret(Some(key), "Client secret is required")?;
            let region = aws_region(input.region.as_deref())?;
            (
                format!("https://oidc.{region}.amazonaws.com/token"),
                json!({"grantType":"refresh_token","refreshToken":refresh,"clientId":id,"clientSecret":key}),
                json!({"authMethod":"idc","provider":"Enterprise","region":region,"clientId":id,"clientSecret":key}),
            )
        }
        _ => return Err(Error::Bad("Incomplete client credentials")),
    };
    let response = verify(
        oauth_client()?.post(endpoint).json(&body),
        "Token refresh failed",
    )
    .await?;
    let tokens: KiroTokens = serde_json::from_value(response).map_err(|_| FlowError::Upstream)?;
    let access = tokens.access_token.as_str();
    let rotated = tokens.refresh_token.as_deref().filter(|s| !s.is_empty()).unwrap_or(refresh);
    for token in [access, rotated] {
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(FlowError::Upstream.into());
        }
    }
    // Only the direct HTTPS refresh response can establish account and profile identity.
    let identity = super::claims(access).ok_or(FlowError::Identity)?;
    let claim = |key: &str| {
        identity[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(FlowError::Identity)
    };
    let binding = json!([extra["authMethod"], claim("iss")?, claim("sub")?]).to_string();
    let hash = ring::digest::digest(&ring::digest::SHA256, binding.as_bytes());
    extra["kiroAccountBinding"] = json!(super::base64url(hash.as_ref()));
    let profile = tokens.profile_arn.as_deref().filter(|s| !s.is_empty());
    let requested = input.profile_arn.as_deref().filter(|s| !s.is_empty());
    if requested.is_some() && requested != profile {
        return Err(FlowError::Identity.into());
    }
    extra["profileArn"] = json!(profile);
    let seconds = tokens.expires_in.unwrap_or(DEFAULT_EXPIRY);
    let mut data = json!({"provider":"kiro","authType":"oauth","accessToken":access,
        "refreshToken":rotated,"email":kiro_email(access),"providerSpecificData":extra,
        "testStatus":"active"});
    super::set_expiry(&mut data, Some(seconds), chrono::Utc::now())?;
    let saved = crate::db::save_kiro_social(pool, &data, None)
        .await
        .map_err(|_| FlowError::Unavailable)?
        .ok_or(FlowError::Identity)?;
    let id = saved["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(FlowError::Unavailable)?;
    Ok(json!({"success":true,"connection":{"id":id,"provider":"kiro","email":saved["email"]}}))
}

pub(crate) async fn kiro(pool: &sqlx::SqlitePool, input: Kiro) -> Result<Value, Error> {
    let token = secret(input.api_key.as_str(), "API key is required")?;
    let region = aws_region(input.region.as_deref())?;
    let url = format!("https://q.{region}.amazonaws.com/ListAvailableModels?origin=AI_EDITOR");
    let machine: String = ring::digest::digest(&ring::digest::SHA256, token.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let identity = format!("KiroIDE-{KIRO_IDE}-{machine}");
    let request = oauth_client()?.get(url).bearer_auth(token).header("TokenType", "API_KEY")
        .header("user-agent", format!("aws-sdk-js/{KIRO_SDK} ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererruntime#{KIRO_SDK} m/N,E {identity}"))
        .header("x-amz-user-agent", format!("aws-sdk-js/{KIRO_SDK} {identity}"))
        .header("x-amzn-kiro-agent-mode", "vibe")
        .header("x-amzn-codewhisperer-optout", "true")
        .header("amz-sdk-request", "attempt=1; max=1")
        .header("amz-sdk-invocation-id", uuid::Uuid::new_v4().to_string());
    let models = verify(request, "API key validation failed").await?;
    if !models["models"].as_array().is_some_and(|v| !v.is_empty()) {
        return Err(Error::Rejected("API key validation failed"));
    }
    let expires =
        (chrono::Utc::now() + KEY_LIFETIME).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    save(pool, json!({"provider":"kiro","authType":"api_key","accessToken":token,"expiresAt":expires,"email":kiro_email(token),
        "providerSpecificData":{"region":region,"authMethod":"api_key","provider":"API Key"}})).await
}

const MIMO: &str = "xiaomi-mimo";
const MIMO_BASE: &str = "https://api.xiaomimimo.com/v1";
const MIMO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
static MIMO_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Mimo {
    #[serde(default)]
    api_key: Value,
    uid: Option<Value>,
    base_url: Option<String>,
    region: Option<String>,
    mimo_pass_token: Option<String>,
    mimo_user_id: Option<Value>,
    mimo_c_user_id: Option<Value>,
}

impl Mimo {
    pub(crate) fn with_region(mut self,region:&str)->Self{self.region=Some(region.to_owned());self}
}

pub(crate) async fn validate_mimo_key(key: &str) -> Result<Option<usize>, Error> {
    if key.len() > MAX_CODE || !crate::open_sse::executors::mimo_cloud_key(key) {
        return Err(Error::Bad("Invalid key format — expected sk- prefix"));
    }
    let response = oauth_client()?
        .get(format!("{MIMO_BASE}/models"))
        .bearer_auth(key)
        .header("X-Mimo-Source", "mimocode-cli")
        .header("accept", "application/json")
        .timeout(MIMO_TIMEOUT)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(err) if err.is_timeout() || err.is_connect() => return Ok(None),
        Err(_) => return Err(FlowError::Upstream.into()),
    };
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(Error::Rejected("API key validation failed"));
    }
    if !response.status().is_success() {
        return Err(FlowError::Upstream.into());
    }
    let data: Value = serde_json::from_slice(&bounded_body(response).await?)
        .map_err(|_| FlowError::Upstream)?;
    let models = data["data"].as_array().ok_or(FlowError::Upstream)?;
    if !data["error"].is_null() || data["success"] == false
        || !models.iter().any(|m| m["id"].as_str().is_some_and(|id| !id.trim().is_empty()))
    {
        return Err(FlowError::Upstream.into());
    }
    Ok(Some(models.len()))
}

pub(crate) fn mimo_callback(private:ring::agreement::EphemeralPrivateKey, encoded:&str) -> Result<Mimo,()> {
    use base64::Engine;
    use ring::{aead,agreement,digest};
    #[derive(Deserialize)]
    struct Grant { sk:String, uid:Option<Value>, url:Option<String> }
    if encoded.len()>MAX_CODE {return Err(());}
    let mut wire=base64::engine::general_purpose::STANDARD.decode(encoded.replace(' ',"+")).map_err(|_|())?;
    const NONCE:usize=12;
    const HEADER:usize=NONCE+32;
    if wire.len()<=HEADER+aead::AES_256_GCM.tag_len() {return Err(());}
    let (header,ciphertext)=wire.split_at_mut(HEADER);
    let nonce=aead::Nonce::try_assume_unique_for_key(&header[..NONCE]).map_err(|_|())?;
    let peer=agreement::UnparsedPublicKey::new(&agreement::X25519,&header[NONCE..]);
    let key=agreement::agree_ephemeral(private,&peer,|shared|digest::digest(&digest::SHA256,shared)).map_err(|_|())?;
    let key=aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM,key.as_ref()).map_err(|_|())?);
    let plain=key.open_in_place(nonce,aead::Aad::empty(),ciphertext).map_err(|_|())?;
    let grant:Grant=serde_json::from_slice(plain).map_err(|_|())?;
    if !crate::open_sse::executors::mimo_cloud_key(&grant.sk) || grant.url.as_deref().is_some_and(|url|url.trim_end_matches('/')!=MIMO_BASE) {return Err(());}
    Ok(Mimo {api_key:Value::String(grant.sk),uid:grant.uid,base_url:grant.url,region:None,mimo_pass_token:None,mimo_user_id:None,mimo_c_user_id:None})
}

pub(crate) async fn mimo_authorized(pool:&sqlx::SqlitePool,input:Mimo)->Result<Value,Error>{
    save_mimo(pool,input,true).await
}

pub(crate) async fn mimo(pool: &sqlx::SqlitePool, input: Mimo) -> Result<Value, Error> {
    save_mimo(pool,input,false).await
}

async fn save_mimo(pool:&sqlx::SqlitePool,input:Mimo,authorized:bool)->Result<Value,Error>{
    let kind=if authorized {"oauth"} else {"api_key"};
    let key = secret(input.api_key.as_str(), "API key is required")?;
    if let Some(url) = input.base_url.as_deref().filter(|s| !s.is_empty()) {
        if url.trim_end_matches('/') != MIMO_BASE {
            return Err(Error::Bad("Invalid Xiaomi MiMo base URL"));
        }
    }
    let region = input.region.as_deref().filter(|s| !s.is_empty());
    if !matches!(region, None | Some("cn" | "sgp" | "ams" | "ru" | "in")) {
        return Err(Error::Bad("Invalid Xiaomi MiMo region"));
    }
    let pass_token = input
        .mimo_pass_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            (s.len() <= 8192 && s.bytes().all(|b| b.is_ascii_graphic()))
                .then(|| s.to_owned())
                .ok_or(Error::Bad("Invalid Xiaomi MiMo pass token"))
        })
        .transpose()?;
    let uid = input
        .uid
        .as_ref()
        .map(|v| {
            identifier(v)
                .filter(|s| !s.contains("sk-"))
                .ok_or(Error::Bad("Invalid Xiaomi MiMo uid"))
        })
        .transpose()?;
    let address = uid.as_ref().map(|id| format!("{id}@xiaomi"));
    let models = validate_mimo_key(key).await?;
    if authorized && models.is_none() { return Err(FlowError::Unavailable.into()); }
    let validated = models.is_some();
    let count = models.unwrap_or_default();

    // Serialize manual imports because api_key has no database uniqueness constraint.
    let _guard = MIMO_WRITE.lock().await;
    let rows = crate::db::get_provider_connections(pool, Some(MIMO), None)
        .await
        .map_err(|_| FlowError::Unavailable)?;
    let mut existing = None;
    for row in &rows {
        let specific = &row["providerSpecificData"];
        let stored_region = specific["region"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("cn");
        if stored_region != region.unwrap_or("cn") {
            continue;
        }
        let same_email = address.as_deref().is_some_and(|s| row["email"] == s);
        let stored_uid = &specific["uid"];
        let same_uid = uid.as_deref().is_some_and(|id| {
            stored_uid.as_str().map(str::trim) == Some(id)
                || stored_uid.as_u64().is_some_and(|n| n.to_string() == id)
        });
        let session_uid = identifier(&specific["mimoUserId"]);
        let same_session = uid.is_some() && uid == session_uid;
        if row["accessToken"] != key && row["apiKey"] != key && !same_email && !same_uid && !same_session {
            continue;
        }
        // Neither a supplied UID nor an alternate key authorizes replacing the access token.
        if existing.is_some()
            || row["accessToken"] != key
            || row["authType"] != kind
            || (uid.is_some() && !specific["mimoUserId"].is_null() && !same_session)
            || (!validated && uid.is_some() && !same_uid && !same_email)
            || (uid.is_some() && !row["email"].is_null() && !same_email)
        {
            return Err(Error::Bad("Conflicting Xiaomi MiMo connection"));
        }
        existing = Some(row);
    }
    let mut result = json!({"success":true,"validated":validated,"modelCount":count});
    let saved = if let Some(row) = existing {
        let id = row["id"].as_str().ok_or(FlowError::Unavailable)?;
        let mut specific = row["providerSpecificData"].clone();
        if specific.is_null() {
            specific = json!({});
        }
        if !specific.is_object() {
            return Err(FlowError::Unavailable.into());
        }
        specific["baseUrl"] = json!(MIMO_BASE);
        if validated {
            specific["modelCount"] = json!(count);
        }
        if let Some(id) = uid.as_deref() {
            if !specific["uid"].is_null() && identifier(&specific["uid"]).as_deref() != Some(id) {
                return Err(Error::Bad("Conflicting Xiaomi MiMo uid"));
            }
            specific["uid"] = json!(id);
        }
        if region.is_some() || specific["region"].is_null() {
            specific["region"] = json!(region.unwrap_or("cn"));
        }
        if specific["authMethod"].is_null() {
            specific["authMethod"] = json!(kind);
        }
        if let Some(token) = &pass_token {
            specific["mimoPassToken"] = json!(token);
        }
        if let Some(v) = &input.mimo_user_id.filter(|v| v.is_string() || v.is_number()) {
            specific["mimoUserId"] = v.clone();
        }
        if let Some(v) = &input.mimo_c_user_id.filter(|v| v.is_string() || v.is_number()) {
            specific["mimoCUserId"] = v.clone();
        }
        let mut patch = json!({"providerSpecificData":specific});
        if validated && row["email"].is_null() && address.is_some() {
            patch["email"] = json!(address);
        }
        if validated {
            patch["testStatus"] = json!("active");
        }
        result["updated"] = json!(true);
        crate::db::update_provider_connection_if_current(pool, id, &patch, Some(row))
            .await
            .map_err(|_| FlowError::Unavailable)?
            .ok_or(FlowError::Unavailable)?
    } else {
        let expires = (chrono::Utc::now() + KEY_LIFETIME)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let display = uid
            .as_ref()
            .map(|id| format!("Xiaomi {id}"))
            .unwrap_or_else(|| "Xiaomi MiMo".to_owned());
        let data = json!({
            "provider":MIMO,"authType":kind,"accessToken":key,"expiresAt":expires,
            "email":address,"displayName":display,"allowOverwrite":false,
            "testStatus":if validated { "active" } else { "untested" },
            "providerSpecificData":{"uid":uid,"baseUrl":MIMO_BASE,"authMethod":kind,
                "provider":"API Key","region":region.unwrap_or("cn"),"modelCount":count,
                "mimoPassToken":pass_token,"mimoUserId":input.mimo_user_id.filter(|v| v.is_string() || v.is_number()),
                "mimoCUserId":input.mimo_c_user_id.filter(|v| v.is_string() || v.is_number())}
        });
        crate::db::create_provider_connection(pool, &data)
            .await
            .map_err(|_| FlowError::Unavailable)?
    };
    result["connection"] = json!({"id":saved["id"],"provider":MIMO,
        "email":saved["email"],"displayName":saved["displayName"]});
    Ok(result)
}
