use super::*;

const INIT: &str = "https://zcode.z.ai/api/v1/oauth/cli/init";
const POLL: &str = "https://zcode.z.ai/api/v1/oauth/cli/poll";
const LOGIN: &str = "https://api.z.ai/api/auth/z/login";
const BUSINESS: &str = "https://api.z.ai/api/biz";
const PLAN: &str = "zcode-api-key";
const PROVIDER: &str = "zai";
const DEFAULT_TTL: i64 = 300;
const POLL_INTERVAL: u64 = 3;

fn success(body: &Value) -> bool {
    let code = &body["code"];
    (code.is_null() || code == 0 || code == 200 || code == "0" || code == "200")
        && body["success"] != false
}

pub(super) async fn start(client: &Client) -> Result<(StartData, Value), FlowError> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| FlowError::Unavailable)?;
    let token = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let body = request(
        client
            .post(INIT)
            .bearer_auth(&token)
            .json(&json!({"provider":PROVIDER})),
        false,
    )
    .await?;
    if !success(&body) {
        return Err(FlowError::Upstream);
    }
    let data = &body["data"];
    let flow = segment(&data["flow_id"])?;
    let ttl = match data["expires_at"]
        .as_i64()
        .or_else(|| data["expires_at"].as_str()?.parse().ok())
    {
        Some(raw) if raw > 0 => {
            let ms = if raw > 1_000_000_000_000 {
                raw
            } else {
                raw * 1000
            };
            // JS (relativeSeconds) falls back to the 300s default when the computed deadline
            // has already passed, rather than surfacing 0/negative and failing the sign-in.
            let seconds = (ms - chrono::Utc::now().timestamp_millis()) / 1000;
            if seconds > 0 { seconds } else { DEFAULT_TTL }
        }
        _ => DEFAULT_TTL,
    };
    let interval = data["poll_interval_sec"]
        .as_u64()
        .filter(|n| *n > 0)
        .unwrap_or(POLL_INTERVAL);
    Ok((
        StartData::Glm(token),
        json!({"device_code":flow,"verification_uri":data["authorize_url"],
        "expires_in":ttl,"interval":interval}),
    ))
}

fn segment(value: &Value) -> Result<String, FlowError> {
    let raw = match value.as_u64() {
        Some(n) => n.to_string(),
        None => secret(value)?.to_owned(),
    };
    if !valid_id(&raw) || matches!(raw.as_str(), "." | "..") {
        return Err(FlowError::Upstream);
    }
    Ok(raw)
}

fn field<'a>(values: &[&'a Value]) -> Option<&'a Value> {
    values.iter().copied().find(|v| !v.is_null() && *v != "")
}

pub(super) async fn poll(client: &Client, code: &str, token: &str) -> Result<Value, FlowError> {
    let body = request(
        client.get(format!("{POLL}/{code}")).bearer_auth(token),
        false,
    )
    .await?;
    let data = &body["data"];
    if !success(&body) || data["status"] == "failed" {
        return Ok(json!({"error":"access_denied"}));
    }
    if data["status"] != "ready" {
        return Ok(json!({"error":"authorization_pending"}));
    }
    let provider = data
        .get(PROVIDER)
        .filter(|v| v.is_object())
        .or_else(|| data.get(data["providerId"].as_str()?))
        .unwrap_or(&Value::Null);
    let access = field(&[
        &provider["access_token"],
        &provider["accessToken"],
        &data["accessToken"],
        &data["access_token"],
    ]);
    let refresh = field(&[
        &provider["refresh_token"],
        &provider["refreshToken"],
        &data["refresh_token"],
        &data["refreshToken"],
    ]);
    Ok(json!({"access_token":access,"refresh":refresh,"jwt":data["token"],"user":data["user"]}))
}

async fn business(builder: RequestBuilder) -> Result<Value, FlowError> {
    let mut body = request(builder.header("Content-Type", "application/json"), false).await?;
    if !success(&body) {
        return Err(FlowError::Upstream);
    }
    if body["data"].is_null() {
        Ok(body)
    } else {
        Ok(body["data"].take())
    }
}

fn preferred(name: &Value) -> bool {
    let name = name.as_str().unwrap_or_default().trim();
    name.eq_ignore_ascii_case("default") || name.contains("默认机构") || name.contains("默认项目")
}

fn location(info: &Value) -> Result<(String, String), FlowError> {
    let (org, project) = info["organizations"]
        .as_array()
        .ok_or(FlowError::Upstream)?
        .iter()
        .filter(|org| !org["organizationId"].is_null())
        .filter_map(|org| {
            let project = org["projects"]
                .as_array()?
                .iter()
                .filter(|p| {
                    p["projectType"] != 2 && p["projectType"].as_str().map(str::trim) != Some("2")
                })
                .min_by_key(|p| !preferred(&p["projectName"]))?;
            Some((org, project))
        })
        .min_by_key(|(org, _)| !preferred(&org["organizationName"]))
        .ok_or(FlowError::Upstream)?;
    Ok((
        segment(&org["organizationId"])?,
        segment(&project["projectId"])?,
    ))
}

pub(super) async fn credentials(
    client: &Client,
    access: &str,
    result: &Value,
    expected: Option<&Value>,
) -> Result<Value, FlowError> {
    let user = &result["user"];
    let mut data = cli::account(DeviceProvider::Glm, access);
    let mut meta = json!({"authMethod":"cli_poll"});
    if let Some(address) = email(&user["email"]) {
        data["email"] = json!(address);
        data["displayName"] = json!(address);
    }
    if let Some(name) = user["name"].as_str().filter(|name| !name.trim().is_empty()) {
        data["displayName"] = json!(name);
        meta["username"] = json!(name);
    }
    if !user["user_id"].is_null() {
        meta["userId"] = user["user_id"].clone();
    }
    for (key, value) in [
        ("zcodeJwtToken", &result["jwt"]),
        ("zaiRefreshToken", &result["refresh"]),
    ] {
        if !value.is_null() && value != "" {
            meta[key] = json!(secret(value)?);
        }
    }
    data["providerSpecificData"] = meta;
    if let Some(row) = expected {
        cli::identity(row, &data)?;
    }
    let login = business(client.post(LOGIN).json(&json!({"token":access}))).await?;
    let token = secret(
        field(&[&login["access_token"], &login["accessToken"]]).ok_or(FlowError::Upstream)?,
    )?;
    let info = business(
        client
            .get(format!("{BUSINESS}/customer/getCustomerInfo"))
            .bearer_auth(token),
    )
    .await?;
    let (org, project) = location(&info)?;
    let url = format!("{BUSINESS}/v1/organization/{org}/projects/{project}/api_keys");
    let keys = business(client.get(&url).bearer_auth(token)).await?;
    let existing = keys
        .as_array()
        .ok_or(FlowError::Upstream)?
        .iter()
        .find(|v| v["name"] == PLAN);
    let created;
    let entry = match existing {
        Some(key) => key,
        None => {
            created = business(
                client
                    .post(&url)
                    .bearer_auth(token)
                    .json(&json!({"name":PLAN})),
            )
            .await?;
            &created
        }
    };
    let key = segment(&entry["apiKey"])?;
    let copy = business(client.get(format!("{url}/copy/{key}")).bearer_auth(token)).await?;
    let suffix = secret(&copy["secretKey"])?;
    data["accessToken"] = json!(format!("{key}.{suffix}"));
    data["providerSpecificData"]["zaiBusinessToken"] = json!(token);
    Ok(data)
}
