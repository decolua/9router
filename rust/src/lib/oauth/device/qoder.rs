use super::*;

const AGENT: &str = "Go-http-client/2.0";
const POLL_SECONDS: u64 = 2;
const DAY: i64 = 24 * 60 * 60;
const DEFAULT_SECONDS: i64 = 30 * DAY;
const VERIFIER_BYTES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Site {
    Global,
    China,
}

struct Endpoints {
    login: &'static str,
    poll: &'static str,
    profile: &'static str,
}

pub(super) struct Proof {
    site: Site,
    nonce: Uuid,
    machine: Uuid,
    verifier: String,
}

impl Site {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Global => "qoder",
            Self::China => "qoder-cn",
        }
    }

    fn endpoints(self) -> Endpoints {
        match self {
            Self::Global => Endpoints {
                login: "https://qoder.com/device/selectAccounts",
                poll: "https://openapi.qoder.sh/api/v1/deviceToken/poll",
                profile: "https://openapi.qoder.sh/api/v1/userinfo",
            },
            Self::China => Endpoints {
                login: "https://qoder.com.cn/device/selectAccounts",
                poll: "https://openapi.qoder.com.cn/api/v1/deviceToken/poll",
                profile: "https://openapi.qoder.com.cn/api/v1/userinfo",
            },
        }
    }

    pub(super) fn start(self) -> Result<(Proof, Value), FlowError> {
        let proof = Proof {
            site: self,
            nonce: Uuid::new_v4(),
            machine: Uuid::new_v4(),
            verifier: random_url::<VERIFIER_BYTES>()?,
        };
        let challenge = base64url(digest(&SHA256, proof.verifier.as_bytes()).as_ref());
        let nonce = proof.nonce.to_string();
        let login = self.endpoints().login;
        let mut complete = Url::parse(login).map_err(|_| FlowError::Unavailable)?;
        complete.query_pairs_mut()
            .append_pair("challenge", &challenge)
            .append_pair("challenge_method", "S256")
            .append_pair("machine_id", &proof.machine.to_string())
            .append_pair("nonce", &nonce);
        let response = json!({
            "device_code": nonce,
            "user_code": nonce[..8].to_ascii_uppercase(),
            "verification_uri": login,
            "verification_uri_complete": complete.as_str(),
            "expires_in": TTL.as_secs(),
            "interval": POLL_SECONDS,
        });
        Ok((proof, response))
    }

    fn check(self, proof: &Proof, code: &str) -> Result<Endpoints, FlowError> {
        if proof.site != self || code != proof.nonce.to_string() {
            return Err(FlowError::Invalid);
        }
        Ok(self.endpoints())
    }

    pub(super) async fn poll(self, client: &Client, proof: &Proof, code: &str) -> Result<Value, FlowError> {
        let endpoints = self.check(proof, code)?;
        let response = client.get(endpoints.poll)
            .query(&[("nonce", code), ("verifier", proof.verifier.as_str()), ("challenge_method", "S256")])
            .header("Accept", "application/json")
            .header("User-Agent", AGENT)
            .send().await.map_err(|_| FlowError::Upstream)?;
        match response.status().as_u16() {
            202 | 404 => return Ok(json!({"error":"authorization_pending"})),
            200..=299 => (),
            _ => return Err(FlowError::Upstream),
        }
        let body: Value = serde_json::from_slice(&bounded_body(response).await?)
            .map_err(|_| FlowError::Upstream)?;
        if body.get("error").is_some() {
            return Err(FlowError::Upstream);
        }
        let access = secret(&body["token"])?;
        let refresh = match &body["refresh_token"] {
            Value::Null => None,
            v if v == "" => None,
            v => Some(secret(v)?),
        };
        let user = match &body["user_id"] {
            Value::Null => String::new(),
            Value::String(s) if s.is_empty() || valid_id(s) => s.clone(),
            v if v.is_u64() => v.to_string(),
            _ => return Err(FlowError::Upstream),
        };
        let now = chrono::Utc::now().timestamp_millis();
        let expiry = expiry_ms(&body, now);
        Ok(json!({"access_token":access, "refresh_token":refresh, "user_id":user,
            "expiry_ms":expiry}))
    }

    pub(super) async fn credentials(
        self, client: &Client, proof: &Proof, code: &str, tokens: &Value,
    ) -> Result<Value, FlowError> {
        let endpoints = self.check(proof, code)?;
        let access = secret(&tokens["access_token"])?;
        let user = tokens["user_id"].as_str().ok_or(FlowError::Upstream)?;
        let expiry = tokens["expiry_ms"].as_i64().ok_or(FlowError::Upstream)?;
        let profile = request(client.get(endpoints.profile).bearer_auth(access)
            .header("User-Agent", AGENT), false).await.unwrap_or(Value::Null);
        let name = field(&profile["name"]).or_else(|| field(&profile["username"]));
        let address = email(&profile["email"]).map(str::to_owned)
            .or_else(|| (!user.is_empty()).then(|| format!("qoder-user-{user}")));
        let mut data = json!({
            "provider":self.name(), "authType":"oauth", "allowOverwrite":false,
            "testStatus":"active", "accessToken":access, "refreshToken":tokens["refresh_token"],
            "email":address, "displayName":name,
            "providerSpecificData":{
                "authMethod":"device", "userId":user, "machineId":proof.machine.to_string(),
                "organizationId":field(&profile["organization_id"]).unwrap_or_default(),
            }
        });
        let now = chrono::Utc::now();
        // JS floors to a 1-day minimum (DEFAULT_SECONDS fallback already covers a fully missing
        // expiry) so a stale/skewed upstream timestamp never truncates — or fails — the token.
        let remaining = (expiry.saturating_sub(now.timestamp_millis()) / 1000).max(DAY);
        set_expiry(&mut data, Some(remaining), now)?;
        Ok(data)
    }
}

fn field(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_CODE && !s.chars().any(char::is_control))
}

// JS (QoderService.parseExpiry) tries expiresAt first and only falls back to expiresIn when it is
// entirely missing/invalid — never averages or takes the min of both.
fn expiry_ms(body: &Value, now: i64) -> i64 {
    let absolute = match &body["expires_at"] {
        Value::String(raw) => {
            let s = raw.trim();
            if s.is_empty() {
                None
            } else if s.bytes().all(|b| b.is_ascii_digit()) {
                s.parse::<i64>().ok().filter(|ms| *ms > 0)
            } else {
                chrono::DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
            }
        }
        v => v.as_f64().filter(|ms| *ms > 0.0).map(|ms| ms as i64),
    };
    if let Some(at) = absolute {
        return at;
    }
    let relative = match &body["expires_in"] {
        Value::String(raw) => raw.trim().parse::<f64>().ok(),
        value => value.as_f64(),
    }.filter(|n| n.is_finite() && *n >= 0.0);
    if let Some(seconds) = relative {
        return now.saturating_add((seconds * 1000.0) as i64);
    }
    now.saturating_add(DEFAULT_SECONDS * 1000)
}
