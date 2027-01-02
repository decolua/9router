use super::*;
use device::secret;
use reqwest::{Client, RequestBuilder};

pub(super) const CLIENT: &str =
    "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
pub(super) const BINDING: &str = "antigravityAccountBinding";
const AICODE: &str = "https://www.googleapis.com/auth/aicode";
pub(super) const SCOPE: &str = concat!(
    "https://www.googleapis.com/auth/cloud-platform ",
    "https://www.googleapis.com/auth/userinfo.email ",
    "https://www.googleapis.com/auth/userinfo.profile ",
    "https://www.googleapis.com/auth/aicode ",
    "https://www.googleapis.com/auth/cclog ",
    "https://www.googleapis.com/auth/experimentsandconfigs"
);
pub(super) const USER: &str = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
pub(super) const ONBOARD: &str = "https://cloudcode-pa.googleapis.com/v1internal:onboardUser";
const OPERATIONS: &str = "https://cloudcode-pa.googleapis.com/v1internal/";
pub(super) const AGENT: &str = "antigravity/hub/2.33.0 darwin/arm64";
pub(super) const POLLS: usize = 5;
pub(super) const INTERVAL: Duration = Duration::from_secs(2);
const MAX_LIFETIME: i64 = 24 * 60 * 60;

pub(super) fn validate_expiry(seconds: Option<i64>) -> Result<(), FlowError> {
    if !matches!(seconds, Some(1..=MAX_LIFETIME)) {
        return Err(FlowError::Upstream);
    }
    Ok(())
}

async fn fetch(request: RequestBuilder, token: &str) -> Result<Value, FlowError> {
    let request = request
        .bearer_auth(token)
        .header("x-request-source", "local");
    let value = google::fetch(request).await?;
    if !value.is_object() || !value["error"].is_null() {
        return Err(FlowError::Upstream);
    }
    Ok(value)
}

pub(super) fn project(data: &Value) -> Result<Option<&str>, FlowError> {
    let mut found: Option<&str> = None;
    for key in [
        "cloudaicompanionProject",
        "cloudaicompanion_project",
        "projectId",
        "project",
    ] {
        let v = &data[key];
        if v.is_null() || v == "" {
            continue;
        }
        let raw = v
            .as_str()
            .or_else(|| v["id"].as_str())
            .ok_or(FlowError::Identity)?
            .trim();
        let id = match raw.split_once('/') {
            Some((prefix, id)) if prefix.eq_ignore_ascii_case("projects") => id,
            _ => raw,
        };
        if Provider::cloud_project_id(id) != Some(id) || found.is_some_and(|old| old != id) {
            return Err(FlowError::Identity);
        }
        found = Some(id);
    }
    Ok(found)
}

fn field<'a>(data: &'a Value, camel: &str, snake: &str) -> &'a Value {
    if data[camel].is_null() {
        &data[snake]
    } else {
        &data[camel]
    }
}

