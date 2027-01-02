use super::{Failure, Result, Value};
use serde_json::json;
use base64::{Engine, engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}};
use ring::{digest, rand::SystemRandom, signature::{RSA_PKCS1_SHA256, RsaKeyPair}};
use std::sync::Mutex;
use tokio::time::{Duration, Instant};

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const TOKEN_LIFETIME: u64 = 3600;
const REFRESH_MARGIN: u64 = 300;
const CACHE_LIMIT: usize = 64;

#[derive(serde::Deserialize)]
pub(super) struct ServiceAccount {
    client_email: String,
    private_key: String,
    pub(super) project_id: String,
}

struct CachedToken {
    key: digest::Digest,
    token: String,
    until: Instant,
}

static CACHE: Mutex<Vec<CachedToken>> = Mutex::new(Vec::new());

pub(super) fn service_account(row: &Value) -> Result<Option<ServiceAccount>> {
    let Some(key) = row["apiKey"].as_str().filter(|s| s.trim_start().starts_with('{')) else {
        return Ok(None);
    };
    let raw: Value = serde_json::from_str(key).map_err(|_| super::unavailable())?;
    if raw["type"] != "service_account" {
        return Ok(None);
    }
    let sa: ServiceAccount = serde_json::from_value(raw).map_err(|_| super::unavailable())?;
    if !segment(&sa.project_id) || sa.client_email.trim().is_empty() {
        return Err(super::unavailable());
    }
    Ok(Some(sa))
}

impl super::NetworkPolicy<'_> {
    pub(crate) async fn vertex_oauth_token(
        &self,
        provider: &str,
        row: &Value,
    ) -> std::result::Result<String, crate::open_sse::lib::TransportError> {
        use crate::open_sse::lib::TransportError;
        if !matches!(provider, "vertex" | "vertex-partner")
            || row["provider"] != provider || row["isActive"] != true
            || row["authType"] != "apikey"
            || !row["id"].as_str().is_some_and(|id| !id.trim().is_empty() && id != "noauth")
        {
            return Err(TransportError::InvalidRequest);
        }
        if self.unresolved_proxy || self.local_origin.is_some() {
            return Err(TransportError::InvalidDestination);
        }
        let extra = &row["providerSpecificData"];
        if self.proxy.is_none() && (extra["strictProxy"] == true || extra["connectionProxyEnabled"] == true
            || ["proxyPoolId", "connectionProxyPoolId"].iter().any(|key| {
                !extra[*key].is_null() && !matches!(extra[*key].as_str(), Some("" | "__none__"))
            }) || (!extra["proxyPoolIds"].is_null() && !extra["proxyPoolIds"].as_array().is_some_and(Vec::is_empty)))
        {
            return Err(TransportError::ProxyUnavailable);
        }
        let result = if let Some(sa) = service_account(row).map_err(|_| TransportError::InvalidRequest)? {
            mint(&sa, row, self).await
        } else {
            let raw = row["apiKey"].as_str().ok_or(TransportError::InvalidRequest)?;
            let adc: Value = serde_json::from_str(raw).map_err(|_| TransportError::InvalidRequest)?;
            if adc["type"] != "authorized_user"
                || adc.get("token_uri").is_some_and(|uri| uri.as_str() != Some(TOKEN_URL))
            {
                return Err(TransportError::InvalidRequest);
            }
            let field = |name: &str| {
                adc[name].as_str().filter(|s| !s.trim().is_empty() && !s.contains(char::is_control))
                    .ok_or(TransportError::InvalidRequest)
            };
            let form = [
                ("grant_type", "refresh_token"),
                ("refresh_token", field("refresh_token")?),
                ("client_id", field("client_id")?),
                ("client_secret", field("client_secret")?),
            ];
            exchange(&form, self).await.map(|(token, _)| token)
        };
        result.map_err(|_| TransportError::DeliveryUnknown)
    }
}

fn assertion(sa: &ServiceAccount) -> Result<String> {
    let pem = sa.private_key.replace("\\n", "\n");
    let encoded = pem.trim().strip_prefix("-----BEGIN PRIVATE KEY-----")
        .and_then(|s| s.strip_suffix("-----END PRIVATE KEY-----"))
        .ok_or_else(super::unavailable)?;
    let der = STANDARD.decode(encoded.split_whitespace().collect::<String>())
        .map_err(|_| super::unavailable())?;
    let key = RsaKeyPair::from_pkcs8(&der).map_err(|_| super::unavailable())?;
    let now = chrono::Utc::now().timestamp();
    let claims = json!({
        "iss":sa.client_email, "aud":TOKEN_URL, "iat":now, "exp":now + TOKEN_LIFETIME as i64,
        "scope":"https://www.googleapis.com/auth/cloud-platform"
    });
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256"}"#);
    let input = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), input.as_bytes(), &mut signature)
        .map_err(|_| super::unavailable())?;
    Ok(format!("{input}.{}", URL_SAFE_NO_PAD.encode(signature)))
}

