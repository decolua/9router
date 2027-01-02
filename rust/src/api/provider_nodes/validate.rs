use super::*;
use crate::{
    db,
    open_sse::lib::{NetworkPolicy, TransportError, client},
};
use reqwest::header::{HeaderMap, HeaderValue};
use serde::Deserialize;
use std::{io, time::Duration};

const LIMIT: Duration = Duration::from_secs(10);
const MAX_EMBEDDING_BYTES: usize = 1024 * 1024;
const NETWORK: &str = "Network connection failed - check URL and network connectivity";
const TIMEOUT: &str = "Request timeout (>10s) - provider node not responding";
const UNAUTHORIZED: &str = "API key unauthorized";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    base_url: Option<String>,
    api_key: Option<String>,
    r#type: Option<String>,
    model_id: Option<String>,
}

fn network(message: &str) -> Response {
    response(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({"valid":false,"error":message}),
    )
}

fn connection(error: reqwest::Error) -> Response {
    use std::error::Error;
    if error.is_timeout() {
        return network(TIMEOUT);
    }
    let mut cause = error.source();
    while let Some(err) = cause {
        if let Some(io) = err.downcast_ref::<io::Error>() {
            match io.kind() {
                io::ErrorKind::ConnectionRefused => {
                    return network("Connection refused - provider node offline or unreachable");
                }
                io::ErrorKind::TimedOut => {
                    return network("Connection timeout - provider node too slow");
                }
                io::ErrorKind::InvalidData if error.is_connect() => {
                    return network("SSL certificate verification failed");
                }
                io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => {
                    return network("Network unreachable");
                }
                _ => {}
            }
        }
        cause = err.source();
    }
    network(NETWORK)
}

async fn dimensions(mut res: reqwest::Response) -> Option<usize> {
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if chunk.len() > MAX_EMBEDDING_BYTES - data.len() {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&data).ok()?;
    Some(body["data"][0]["embedding"].as_array()?.len())
}

fn rejected(code: u16, method: &str) -> Value {
    let error = match (code, method) {
        (401 | 403, _) => UNAUTHORIZED.to_owned(),
        (_, "embeddings") => format!("Embeddings request failed ({code})"),
        (400, "chat") => "Invalid model or bad request".into(),
        (404, "chat") => "Chat endpoint not found".into(),
        (404, _) => "/models endpoint not found - try chat validation with model ID".into(),
        (500.., _) => "Server error - try again later".into(),
        (_, "chat") => format!("Chat request failed ({code})"),
        _ => format!("Unexpected response ({code})"),
    };
    let mut result = json!({"valid":false,"error":error});
    if method == "chat" || method == "embeddings" && !matches!(code, 401 | 403) {
        result["method"] = json!(method);
    }
    result
}

async fn probe(pool: &SqlitePool, input: Input, direct_admin: bool) -> Result<Value, Response> {
    let raw = input.base_url.as_deref().unwrap_or_default().trim();
    let key = input.api_key.as_deref().unwrap_or_default().trim();
    if raw.is_empty() || key.is_empty() {
        return Err(bad("Base URL and API key required"));
    }
    let mut url = Url::parse(raw).map_err(|_| bad("Invalid URL format"))?;
    let local = !allowed_url(raw, false);
    let origin = url.origin().ascii_serialization();
    if local && !(direct_admin && allowed_url(raw, true)
        && std::env::var("ROUTER9_LOCAL_NODE_ORIGINS").ok().and_then(|v|serde_json::from_str::<Vec<String>>(&v).ok())
            .is_some_and(|origins|origins.contains(&origin))) {
        return Err(bad("URL not allowed"));
    }
    let kind = input.r#type.as_deref().unwrap_or(OPENAI);
    let model = input.model_id.as_deref().unwrap_or_default().trim();
    let mut headers = HeaderMap::new();
    let mut auth =
        HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| bad("Invalid API key"))?;
    auth.set_sensitive(true);
    headers.insert(reqwest::header::AUTHORIZATION, auth);
    let path = url.path().trim_end_matches('/');
    let base = match kind {
        ANTHROPIC => {
            let mut secret = HeaderValue::from_str(key).map_err(|_| bad("Invalid API key"))?;
            secret.set_sensitive(true);
            headers.insert("x-api-key", secret);
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
            path.strip_suffix("/messages").unwrap_or(path)
        }
        EMBEDDING if model.is_empty() => {
            return Ok(json!({"valid":false,"error":"Model ID required for embedding validation"}));
        }
        EMBEDDING | OPENAI | "" => path,
        _ => return Err(bad("Invalid provider node type")),
    }
    .to_owned();
    let settings = db::get_settings(pool).await.map_err(|_| network(NETWORK))?;
    if !matches!(
        settings["outboundProxyEnabled"],
        Value::Null | Value::Bool(false)
    ) {
        return Err(network("Proxy unavailable for custom provider nodes"));
    }
    let policy = NetworkPolicy {local_origin:local.then_some(origin.as_str()),..Default::default()};
    let http = client(&url, &policy, false).await.map_err(|e| match e {
        TransportError::InvalidDestination => bad("URL not allowed"),
        TransportError::Connection => {
            network("DNS lookup failed - invalid domain or network issue")
        }
        TransportError::Timeout => network(TIMEOUT),
        _ => network(NETWORK),
    })?;
    // Change only the path on the pinned origin; the shared client disables redirects.
    if kind == EMBEDDING {
        url.set_path(&format!("{base}/embeddings"));
        let res = http
            .post(url)
            .headers(headers)
            .json(&json!({"model":model,"input":"ping"}))
            .send()
            .await
            .map_err(connection)?;
        if !res.status().is_success() {
            return Ok(rejected(res.status().as_u16(), "embeddings"));
        }
        let dims = dimensions(res).await;
        return Ok(json!({"valid":true,"method":"embeddings","dimensions":dims}));
    }
    url.set_path(&format!("{base}/models"));
    let status = http
        .get(url.clone())
        .headers(headers.clone())
        .send()
        .await
        .map_err(connection)?
        .status();
    if status.is_success() {
        return Ok(json!({"valid":true}));
    }
    if model.is_empty() || matches!(status.as_u16(), 401 | 403) {
        return Ok(rejected(status.as_u16(), "models"));
    }
    url.set_path(&format!("{base}/chat/completions"));
    let res = http
        .post(url)
        .headers(headers)
        .json(&json!({
            "model":model,"messages":[{"role":"user","content":"ping"}],"max_tokens":1
        }))
        .send()
        .await
        .map_err(connection)?;
    if res.status().is_success() {
        return Ok(json!({"valid":true,"method":"chat"}));
    }
    Ok(rejected(res.status().as_u16(), "chat"))
}

pub(super) async fn validate(
    State(pool): State<SqlitePool>,
    auth: Option<axum::Extension<crate::lib::auth::AuthState>>,
    peer: Option<axum::Extension<crate::proxy::Peer>>,
    headers: axum::http::HeaderMap,
    bytes: Bytes,
) -> Result<Response, Response> {
    let direct_admin=peer.is_some_and(|p|p.0.local && !p.0.via_proxy && p.0.socket.is_some_and(|ip|ip.is_loopback()))
        && crate::api::keys::same_origin(&headers) && auth.is_some_and(|a|a.0.session(&headers).is_some());
    let input = serde_json::from_slice(&bytes).map_err(|_| bad("Invalid request body"))?;
    let result = tokio::time::timeout(LIMIT, probe(&pool, input, direct_admin))
        .await
        .map_err(|_| network(TIMEOUT))??;
    Ok(response(StatusCode::OK, result))
}
