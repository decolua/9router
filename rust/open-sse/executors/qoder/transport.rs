use super::*;
use crate::open_sse::lib::{NetworkPolicy, client};
use TransportError::{InvalidDestination, Timeout};
use cbc::cipher::{BlockModeEncrypt, KeyIvInit, block_padding::Pkcs7};
use md5::{Digest, Md5};
use reqwest::{Client, RequestBuilder};
use rsa::{Pkcs1v15Encrypt, RsaPublicKey, pkcs8::DecodePublicKey};
use std::{collections::HashMap, sync::{Arc, LazyLock}, time::Duration};
use tokio::sync::Mutex;
use tokio::time::{Instant, timeout};
use url::Url;

const INTL: &str = "https://api3.qoder.sh";
const JOB_CHAT: &str = "https://api2.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation";
const INTL_API: &str = "https://openapi.qoder.sh";
const CN_API: &str = "https://openapi.qoder.com.cn";
const CHINA: &str = "https://gateway.qoder.com.cn";
const CHAT: &str = "/algo/api/v2/service/pro/sse/agent_chat_generation";
const CATALOG: &str = "/algo/api/v2/model/list";
const STATUS: &str = "/algo/api/v2/service/ask/queue/status";
const VERSION: &str = "1.0.0";
const FETCH: Duration = Duration::from_secs(15);
const CONNECT: Duration = Duration::from_secs(120);
const MAX_CATALOG: usize = 4 * 1024 * 1024;
const DEFAULT_WAIT_MS: u64 = 600_000;
const PUBLIC_KEY: &str = concat!(
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc",
    "4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l",
    "6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17",
    "XcW+ML9FoCI6AOvOzwIDAQAB"
);

struct Account<'a> {
    origin: &'a str,
    user: &'a str,
    machine: Option<&'a str>,
    credentials: &'a Value,
    public_key: RsaPublicKey,
}

impl Account<'_> {
    fn url(&self, path: &'static str) -> Result<Url, TransportError> {
        Url::parse(&format!("{}{path}", self.origin)).map_err(|_| InvalidDestination)
    }

    fn signed(
        &self,
        client: &Client,
        url: Url,
        body: &[u8],
    ) -> Result<RequestBuilder, TransportError> {
        let path = url
            .path()
            .strip_prefix("/algo")
            .ok_or(InvalidDestination)?
            .to_owned();
        let creds = self.credentials;
        let mut plain = serde_json::to_vec(&json!({
            "uid":self.user, "security_oauth_token":creds["accessToken"],
            "name":creds["displayName"].as_str().unwrap_or_default(), "aid":"",
            "email":creds["email"].as_str().unwrap_or_default()
        }))
        .map_err(|_| InvalidRequest)?;
        let key = Uuid::new_v4().to_string();
        let key = &key.as_bytes()[..16];
        let size = plain.len();
        plain.resize(size + 16, 0);
        let encrypted = cbc::Encryptor::<aes::Aes128>::new_from_slices(key, key)
            .map_err(|_| InvalidRequest)?
            .encrypt_padded::<Pkcs7>(&mut plain, size)
            .map_err(|_| InvalidRequest)?;
        let wrapped = STANDARD.encode(
            self.public_key
                .encrypt(&mut rand::rngs::OsRng, Pkcs1v15Encrypt, key)
                .map_err(|_| InvalidRequest)?,
        );
        let payload = STANDARD.encode(
            json!({"version":"v1", "requestId":Uuid::new_v4().to_string(),
            "info":STANDARD.encode(encrypted), "cosyVersion":VERSION, "ideVersion":""})
            .to_string(),
        );
        let now = chrono::Utc::now().timestamp().to_string();
        let sig = Md5::new()
            .chain_update(format!("{payload}\n{wrapped}\n{now}\n"))
            .chain_update(body)
            .chain_update(format!("\n{path}"))
            .finalize();
        let mut wrapped = http::HeaderValue::from_str(&wrapped).map_err(|_| InvalidRequest)?;
        wrapped.set_sensitive(true);
        let req = if body.is_empty() {
            client.get(url).header("accept", "application/json")
        } else {
            client
                .post(url)
                .header("accept", "text/event-stream")
                .header("content-type", "application/json")
                .header("cache-control", "no-cache")
                .body(body.to_vec())
        };
        let req = match self.machine {
            Some(id) => req.header("cosy-machineid", id).header("cosy-machinetoken", id),
            None => req,
        };
        Ok(req
            .bearer_auth(format!("COSY.{payload}.{sig:x}"))
            .header("accept-encoding", "identity")
            .header("cosy-key", wrapped)
            .header("cosy-user", self.user)
            .header("cosy-date", now)
            .header("cosy-version", VERSION)
            .header("cosy-machinetype", "5")
            .header("cosy-clienttype", "5")
            .header("cosy-bodyhash", format!("{:x}", Md5::digest(body)))
            .header("cosy-bodylength", body.len().to_string())
            .header("cosy-sigpath", path)
            .header("cosy-data-policy", "disagree")
            .header("cosy-organization-id", "")
            .header("cosy-organization-tags", "")
            .header("login-version", "v2")
            .header("x-request-id", Uuid::new_v4().to_string()))
    }
}

