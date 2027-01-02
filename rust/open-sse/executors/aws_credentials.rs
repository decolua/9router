use super::{ID, TransportError};
use TransportError::{InvalidDestination, InvalidRequest};
use aws_credential_types::Credentials;
use serde_json::Value;
use std::time::SystemTime;

const DEFAULT_REGION: &str = "us-east-1";
const MAX_REGION_BYTES: usize = 31;

pub(super) struct ResolvedAwsCredentials {
    pub(super) region: String,
    pub(super) keys: Credentials,
}

pub(super) async fn resolve(credentials: &Value) -> Result<ResolvedAwsCredentials, TransportError> {
    let region = resolve_region(credentials)?;
    let keys = match &credentials["providerSpecificData"]["profile"] {
        Value::Null => read_static(credentials)?,
        Value::String(name) if name.is_empty() => read_static(credentials)?,
        Value::String(name) => profile_credentials(name).await?,
        _ => return Err(InvalidRequest),
    };
    if keys.expiry().is_some_and(|expiry| expiry <= SystemTime::now()) {
        return Err(InvalidRequest);
    }
    Ok(ResolvedAwsCredentials { region, keys })
}

async fn profile_credentials(name: &str) -> Result<Credentials, TransportError> {
    use aws_config::profile::ProfileFileCredentialsProvider;
    use aws_credential_types::provider::ProvideCredentials;
    use std::time::Duration;
    const RESOLVE_TIMEOUT: Duration = Duration::from_secs(15);
    if name.len() > 64 || name.trim().is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.@+%: ".contains(&b)) {
        return Err(InvalidRequest);
    }
    let provider = ProfileFileCredentialsProvider::builder().profile_name(name.to_owned()).build();
    tokio::time::timeout(RESOLVE_TIMEOUT, provider.provide_credentials()).await
        .map_err(|_| TransportError::Timeout)?
        .map_err(|_| InvalidRequest)
}

// JS (awsCredentials.js::readStaticCredentials) only needs accessKeyId+apiKey — whether other
// profile/SSO-shaped fields also happen to be set doesn't matter (detectCredentialMode already
// routed here only because `profile` itself is absent), and static credentials never expire
// (JS hardcodes `expiration: null`).
fn read_static(credentials: &Value) -> Result<Credentials, TransportError> {
    let data = &credentials["providerSpecificData"];
    let key = data["accessKeyId"].as_str().filter(|s| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric())
    }).ok_or(InvalidRequest)?;
    let secret = credentials["apiKey"].as_str().filter(|s| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic())
    }).ok_or(InvalidRequest)?;
    let token = match &data["sessionToken"] {
        Value::Null => None,
        Value::String(value) if value.is_empty() => None,
        Value::String(value) if value.bytes().all(|b| b.is_ascii_graphic()) => Some(value.clone()),
        _ => return Err(InvalidRequest),
    };
    if key.starts_with("ASIA") && token.is_none() {
        return Err(InvalidRequest);
    }
    Ok(Credentials::new(key, secret, token, None, ID))
}

fn resolve_region(credentials: &Value) -> Result<String, TransportError> {
    let raw = match &credentials["providerSpecificData"]["region"] {
        Value::Null => "",
        Value::String(value) => value.as_str(),
        _ => return Err(InvalidDestination),
    };
    let from_env;
    let raw = if raw.is_empty() {
        from_env = ["AWS_REGION", "AWS_DEFAULT_REGION"].into_iter()
            .filter_map(std::env::var_os)
            .find(|value| !value.is_empty());
        match from_env.as_deref() {
            Some(value) => value.to_str().ok_or(InvalidDestination)?,
            None => DEFAULT_REGION,
        }
    } else {
        raw
    };
    // ECMAScript trim includes BOM but excludes NEXT LINE.
    let value = raw.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
    if value.len() > MAX_REGION_BYTES
        || !crate::open_sse::lib::valid_label(value)
        || value.bytes().any(|b| b.is_ascii_uppercase())
    {
        return Err(InvalidDestination);
    }
    Ok(value.to_owned())
}
