use super::{FlowError, Loopback, MAX_CODE, TTL, Url, Value, base64url, bounded_body, json, nonce};
use openidconnect::{
    ClientId, IssuerUrl, Nonce,
    core::{CoreIdToken, CoreIdTokenVerifier, CoreJsonWebKeySet, CoreJwsSigningAlgorithm},
};
use ring::digest::{SHA256, digest};
use std::time::{Duration, Instant};
use super::Sessions;
use sqlx::SqlitePool;
use serde::Deserialize;

pub(crate) const PROVIDER: &str = "chatgpt";

const ISSUER: &str = "https://auth.openai.com";
const RESOURCE: &str = "https://api.openai.com/v1";
const PLAN: &str = "chatgpt.tokens.use.direct";
const HOST: &str = "127.0.0.1:1456";
const PATH: &str = "/auth/callback";
const TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) struct Attempt {
    owner: [u8; 32],
    state: String,
    verifier: String,
    nonce: String,
    registration: Option<String>,
    expires: Instant,
    stop: tokio_util::sync::CancellationToken,
    listening: bool,
    rejected_code: Option<ring::digest::Digest>,
}

fn issued(id: &str) -> bool {
    id.len() <= 256 && id.strip_prefix("oaiapp_").is_some_and(|s| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    })
}

fn redirect() -> String {
    format!("http://{HOST}{PATH}")
}

impl Attempt {
    // Registration comes from trusted connection storage, never the authorize query.
    pub(crate) fn authorize(
        owner: [u8; 32], uri: &str, registration: Option<&str>,
    ) -> Result<(Self, Value), FlowError> {
        if uri != redirect() { return Err(FlowError::Redirect); }
        if registration.is_some_and(|id| !issued(id)) { return Err(FlowError::Invalid); }
        let attempt = Self {
            owner, state: nonce()?, verifier: nonce()?, nonce: nonce()?,
            registration: registration.map(str::to_owned), expires: Instant::now() + TTL,
            stop: tokio_util::sync::CancellationToken::new(), listening: false, rejected_code: None,
        };
        let data = attempt.authorization_data(uri)?;
        Ok((attempt, data))
    }