async fn read_json(mut response: Response, max: usize) -> Result<Value, TransportError> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| DeliveryUnknown)? {
        if chunk.len() > max - data.len() {
            return Err(DeliveryUnknown);
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| DeliveryUnknown)
}

async fn send(req: RequestBuilder) -> Result<Response, TransportError> {
    let response = req.send().await.map_err(|e| {
        if e.is_builder() {
            InvalidRequest
        } else if e.is_connect() {
            TransportError::Connection
        } else {
            DeliveryUnknown
        }
    })?;
    if response.status().is_redirection() {
        return Err(TransportError::Redirect);
    }
    Ok(response)
}

const JOB_TTL_MS: i64 = 86_400_000;
const REFRESH_MS: i64 = 300_000;
const CATALOG_MS: i64 = 3_600_000;
const CACHE_BOUND: usize = 64;
type Slot<T> = Arc<Mutex<Option<(i64, T)>>>;
type Cache<T> = LazyLock<Mutex<HashMap<[u8; 32], Slot<T>>>>;
static JOBS: Cache<Job> = LazyLock::new(Default::default);
static MODELS: Cache<Value> = LazyLock::new(Default::default);

struct Job {
    token: String,
    user: Option<String>,
}

async fn slot<T>(cache: &Cache<T>, fields: &[&str]) -> Slot<T> {
    let mut hash = sha2::Sha256::new();
    for field in fields {
        hash.update(field.len().to_be_bytes());
        hash.update(field.as_bytes());
    }
    let key: [u8; 32] = hash.finalize().into();
    let mut map = cache.lock().await;
    if let Some(existing) = map.get(&key) {
        return existing.clone();
    }
    let now = chrono::Utc::now().timestamp_millis();
    map.retain(|_, v| Arc::strong_count(v) > 1 || v.try_lock().map_or(true, |g| {
        g.as_ref().is_some_and(|(until, _)| *until > now)
    }));
    if map.len() >= CACHE_BOUND {
        if let Some(key) = map.iter().find(|(_, v)| Arc::strong_count(v) == 1).map(|(k, _)| *k) {
            map.remove(&key);
        } else {
            return Slot::<T>::default();
        }
    }
    map.entry(key).or_default().clone()
}

pub(super) fn endpoint(provider: &str, token: &str) -> Result<&'static str, TransportError> {
    let entry = lookup(provider).ok_or(InvalidDestination)?;
    let base = match provider {
        "qoder" => INTL,
        "qoder-cn" => CHINA,
        _ => return Err(InvalidDestination),
    };
    if entry.endpoint != format!("{base}{CHAT}") || !entry.alternates.is_empty() {
        return Err(InvalidDestination);
    }
    Ok(if provider == "qoder" && token.starts_with("jt-") { JOB_CHAT } else { entry.endpoint })
}

fn valid(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic())
}

async fn exchange(api: &str, pat: &str, policy: &NetworkPolicy<'_>) -> Result<Option<(i64, Job)>, TransportError> {
    let url = Url::parse(&format!("{api}/api/v1/jobToken/exchange")).map_err(|_| InvalidDestination)?;
    let http = timeout(FETCH, client(&url, policy, true)).await.map_err(|_| Timeout)??;
    let profile = url.join("/api/v1/userinfo").map_err(|_| InvalidDestination)?;
    let res = send(http.post(url).timeout(FETCH).header("accept", "application/json")
        .header("cosy-version", VERSION).header("cosy-clienttype", "5")
        .json(&json!({"personal_token":pat}))).await?;
    if !res.status().is_success() { return Ok(None); }
    let data = read_json(res, MAX_ERROR).await?;
    let Some(token) = data["token"].as_str().filter(|s| valid(s) && s.starts_with("jt-") && s.len() > 3) else {
        return Ok(None);
    };
    let now = chrono::Utc::now().timestamp_millis();
    let expires = if let Some(raw) = data["expires_at"].as_str() {
        let Ok(time) = chrono::DateTime::parse_from_rfc3339(raw) else { return Ok(None) };
        time.timestamp_millis()
    } else {
        now.saturating_add(data["expires_in"].as_i64().unwrap_or(JOB_TTL_MS))
    };
    if expires <= now { return Ok(None); }
    let response = send(http.get(profile).timeout(FETCH).bearer_auth(token).header("accept", "application/json")).await?;
    let user = if response.status().is_success() {
        let data = read_json(response, MAX_ERROR).await?;
        ["id", "userId", "user_id"].iter().find_map(|&key| match &data[key] {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) if n.is_u64() => Some(n.to_string()),
            _ => None,
        })
    } else if matches!(response.status().as_u16(), 401 | 403) {
        return Ok(None);
    } else { None };
    Ok(Some((expires - REFRESH_MS, Job { token: token.to_owned(), user })))
}

