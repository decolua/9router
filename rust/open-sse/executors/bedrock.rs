use super::TransportError;
use crate::open_sse::providers::lookup;
use TransportError::{InvalidDestination, InvalidRequest, UnsupportedProvider};
use bytes::Bytes;
use http::{Request, header::{ACCEPT, CONTENT_TYPE}};
use reqwest::Url;
use serde_json::Value;
use std::time::Duration;
use super::{NetworkPolicy, bedrock_signing, bedrock_stream::{self, Wire}};

#[path = "aws_credentials.rs"]
mod aws_credentials;
use aws_credentials::ResolvedAwsCredentials;

pub(super) const ID: &str = "bedrock";
pub(super) const XAI_ID: &str = "bedrock-xai";
const ENDPOINT: &str = "https://bedrock-runtime.{region}.amazonaws.com";
const ANTHROPIC_VERSION: &str = "bedrock-2023-05-31";
const JSON: &str = "application/json";
const EVENT_STREAM: &str = "application/vnd.amazon.eventstream";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const ERROR_TYPE: &str = "x-amzn-errortype";

impl NetworkPolicy<'_> {
    // ListFoundationModels confirms identity only, never InvokeModel permission.
    pub(crate) async fn probe_bedrock_identity(
        &self,
        credentials: &Value,
    ) -> Result<bool, TransportError> {
        use TransportError::{Connection, ProxyUnavailable, Redirect, Timeout};
        if self.unresolved_proxy || self.proxy.is_some() || self.local_origin.is_some() {
            return Err(ProxyUnavailable);
        }
        let ResolvedAwsCredentials { region, keys } = aws_credentials::resolve(credentials).await?;
        let url = Url::parse(&format!("https://bedrock.{region}.amazonaws.com/foundation-models"))
            .map_err(|_| InvalidDestination)?;
        let request = Request::get(url.as_str())
            .header(ACCEPT, JSON)
            .body(Bytes::new())
            .map_err(|_| InvalidRequest)?;
        tokio::time::timeout(PROBE_TIMEOUT, async {
            let signed = bedrock_signing::sign(UnsignedRequest { region, request }, keys)?;
            let request = reqwest::Request::try_from(signed).map_err(|_| InvalidRequest)?;
            if request.url() != &url {
                return Err(InvalidDestination);
            }
            let client = crate::open_sse::lib::client(&url, self, false).await?;
            let response = client.execute(request).await.map_err(|_| Connection)?;
            let status = response.status();
            if status.is_redirection() {
                return Err(Redirect);
            }
            let kind = response.headers().get(ERROR_TYPE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(':').next());
            Ok(status.is_success() || (status == http::StatusCode::FORBIDDEN
                && kind == Some("AccessDeniedException")))
        }).await.map_err(|_| Timeout)?
    }
}

pub(super) async fn execute(
    provider: &str, model: &str, body: Value, stream: bool,
    credentials: &Value, policy: &NetworkPolicy<'_>,
) -> Result<reqwest::Response, TransportError> {
    use TransportError::{Connection, DeliveryUnknown, ProxyUnavailable, Redirect, Timeout};
    if policy.unresolved_proxy || (policy.proxy.is_some() && credentials["providerSpecificData"]["profile"].as_str().is_some_and(|s| !s.is_empty())) {
        return Err(ProxyUnavailable);
    }
    let wire = match provider {
        ID => Wire::Messages,
        XAI_ID => Wire::Chat,
        _ => return Err(UnsupportedProvider),
    };
    let ResolvedAwsCredentials { region, keys } = aws_credentials::resolve(credentials).await?;
    let unsigned = prepare(provider, model, body, stream, region)?;
    let url = Url::parse(&unsigned.request.uri().to_string()).map_err(|_| InvalidDestination)?;
    let response = tokio::time::timeout(CONNECT_TIMEOUT, async {
        let client = crate::open_sse::lib::client(&url, policy, true).await?;
        let signed = bedrock_signing::sign(unsigned, keys)?;
        let request = reqwest::Request::try_from(signed).map_err(|_| InvalidRequest)?;
        if request.url() != &url {
            return Err(InvalidDestination);
        }
        client.execute(request).await.map_err(|e| {
            if e.is_connect() { Connection } else if e.is_builder() { InvalidRequest } else { DeliveryUnknown }
        })
    }).await.map_err(|_| Timeout)??;
    if response.status().is_redirection() {
        return Err(Redirect);
    }
    if stream && response.status().is_success() {
        return Ok(bedrock_stream::convert(response, wire));
    }
    Ok(response)
}

fn model_segment(model: &str) -> String {
    // Encode one RFC 3986 segment, leaving canonical request encoding to the signer.
    url::form_urlencoded::byte_serialize(model.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
        .replace('*', "%2A")
        .replace("%7E", "~")
}

// Keep the signing region and the exact unsigned POST bytes together, outside base::Request::send.
pub(super) struct UnsignedRequest {
    pub(super) region: String,
    pub(super) request: Request<Bytes>,
}

fn prepare(
    provider: &str,
    model: &str,
    mut body: Value,
    stream: bool,
    region: String,
) -> Result<UnsignedRequest, TransportError> {
    let entry = lookup(provider).ok_or(UnsupportedProvider)?;
    let family = match (entry.id, entry.format) {
        (ID, "claude") => "anthropic",
        (XAI_ID, "openai") => "xai",
        _ => return Err(UnsupportedProvider),
    };
    if entry.endpoint != ENDPOINT {
        return Err(InvalidDestination);
    }
    if !model.split_inclusive(['.', '/']).any(|part| part.strip_suffix('.') == Some(family)) {
        return Err(InvalidRequest);
    }
    let (action, accept) = if stream {
        ("invoke-with-response-stream", EVENT_STREAM)
    } else {
        ("invoke", JSON)
    };
    let mut url = Url::parse(&entry.endpoint.replace("{region}", &region))
        .map_err(|_| InvalidDestination)?;
    url.set_path(&format!("/model/{}/{action}", model_segment(model)));

    let fields = body.as_object_mut().ok_or(InvalidRequest)?;
    fields.shift_remove("model");
    fields.shift_remove("stream");
    if entry.id == ID {
        fields.insert("anthropic_version".into(), Value::from(ANTHROPIC_VERSION));
    }
    let payload = serde_json::to_vec(&body).map_err(|_| InvalidRequest)?;
    let request = Request::post(url.as_str())
        .header(CONTENT_TYPE, JSON)
        .header(ACCEPT, accept)
        .body(Bytes::from(payload))
        .map_err(|_| InvalidRequest)?;
    Ok(UnsignedRequest { region, request })
}