    fn authorization_data(&self, uri: &str) -> Result<Value, FlowError> {
        let registration = self.registration.as_deref();
        let challenge = base64url(digest(&SHA256, self.verifier.as_bytes()).as_ref());
        let mut url = Url::parse(&format!("{ISSUER}/api/accounts/authorize"))
            .map_err(|_| FlowError::Unavailable)?;
        url.query_pairs_mut()
            .append_pair("client_id", registration.unwrap_or("dynamic_agent_client"))
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", uri)
            .append_pair("scope", &format!("openid profile email offline_access resource.invoke {PLAN}"))
            .append_pair("resource", RESOURCE)
            .append_pair("state", &self.state)
            .append_pair("nonce", &self.nonce)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &challenge);
        if registration.is_none() {
            url.query_pairs_mut().append_pair("agent_name_hint", "ChatGPT");
        }
        let port = HOST.parse::<std::net::SocketAddr>().map_err(|_| FlowError::Unavailable)?.port();
        let data = json!({"authUrl":url.as_str(),"state":self.state,"codeChallenge":challenge,
            "redirectUri":uri,"flowType":"authorization_code_pkce","fixedPort":port,"callbackPath":PATH});
        Ok(data)
    }

    pub(crate) fn active(&self) -> bool {
        !self.stop.is_cancelled() && Instant::now() < self.expires
    }

    pub(crate) fn matches(&self, owner: [u8; 32], state: &str) -> bool {
        self.active() && self.owner == owner && self.state == state
    }

    pub(crate) fn listen(&mut self, owner: [u8; 32], state: &str, uri: &str)
        -> Result<(Value, Option<Loopback>), FlowError>
    {
        if !self.matches(owner, state) { return Err(FlowError::Invalid); }
        if uri != redirect() { return Err(FlowError::Redirect); }
        let addr = HOST.parse::<std::net::SocketAddr>().map_err(|_| FlowError::Unavailable)?;
        let ready = json!({"success":true,"serverSide":true,"port":addr.port()});
        if self.listening { return Ok((ready, None)); }
        let socket = match std::net::TcpListener::bind(addr) {
            Ok(socket) => socket,
            Err(err) => {
                let reason = if err.kind() == std::io::ErrorKind::AddrInUse { "port_busy" } else { "start_failed" };
                return Ok((json!({"success":false,"serverSide":false,"reason":reason}), None));
            }
        };
        socket.set_nonblocking(true).map_err(|_| FlowError::Unavailable)?;
        let socket = tokio::net::TcpListener::from_std(socket).map_err(|_| FlowError::Unavailable)?;
        self.listening = true;
        Ok((ready, Some(Loopback { socket, host: HOST.to_owned(), path: PATH,
            expires: self.expires, stop: self.stop.clone() })))
    }

    // Consume the attempt once, after the listener has checked host, path and unique query fields.
    async fn exchange(&self, owner: [u8; 32], state: &str, code: &str, returned: Option<&str>)
        -> Result<Option<Value>, FlowError>
    {
        if !self.listening || !self.matches(owner, state) || !valid_code(code) {
            return Err(FlowError::Invalid);
        }
        let known = self.registration.as_deref();
        let id = returned.or(known).filter(|id| issued(id) && known.is_none_or(|v| v == *id))
            .ok_or(FlowError::Invalid)?;
        let client = reqwest::Client::builder().https_only(true).no_proxy()
            .redirect(reqwest::redirect::Policy::none()).timeout(TIMEOUT)
            .build().map_err(|_| FlowError::Unavailable)?;
        let uri = redirect();
        let response = client.post(format!("{ISSUER}/api/accounts/oauth/token")).form(&[
            ("grant_type", "authorization_code"), ("client_id", id), ("code", code),
            ("code_verifier", self.verifier.as_str()), ("redirect_uri", uri.as_str()), ("resource", RESOURCE),
        ]).header(reqwest::header::ACCEPT, "application/json").send().await
            .map_err(|_| FlowError::Upstream)?;
        let status = response.status();
        let body = bounded_body(response).await?;
        if !status.is_success() {
            if matches!(status.as_u16(), 400 | 401 | 403)
                && serde_json::from_slice::<Value>(&body).is_ok_and(|v| v["error"] == "invalid_grant") {
                return Ok(None);
            }
            return Err(FlowError::Upstream);
        }
        let tokens: super::Tokens = serde_json::from_slice(&body).map_err(|_| FlowError::Upstream)?;
        let raw: Value = serde_json::from_slice(&body).map_err(|_| FlowError::Upstream)?;
        let invalid = |s: &str| s.is_empty() || !s.bytes().all(|b| b.is_ascii_graphic());
        if tokens.error.is_some() || invalid(&tokens.access_token)
            || tokens.refresh_token.as_deref().is_some_and(invalid)
            || tokens.expires_in.is_some_and(|v| v <= 0)
            || (!raw["earliest_refresh_at"].is_null() && super::refresh::time(&raw["earliest_refresh_at"]).is_none()) {
            return Err(FlowError::Upstream);
        }
        let jwt: CoreIdToken = serde_json::from_value(raw["id_token"].clone()).map_err(|_| FlowError::Identity)?;
        let keys: CoreJsonWebKeySet = serde_json::from_slice(&fetch(client.get(format!("{ISSUER}/.well-known/jwks.json"))).await?)
            .map_err(|_| FlowError::Identity)?;
        let audience = ClientId::new(id.to_owned());
        let verifier = CoreIdTokenVerifier::new_public_client(audience.clone(),
            IssuerUrl::new(ISSUER.to_owned()).map_err(|_| FlowError::Unavailable)?, keys)
            .set_allowed_algs([CoreJwsSigningAlgorithm::RsaSsaPkcs1V15Sha256]);
        let claims = jwt.claims(&verifier, &Nonce::new(self.nonce.clone())).map_err(|_| FlowError::Identity)?;
        let now = chrono::Utc::now();
        let sub = claims.subject().as_str();
        let payload = super::claims(tokens.id_token.as_deref().ok_or(FlowError::Identity)?).ok_or(FlowError::Identity)?;
        if claims.audiences().len() != 1 || claims.authorized_party().is_some_and(|v| v != &audience)
            || claims.issue_time() > now || claims.expiration() <= now
            || payload.get("nbf").is_some_and(|v| v.as_i64().is_none_or(|t| t > now.timestamp()))
            || sub.is_empty() || sub.len() > 255 || !sub.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(FlowError::Identity);
        }
        if !self.active() { return Err(FlowError::Invalid); }
        let scopes: Vec<_> = tokens.scope.as_deref().unwrap_or_default().split_whitespace().collect();
        let permitted = scopes.contains(&PLAN);
        let error = (!permitted).then_some("ChatGPT plan usage was not authorized. Sign in again to enable it.");
        Ok(Some(json!({"accessToken":tokens.access_token,"refreshToken":tokens.refresh_token,
            "idToken":tokens.id_token,"expiresIn":tokens.expires_in,"email":super::email(&payload["email"]),
            "isActive":permitted,"lastError":error,"providerSpecificData":{"issuer":ISSUER,
                "subject":sub,"clientId":id,"scopes":scopes,"earliestRefreshAt":raw["earliest_refresh_at"]}})))
    }
}