fn unauthorized(message: &str) -> Result<Response, TransportError> {
    error_response((401, json!({"error":{"message":message}})))
}

pub(in crate::open_sse::executors) async fn execute(
    provider: &str,
    model: &str,
    body: Value,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    dispatch(provider, Some((model, body)), credentials, policy).await
}

pub(crate) async fn models(
    provider: &str,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    dispatch(provider, None, credentials, policy).await
}

async fn dispatch(
    provider: &str,
    request: Option<(&str, Value)>,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Response, TransportError> {
    let (api, region) = match provider {
        "qoder" => (INTL_API, "intl"),
        "qoder-cn" => (CN_API, "cn"),
        _ => return Err(InvalidDestination),
    };
    let psd = &credentials["providerSpecificData"];
    let strict = NetworkPolicy {
        local_origin: None,
        proxy: policy.proxy,
        unresolved_proxy: policy.unresolved_proxy,
    };
    if strict.unresolved_proxy { return Err(TransportError::ProxyUnavailable); }
    if credentials["provider"] != provider || credentials["isActive"] == false
        || !(psd.is_null() || psd.is_object())
        || psd.get("region").is_some_and(|v| v != region)
    { return Err(InvalidDestination); }
    let key = credentials["apiKey"].as_str().filter(|v| !v.is_empty());
    let access = credentials["accessToken"].as_str().filter(|v| !v.is_empty());
    let Some(raw) = key.or(access).filter(|s| valid(s) && s.len() > 3) else {
        return unauthorized("qoder credential is missing accessToken; reconnect the account");
    };
    let pat = raw.starts_with("pt-");
    match credentials["authType"].as_str() {
        Some("apikey" | "api_key") if pat || raw.starts_with("jt-") => (),
        Some("oauth") if key.is_none() => (),
        _ => return Err(InvalidDestination),
    }
    endpoint(provider, raw)?;
    let proxy = strict.proxy.unwrap_or_default();
    let mut normalized = credentials.clone();
    normalized["apiKey"] = Value::Null;
    normalized["providerSpecificData"]["region"] = json!(region);
    if pat {
        let cached = slot(&JOBS, &[region, raw, proxy]).await;
        let mut guard = cached.lock().await;
        if guard.as_ref().is_none_or(|(until, _)| *until <= chrono::Utc::now().timestamp_millis()) {
            *guard = exchange(api, raw, &strict).await?;
        }
        let Some((_, job)) = guard.as_ref() else { return unauthorized("qoder PAT exchange failed"); };
        normalized["accessToken"] = json!(job.token);
        if let Some(id) = &job.user {
            if psd["userId"].as_str().is_some_and(|s| !s.is_empty() && s != id.as_str()) {
                return unauthorized("qoder account mismatch; reconnect the account");
            }
            normalized["providerSpecificData"]["userId"] = json!(id);
        }
    } else {
        normalized["accessToken"] = json!(raw);
    }
    let psd = &normalized["providerSpecificData"];
    let Some(user) = psd["userId"].as_str().filter(|s| valid(s) && s.len() <= 256) else {
        return unauthorized("qoder credential is missing userId; reconnect the account");
    };
    let token = normalized["accessToken"].as_str().ok_or(InvalidRequest)?;
    let mut chat = Url::parse(endpoint(provider, token)?).map_err(|_| InvalidDestination)?;
    let origin = chat.origin().ascii_serialization();
    let machine = psd["machineId"].as_str().filter(|s| !s.is_empty());
    if machine.is_some_and(|s| !valid(s) || s.len() > 256) { return Err(InvalidRequest); }
    let public_key = RsaPublicKey::from_public_key_der(
        &STANDARD.decode(PUBLIC_KEY).map_err(|_| InvalidRequest)?,
    )
    .map_err(|_| InvalidRequest)?;
    let account = Account { origin: &origin, user, machine, credentials: &normalized, public_key };
    chat.set_query(Some("FetchKeys=llm_model_result&AgentId=agent_common"));
    let client = timeout(FETCH, client(&chat, &strict, true)).await.map_err(|_| Timeout)??;
    let cached = slot(&MODELS, &[region, user, token, proxy, machine.unwrap_or_default()]).await;
    let mut guard = cached.lock().await;
    if request.is_none() || guard.as_ref().is_none_or(|(until, _)| *until <= chrono::Utc::now().timestamp_millis()) {
        let response = send(account.signed(&client, account.url(CATALOG)?, &[])?.timeout(FETCH)).await?;
        if !response.status().is_success() {
            return match request {
                Some((model, _)) => unwrap_sse(response, model).await,
                None => Ok(response),
            };
        }
        let list = read_json(response, MAX_CATALOG).await?;
        if !list["chat"].is_array() { return Err(DeliveryUnknown); }
        if request.is_none() {
            let encoded = serde_json::to_vec(&list["chat"]).map_err(|_| DeliveryUnknown)?;
            if String::from_utf8_lossy(&encoded).contains(token) {
                return Err(DeliveryUnknown);
            }
            if list["chat"].as_array().is_some_and(|rows| rows.iter().any(|r| r["key"].as_str().is_some_and(valid))) {
                *guard = Some((chrono::Utc::now().timestamp_millis() + CATALOG_MS, list));
            }
            return Ok(http::Response::new(reqwest::Body::from(encoded)).into());
        }
        *guard = Some((chrono::Utc::now().timestamp_millis() + CATALOG_MS, list));
    }
    let (model, body) = request.ok_or(InvalidRequest)?;
    let key = model.strip_prefix(provider).and_then(|s| s.strip_prefix('/'))
        .or_else(|| model.strip_prefix("qoder/")).unwrap_or(model);
    let list = &guard.as_ref().ok_or(DeliveryUnknown)?.1;
    let mut catalog = json!({"provider":provider,"region":region,"userId":user,(region):{}});
    if let Some(config) = list["chat"].as_array().ok_or(DeliveryUnknown)?.iter().rev().find(|c| c["key"] == key) {
        catalog[region][key] = config.clone();
    }
    drop(guard);
    let (_, payload) = match prepare(provider, model, &body, &normalized, &catalog) {
        Ok(v) => v,
        Err(InvalidRequest) => return error_response((400, json!({"error":{"message":"Invalid Qoder request or missing model config"}}))),
        Err(e) => return Err(e),
    };
    let config = &payload["model_config"];
    let wire = serde_json::to_vec(&payload).map_err(|_| InvalidRequest)?;
    let budget = Duration::from_millis(
        std::env::var("QODER_MODEL_QUEUE_MAX_WAIT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_WAIT_MS),
    );
    let mut poll = true;
    let mut ready_used = false;
    let mut started = None;
    loop {
        let req = account
            .signed(&client, chat.clone(), &wire)?
            .header("x-model-key", key)
            .header(
                "x-model-source",
                config["source"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("system"),
            );
        let response = timeout(CONNECT, send(req))
            .await
            .map_err(|_| DeliveryUnknown)??;
        let success = response.status().is_success();
        let mut result = unwrap_sse(response, model).await?;
        if !success {
            return Ok(result);
        }
        let Some(QueueHint(retry, kind)) = result.extensions_mut().remove::<QueueHint>() else {
            return Ok(result);
        };
        let start = *started.get_or_insert_with(Instant::now);
        let mut delay = Duration::from_secs(retry);
        if poll && start.elapsed() < budget {
            let mut url = account.url(STATUS)?;
            url.query_pairs_mut()
                .append_pair(
                    "requestSetId",
                    payload["request_set_id"].as_str().ok_or(InvalidRequest)?,
                )
                .append_pair("modelKey", key);
            if let Some(kind) = kind {
                url.query_pairs_mut().append_pair("queueType", &kind);
            }
            let req = account
                .signed(&client, url, &[])?
                .header(
                    "x-session-id",
                    payload["session_id"].as_str().ok_or(InvalidRequest)?,
                )
                .timeout(FETCH.min(budget.saturating_sub(start.elapsed())));
            let status = match send(req).await {
                Ok(r) if r.status().is_success() => read_json(r, MAX_ERROR).await.ok(),
                Ok(r) if matches!(r.status().as_u16(), 401 | 402 | 403 | 429) => {
                    return unwrap_sse(r, model).await;
                }
                Err(TransportError::Redirect) => return Err(TransportError::Redirect),
                _ => None,
            };
            match status.as_ref().and_then(|s| queue_flag(&s["isQueued"])) {
                Some(false) if !ready_used => {
                    ready_used = true;
                    delay = Duration::ZERO;
                }
                Some(true) => {
                    if let Some((seconds, _)) = status.as_ref().and_then(|s| queue_retry(s, 200)) {
                        delay = Duration::from_secs(seconds.max(DEFAULT_RETRY));
                    }
                }
                _ => poll = false,
            }
        }
        tokio::time::sleep(delay.min(budget.saturating_sub(start.elapsed()))).await;
        if start.elapsed() >= budget {
            return error_response((
                503,
                json!({"error":{"message":"Qoder queue wait timed out",
                "type":"rate_limit_error","status":503,"code":"qoder_model_queued","retryAfterSeconds":retry}}),
            ));
        }
    }
}
