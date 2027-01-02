use super::{
    FlowError, MAX_CODE, MAX_PENDING, TTL, base64url, bounded_body, claims, nonce, oauth_client,
    set_expiry, valid_id,
};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex, time::Instant};
use url::Url;

const SERVICE: &str = "https://prod.us-east-1.auth.desktop.kiro.dev";
const REDIRECT: &str = "kiro://kiro.kiroAgent/authenticate-success";
const DEFAULT_EXPIRY: i64 = 3600;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Idp {
    Google,
    Github,
}

impl Idp {
    fn label(self) -> &'static str {
        match self {
            Self::Google => "Google",
            Self::Github => "Github",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Authorize {
    provider: Idp,
    reconnect_connection_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Callback {
    provider: Idp,
    state: String,
    code: String,
    code_verifier: String,
}

struct Pending {
    owner: [u8; 32],
    provider: Idp,
    reconnect: Option<String>,
    challenge: String,
    expires: Instant,
}

#[derive(Default)]
pub(crate) struct Social(Mutex<HashMap<String, Pending>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    access_token: String,
    refresh_token: String,
    profile_arn: Option<String>,
    expires_in: Option<i64>,
}

fn challenge(verifier: &str) -> String {
    base64url(digest(&SHA256, verifier.as_bytes()).as_ref())
}

fn account_binding(method: &Value, identity: &Value) -> Result<String, FlowError> {
    let claim = |key: &str| {
        identity[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(FlowError::Identity)
    };
    Ok(challenge(
        &json!([method, claim("iss")?, claim("sub")?]).to_string(),
    ))
}

fn region(value: &Value) -> Result<&str, FlowError> {
    if value.is_null() || value == "" {
        return Ok("us-east-1");
    }
    let region = value.as_str().ok_or(FlowError::Invalid)?;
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
        return Err(FlowError::Invalid);
    }
    Ok(region)
}

pub(super) fn idc_endpoint(extra: &Value) -> Result<reqwest::Url, FlowError> {
    let region = region(&extra["region"])?;
    let url = reqwest::Url::parse(&format!("https://oidc.{region}.amazonaws.com/token"))
        .map_err(|_| FlowError::Invalid)?;
    if url.domain() != Some(format!("oidc.{region}.amazonaws.com").as_str()) || url.path() != "/token" {
        return Err(FlowError::Invalid);
    }
    Ok(url)
}

pub(super) fn social_endpoint() -> Result<reqwest::Url, FlowError> {
    reqwest::Url::parse(&format!("{SERVICE}/refreshToken")).map_err(|_| FlowError::Invalid)
}

pub(super) async fn refresh(
    client: &reqwest::Client,
    extra: &Value,
    token: &str,
    relay: Option<reqwest::RequestBuilder>,
) -> Result<super::refresh::Grant, FlowError> {
    use super::{device::secret, refresh::Grant};
    let method = &extra["authMethod"];
    let binding = secret(&extra["kiroAccountBinding"]).map_err(|_| FlowError::Identity)?;
    if method == EXTERNAL {
        if relay.is_some() { return Err(FlowError::Unavailable); }
        return match external_grant(client, extra, token).await? {
            Some((patch, verified)) if verified == binding => Ok(Grant::Tokens(patch)),
            Some(_) => Err(FlowError::Identity),
            None => Ok(Grant::Rejected),
        };
    }
    let request = match method.as_str() {
        Some("google" | "github" | "imported")
            if extra["clientId"].is_null() && extra["clientSecret"].is_null() =>
        {
            let endpoint = social_endpoint()?;
            relay.unwrap_or_else(|| client.post(endpoint))
                .json(&json!({"refreshToken":token}))
        }
        Some("idc") => {
            let endpoint = idc_endpoint(extra)?;
            let id = secret(&extra["clientId"])?;
            let key = secret(&extra["clientSecret"])?;
            relay.unwrap_or_else(|| client.post(endpoint))
                .json(&json!({"grantType":"refresh_token","refreshToken":token,
                    "clientId":id,"clientSecret":key}))
        }
        _ => return Err(FlowError::Invalid),
    };
    let response = request
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() {
        return Ok(Grant::Rejected);
    }
    let body: Value =
        serde_json::from_slice(&bounded_body(response).await?).map_err(|_| FlowError::Upstream)?;
    if !body["error"].is_null() {
        return Ok(Grant::Rejected);
    }
    let access = secret(&body["accessToken"])?;
    let identity = claims(access).ok_or(FlowError::Identity)?;
    if account_binding(method, &identity)? != binding {
        return Err(FlowError::Identity);
    }
    let now = chrono::Utc::now();
    let mut patch = json!({"accessToken":access,
        "lastRefreshAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    if !body["refreshToken"].is_null() && body["refreshToken"] != "" {
        patch["refreshToken"] = json!(secret(&body["refreshToken"])?);
    }
    if !body["profileArn"].is_null() && body["profileArn"] != "" {
        let arn = secret(&body["profileArn"])?;
        let old = &extra["profileArn"];
        if !old.is_null() && old != "" && old != arn {
            return Err(FlowError::Identity);
        }
        patch["providerSpecificData"] = json!({"profileArn":arn});
    }
    let seconds = match &body["expiresIn"] {
        Value::Null => DEFAULT_EXPIRY,
        value => value.as_i64().ok_or(FlowError::Upstream)?,
    };
    set_expiry(&mut patch, Some(seconds), now)?;
    Ok(Grant::Tokens(patch))
}

const EXTERNAL: &str = "external_idp";

fn microsoft_endpoint(raw: &str) -> Result<Url, FlowError> {
    let url = Url::parse(raw).map_err(|_| FlowError::Invalid)?;
    let parts: Vec<_> = url.path().split('/').collect();
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some()
        || url.port().is_some() || url.query().is_some() || url.fragment().is_some()
        || !matches!(url.host_str(), Some("login.microsoftonline.com" | "login.microsoft.com" | "login.windows.net"))
        || !matches!(parts.as_slice(), ["", _, "oauth2", "v2.0", "token"] | ["", _, "oauth2", "token"])
        || parts[1].is_empty() || !parts[1].bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.'))
    {
        return Err(FlowError::Invalid);
    }
    Ok(url)
}

async fn external_grant(
    client: &reqwest::Client,
    extra: &Value,
    token: &str,
) -> Result<Option<(Value, String)>, FlowError> {
    use super::device::secret;
    let field = |key: &str| secret(&extra[key]).map_err(|_| FlowError::Invalid);
    let endpoint = microsoft_endpoint(field("tokenEndpoint")?)?;
    let region = region(&extra["region"])?;
    let profile = field("profileArn")?;
    let scope = extra["scope"].as_str().filter(|s| !s.trim().is_empty() && s.len() <= MAX_CODE
        && s.bytes().all(|b| b == b' ' || b.is_ascii_graphic())).ok_or(FlowError::Invalid)?;
    if profile.split(':').nth(3) != Some(region) || !profile.starts_with("arn:aws:") {
        return Err(FlowError::Invalid);
    }
    let response = client.post(endpoint).form(&[
        ("grant_type", "refresh_token"), ("client_id", field("clientId")?),
        ("refresh_token", token), ("scope", scope),
    ]).send().await.map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let body: Value = serde_json::from_slice(&bounded_body(response).await?)
        .map_err(|_| FlowError::Upstream)?;
    if !body["error"].is_null() {
        return Ok(None);
    }
    let access = secret(&body["access_token"])?;
    let identity = claims(access).ok_or(FlowError::Identity)?;
    let binding = account_binding(&json!(EXTERNAL), &identity)?;
    let now = chrono::Utc::now();
    let mut patch = json!({"accessToken":access,
        "lastRefreshAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
    if !body["refresh_token"].is_null() {
        patch["refreshToken"] = json!(secret(&body["refresh_token"])?);
    }
    let seconds = body["expires_in"].as_i64().filter(|s| *s > 0).ok_or(FlowError::Upstream)?;
    set_expiry(&mut patch, Some(seconds), now)?;
    // Microsoft authenticates the account; only AWS can confirm its profile membership.
    const PROFILE_PAGE_SIZE: usize = 10;
    const MAX_PROFILE_PAGES: usize = 10;
    let url = format!("https://codewhisperer.{region}.amazonaws.com");
    let mut request = json!({"maxResults": PROFILE_PAGE_SIZE});
    let mut seen = std::collections::HashSet::new();
    for _ in 0..MAX_PROFILE_PAGES {
        let response = client.post(&url)
            .bearer_auth(access)
            .header("TokenType", "EXTERNAL_IDP")
            .header("Content-Type", "application/x-amz-json-1.0")
            .header("x-amz-target", "AmazonCodeWhispererService.ListAvailableProfiles")
            .json(&request)
            .send().await.map_err(|_| FlowError::Upstream)?;
        if !response.status().is_success() {
            return Err(FlowError::Identity);
        }
        let data: Value = serde_json::from_slice(&bounded_body(response).await?)
            .map_err(|_| FlowError::Upstream)?;
        let rows = data["profiles"].as_array().ok_or(FlowError::Identity)?;
        if rows.iter().any(|row| {
            row["arn"].as_str().or_else(|| row["profileArn"].as_str()) == Some(profile)
        }) {
            return Ok(Some((patch, binding)));
        }
        let Some(next) = data["nextToken"].as_str() else {
            break;
        };
        if next.trim().is_empty() || next.len() > MAX_CODE || !seen.insert(next.to_owned()) {
            break;
        }
        request["nextToken"] = json!(next);
    }
    Err(FlowError::Identity)
}

// Mirrors kiroExternalIdp.js::validateMicrosoftTokenEndpoint exactly (messages and order).
fn validate_microsoft_token_endpoint(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("token_endpoint is required");
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return Err("token_endpoint must be a valid URL");
    };
    if parsed.scheme() != "https" {
        return Err("token_endpoint must use https");
    }
    if !matches!(
        parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("login.microsoftonline.com" | "login.microsoft.com" | "login.windows.net")
    ) {
        return Err("token_endpoint must be a Microsoft login endpoint");
    }
    Ok(parsed.to_string())
}

// Field accessor matching normalizeString(): non-string values coerce to "", not an error.
fn str_field(input: &Value, primary: &str, alt: &str) -> String {
    input[primary]
        .as_str()
        .or_else(|| input[alt].as_str())
        .unwrap_or("")
        .trim()
        .to_owned()
}

pub(crate) async fn import_external(
    pool: &sqlx::SqlitePool,
    body: Value,
) -> Result<Value, super::imports::Error> {
    use super::imports::Error;
    let raw = ["cliProxyAuth", "auth", "json"].into_iter()
        .find_map(|key| body.get(key).filter(|v| !v.is_null())).cloned().unwrap_or(body);
    // Mirrors kiroExternalIdp.js::normalizeKiroExternalIdpAuth exactly (messages and order).
    let input = match &raw {
        Value::String(text) => serde_json::from_str::<Value>(text)
            .map_err(|_| Error::Bad("CLIProxyAPI auth JSON is invalid"))?,
        other => other.clone(),
    };
    if !input.is_object() {
        return Err(Error::Bad("CLIProxyAPI auth JSON is required"));
    }
    let auth_method = str_field(&input, "auth_method", "authMethod");
    if !auth_method.is_empty() && auth_method != EXTERNAL {
        return Err(Error::Bad("Only external_idp Kiro auth is supported by this importer"));
    }
    let token_endpoint = validate_microsoft_token_endpoint(&str_field(&input, "token_endpoint", "tokenEndpoint"))
        .map_err(Error::Bad)?;
    let access_token = str_field(&input, "access_token", "accessToken");
    let refresh_token = str_field(&input, "refresh_token", "refreshToken");
    let client_id = str_field(&input, "client_id", "clientId");
    let profile_arn = str_field(&input, "profile_arn", "profileArn");
    let region_input = str_field(&input, "region", "region");
    let scope = match (&input["scopes"], &input["scope"]) {
        (Value::Array(items), _) | (Value::Null, Value::Array(items)) => items.iter()
            .filter_map(|v| v.as_str().map(str::trim))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        _ => str_field(&input, "scopes", "scope"),
    };
    if access_token.is_empty() || access_token.len() > MAX_CODE
        || !access_token.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(Error::Bad("access_token is required"));
    }
    if refresh_token.is_empty() || refresh_token.len() > MAX_CODE
        || !refresh_token.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(Error::Bad("refresh_token is required"));
    }
    if client_id.is_empty() {
        return Err(Error::Bad("client_id is required"));
    }
    if scope.is_empty() {
        return Err(Error::Bad("scopes is required"));
    }
    if profile_arn.is_empty() {
        return Err(Error::Bad("profile_arn is required"));
    }
    let mut extra = json!({"authMethod":EXTERNAL,"provider":"CLIProxyAPI",
        "profileArn":profile_arn,"clientId":client_id,
        "tokenEndpoint":token_endpoint,"scope":scope,
        "region":region(&json!(if region_input.is_empty() { None } else { Some(region_input) }))?});
    let refresh = refresh_token.as_str();
    let (mut data, binding) = external_grant(&oauth_client()?, &extra, refresh).await?
        .ok_or(Error::Rejected("Token refresh failed"))?;
    extra["kiroAccountBinding"] = json!(binding);
    if data["refreshToken"].is_null() {
        data["refreshToken"] = json!(refresh);
    }
    data["provider"] = json!("kiro");
    data["authType"] = json!("oauth");
    data["providerSpecificData"] = extra;
    data["testStatus"] = json!("active");
    let saved = crate::db::save_kiro_social(pool, &data, None).await
        .map_err(|_| FlowError::Unavailable)?.ok_or(FlowError::Identity)?;
    let id = saved["id"].as_str().filter(|s| !s.is_empty()).ok_or(FlowError::Unavailable)?;
    Ok(json!({"success":true,"connection":{"id":id,"provider":"kiro","email":null}}))
}

impl Social {
    pub(super) fn prune(&self, now: Instant) {
        if let Ok(mut pending) = self.0.lock() {
            pending.retain(|_, attempt| attempt.expires > now);
        }
    }

    pub(crate) fn authorize(&self, owner: [u8; 32], input: Authorize) -> Result<Value, FlowError> {
        if input
            .reconnect_connection_id
            .as_deref()
            .is_some_and(|id| !valid_id(id))
        {
            return Err(FlowError::Invalid);
        }
        let state = nonce()?;
        let verifier = nonce()?;
        let challenge = challenge(&verifier);
        let mut url = Url::parse(SERVICE).map_err(|_| FlowError::Unavailable)?;
        url.set_path("/login");
        url.query_pairs_mut()
            .append_pair("idp", input.provider.label())
            .append_pair("redirect_uri", REDIRECT)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            .append_pair("prompt", "select_account");
        let mut pending = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        pending.retain(|_, p| p.expires > now);
        if pending.len() >= MAX_PENDING || pending.contains_key(&state) {
            return Err(FlowError::Unavailable);
        }
        pending.insert(
            state.clone(),
            Pending {
                owner,
                provider: input.provider,
                reconnect: input.reconnect_connection_id,
                challenge: challenge.clone(),
                expires: now + TTL,
            },
        );
        Ok(
            json!({"authUrl":url.as_str(),"state":state,"codeVerifier":verifier,
            "codeChallenge":challenge,"provider":input.provider}),
        )
    }

    fn consume(&self, owner: [u8; 32], input: &Callback) -> Result<Option<String>, FlowError> {
        if input.code.is_empty()
            || input.code.len() > MAX_CODE
            || !input.code.bytes().all(|b| b.is_ascii_graphic())
            || input.code_verifier.len() > 128
        {
            return Err(FlowError::Invalid);
        }
        let mut pending = self.0.lock().map_err(|_| FlowError::Unavailable)?;
        let attempt = pending.get(&input.state).ok_or(FlowError::Invalid)?;
        if attempt.owner != owner
            || attempt.provider != input.provider
            || attempt.expires <= Instant::now()
            || attempt.challenge != challenge(&input.code_verifier)
        {
            return Err(FlowError::Invalid);
        }
        Ok(pending
            .remove(&input.state)
            .ok_or(FlowError::Invalid)?
            .reconnect)
    }

    pub(crate) async fn exchange(
        &self,
        pool: &sqlx::SqlitePool,
        owner: [u8; 32],
        input: Callback,
    ) -> Result<Value, FlowError> {
        let reconnect = self.consume(owner, &input)?;
        let response = oauth_client()?
            .post(format!("{SERVICE}/oauth/token"))
            .json(
                &json!({"code":input.code,"code_verifier":input.code_verifier,
                "redirect_uri":REDIRECT}),
            )
            .send()
            .await
            .map_err(|_| FlowError::Upstream)?;
        if !response.status().is_success() {
            return Err(FlowError::Upstream);
        }
        let tokens: Tokens = serde_json::from_slice(&bounded_body(response).await?)
            .map_err(|_| FlowError::Upstream)?;
        if [&tokens.access_token, &tokens.refresh_token]
            .iter()
            .any(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(FlowError::Upstream);
        }
        // Bind only claims from the direct HTTPS exchange, never a submitted or stored JWT.
        let identity = claims(&tokens.access_token).ok_or(FlowError::Identity)?;
        let binding = account_binding(&json!(input.provider), &identity)?;
        let email = ["email", "preferred_username", "sub"]
            .iter()
            .find_map(|key| identity[*key].as_str().filter(|s| !s.trim().is_empty()));
        let mut extra = json!({"authMethod":input.provider,"provider":input.provider.label(),
            "kiroAccountBinding":binding});
        if let Some(arn) = tokens.profile_arn {
            extra["profileArn"] = json!(arn);
        }
        let mut data = json!({"provider":"kiro","authType":"oauth",
            "accessToken":tokens.access_token,"refreshToken":tokens.refresh_token,
            "email":email,"providerSpecificData":extra,"testStatus":"active"});
        let seconds = tokens.expires_in.unwrap_or(DEFAULT_EXPIRY);
        set_expiry(&mut data, Some(seconds), chrono::Utc::now())?;
        let saved = crate::db::save_kiro_social(pool, &data, reconnect.as_deref())
            .await
            .map_err(|_| FlowError::Unavailable)?
            .ok_or(FlowError::Identity)?;
        let id = saved["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(FlowError::Unavailable)?;
        Ok(json!({"success":true,"connection":{"id":id,"provider":"kiro","email":saved["email"]}}))
    }
}
