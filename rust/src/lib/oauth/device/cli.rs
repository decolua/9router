use super::*;

const GROK_ID: &str = "b1a00492-073a-47ea-816f-4c329264a828";
const GROK_VERSION: &str = "1.0.44";
const GROK_SCOPE: &str = "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write";
const MUSE_ID: &str = "1031625952748946";
const MUSE_VERSION: &str = "1.0.0";

fn agent() -> String {
    format!("grok-pager/{GROK_VERSION} grok-shell/{GROK_VERSION} (linux; x86_64)")
}

pub(super) fn start(client: &Client, provider: DeviceProvider) -> RequestBuilder {
    if provider == DeviceProvider::Muse {
        client
            .post("https://auth.meta.com/oidc/device/authorization/")
            .header("x-api-version", MUSE_VERSION)
            .form(&[("client_id", MUSE_ID)])
    } else {
        client
            .post("https://auth.x.ai/oauth2/device/code")
            .header("User-Agent", agent())
            .form(&[
                ("client_id", GROK_ID),
                ("scope", GROK_SCOPE),
                ("referrer", "grok-build"),
            ])
    }
}

pub(super) fn poll(client: &Client, provider: DeviceProvider, code: &str) -> RequestBuilder {
    if provider == DeviceProvider::Muse {
        client
            .post("https://auth.meta.com/oidc/device/token/")
            .header("x-api-version", MUSE_VERSION)
            .form(&grant(MUSE_ID, code))
    } else {
        client
            .post("https://auth.x.ai/oauth2/token")
            .header("User-Agent", agent())
            .form(&grant(GROK_ID, code))
    }
}

pub(super) fn binding(ticket: &str, verifier: &str) -> Result<String, FlowError> {
    for value in [ticket, verifier] {
        if value.len() != 43 || decode_url(value).is_none() {
            return Err(FlowError::Invalid);
        }
    }
    Ok(base64url(
        digest(&SHA256, format!("{ticket}:{verifier}").as_bytes()).as_ref(),
    ))
}

// JS (grok-cli.js/muse.js/glm.js/kilocode.js) passes the upstream response straight through
// with no verification_uri validation at all. Keep only the host pin (prevents a compromised
// upstream from redirecting the user's browser to a different domain) — drop the extra
// open-redirect-shaped query screening, which has no JS counterpart and can false-positive.
pub(super) fn verify(provider: DeviceProvider, link: &Value) -> Result<&str, FlowError> {
    let raw = secret(link)?;
    let url = Url::parse(raw).map_err(|_| FlowError::Upstream)?;
    let trusted = match provider {
        DeviceProvider::GrokCli => matches!(url.host_str(), Some("auth.x.ai" | "grok.com")),
        DeviceProvider::Muse => url.host_str() == Some("auth.meta.com"),
        DeviceProvider::Glm => url.host_str() == Some("zcode.z.ai"),
        DeviceProvider::KiloCode => matches!(url.host_str(), Some("kilo.ai" | "kilocode.ai")),
        _ => false,
    };
    if !trusted
        || url.scheme() != "https"
        || url.as_str() != raw
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(FlowError::Upstream);
    }
    Ok(raw)
}

pub(super) fn identity(old: &Value, fresh: &Value) -> Result<(), FlowError> {
    let prior = &old["providerSpecificData"];
    let next = &fresh["providerSpecificData"];
    let mut identified = false;
    if let Some(address) = email(&old["email"]) {
        if !email(&fresh["email"]).is_some_and(|s| s.eq_ignore_ascii_case(address)) {
            return Err(FlowError::Identity);
        }
        identified = true;
    }
    if matches!(old["provider"].as_str(), Some("grok-cli" | "glm")) && !prior["userId"].is_null() {
        if prior["userId"] != next["userId"]
            || !(prior["userId"].as_u64().is_some()
                || prior["userId"].as_str().is_some_and(valid_id))
        {
            return Err(FlowError::Identity);
        }
        identified = true;
    }
    if !identified
        || (!prior["orgId"].is_null() && prior["orgId"] != next["orgId"])
        || (!old["refreshToken"].is_null()
            && old["refreshToken"] != ""
            && fresh["refreshToken"].is_null())
    {
        return Err(FlowError::Identity);
    }
    Ok(())
}

