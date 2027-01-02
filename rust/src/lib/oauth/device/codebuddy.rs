use super::*;

pub(super) const CN: &str = "codebuddy-cn";
pub(super) const INTL: &str = "codebuddy-intl";
const PENDING: i64 = 11217;
const TOKEN_SECONDS: i64 = 86_400;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Site {
    China,
    International,
}

impl Site {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::China => CN,
            Self::International => INTL,
        }
    }

    fn domain(self) -> &'static str {
        match self {
            Self::China => "copilot.tencent.com",
            Self::International => "www.codebuddy.ai",
        }
    }

    fn headers(self, request: RequestBuilder) -> RequestBuilder {
        let agent = match self {
            Self::China => "CLI/2.63.2 CodeBuddy/2.63.2",
            Self::International => "IDE/2.63.2 CodeBuddy/2.63.2",
        };
        request
            .header("User-Agent", agent)
            .header("X-Requested-With", "XMLHttpRequest")
            .header("X-Domain", self.domain())
            .header("X-No-Authorization", "true")
            .header("X-No-User-Id", "true")
            .header("X-Product", "SaaS")
    }

    pub(super) fn start(self, client: &Client) -> RequestBuilder {
        let platform = match self {
            Self::China => "CLI",
            Self::International => "ide",
        };
        let url = format!("https://{}/v2/plugin/auth/state", self.domain());
        self.headers(client.post(url))
            .query(&[("platform", platform)])
            .json(&json!({}))
    }

    pub(super) fn normalize(self, body: &mut Value) -> Result<(), FlowError> {
        if body["code"] != 0 || body.get("error").is_some() {
            return Err(FlowError::Upstream);
        }
        // JS (codebuddy-cn.js::requestDeviceCode) only checks state/authUrl are present and uses
        // authUrl as-is — no host/scheme/query shape is enforced.
        let data = &body["data"];
        let state = secret(&data["state"])?;
        let uri = secret(&data["authUrl"])?;
        // CodeBuddy supplies a complete sign-in link, not a separate user code.
        *body = json!({
            "device_code":state, "user_code":"", "verification_uri":uri,
            "expires_in":LIFETIME, "interval":INTERVAL, "_isCodeBuddy":true
        });
        Ok(())
    }

    pub(super) fn poll(self, client: &Client, state: &str) -> RequestBuilder {
        let url = format!("https://{}/v2/plugin/auth/token", self.domain());
        self.headers(client.get(url))
            .query(&[("state", state)])
            .header("X-No-Enterprise-Id", "true")
            .header("X-No-Department-Info", "true")
    }

    pub(super) fn credentials(self, access: &str, tokens: &Value) -> Result<Value, FlowError> {
        let mut data = json!({
            "provider":self.name(), "authType":"oauth", "allowOverwrite":false,
            "testStatus":"active", "accessToken":access, "providerSpecificData":{}
        });
        if !tokens["refresh_token"].is_null() {
            data["refreshToken"] = json!(secret(&tokens["refresh_token"])?);
        }
        let seconds = tokens["expires_in"].as_i64().ok_or(FlowError::Upstream)?;
        set_expiry(&mut data, Some(seconds), chrono::Utc::now())?;
        Ok(data)
    }
}

pub(super) fn normalize_status(body: &mut Value) -> Result<(), FlowError> {
    if body.get("error").is_some() {
        *body = json!({"error":"request_failed"});
        return Ok(());
    }
    *body = match body["code"].as_i64() {
        Some(PENDING) => json!({"error":"authorization_pending"}),
        Some(0) if body["data"]["accessToken"].as_str().is_none_or(str::is_empty) => {
            json!({"error":"unknown_error"})
        }
        Some(0) => {
            let data = &body["data"];
            let access = secret(&data["accessToken"])?;
            let refresh = match &data["refreshToken"] {
                Value::Null => None,
                v if v == "" => None,
                v => Some(secret(v)?),
            };
            let kind = match &data["tokenType"] {
                Value::Null => "Bearer",
                v if v == "" => "Bearer",
                v => secret(v)?,
            };
            let seconds = match &data["expiresIn"] {
                Value::Null => TOKEN_SECONDS,
                v if v == 0 || v == "" => TOKEN_SECONDS,
                v => v.as_i64().filter(|n| *n > 0).ok_or(FlowError::Upstream)?,
            };
            json!({"access_token":access, "refresh_token":refresh,
                "token_type":kind, "expires_in":seconds})
        }
        _ => json!({"error":"unknown_error"}),
    };
    Ok(())
}