pub(super) async fn mint(
    sa: &ServiceAccount,
    row: &Value,
    policy: &super::NetworkPolicy<'_>,
) -> Result<String> {
    let key = digest::digest(&digest::SHA256, row["apiKey"].as_str().ok_or_else(super::unavailable)?.as_bytes());
    let start = Instant::now();
    {
        let mut cache = CACHE.lock().map_err(|_| super::unavailable())?;
        cache.retain(|entry| entry.until > start);
        if let Some(entry) = cache.iter().find(|entry| entry.key.as_ref() == key.as_ref()) {
            return Ok(entry.token.clone());
        }
    }
    let jwt = assertion(sa)?;
    let form = [
        ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
        ("assertion", jwt.as_str()),
    ];
    let (token, ttl) = exchange(&form, policy).await?;
    if ttl > REFRESH_MARGIN {
        let mut cache = CACHE.lock().map_err(|_| super::unavailable())?;
        cache.retain(|entry| entry.key.as_ref() != key.as_ref());
        if cache.len() >= CACHE_LIMIT {
            cache.remove(0);
        }
        cache.push(CachedToken {
            key, token: token.to_owned(), until: start + Duration::from_secs(ttl - REFRESH_MARGIN),
        });
    }
    Ok(token)
}

async fn exchange(
    form: &[(&str, &str)],
    policy: &super::NetworkPolicy<'_>,
) -> Result<(String, u64)> {
    let url = reqwest::Url::parse(TOKEN_URL).map_err(|_| super::unavailable())?;
    let http = super::client(&url, policy, true).await.map_err(|_| super::unavailable())?;
    let mut response = http.post(url).header(reqwest::header::ACCEPT, "application/json")
        .form(form).send().await.map_err(|_| super::failed())?;
    if !response.status().is_success() {
        return Err(super::failed());
    }
    let body = super::read_body(&mut response, super::MAX_ERROR_BYTES).await?;
    let data: Value = serde_json::from_slice(&body).map_err(|_| super::failed())?;
    let token = data["access_token"].as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(super::failed)?;
    let ttl = data["expires_in"].as_u64().unwrap_or(TOKEN_LIFETIME).min(TOKEN_LIFETIME);
    Ok((token.to_owned(), ttl))
}

const ROOT: &str = "https://aiplatform.googleapis.com/v1";
const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const MAX_ID: usize = 1024;

