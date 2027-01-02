use super::{TransportError, bedrock::{ID, UnsignedRequest}};
use TransportError::InvalidRequest;
use aws_credential_types::Credentials;
use aws_sigv4::{
    http_request::{SignableBody, SignableRequest, SigningParams, SigningSettings, sign as sign_http},
    sign::v4,
};
use bytes::Bytes;
use http::{Request, header::AUTHORIZATION};
use std::time::SystemTime;

const SESSION_TOKEN: &str = "x-amz-security-token";

pub(super) fn sign(
    UnsignedRequest { region, mut request }: UnsignedRequest,
    credentials: Credentials,
) -> Result<Request<Bytes>, TransportError> {
    // Recheck expiry after client setup, immediately before signing.
    let now = SystemTime::now();
    if credentials.expiry().is_some_and(|expiry| expiry <= now)
        || !valid_graphic(credentials.secret_access_key())
        || credentials.access_key_id().is_empty()
        || !credentials.access_key_id().bytes().all(|byte| byte.is_ascii_alphanumeric())
        || (credentials.access_key_id().starts_with("ASIA") && credentials.session_token().is_none())
        || credentials.session_token().is_some_and(|token| !valid_graphic(token))
    {
        return Err(InvalidRequest);
    }

    let identity = credentials.into();
    let params: SigningParams<'_> = v4::SigningParams::builder()
        .identity(&identity)
        .region(&region)
        .name(ID)
        .time(now)
        .settings(SigningSettings::default())
        .build()
        .map_err(|_| InvalidRequest)?
        .into();
    let headers = request.headers().iter()
        .map(|(key, value)| value.to_str().map(|value| (key.as_str(), value)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| InvalidRequest)?;
    let uri = request.uri().to_string();
    let signable = SignableRequest::new(
        request.method().as_str(),
        uri.as_str(),
        headers.into_iter(),
        SignableBody::Bytes(request.body().as_ref()),
    ).map_err(|_| InvalidRequest)?;
    let (instructions, _) = sign_http(signable, &params)
        .map_err(|_| InvalidRequest)?
        .into_parts();
    instructions.apply_to_request_http1x(&mut request);
    request.headers_mut().get_mut(AUTHORIZATION).ok_or(InvalidRequest)?.set_sensitive(true);
    if let Some(token) = request.headers_mut().get_mut(SESSION_TOKEN) {
        token.set_sensitive(true);
    }
    Ok(request)
}

fn valid_graphic(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic())
}
