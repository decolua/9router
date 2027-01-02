use super::*;

pub(super) const PROVIDER: &str = "opendesign-go";
pub(super) const VERIFY: &str = "https://open-design.ai/device";
const DEVICE: &str = "https://amr-api.open-design.ai/api/v1/cli/device-authorizations";
const WORKSPACES: &str = "https://amr-api.open-design.ai/api/v1/workspaces";
const AGENT: &str = "open-design-cli/1.0.0";
const ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_millis(500);
const DEFAULT_TTL: u64 = 600;
const DEFAULT_INTERVAL: u64 = 2;

pub(super) struct Proof(String);

fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

async fn send(build: impl Fn() -> RequestBuilder) -> Result<(u16, Value), FlowError> {
    for attempt in 1..=ATTEMPTS {
        let response = build()
            .header("Accept", "application/json")
            .header("User-Agent", AGENT)
            .send()
            .await;
        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                let transient = matches!(status, 502..=504 | 520..=524);
                if !transient || attempt == ATTEMPTS {
                    let bytes = bounded_body(response).await?;
                    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                    return Ok((status, body));
                }
            }
            Err(error) if error.is_builder() => return Err(FlowError::Invalid),
            Err(_) => {}
        }
        if attempt < ATTEMPTS {
            tokio::time::sleep(RETRY_DELAY * attempt).await;
        }
    }
    Err(FlowError::Upstream)
}

pub(super) async fn start(client: &Client) -> Result<(Value, Proof), FlowError> {
    let host = std::env::var("HOSTNAME").ok().filter(|s| !s.is_empty());
    let payload = json!({"cliVersion":"9router", "host":host.as_deref().unwrap_or("9router"), "profile":"prod"});
    let (status, body) = send(|| client.post(DEVICE).json(&payload)).await?;
    if !(200..300).contains(&status) {
        tracing::warn!(target: "OAUTH", status, "OpenDesign device authorization rejected");
        return Err(FlowError::Upstream);
    }
    let id = secret(&body["deviceId"])?;
    let proof = secret(&body["deviceSecret"])?;
    let activation = text(&body["activationUrl"]).ok_or(FlowError::Upstream)?;
    let user = text(&body["userCode"]).unwrap_or_default();
    if proof == id || proof == user || matches!(id, "." | "..") {
        return Err(FlowError::Upstream);
    }
    let ttl = match body.get("expiresAt") {
        None | Some(Value::Null) => DEFAULT_TTL,
        Some(value) => {
            let date = chrono::DateTime::parse_from_rfc3339(text(value).ok_or(FlowError::Upstream)?)
                .map_err(|_| FlowError::Upstream)?;
            let seconds = (date.timestamp_millis() - chrono::Utc::now().timestamp_millis()) / 1000;
            if seconds <= 0 {
                return Err(FlowError::Upstream);
            }
            seconds as u64
        }
    };
    let poll = &body["pollIntervalSeconds"];
    let interval = poll.as_u64().or_else(|| text(poll)?.parse().ok())
        .filter(|n| *n > 0).unwrap_or(DEFAULT_INTERVAL);
    let result = json!({"device_code":id, "user_code":user, "verification_uri":activation,
        "verification_uri_complete":activation, "expires_in":ttl, "interval":interval});
    Ok((result, Proof(proof.to_owned())))
}

pub(super) async fn poll(client: &Client, code: &str, proof: &Proof) -> Result<Value, FlowError> {
    let mut url = Url::parse(DEVICE).map_err(|_| FlowError::Invalid)?;
    url.path_segments_mut().map_err(|_| FlowError::Invalid)?.push(code).push("token");
    let payload = json!({"deviceSecret":proof.0});
    let answer = send(|| client.post(url.clone()).json(&payload)).await;
    let (http, body) = match answer {
        Err(FlowError::Upstream) => return Ok(json!({"error":"authorization_pending"})),
        other => other?,
    };
    if (200..300).contains(&http) {
        let runtime = ["runtimeKey", "apiKey", "api_key", "access_token", "accessToken"]
            .into_iter().find_map(|field| text(&body[field]));
        let control = text(&body["controlKey"]);
        if let Some(key) = runtime {
            if control == Some(key) {
                return Err(FlowError::Upstream);
            }
            return Ok(json!({"access_token":key, "controlKey":control,
                "_userEmail":email(&body["user"]["email"])}));
        }
        if control.is_some() {
            return Ok(json!({"error":"no_runtime_key"}));
        }
    }
    let status = text(&body["status"]).unwrap_or_default().to_ascii_lowercase();
    let error = match status.as_str() {
        "denied" | "rejected" => "access_denied",
        "expired" | "canceled" | "cancelled" => "expired_token",
        _ if matches!(http, 401 | 404 | 410) => "expired_token",
        _ => "authorization_pending",
    };
    Ok(json!({"error":error}))
}

async fn workspace(client: &Client, control: &str) -> Option<String> {
    let current = send(|| client.get(format!("{WORKSPACES}/current")).bearer_auth(control)).await;
    if let Ok((200..=299, body)) = current {
        if let Some(id) = text(&body["activeWorkspaceId"]).or_else(|| text(&body["workspaceId"])) {
            return Some(id.to_owned());
        }
    }
    let (200..=299, list) = send(|| client.get(WORKSPACES).bearer_auth(control)).await.ok()? else {
        return None;
    };
    let mut ids = list["items"].as_array()?.iter().filter_map(|item| text(&item["workspaceId"]));
    let first = ids.next()?;
    ids.next().is_none().then(|| first.to_owned())
}

pub(super) async fn credentials(client: &Client, access: &str, result: &Value) -> Result<Value, FlowError> {
    let mut meta = json!({"authMethod":"oauth"});
    if !result["controlKey"].is_null() {
        let control = secret(&result["controlKey"])?;
        meta["opendesignControlKey"] = json!(control);
        if let Some(id) = workspace(client, control).await {
            meta["opendesignWorkspaceId"] = json!(id);
        }
    }
    Ok(json!({"provider":PROVIDER, "authType":"oauth", "allowOverwrite":false,
        "testStatus":"active", "accessToken":access, "refreshToken":null,
        "email":email(&result["_userEmail"]), "providerSpecificData":meta}))
}