pub(super) fn account(provider: DeviceProvider, access: &str) -> Value {
    json!({"provider":provider.name(), "authType":"oauth", "allowOverwrite":false,
        "testStatus":"active", "accessToken":access, "refreshToken":null, "expiresIn":null})
}

pub(super) async fn grok(
    client: &Client,
    access: &str,
    tokens: &Value,
) -> Result<Value, FlowError> {
    let user = request(
        client
            .get("https://cli-chat-proxy.grok.com/v1/user")
            .bearer_auth(access)
            .header("User-Agent", agent())
            .header("x-xai-token-auth", "xai-grok-cli")
            .header("x-grok-client-version", GROK_VERSION),
        false,
    )
    .await
    .unwrap_or(Value::Null);
    let mut data = account(DeviceProvider::GrokCli, access);
    let id = tokens["id_token"]
        .as_str()
        .and_then(claims)
        .unwrap_or_default();
    let jwt = claims(access).unwrap_or_default();
    let address = email(&id["email"])
        .or_else(|| email(&id["preferred_username"]))
        .or_else(|| email(&id["sub"]))
        .or_else(|| email(&jwt["email"]))
        .or_else(|| email(&user["email"]));
    let name = [user["firstName"].as_str(), user["lastName"].as_str()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(" ");
    if !name.trim().is_empty() {
        data["displayName"] = json!(name.trim());
    }
    if let Some(address) = address {
        data["email"] = json!(address);
    }
    if let Some(scope) = tokens["scope"].as_str() {
        data["scope"] = json!(scope);
    }
    if !tokens["refresh_token"].is_null() && tokens["refresh_token"] != "" {
        data["refreshToken"] = json!(secret(&tokens["refresh_token"])?);
    }
    if !tokens["expires_in"].is_null() {
        set_expiry(
            &mut data,
            Some(tokens["expires_in"].as_i64().ok_or(FlowError::Upstream)?),
            chrono::Utc::now(),
        )?;
    }
    let uid = if user["userId"].is_null() {
        &user["principalId"]
    } else {
        &user["userId"]
    };
    data["providerSpecificData"] = json!({"authMethod":"device_code", "idToken":tokens["id_token"].as_str(),
        "email":address, "userId":uid, "hasGrokCodeAccess":user["hasGrokCodeAccess"].as_bool(),
        "subscriptionTier":user["subscriptionTier"].as_str()});
    Ok(data)
}

pub(super) async fn muse(client: &Client, access: &str) -> Result<Value, FlowError> {
    const MAX_RETRIES: u64 = 2;
    for attempt in 0..=MAX_RETRIES {
        let response = client
            .post("https://api.meta.ai/muse-code/key")
            .bearer_auth(access)
            .header("Accept", "application/json")
            .header("x-api-version", MUSE_VERSION)
            .json(&json!({"onboard":true}))
            .send()
            .await
            .map_err(|_| FlowError::Upstream)?;
        if attempt < MAX_RETRIES
            && (response.status().as_u16() == 429 || response.status().is_server_error())
        {
            drop(response);
            tokio::time::sleep(Duration::from_secs(5 * (attempt + 1))).await;
            continue;
        }
        if !response.status().is_success() {
            return Err(FlowError::Upstream);
        }
        let key: Value = serde_json::from_slice(&bounded_body(response).await?)
            .map_err(|_| FlowError::Upstream)?;
        if key["is_subs_active"] == false || key.get("error").is_some() {
            return Err(FlowError::Upstream);
        }
        let mut data = account(DeviceProvider::Muse, secret(&key["api_key"])?);
        if let Some(address) = email(&key["user_email"]) {
            data["email"] = json!(address.to_ascii_lowercase());
        }
        data["providerSpecificData"] = json!({"authMethod":"device_code", "oauthAccessToken":access,
            "subscriptionTier":key["subs_tier_name"].as_str()});
        return Ok(data);
    }
    Err(FlowError::Upstream)
}
