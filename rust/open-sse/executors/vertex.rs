use super::{NetworkPolicy, TransportError, base, config, default};
use TransportError::{InvalidDestination, InvalidRequest, UnsupportedProvider};
use reqwest::Url;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::Value;

pub(super) const ID: &str = "vertex";
pub(super) const PARTNER_ID: &str = "vertex-partner";
const ROOT: &str = "https://aiplatform.googleapis.com/v1";
const GLOBAL: &str = "global";
const DEFAULT_REGION: &str = "us-central1";
const ARGON: &str = "gemini-4-argon";

fn valid_project(project: &str) -> bool {
    if matches!(project.as_bytes().first(), Some(b'1'..=b'9')) {
        return project.parse::<u64>().is_ok();
    }
    (6..=30).contains(&project.len())
        && project.as_bytes()[0].is_ascii_lowercase()
        && !project.ends_with('-')
        && project
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

impl NetworkPolicy<'_> {
    pub(crate) fn vertex_project<'a>(
        provider: &str,
        account: Option<&'a Value>,
        configured: &'a Value,
        location: &Value,
        bearer: bool,
    ) -> Result<Option<&'a str>, TransportError> {
        let project = match account {
            Some(sa) if sa["type"] == "service_account" => &sa["project_id"],
            Some(adc) if adc["type"] == "authorized_user" => {
                let quota = &adc["quota_project_id"];
                if quota.is_null() || quota == "" { configured } else { quota }
            }
            Some(_) => return Err(InvalidRequest),
            None => configured,
        };
        match project {
            Value::String(id) if valid_project(id) => Ok(Some(id.as_str())),
            Value::Null if provider == ID && account.is_none() && !bearer
                && (location.is_null() || location.as_str() == Some(GLOBAL)) => Ok(None),
            _ => Err(InvalidRequest),
        }
    }
}

fn valid_location(location: &str, multi_region_only: bool) -> bool {
    if matches!(location, GLOBAL | "us" | "eu") {
        return true;
    }
    if multi_region_only {
        return false;
    }
    let Some((area, region)) = location.split_once('-') else {
        return false;
    };
    let name = region.trim_end_matches(|c: char| c.is_ascii_digit());
    !area.is_empty()
        && !name.is_empty()
        && name.len() < region.len()
        && area
            .bytes()
            .chain(name.bytes())
            .all(|b| b.is_ascii_lowercase())
}

pub(super) async fn execute(
    id: &str,
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    _settings: &Value,
) -> Result<reqwest::Response, TransportError> {
    let mut resolved;
    let data = &credentials["providerSpecificData"];
    let credentials = if id == PARTNER_ID && credentials["provider"] == id
        && (data.is_null() || data.is_object())
        && (data["projectId"].is_null() || data["projectId"] == "")
        && (credentials["projectId"].is_null() || credentials["projectId"] == "")
        && (credentials["accessToken"].is_null() || credentials["accessToken"] == "")
        && let Some(key) = credentials["apiKey"].as_str().filter(|s| !s.is_empty()
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    {
        let project = policy.probe_vertex_key(key, true).await.map_err(|_| InvalidRequest)?
            .ok_or(InvalidRequest)?;
        resolved = credentials.clone();
        resolved["providerSpecificData"]["projectId"] = Value::String(project);
        &resolved
    } else {
        credentials
    };
    let (mut request, needs_exchange) = plan(id, model, body, stream, credentials, policy)?;
    let deadline = tokio::time::Instant::now() + request.timeout_limit();
    if needs_exchange {
        let token = tokio::time::timeout_at(deadline, policy.vertex_oauth_token(id, credentials))
            .await.map_err(|_| TransportError::Timeout)??;
        request.headers.insert(AUTHORIZATION, default::sensitive(&token, true)?);
    }
    let url = request.urls.first().ok_or(InvalidDestination)?;
    let response = request.send_once(url, &request.body, deadline).await?;
    if matches!(response.status().as_u16(), 502..=504) {
        return Err(TransportError::DeliveryUnknown);
    }
    Ok(response)
}

pub(super) fn prepare<'a>(
    id: &str,
    model: &str,
    body: Value,
    stream: bool,
    credentials: &Value,
    policy: &'a NetworkPolicy<'a>,
) -> Result<base::Request<'a>, TransportError> {
    let (request, needs_exchange) = plan(id, model, body, stream, credentials, policy)?;
    if needs_exchange {
        return Err(InvalidRequest);
    }
    Ok(request)
}

fn plan<'a>(
    id: &str,
    model: &str,
    mut body: Value,
    stream: bool,
    credentials: &Value,
    policy: &'a NetworkPolicy<'a>,
) -> Result<(base::Request<'a>, bool), TransportError> {
    let partner = match id {
        ID => false,
        PARTNER_ID => true,
        _ => return Err(UnsupportedProvider),
    };
    let mut headers = HeaderMap::new();
    let bearer = match &credentials["accessToken"] {
        Value::Null => false,
        Value::String(s) => !s.is_empty(),
        _ => return Err(InvalidRequest),
    };
    let api_key = credentials["apiKey"].as_str();
    let account = api_key
        .filter(|s| s.trim_start().starts_with('{'))
        .map(serde_json::from_str::<Value>)
        .transpose()
        .map_err(|_| InvalidRequest)?;
    let needs_exchange = account.is_some();
    if bearer && !needs_exchange {
        let token = credentials["accessToken"]
            .as_str()
            .filter(|s| s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(InvalidRequest)?;
        headers.insert(AUTHORIZATION, default::sensitive(token, true)?);
    } else if !needs_exchange {
        let key = api_key
            .filter(|s| {
                !s.is_empty() && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
            .ok_or(InvalidRequest)?;
        headers.insert("x-goog-api-key", default::sensitive(key, false)?);
    }
    let bearer = bearer || needs_exchange;
    let data = &credentials["providerSpecificData"];
    let location = match &data["location"] {
        _ if partner => GLOBAL,
        Value::Null if !bearer || model == ARGON => GLOBAL,
        Value::Null => DEFAULT_REGION,
        Value::String(s) if valid_location(s, model == ARGON) => s.as_str(),
        _ => return Err(InvalidRequest),
    };
    let configured = data.get("projectId").unwrap_or(&credentials["projectId"]);
    let scope = match NetworkPolicy::vertex_project(
        id, account.as_ref(), configured, &data["location"], bearer,
    )? {
        Some(project) => format!("{ROOT}/projects/{project}/locations/{location}"),
        None => ROOT.to_owned(),
    };
    let fields = body.as_object_mut().ok_or(InvalidRequest)?;
    let mut url = if partner {
        if model.trim().is_empty() {
            return Err(InvalidRequest);
        }
        fields.insert("model".into(), model.into());
        fields.insert("stream".into(), stream.into());
        Url::parse(&format!("{scope}/endpoints/openapi/chat/completions"))
    } else {
        fields.remove("model");
        fields.remove("stream");
        Url::parse(&format!("{scope}/publishers/google/models"))
    }
    .map_err(|_| InvalidDestination)?;
    if !partner {
        default::gemini_url(&mut url, model, stream)?;
    }
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if stream {
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
    }
    Ok((base::Request {
        urls: vec![url],
        headers,
        body,
        config: config(id),
        policy,
        fixed: true,
    
        claude_tools: None,}, needs_exchange))
}
