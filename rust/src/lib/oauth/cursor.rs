use super::{FlowError, Value, base64url, claims, json, nonce};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{rand::SystemRandom, signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair}};

const TOKEN_URL: &str = "https://api2.cursor.sh/oauth/token";
const PREFIX: &str = "session_rt_";
const DEFAULT_LIFETIME: i64 = 3600;

fn valid_refresh(token: &str) -> bool {
    token.strip_prefix(PREFIX).is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
}

fn component(value: &Value) -> Result<[u8; 32], FlowError> {
    let text = value.as_str().filter(|s| s.len() == 43).ok_or(FlowError::Invalid)?;
    let mut bytes = [0; 32];
    if URL_SAFE_NO_PAD.decode_slice(text, &mut bytes).ok() != Some(bytes.len()) {
        return Err(FlowError::Invalid);
    }
    Ok(bytes)
}

pub(crate) fn request(client: &reqwest::Client, row: &Value, token: &str)
    -> Result<reqwest::RequestBuilder, FlowError> {
    let extra = &row["providerSpecificData"];
    let key = &extra["dpopJwk"];
    if row["provider"] != "cursor" || row["authType"] != "oauth" || extra["authMethod"] != "imported"
        || extra["tokenType"] != "DPoP" || row["refreshToken"] != token || !valid_refresh(token)
        || key["kty"] != "EC" || key["crv"] != "P-256" {
        return Err(FlowError::Invalid);
    }
    let mut public = vec![4];
    public.extend_from_slice(&component(&key["x"])?);
    public.extend_from_slice(&component(&key["y"])?);
    let random = SystemRandom::new();
    let pair = EcdsaKeyPair::from_private_key_and_public_key(&ECDSA_P256_SHA256_FIXED_SIGNING,
        &component(&key["d"])?, &public, &random).map_err(|_| FlowError::Invalid)?;
    let header = json!({"typ":"dpop+jwt","alg":"ES256",
        "jwk":{"kty":"EC","crv":"P-256","x":key["x"],"y":key["y"]}});
    let payload = json!({"htm":"POST","htu":TOKEN_URL,"iat":chrono::Utc::now().timestamp(),"jti":nonce()?});
    let input = format!("{}.{}", base64url(header.to_string().as_bytes()), base64url(payload.to_string().as_bytes()));
    let signature = pair.sign(&random, input.as_bytes()).map_err(|_| FlowError::Unavailable)?;
    let mut proof = reqwest::header::HeaderValue::from_str(&format!("{input}.{}", base64url(signature.as_ref())))
        .map_err(|_| FlowError::Unavailable)?;
    proof.set_sensitive(true);
    Ok(client.post(TOKEN_URL).header("DPoP", proof)
        .json(&json!({"grant_type":"refresh_token","refresh_token":token})))
}

pub(crate) fn normalize(result: &mut Value, now: i64) -> Result<(), FlowError> {
    let access = result["access_token"].as_str().filter(|s| !s.is_empty()).ok_or(FlowError::Upstream)?;
    if !result["token_type"].is_null() && !result["token_type"].as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case("DPoP") || s.eq_ignore_ascii_case("Bearer")) {
        return Err(FlowError::Upstream);
    }
    if !result["refresh_token"].is_null() && result["refresh_token"] != ""
        && !result["refresh_token"].as_str().is_some_and(valid_refresh) {
        return Err(FlowError::Upstream);
    }
    if result["expires_in"].is_null() {
        let lifetime = claims(access).and_then(|v| v["exp"].as_i64())
            .map(|exp| exp.saturating_sub(now).max(1)).unwrap_or(DEFAULT_LIFETIME);
        result["expires_in"] = json!(lifetime);
    }
    // Cursor uses DPoP only at the token endpoint, not for API calls.
    result["token_type"] = json!("Bearer");
    Ok(())
}
