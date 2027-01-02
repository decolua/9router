use super::{NetworkPolicy, TransportError, base, default};
use reqwest::{Url, header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderValue}};
use serde_json::Value;

pub(super) const ID: &str = "azure";
const DEFAULT_VERSION: &str = "2024-10-01-preview";
const DEFAULT_DEPLOYMENT: &str = "gpt-4";

fn text(value: &Value) -> Result<Option<&str>, TransportError> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) => Ok((!s.is_empty()).then_some(s.as_str())),
        _ => Err(TransportError::InvalidRequest),
    }
}

fn with_env<'a>(value: Option<&'a str>, name: &str) -> Option<std::borrow::Cow<'a, str>> {
    value.map(std::borrow::Cow::Borrowed).or_else(|| {
        std::env::var(name).ok().filter(|s| !s.is_empty()).map(std::borrow::Cow::Owned)
    })
}

const DEFAULT_ENDPOINT: &str = "https://api.openai.com";

mod config {
    use super::{DEFAULT_ENDPOINT, TransportError, Url};

    pub(super) fn endpoint(requested: Option<&str>) -> Result<Url, TransportError> {
        use TransportError::InvalidDestination;
        let configured = requested.map(str::to_owned)
            .or_else(|| std::env::var("AZURE_ENDPOINT").ok().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| DEFAULT_ENDPOINT.to_owned());
        let origin = configured.strip_suffix('/').unwrap_or(&configured);
        Url::parse(origin).map_err(|_| InvalidDestination)
    }
}

pub(crate) fn destination(data: &Value, model: &str) -> Result<Url, TransportError> {
    use TransportError::{InvalidDestination, InvalidRequest};
    let mut url = config::endpoint(text(&data["azureEndpoint"])?)?;

    let model = (!model.is_empty()).then_some(model);
    let deployment = if data["deploymentMode"] == "pool" && model.is_some() {
        model
    } else {
        text(&data["deployment"])?.or(model)
    };
    let deployment = with_env(deployment, "AZURE_DEPLOYMENT");
    let deployment = deployment.as_deref().unwrap_or(DEFAULT_DEPLOYMENT);
    let version = with_env(text(&data["apiVersion"])?, "AZURE_API_VERSION");
    let version = version.as_deref().unwrap_or(DEFAULT_VERSION);
    for part in [deployment, version] {
        if matches!(part, "." | "..")
            || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return Err(InvalidRequest);
        }
    }
    url.path_segments_mut()
        .map_err(|_| InvalidDestination)?
        .extend(["openai", "deployments", deployment, "chat", "completions"]);
    url.query_pairs_mut().append_pair("api-version", version);
    Ok(url)
}

pub(super) fn prepare<'a>(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &'a NetworkPolicy<'a>,
    approved_origin: Option<&str>,
) -> Result<base::Request<'a>, TransportError> {
    use TransportError::{InvalidDestination, InvalidRequest};
    let data = &credentials["providerSpecificData"];
    if credentials["provider"] != ID || credentials["isActive"] == false
        || !matches!(credentials["authType"].as_str(), Some("apikey" | "api_key"))
        || !(data.is_object() || data.is_null())
        || (data["deploymentMode"] == "pool" && !data["enabledModels"].as_array().is_some_and(|names| {
            !model.is_empty() && names.iter().filter_map(Value::as_str).any(|s| s.trim() == model)
        }))
    {
        return Err(InvalidDestination);
    }
    let url = destination(data, model)?;
    let origin = url.origin().ascii_serialization();
    if approved_origin.is_some_and(|pin| pin != origin) || policy.local_origin == Some(origin.as_str()) {
        return Err(InvalidDestination);
    }
    if !body.is_object() {
        return Err(InvalidRequest);
    }
    let key = match text(&credentials["apiKey"])? {
        Some(key) => key,
        None => text(&credentials["accessToken"])?.ok_or(InvalidRequest)?,
    };
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert("api-key", default::sensitive(key, false)?);
    if let Some(org) = with_env(text(&data["organization"])?, "AZURE_ORGANIZATION") {
        headers.insert("openai-organization", default::sensitive(&org, false)?);
    }
    if stream {
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    }
    Ok(base::Request {
        urls: vec![url],
        headers,
        body,
        config: super::config(ID),
        policy,
        fixed: false,
    
        claude_tools: None,})
}