fn tier_id(id: &Value) -> Option<&str> {
    id.as_str().filter(|s| {
        (1..=64).contains(&s.len())
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

fn default_tier(data: &Value) -> Result<Option<&str>, FlowError> {
    let allowed = field(data, "allowedTiers", "allowed_tiers");
    if !allowed.is_null() && !allowed.is_array() {
        return Err(FlowError::Identity);
    }
    Ok(allowed.as_array().and_then(|items| {
        items
            .iter()
            .filter(|t| t["isDefault"] == true || t["is_default"] == true)
            .find_map(|t| tier_id(&t["id"]))
    }))
}

pub(super) fn tier(data: &Value) -> Result<(bool, Option<&str>), FlowError> {
    let paid = tier_id(&field(data, "paidTier", "paid_tier")["id"]);
    let current = tier_id(&field(data, "currentTier", "current_tier")["id"]);
    let fallback = default_tier(data)?;
    Ok((paid.is_some(), paid.or(current).or(fallback)))
}

pub(super) fn eligible(data: &Value, selected: Option<&str>) -> Result<(), FlowError> {
    if !field(data, "projectValidationError", "project_validation_error").is_null() {
        return Err(FlowError::Identity);
    }
    for key in ["ineligibleTiers", "ineligible_tiers"] {
        let Some(list) = data.get(key) else { continue };
        for entry in list.as_array().ok_or(FlowError::Identity)? {
            let id = tier_id(field(entry, "tierId", "tier_id")).ok_or(FlowError::Identity)?;
            let reason = field(entry, "reasonCode", "reason_code");
            if selected.is_none_or(|s| s.eq_ignore_ascii_case(id))
                || entry.get("tier_id").is_some_and(|v| v != id)
                || entry.get("reason_code").is_some_and(|v| v != reason)
                || !matches!(
                    reason.as_str(),
                    Some(
                        "DASHER_USER"
                            | "INELIGIBLE_ACCOUNT"
                            | "NON_USER_ACCOUNT"
                            | "RESTRICTED_AGE"
                            | "RESTRICTED_NETWORK"
                            | "UNKNOWN_LOCATION"
                            | "UNSUPPORTED_CLIENT"
                            | "UNSUPPORTED_LOCATION"
                            | "VALIDATION_REQUIRED"
                    )
                )
            {
                return Err(FlowError::Identity);
            }
        }
    }
    Ok(())
}

fn operation_url(name: &Value) -> Result<String, FlowError> {
    let raw = name
        .as_str()
        .filter(|s| s.len() <= 512)
        .ok_or(FlowError::Upstream)?;
    let path = raw.strip_prefix('/').unwrap_or(raw);
    let path = path.strip_prefix("v1internal/").unwrap_or(path);
    if path.split('/').next() == Some("v1internal")
        || path.split('/').any(|s| {
            matches!(s, "" | "." | "..")
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.:~-".contains(&b))
        })
    {
        return Err(FlowError::Upstream);
    }
    Ok(format!("{OPERATIONS}{path}"))
}

// Interactive sign-in has one request per step; runtime discovery keeps its retry policy.
async fn login_project_request(request: RequestBuilder, step: &'static str) -> Result<Value, FlowError> {
    let response = super::refresh::routed(request).await?.send().await.map_err(|err| {
        let reason = if err.is_timeout() { "timeout" } else if err.is_connect() { "connection failed" } else { "transport error" };
        tracing::warn!(target: "CONNECT", "antigravity {step}: {reason}");
        FlowError::Upstream
    })?;
    let status = response.status();
    if !status.is_success() {
        tracing::warn!(target: "CONNECT", "antigravity {step} HTTP {}", status.as_u16());
        return Err(if matches!(status.as_u16(), 401 | 403) { FlowError::Denied } else { FlowError::Upstream });
    }
    let bytes = super::bounded_body(response).await.inspect_err(|_| {
        tracing::warn!(target: "CONNECT", "antigravity {step}: response read failed");
    })?;
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| {
        tracing::warn!(target: "CONNECT", "antigravity {step}: invalid JSON");
        FlowError::Upstream
    })?;
    if !data.is_object() || !data["error"].is_null() {
        tracing::warn!(target: "CONNECT", "antigravity {step}: invalid Google response");
        return Err(FlowError::Upstream);
    }
    Ok(data)
}

async fn onboard(
    client: &Client,
    token: &str,
    metadata: &Value,
    selected: &str,
) -> Result<String, FlowError> {
    let request = client
        .post(ONBOARD)
        .header("User-Agent", AGENT)
        .json(&json!({"tierId":selected,"metadata":metadata}));
    let mut op = login_project_request(
        request.bearer_auth(token).header("x-request-source", "local"), "project setup",
    ).await?;
    let mut operation = None;
    for attempt in 0..=POLLS {
        eligible(&op, Some(selected))?;
        let response = &op["response"];
        if !response["error"].is_null() {
            return Err(FlowError::Upstream);
        }
        eligible(response, Some(selected))?;
        if op["done"] == true {
            break;
        }
        if attempt == POLLS {
            tracing::warn!(target: "CONNECT", "antigravity project setup still pending");
            return Err(FlowError::Upstream);
        }
        if operation.is_none() {
            operation = Some(operation_url(&op["name"])?);
        }
        let url = operation.as_deref().ok_or(FlowError::Upstream)?;
        tokio::time::sleep(INTERVAL).await;
        let poll = client.get(url).header("User-Agent", AGENT)
            .header("Content-Type", "application/json");
        op = login_project_request(
            poll.bearer_auth(token).header("x-request-source", "local"), "project setup poll",
        ).await?;
    }
    let response = &op["response"];
    project(response)?
        .map(str::to_owned)
        .ok_or(FlowError::Identity)
}

pub(super) async fn resolve(
    client: &Client, token: &str, account: Option<(&sqlx::SqlitePool, &Value)>,
) -> Result<String, FlowError> {
    let metadata = json!({"ideType":9,"platform":google::platform(),"pluginType":2});
    let load = |project: Option<&str>| {
        let mut body = json!({"metadata":metadata,"mode":"FULL_ELIGIBILITY_CHECK"});
        if let Some(id) = project {
            body["cloudaicompanionProject"] = json!(id);
        }
        client
            .post(google::PROJECT)
            .timeout(TOKEN_TIMEOUT)
            .bearer_auth(token)
            .header("x-request-source", "local")
            .header("User-Agent", AGENT)
            .json(&body)
    };
    let first = if account.is_none() {
        login_project_request(load(None), "account eligibility").await?
    } else {
        google::lookup(load(None)).await?.unwrap_or(Value::Null)
    };
    let (paid, selected) = tier(&first)?;
    let Some(id) = project(&first)? else {
        let Some((pool, row)) = account else {
            eligible(&first, selected)?;
            let selected = selected.ok_or(FlowError::Identity)?;
            return tokio::time::timeout(TOKEN_TIMEOUT, onboard(client, token, &metadata, selected))
                .await.map_err(|_| {
                    tracing::warn!(target: "CONNECT", "antigravity project setup timeout");
                    FlowError::Upstream
                })?;
        };
        // Runtime discovery follows projectId.js: default allowed tier, else legacy-tier.
        let selected = default_tier(&first)?.unwrap_or("legacy-tier");
        eligible(&first, Some(selected))?;
        let request = |body: &Value| {
            client
                .post(ONBOARD)
                .bearer_auth(token)
                .header("x-request-source", "local")
                .header("User-Agent", AGENT)
                .json(body)
        };
        return google::onboard_project(pool, row, &metadata, selected, request).await;
    };
    eligible(&first, selected)?;
    if !paid {
        let confirmed = if account.is_none() {
            login_project_request(load(Some(id)), "project confirmation").await?
        } else {
            google::lookup(load(Some(id))).await?.ok_or(FlowError::Upstream)?
        };
        let actual = tier(&confirmed)?.1.or(selected);
        eligible(&first, actual)?;
        eligible(&confirmed, actual)?;
        if project(&confirmed)?.is_some_and(|other| other != id) {
            return Err(FlowError::Identity);
        }
    }
    Ok(id.to_owned())
}

pub(super) async fn identity(client: &Client, token: &str) -> Result<Value, FlowError> {
    let user = fetch(super::refresh::routed(client.get(USER).timeout(TOKEN_TIMEOUT)).await?, token).await?;
    let address = email(&user["email"]).ok_or(FlowError::Identity)?;
    let id = user["id"].as_str().ok_or(FlowError::Identity)?;
    if user["verified_email"] != true
        || !address
            .split_once('@')
            .is_some_and(|(_, d)| d.contains('.') && d.split('.').all(|s| !s.is_empty()))
        || !(1..=128).contains(&id.len())
        || !id.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(FlowError::Identity);
    }
    let subject = format!("antigravity-google-subject:{id}");
    let binding: String = digest(&SHA256, subject.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Ok(json!({"email":address,"providerSpecificData":{(BINDING):binding}}))
}

pub(super) fn apply_scope(data: &mut Value, scope: &str) {
    data["scope"] = json!(scope.trim());
    data["providerSpecificData"]["aicodeScopeGranted"] =
        json!(scope.split_whitespace().any(|s| s == AICODE));
}

pub(super) async fn login(data: &mut Value, tokens: &Tokens) -> Result<(), FlowError> {
    validate_expiry(tokens.expires_in)?;
    secret(&data["refreshToken"])?;
    let token = secret(&data["accessToken"])?;
    let client = oauth_client()?;
    let mut identity = identity(&client, token).await.inspect_err(|e| {
        tracing::warn!(target: "CONNECT", "antigravity identity check failed: {e}");
    })?;
    tracing::info!(target: "CONNECT", "antigravity identity verified");
    let project = resolve(&client, token, None).await.inspect_err(|e| {
        tracing::warn!(target: "CONNECT", "antigravity project lookup or setup failed: {e}");
    })?;
    data["email"] = identity["email"].take();
    data["projectId"] = json!(project);
    data["providerSpecificData"] = identity["providerSpecificData"].take();
    apply_scope(data, tokens.scope.as_deref().unwrap_or_default());
    Ok(())
}