async fn fetch(request: reqwest::RequestBuilder) -> Result<Vec<u8>, FlowError> {
    let response = request.header(reqwest::header::ACCEPT, "application/json").send().await
        .map_err(|_| FlowError::Upstream)?;
    if !response.status().is_success() { return Err(FlowError::Upstream); }
    bounded_body(response).await
}

impl Drop for Attempt {
    fn drop(&mut self) { self.stop.cancel(); }
}


fn valid_code(code: &str) -> bool {
    !code.is_empty() && code.len() <= MAX_CODE && code.bytes().all(|b| b.is_ascii_graphic())
        && !(code.starts_with("eyJ") && code.contains('.'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Manual {
    state: String,
    code: String,
    redirect_uri: String,
    meta: Option<Meta>,
    reconnect_connection_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Meta {
    client_id: Option<String>,
}

pub(super) struct Slot {
    owner: [u8; 32],
    pub(super) expires: Instant,
    reconnect: Option<String>,
    attempt: Option<Attempt>,
    result: Option<Result<Value, FlowError>>,
    saving: bool,
    stop: tokio_util::sync::CancellationToken,
}

struct ExchangeGuard<'a> {
    armed: bool,
    sessions: &'a Sessions,
    state: &'a str,
    owner: [u8; 32],
}

impl Drop for ExchangeGuard<'_> {
    fn drop(&mut self) {
        if self.armed && let Ok(mut slots) = self.sessions.attempts()
            && let Some(slot) = slots.get_mut(self.state)
            && slot.owner == self.owner && slot.attempt.is_none() && slot.result.is_none()
        {
            slot.stop.cancel();
            slot.result = Some(Err(FlowError::Unavailable));
        }
    }
}

async fn target(pool: &SqlitePool, id: &str) -> Result<Value, FlowError> {
    if !super::valid_id(id) { return Err(FlowError::Invalid); }
    crate::db::get_provider_connection_by_id(pool, id).await.map_err(|_| FlowError::Unavailable)?
        .filter(|v| v["provider"] == PROVIDER && v["authType"] == "oauth" && v["id"] == id)
        .ok_or(FlowError::NotFound)
}

fn registration(row: &Value) -> Option<&str> {
    row["providerSpecificData"]["clientId"].as_str().filter(|s| issued(s))
}

impl Sessions {
    fn attempts(&self) -> Result<std::sync::MutexGuard<'_, std::collections::HashMap<String, Slot>>, FlowError> {
        let mut slots = self.6.lock().map_err(|_| FlowError::Unavailable)?;
        let now = Instant::now();
        slots.retain(|_, slot| slot.expires > now
            && (slot.attempt.is_none() || !slot.stop.is_cancelled()));
        Ok(slots)
    }

    pub(crate) async fn chatgpt_authorize(&self, pool: &SqlitePool, owner: [u8; 32],
        uri: Option<&str>, reconnect: Option<String>) -> Result<Value, FlowError> {
        let known = if let Some(id) = reconnect.as_deref() {
            registration(&target(pool, id).await?).map(str::to_owned)
        } else {
            crate::db::get_provider_connections(pool, Some(PROVIDER), None).await
                .map_err(|_| FlowError::Unavailable)?.iter().filter(|r| r["authType"] == "oauth")
                .find_map(registration).map(str::to_owned)
        };
        let (attempt, data) = Attempt::authorize(owner, uri.unwrap_or(&redirect()), known.as_deref())?;
        let mut slots = self.attempts()?;
        if slots.len() >= super::MAX_PENDING || slots.contains_key(&attempt.state) {
            return Err(FlowError::Unavailable);
        }
        slots.insert(attempt.state.clone(), Slot { owner, expires:attempt.expires, reconnect,
            stop:attempt.stop.clone(), attempt:Some(attempt), result:None, saving:false });
        Ok(data)
    }

    pub(crate) async fn chatgpt_listen(&self, pool: &SqlitePool, owner: [u8; 32], state: &str,
        uri: &str, reconnect: Option<String>) -> Result<(Value, Option<Loopback>), FlowError> {
        let row = match reconnect.as_deref() {
            Some(id) => Some(target(pool, id).await?),
            None => None,
        };
        let mut slots = self.attempts()?;
        let slot = slots.get_mut(state).filter(|s| s.owner == owner).ok_or(FlowError::Invalid)?;
        let attempt = slot.attempt.as_mut().ok_or(FlowError::Invalid)?;
        if reconnect.is_some() && slot.reconnect != reconnect {
            if slot.reconnect.is_some() || attempt.listening || row.as_ref().and_then(registration)
                .is_some_and(|id| Some(id) != attempt.registration.as_deref()) {
                return Err(FlowError::Invalid);
            }
            slot.reconnect = reconnect;
        }
        attempt.listen(owner, state, uri)
    }

    pub(crate) fn chatgpt_status(&self, owner: [u8; 32], state: &str) -> Result<Value, FlowError> {
        let mut slots = self.attempts()?;
        let Some(slot) = slots.get(state).filter(|s| s.owner == owner) else {
            return Ok(json!({"status":"unknown"}));
        };
        let status = match &slot.result {
            None => return Ok(json!({"status":if slot.attempt.is_some() {"pending"} else {"exchanging"}})),
            Some(Err(e)) => json!({"status":"error","error":e.to_string()}),
            Some(Ok(row)) => json!({"status":"done","connectionId":row["id"],"email":row["email"]}),
        };
        slots.remove(state);
        Ok(status)
    }

    pub(crate) fn chatgpt_stop(&self, owner: [u8; 32], state: Option<&str>) -> Result<(), FlowError> {
        let mut slots = self.attempts()?;
        let mut owned = slots.iter().filter(|(_,s)| s.owner == owner && (!s.saving || s.result.is_some()) && (state.is_some() || s.result.is_none()));
        let key = match state {
            Some(state) => owned.find(|(k,_)| k.as_str() == state).map(|(k,_)| k.clone()),
            None => {
                let key = owned.next().map(|(k,_)| k.clone());
                if owned.next().is_some() { return Err(FlowError::Invalid); }
                key
            }
        };
        if let Some(key) = key && let Some(slot) = slots.remove(&key) { slot.stop.cancel(); }
        Ok(())
    }

    pub(crate) async fn chatgpt_manual(&self, pool: &SqlitePool, owner: [u8; 32], input: Manual,
        valid: impl Fn() -> bool) -> Result<Value, FlowError> {
        if input.redirect_uri != redirect() { return Err(FlowError::Redirect); }
        let client = input.meta.and_then(|m| m.client_id);
        self.finish(pool, owner, &input.state, Some(&input.code), client.as_deref(),
            input.reconnect_connection_id.as_deref(), valid, false).await
    }

    pub(crate) async fn chatgpt_finish(&self, pool: &SqlitePool, owner: [u8; 32], state: &str,
        code: Option<&str>, client: Option<&str>, reconnect: Option<&str>, valid: impl Fn() -> bool)
        -> Result<Value, FlowError> {
        self.finish(pool, owner, state, code, client, reconnect, valid, true).await
    }

    async fn finish(&self, pool: &SqlitePool, owner: [u8; 32], state: &str,
        code: Option<&str>, client: Option<&str>, reconnect: Option<&str>, valid: impl Fn() -> bool,
        browser: bool) -> Result<Value, FlowError> {
        let (mut attempt, id) = {
            let mut slots = self.attempts()?;
            let slot = slots.get_mut(state).filter(|s| s.owner == owner).ok_or(FlowError::Invalid)?;
            let a = slot.attempt.as_ref().filter(|a| a.listening && a.matches(owner,state))
                .ok_or(FlowError::Invalid)?;
            if !valid() || reconnect.is_some_and(|id| Some(id) != slot.reconnect.as_deref())
                || code.is_some_and(|c| !valid_code(c) || a.rejected_code.as_ref()
                    .is_some_and(|old| old.as_ref() == digest(&SHA256, c.as_bytes()).as_ref()))
                || client.is_some_and(|id| !issued(id) || a.registration.as_deref().is_some_and(|v| v != id))
                || (code.is_some() && client.is_none() && a.registration.is_none()) {
                return Err(FlowError::Invalid);
            }
            (slot.attempt.take().ok_or(FlowError::Invalid)?, slot.reconnect.clone())
        };
        let mut guard = ExchangeGuard { armed: true, sessions: self, state, owner };
        let result = async {
            let stop = attempt.stop.clone();
            let expires = attempt.expires;
            let code = code.ok_or(FlowError::Denied)?;
            let exchanged = tokio::select! {
                biased;
                _ = stop.cancelled() => return Err(FlowError::Invalid),
                _ = tokio::time::sleep_until(expires.into()) => return Err(FlowError::Invalid),
                data = attempt.exchange(owner, state, code, client) => data?,
            };
            let Some(mut data) = exchanged else {
                if !browser || attempt.rejected_code.is_some() { return Err(FlowError::Upstream); }
                if !valid() || !attempt.active() { return Err(FlowError::Invalid); }
                // Keep the original polling state and deadline, never the spent grant.
                attempt.registration = client.map(str::to_owned).or_else(|| attempt.registration.take());
                attempt.verifier = nonce()?;
                attempt.nonce = nonce()?;
                attempt.rejected_code = Some(digest(&SHA256, code.as_bytes()));
                let next = attempt.authorization_data(&redirect())?;
                let mut slots = self.attempts()?;
                let slot = slots.get_mut(state).filter(|s| s.owner == owner && !s.stop.is_cancelled())
                    .ok_or(FlowError::Invalid)?;
                slot.attempt = Some(attempt);
                guard.armed = false;
                return Ok(json!({"retryAuthUrl": next["authUrl"]}));
            };
            drop(attempt);
            let expiry = data["expiresIn"].as_i64();
            super::set_expiry(&mut data, expiry, chrono::Utc::now())?;
            data["provider"] = json!(PROVIDER);
            data["authType"] = json!("oauth");
            data["testStatus"] = json!(if data["isActive"] == true {"active"} else {"unavailable"});
            let existing = match id.as_deref() {
                Some(id) => {
                    let row = target(pool, id).await?;
                    let old = &row["providerSpecificData"];
                    let new = &data["providerSpecificData"];
                    if old["issuer"] != ISSUER || old["subject"] != new["subject"]
                        || old["clientId"] != new["clientId"] { return Err(FlowError::Identity); }
                    if data["isActive"] == true { data.as_object_mut().ok_or(FlowError::Invalid)?.remove("isActive"); }
                    if data["refreshToken"].is_null() { data.as_object_mut().ok_or(FlowError::Invalid)?.remove("refreshToken"); }
                    Some(row)
                }
                None => None,
            };
            if !valid() { return Err(FlowError::Invalid); }
            self.attempts()?.get_mut(state).filter(|s| s.owner == owner).ok_or(FlowError::Invalid)?.saving = true;
            let saved = if let (Some(id), Some(row)) = (id.as_deref(), existing.as_ref()) {
                crate::db::update_provider_connection_if_current(pool,id,&data,Some(row)).await
                    .map_err(|_| FlowError::Unavailable)?.ok_or(FlowError::Identity)?
            } else {
                data["allowOverwrite"] = json!(false);
                crate::db::create_provider_connection(pool,&data).await.map_err(|_| FlowError::Unavailable)?
            };
            let id = saved["id"].as_str().ok_or(FlowError::Unavailable)?;
            Ok(json!({"id":id,"provider":PROVIDER,"email":super::email(&saved["email"])}))
        }.await;
        if !guard.armed { return result; }
        if let Some(slot) = self.attempts()?.get_mut(state).filter(|s| s.owner == owner) {
            slot.result = Some(result.clone());
        }
        result
    }
}
