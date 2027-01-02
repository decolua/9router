use super::{NetworkPolicy, TransportError, base, default, lookup};
use reqwest::Url;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue, USER_AGENT};
use serde_json::{Map, Value};

pub(super) const ID: &str = "gemini-cli";
const CLI_VERSION: &str = "0.34.0";
const API_CLIENT: &str = "google-genai-sdk/1.41.0 gl-node/v22.19.0";
const JSON: &str = "application/json";

fn user_agent(model: &str) -> Result<HeaderValue, TransportError> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    HeaderValue::from_str(&format!(
        "GeminiCLI/{CLI_VERSION}/{model} ({platform}; {arch}; terminal)"
    ))
    .map_err(|_| TransportError::InvalidRequest)
}

fn wrap(model: &str, body: Value, credentials: &Value) -> Value {
    let project = crate::lib::oauth::Provider::cloud_project(credentials);
    let mut envelope = if body["request"].is_object() {
        body
    } else {
        let mut fields = Map::new();
        fields.insert("request".into(), body);
        Value::Object(fields)
    };
    envelope["project"] = Value::from(project);
    envelope["model"] = Value::from(model);
    if let Some(request) = envelope["request"].as_object_mut() {
        request.remove("project");
        request.remove("model");
    }
    envelope
}

pub(super) fn prepare<'a>(
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &'a NetworkPolicy<'a>,
) -> Result<base::Request<'a>, TransportError> {
    use TransportError::{InvalidDestination, InvalidRequest, UnsupportedProvider};
    if !body.is_object() || model.trim().is_empty() || model.chars().any(char::is_control) {
        return Err(InvalidRequest);
    }
    let body = wrap(model, body, credentials);
    if body["project"].is_null() {
        return Err(InvalidRequest);
    }
    let endpoint = lookup(ID).ok_or(UnsupportedProvider)?.endpoint;
    let action = if stream {
        "streamGenerateContent?alt=sse"
    } else {
        "generateContent"
    };
    let url = Url::parse(&format!("{endpoint}:{action}")).map_err(|_| InvalidDestination)?;
    let token = credentials["accessToken"].as_str().ok_or(InvalidRequest)?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(JSON));
    headers.insert(AUTHORIZATION, default::sensitive(token, true)?);
    headers.insert(USER_AGENT, user_agent(model)?);
    headers.insert("x-goog-api-client", HeaderValue::from_static(API_CLIENT));
    let accept = if stream { "text/event-stream" } else { JSON };
    headers.insert(ACCEPT, HeaderValue::from_static(accept));
    Ok(base::Request {
        urls: vec![url],
        headers,
        body,
        config: super::config(ID),
        policy,
        fixed: true,
    
        claude_tools: None,})
}

// Read the already decoded error without consuming the upstream response here.
pub(crate) fn retry_delay(status: u16, body: &Value) -> Option<&str> {
    if status != 429 {
        return None;
    }
    body["error"]["details"]
        .as_array()?
        .iter()
        .filter(|item| item["@type"] == "type.googleapis.com/google.rpc.RetryInfo")
        .find_map(|item| item["retryDelay"].as_str().filter(|s| !s.is_empty()))
}
