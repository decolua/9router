use super::{
    device::{request, secret},
    *,
};
use reqwest::{Client, RequestBuilder};
use sqlx::SqlitePool;
pub(super) const PROVIDER: &str = "github";
pub(super) const CLIENT: &str = "Iv1.b507a08c87ecfe98";
const START: &str = "https://github.com/login/device/code";
pub(super) const TOKEN: &str = "https://github.com/login/oauth/access_token";
pub(super) const VERIFY: &str = "https://github.com/login/device";
const PROFILE: &str = "https://api.github.com/user";
pub(super) const COPILOT: &str = "https://api.github.com/copilot_internal/v2/token";

pub(super) fn start(client: &Client) -> RequestBuilder {
    client
        .post(START)
        .form(&[("client_id", CLIENT), ("scope", "read:user")])
}
pub(super) fn poll(client: &Client, code: &str) -> RequestBuilder {
    client.post(TOKEN).form(&super::device::grant(CLIENT, code))
}
pub(super) fn headers(builder: RequestBuilder) -> RequestBuilder {
    builder.header("User-Agent", "GitHubCopilotChat/0.26.7")
}
pub(super) fn account_id(v: &Value) -> Result<u64, FlowError> {
    v.as_u64().filter(|id| *id > 0).ok_or(FlowError::Identity)
}

pub(super) async fn profile(
    client: &Client,
    access: &str,
    result: &Value,
) -> Result<Value, FlowError> {
    let api = |url: &'static str| {
        client
            .get(url)
            .bearer_auth(access)
            .header("X-GitHub-Api-Version", "2022-11-28")
    };
    let user = request(headers(api(PROFILE)), false).await?;
    let copilot = request(headers(api(COPILOT)), false).await?;
    connection_data(result, &user, &copilot)
}
fn connection_data(result: &Value, user: &Value, copilot: &Value) -> Result<Value, FlowError> {
    let id = account_id(&user["id"])?;
    let login = user["login"]
        .as_str()
        .filter(|s| valid_id(s))
        .ok_or(FlowError::Identity)?;
    let name = user["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(login);
    let address = email(&user["email"]);
    let now = chrono::Utc::now();
    let expiry = copilot["expires_at"]
        .as_i64()
        .filter(|e| *e > now.timestamp())
        .ok_or(FlowError::Upstream)?;
    let mut data = json!({"provider":PROVIDER,"authType":"oauth","allowOverwrite":false,"name":login,"displayName":name,"email":address,"testStatus":"active","accessToken":secret(&result["access_token"])?,"providerSpecificData":{"githubUserId":id,"githubLogin":login,"githubName":name,"githubEmail":address,"copilotToken":secret(&copilot["token"])?,"copilotTokenExpiresAt":expiry}});
    if !result["refresh_token"].is_null() {
        data["refreshToken"] = json!(secret(&result["refresh_token"])?);
    }
    let seconds = if result["expires_in"].is_null() {
        None
    } else {
        Some(result["expires_in"].as_i64().ok_or(FlowError::Upstream)?)
    };
    set_expiry(&mut data, seconds, now)?;
    Ok(data)
}
pub(super) async fn reconnect(pool: &SqlitePool, id: &str, data: Value) -> Result<(), FlowError> {
    update_verified(pool, id, PROVIDER, data, |_, old, patch| {
        if account_id(&old["providerSpecificData"]["githubUserId"])?
            != account_id(&patch["providerSpecificData"]["githubUserId"])?
        {
            return Err(FlowError::Identity);
        }
        Ok(())
    })
    .await
}
#[cfg(test)]
mod tests {
    use super::super::device::{Decision, DeviceProvider::Github, save};
    use super::*;
    #[tokio::test]
    async fn synthetic_flow() {
        let dir = tempfile::tempdir().unwrap();
        let pool = crate::db::open(dir.path()).await.unwrap();
        let sessions = Sessions::default();
        let owner = [1; 32];
        let client = oauth_client().unwrap();
        let out=sessions.register_device(Github,None,owner,None,Instant::now(),json!({"user_code":"TEST-CODE","device_code":"private-code","expires_in":900,"verification_uri":VERIFY})).unwrap();
        assert!(!out.to_string().contains("private-code"));
        let key = out["device_code"].as_str().unwrap();
        for reason in ["authorization_pending", "slow_down", "access_denied"] {
            let Decision::Send(a) = sessions.1.lock().unwrap().take(
                Github,
                key,
                owner,
                None,
                Instant::now() + Duration::from_secs(30),
            ) else {
                panic!()
            };
            let reply = sessions
                .resolve(
                    &pool,
                    &client,
                    key.to_owned(),
                    a,
                    json!({"error":reason,"error_description":"private-code"}),
                )
                .await
                .unwrap();
            assert_eq!(reply["pending"], reason != "access_denied");
            assert!(!reply.to_string().contains("private-code"));
        }
        assert!(matches!(
            sessions
                .1
                .lock()
                .unwrap()
                .take(Github, key, owner, None, Instant::now()),
            Decision::Invalid
        ));
        let mut data = connection_data(
            &json!({"access_token":"private-access"}),
            &json!({"id":1,"login":"demo"}),
            &json!({"token":"private-copilot","expires_at":chrono::Utc::now().timestamp()+1000}),
        )
        .unwrap();
        let out = save(Github, &pool, None, data.clone()).await.unwrap();
        assert!(!out.to_string().contains("private"));
        let id = out["connection"]["id"].as_str();
        data["accessToken"] = json!("other");
        data["providerSpecificData"]["githubUserId"] = json!(2);
        assert!(matches!(
            save(Github, &pool, id, data.clone()).await,
            Err(FlowError::Identity)
        ));
        let row = crate::db::get_provider_connection_by_id(&pool, id.unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row["accessToken"], "private-access");
        data["providerSpecificData"]["githubUserId"] = json!(1);
        let renewed = save(Github, &pool, id, data).await.unwrap();
        assert_eq!(renewed["connection"], out["connection"]);
        let row = crate::db::get_provider_connection_by_id(&pool, id.unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row["providerSpecificData"]["githubUserId"], 1);
        assert_eq!(row["accessToken"], "other");
    }
}
