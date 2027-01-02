use super::*;

pub(super) const NAME: &str = "kimchi";
pub(super) const FLOW: &str = "browser_token";
pub(super) const KEY: &str = "userId";
pub(super) const VALIDATION: &str = "https://api.cast.ai/v1/llm/openai/supported-providers";
const PROFILE: &str = "https://app.kimchi.dev/api/v1/me";
const AUTH: &str = "https://app.kimchi.dev/cli-auth";
const PREFIX: &str = "kimchi-user-";

pub(super) fn authorize(redirect: &str, state: &str) -> Result<String, FlowError> {
    let mut url = Url::parse(AUTH).map_err(|_| FlowError::Unavailable)?;
    url.query_pairs_mut()
        .append_pair("callback", redirect)
        .append_pair("state", state);
    Ok(url.to_string())
}

pub(super) fn address(value: &Value) -> Option<&str> {
    email(value).or_else(|| {
        value.as_str().filter(|s| s.strip_prefix(PREFIX).is_some_and(valid_id))
    })
}

fn label(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| {
        !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
    })
}

pub(super) async fn login(
    client: &reqwest::Client,
    attempt: &Exchange,
) -> Result<Value, FlowError> {
    // The browser returns a bearer token, not a redeemable authorization code.
    let token = &attempt.code;
    if !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(FlowError::Invalid);
    }
    let get = |endpoint: &'static str| {
        client.get(endpoint).header(reqwest::header::ACCEPT, "application/json").bearer_auth(token)
    };
    let response = get(VALIDATION).send().await.map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() {
        return Err(FlowError::Upstream);
    }
    drop(response);
    let user = google::fetch(get(PROFILE)).await?;
    let id = match &user["id"] {
        Value::String(id) if valid_id(id) => id.clone(),
        Value::Number(id) if id.as_u64().is_some_and(|n| n > 0) => id.to_string(),
        _ => return Err(FlowError::Identity),
    };
    let address = match &user["email"] {
        Value::Null => format!("{PREFIX}{id}"),
        value if value == "" => format!("{PREFIX}{id}"),
        value => email(value).filter(|s| s.len() <= 256).ok_or(FlowError::Identity)?.to_owned(),
    };
    let username = label(&user["username"]);
    Ok(json!({
        "provider": NAME, "authType": "oauth", "testStatus": "active",
        "accessToken": token, "refreshToken": null, "email": address,
        "displayName": label(&user["name"]).or(username),
        "providerSpecificData": {
            "authMethod": FLOW, (KEY): id, "username": username.unwrap_or_default()
        }
    }))
}
