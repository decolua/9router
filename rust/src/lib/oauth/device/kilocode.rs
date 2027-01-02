use super::*;

pub(super) const PROVIDER: &str = "kilocode";
const CODES: &str = "https://api.kilo.ai/api/device-auth/codes";
const PROFILE: &str = "https://api.kilo.ai/api/profile";
const DEFAULT_TTL: u64 = 300;
const POLL_INTERVAL: u64 = 3;

fn valid_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 32
        && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(super) async fn start(client: &Client) -> Result<Value, FlowError> {
    let response = client
        .post(CODES)
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|_| FlowError::Upstream)?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(FlowError::Unavailable);
    }
    if !response.status().is_success() {
        return Err(FlowError::Upstream);
    }
    let body: Value =
        serde_json::from_slice(&bounded_body(response).await?).map_err(|_| FlowError::Upstream)?;
    let code = secret(&body["code"])?;
    if body.get("error").is_some() || !valid_code(code) {
        return Err(FlowError::Upstream);
    }
    let verify = cli::verify(DeviceProvider::KiloCode, &body["verificationUrl"])?;
    let ttl = match &body["expiresIn"] {
        Value::Null | Value::Bool(false) => DEFAULT_TTL,
        value if value == "" || value.as_u64() == Some(0) => DEFAULT_TTL,
        value => value.as_u64().ok_or(FlowError::Upstream)?,
    };
    Ok(json!({
        "device_code": code, "user_code": code,
        "verification_uri": verify, "verification_uri_complete": verify,
        "expires_in": ttl, "interval": POLL_INTERVAL,
    }))
}

pub(super) async fn poll(client: &Client, code: &str) -> Result<Value, FlowError> {
    if !valid_code(code) {
        return Err(FlowError::Invalid);
    }
    let response = client
        .get(format!("{CODES}/{code}"))
        .send()
        .await
        .map_err(|_| FlowError::Upstream)?;
    match response.status() {
        reqwest::StatusCode::ACCEPTED => return Ok(json!({"error":"authorization_pending"})),
        reqwest::StatusCode::FORBIDDEN => {
            return Ok(json!({
                "error":"access_denied", "error_description":"Authorization denied by user"
            }));
        }
        reqwest::StatusCode::GONE => {
            return Ok(json!({
                "error":"expired_token", "error_description":"Authorization code expired"
            }));
        }
        status if !status.is_success() => {
            return Ok(json!({
                "error":"poll_failed", "error_description":format!("Poll failed: {}", status.as_u16())
            }));
        }
        _ => {}
    }
    let body: Value =
        serde_json::from_slice(&bounded_body(response).await?).map_err(|_| FlowError::Upstream)?;
    if body["status"] != "approved" || body["token"].is_null() || body["token"] == "" {
        return Ok(json!({"error":"authorization_pending"}));
    }
    if body.get("error").is_some() {
        return Err(FlowError::Upstream);
    }
    Ok(json!({"access_token":secret(&body["token"])?, "_userEmail":email(&body["userEmail"])}))
}

pub(super) async fn credentials(
    client: &Client,
    access: &str,
    tokens: &Value,
) -> Result<Value, FlowError> {
    let mut data = json!({
        "provider": PROVIDER, "authType":"oauth", "allowOverwrite":false,
        "testStatus":"active", "accessToken":access, "refreshToken":null, "expiresIn":null,
    });
    if let Some(address) = email(&tokens["_userEmail"]) {
        data["email"] = json!(address);
    }
    // Organization lookup is optional for personal accounts.
    if let Ok(profile) = request(client.get(PROFILE).bearer_auth(access), false).await {
        if let Some(org) = profile["organizations"][0]["id"]
            .as_str()
            .filter(|id| valid_id(id))
        {
            data["providerSpecificData"] = json!({"orgId":org});
        }
    }
    Ok(data)
}
