use super::{NetworkPolicy, TransportError, base, config, default, provider_overrides};
use crate::open_sse::{providers::Provider, translator};
use reqwest::{
    Response, Url,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

pub(super) const CLOUD: &str = "ollama";
pub(super) const LOCAL: &str = "ollama-local";

fn destination(entry: &Provider, credentials: &Value) -> Result<(Url, bool), TransportError> {
    use TransportError::InvalidDestination;
    let endpoint = Url::parse(entry.endpoint).map_err(|_| InvalidDestination)?;
    if entry.id == CLOUD {
        return Ok((endpoint, true));
    }
    let base = match &credentials["providerSpecificData"]["baseUrl"] {
        Value::Null => "",
        Value::String(value) => value.trim(),
        _ => return Err(InvalidDestination),
    };
    if base.is_empty() {
        return Ok((endpoint, true));
    }
    if base.contains('\\') || base.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(InvalidDestination);
    }
    let mut url = Url::parse(base).map_err(|_| InvalidDestination)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(InvalidDestination);
    }
    url.set_path(&format!(
        "{}{}",
        url.path().trim_end_matches('/'),
        endpoint.path()
    ));
    Ok((url, false))
}

pub(super) async fn execute(
    entry: &Provider,
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    settings: &Value,
) -> Result<Response, TransportError> {
    let (url, fixed) = destination(entry, credentials)?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    match &credentials["apiKey"] {
        Value::Null if entry.id == LOCAL => {}
        Value::String(key) if entry.id == LOCAL && key.is_empty() => {}
        Value::String(key) => {
            headers.insert(AUTHORIZATION, default::sensitive(key, true)?);
        }
        _ => return Err(TransportError::InvalidRequest),
    }
    provider_overrides::apply(settings, entry.id, &mut headers);
    let body = translator::ollama::translate(&body, model, stream)
        .ok_or(TransportError::InvalidRequest)?;
    let request = base::Request {
        urls: vec![url],
        headers,
        body,
        config: config(entry.id),
        policy,
        fixed,
    
        claude_tools: None,};
    let cancel = CancellationToken::new();
    let guard = cancel.clone().drop_guard();
    let response = request.send().await?;
    let response = translator::response::ollama::convert(response, model, cancel).await;
    let _ = guard.disarm();
    Ok(response)
}
