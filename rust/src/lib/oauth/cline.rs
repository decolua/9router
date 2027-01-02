use super::*;
use device::{request, secret};

pub(super) const CLIENT: &str = "extension";
pub(super) const TOKEN: &str = "https://api.cline.bot/api/v1/auth/token";
const AUTH: &str = "https://api.cline.bot/api/v1/auth/authorize";
pub(super) const ME: &str = "https://api.cline.bot/api/v1/users/me";
const VERSION: &str = env!("CARGO_PKG_VERSION");

pub(super) fn authorize(redirect: &str, state: &str) -> Result<String, FlowError> {
    let mut url = Url::parse(AUTH).map_err(|_| FlowError::Unavailable)?;
    url.query_pairs_mut()
        .append_pair("client_type", CLIENT)
        .append_pair("callback_url", redirect)
        .append_pair("redirect_uri", redirect)
        .append_pair("state", state);
    Ok(url.to_string())
}

fn embedded(code: &str) -> Option<Value> {
    let raw = code.trim_end_matches('=');
    if code.len() - raw.len() > 2 {
        return None;
    }
    let bytes = decode_url(&raw.replace('+', "-").replace('/', "_"))?;
    let end = bytes.iter().rposition(|b| *b == b'}')?;
    serde_json::from_slice(&bytes[..=end]).ok()
}

// Never trust identity fields or JWT claims supplied by the callback.
pub(super) async fn identity(client: &reqwest::Client, access: &str) -> Result<Value, FlowError> {
    let jwt = access.strip_prefix("workos:").unwrap_or(access);
    if !jwt.starts_with("eyJ") || jwt.split('.').count() != 3 {
        return Err(FlowError::Identity);
    }
    let profile = request(
        super::refresh::routed(client.get(ME)).await?
            .bearer_auth(format!("workos:{jwt}"))
            .header("HTTP-Referer", "https://cline.bot")
            .header("X-Title", "Cline")
            .header("User-Agent", format!("9Router/{VERSION}"))
            .header("X-Platform", std::env::consts::OS)
            .header("X-Client-Type", "9router")
            .header("X-Client-Version", VERSION)
            .header("X-Core-Version", VERSION)
            .header("X-Is-Multiroot", "false"),
        false,
    )
    .await?;
    let data = profile.get("data").unwrap_or(&profile);
    let user = [&data["userInfo"], &data["user"], data]
        .into_iter()
        .find(|u| email(&u["email"]).is_some())
        .ok_or(FlowError::Identity)?;
    let address = email(&user["email"]).ok_or(FlowError::Identity)?;
    let id = [&user["id"], &user["userId"], &user["workosId"]]
        .into_iter()
        .find_map(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or(FlowError::Identity)?;
    let mut extra = json!({"clineUserId":id});
    for key in ["firstName", "lastName"] {
        if let Some(name) = user[key].as_str().filter(|s| s.len() <= 256) {
            extra[key] = json!(name);
        }
    }
    Ok(json!({"email":address,"providerSpecificData":extra}))
}

pub(super) async fn login(
    client: &reqwest::Client,
    attempt: &Exchange,
) -> Result<Value, FlowError> {
    let value = match embedded(&attempt.code) {
        Some(data) => data,
        None => {
            let req = client.post(TOKEN).json(&json!({
                "grant_type":"authorization_code","code":attempt.code,
                "client_type":CLIENT,"redirect_uri":attempt.redirect_uri
            }));
            let mut response = request(req, false).await?;
            // Cline can split token fields between the envelope and data.
            if response["data"].is_object() {
                for key in ["accessToken", "refreshToken", "expiresAt"] {
                    if (response["data"][key].is_null() || response["data"][key] == "")
                        && !response[key].is_null()
                    {
                        let field = response[key].take();
                        response["data"][key] = field;
                    }
                }
            }
            response
        }
    };
    let source = value.get("data").filter(|v| !v.is_null()).unwrap_or(&value);
    if !value["error"].is_null() || !source["error"].is_null() {
        return Err(FlowError::Upstream);
    }
    let now = chrono::Utc::now();
    let access = secret(&source["accessToken"])?;
    let mut data = identity(client, access).await?;
    for claimed in [&source["email"], &source["userInfo"]["email"]] {
        if !claimed.is_null()
            && !email(claimed)
                .zip(email(&data["email"]))
                .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            return Err(FlowError::Identity);
        }
    }
    data["provider"] = json!(attempt.provider.name());
    data["authType"] = json!("oauth");
    data["testStatus"] = json!("active");
    data["accessToken"] = json!(access);
    if !source["refreshToken"].is_null() {
        data["refreshToken"] = json!(secret(&source["refreshToken"])?);
    }
    let seconds = lifetime(source, now.timestamp_millis())?;
    set_expiry(&mut data, Some(seconds), now)?;
    Ok(data)
}

pub(super) fn lifetime(body: &Value, now: i64) -> Result<i64, FlowError> {
    if !body["expiresAt"].is_null() {
        return Ok(refresh::time(&body["expiresAt"])
            .ok_or(FlowError::Upstream)?
            .saturating_sub(now)
            .div_euclid(1000));
    }
    Ok(body["expiresIn"]
        .as_i64()
        .or_else(|| body["expires_in"].as_i64())
        .unwrap_or(3600))
}