fn segment(s: &str) -> bool {
    !matches!(s, "" | "." | "..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn encode(name: &str) -> String {
    let mut out = String::new();
    let mut acc = 0u16;
    let mut bits = 0;
    for byte in name.bytes() {
        acc = (acc << 8) | u16::from(byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            out.push(ALPHABET[((acc >> bits) & 63) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((acc << (6 - bits)) & 63) as usize] as char);
    }
    out
}

pub(super) fn matches_job(name: &str, id: &str) -> bool {
    name.len() <= MAX_ID && encode(name) == id
}

fn decode(id: &str) -> Option<String> {
    if id.len() > MAX_ID || id.is_empty() {
        return None;
    }
    let mut bytes = Vec::new();
    let mut acc = 0u16;
    let mut bits = 0;
    for byte in id.bytes() {
        acc = (acc << 6) | ALPHABET.iter().position(|b| *b == byte)? as u16;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((acc >> bits) as u8);
        }
    }
    let name = String::from_utf8(bytes).ok()?;
    (encode(&name) == id).then_some(name)
}

pub(super) fn created_id(name: &str, endpoint: &str) -> Option<String> {
    let path = endpoint
        .strip_prefix(ROOT)?
        .strip_prefix('/')?
        .strip_suffix(":predictLongRunning")?;
    let (actual, op) = name.rsplit_once("/operations/")?;
    if actual != path || !segment(op) || name.len() > MAX_ID {
        return None;
    }
    Some(encode(name))
}

pub(super) fn plan(job: &super::Job, row: &Value) -> Result<(String, Value)> {
    let extra = &row["providerSpecificData"];
    let project = row["projectId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| extra["projectId"].as_str())
        .unwrap_or_default();
    let region = extra["location"].as_str().filter(|s| !s.is_empty()).unwrap_or("us-central1");
    if project.is_empty() {
        return Err(Failure(400, "Vertex video requires a project_id — use Service Account JSON or set providerSpecificData.projectId".into()));
    }
    if !segment(project) || !segment(region) {
        return Err(Failure(
            400,
            "Invalid Vertex video project or location".into(),
        ));
    }
    let root = format!("projects/{project}/locations/{region}/publishers/google/models");
    if job.poll {
        let bad = || Failure(400, "Invalid Vertex video job id".into());
        let name = decode(&job.target).ok_or_else(bad)?;
        let (path, op) = name.rsplit_once("/operations/").ok_or_else(bad)?;
        if path != format!("{root}/{}", job.model) || !segment(op) {
            return Err(bad());
        }
        return Ok((
            format!("{ROOT}/{path}:fetchPredictOperation"),
            json!({"operationName":name}),
        ));
    }
    if !segment(&job.model) {
        return Err(Failure(400, "Invalid Vertex video model id".into()));
    }
    let input: Value =
        serde_json::from_slice(&job.body).map_err(|_| Failure(400, "Invalid JSON body".into()))?;
    let mut instance = json!({});
    if let Some(prompt) = input["prompt"].as_str().filter(|s| !s.is_empty()) {
        instance["prompt"] = json!(prompt);
    }
    let image = if input["image"].is_null() {
        &input["image_url"]
    } else {
        &input["image"]
    };
    if image.is_object() {
        instance["image"] = image.clone();
    } else if let Some(s) = image.as_str().filter(|s| !s.is_empty()) {
        instance["image"] = match s
            .strip_prefix("data:")
            .and_then(|s| s.split_once(";base64,"))
        {
            Some((mime, data)) => json!({"bytesBase64Encoded":data,"mimeType":mime}),
            None => json!({"gcsUri":s}),
        };
    }
    if instance["prompt"].is_null() && instance["image"].is_null() {
        return Err(Failure(
            400,
            "Vertex video requires a prompt or an image".into(),
        ));
    }
    if input["video"].is_object() {
        instance["video"] = input["video"].clone();
    }
    let mut payload = json!({"instances":[instance]});
    for (key, dest) in [
        ("n", "sampleCount"),
        ("duration", "durationSeconds"),
        ("aspect_ratio", "aspectRatio"),
        ("resolution", "resolution"),
        ("seed", "seed"),
        ("negative_prompt", "negativePrompt"),
        ("storage_uri", "storageUri"),
        ("generate_audio", "generateAudio"),
    ] {
        let optional = matches!(key, "aspect_ratio" | "resolution" | "negative_prompt" | "storage_uri");
        if input[key].is_null() || (optional && (input[key] == "" || input[key] == false || input[key].as_f64() == Some(0.0))) {
            continue;
        }
        payload["parameters"][dest] = match (key, &input[key]) {
            ("n" | "duration", Value::Bool(b)) => json!(u8::from(*b)),
            ("n" | "duration", Value::String(s)) if s.trim().is_empty() => json!(0),
            ("n" | "duration", Value::String(s)) => {
                let value = s.trim();
                match value.parse::<u64>() {
                    Ok(number) => json!(number),
                    Err(_) => json!(value.parse::<f64>().ok()),
                }
            }
            ("generate_audio", Value::Bool(b)) => json!(b),
            ("generate_audio", Value::Number(n)) => json!(n.as_f64() != Some(0.0)),
            ("generate_audio", Value::String(s)) => json!(!s.is_empty()),
            ("generate_audio", _) => json!(true),
            (_, v) => v.clone(),
        };
    }
    Ok((
        format!("{ROOT}/{root}/{}:predictLongRunning", job.model),
        payload,
    ))
}

pub(super) fn transform(raw: Value) -> Value {
    let Some(name) = raw["name"].as_str().filter(|s| !s.is_empty()) else {
        return raw;
    };
    let id = encode(name);
    let mut out = json!({"id":id,"request_id":id,"status":"pending"});
    // Dispatch already handles terminal errors before mapping successful operations.
    if raw["done"] == true {
        let data = &raw["response"];
        let samples = data["videos"]
            .as_array()
            .or_else(|| data["generateVideoResponse"]["generatedSamples"].as_array());
        let mut videos = Vec::new();
        for s in samples.into_iter().flatten() {
            let v = &s["video"];
            let text = |field: &Value| field.as_str().filter(|t| !t.trim().is_empty()).map(str::to_owned);
            let url = [&s["gcsUri"], &v["uri"], &s["uri"]]
                .into_iter()
                .find(|candidate| super::public_video_url(candidate, true));
            videos.push(json!({
                "url":url,
                "b64_json":text(&s["bytesBase64Encoded"]).or_else(||text(&v["bytesBase64Encoded"])),
                "mime_type":text(&s["mimeType"]).or_else(||text(&v["mimeType"])).unwrap_or_else(||"video/mp4".into())
            }));
        }
        out["status"] = json!("completed");
        out["video"] = videos.first().cloned().unwrap_or_default();
        out["videos"] = Value::Array(videos);
    }
    out
}
