use super::{RequestFormat, TransportError, Url, Value, lookup};
use TransportError::InvalidDestination;

const CODING: &str = "https://api.kimi.com/coding/v1/messages";
const TOKEN_PLAN: &str = "https://token-plan-sgp.xiaomimimo.com/v1/chat/completions";

pub(super) fn route(
    id: &str,
    credentials: &Value,
    format: RequestFormat,
) -> Result<(Url, &'static str), TransportError> {
    let entry = lookup(id).ok_or(InvalidDestination)?;
    let data = &credentials["providerSpecificData"];
    if entry.id != id || !entry.alternates.is_empty() || credentials["isActive"] == false
        || (!credentials["provider"].is_null() && credentials["provider"] != id)
        || !(data.is_null() || data.is_object())
    {
        return Err(InvalidDestination);
    }
    let key = credentials["apiKey"].as_str().filter(|s| !s.is_empty());
    let token = key.or_else(|| credentials["accessToken"].as_str()).ok_or(InvalidDestination)?;
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(InvalidDestination);
    }
    let api = matches!(credentials["authType"].as_str(), Some("apikey" | "api_key"));
    let (endpoint, wire) = match id {
        "kimi" if entry.endpoint == CODING => {
            let platform = match key {
                Some("sk-kimi-") => return Err(InvalidDestination),
                Some(k) if api => !k.starts_with("sk-kimi-"),
                Some(k) if credentials["authType"].is_null() && k.starts_with("sk-kimi-") => false,
                None if credentials["authType"] == "oauth" && !token.starts_with("sk-") => false,
                _ => return Err(InvalidDestination),
            };
            match (platform, format) {
                (true, RequestFormat::OpenAi) => ("https://api.moonshot.ai/v1/chat/completions", "openai"),
                (true, RequestFormat::Responses) => ("https://api.moonshot.ai/v1/responses", "openai-responses"),
                (true, _) => ("https://api.moonshot.ai/anthropic/v1/messages", "claude"),
                (false, RequestFormat::OpenAi) => ("https://api.kimi.com/coding/v1/chat/completions", "openai"),
                (false, RequestFormat::Responses) => ("https://api.kimi.com/coding/v1/responses", "openai-responses"),
                (false, _) => ("https://api.kimi.com/coding/v1/messages?beta=true", "claude"),
            }
        }
        "xiaomi-tokenplan" if entry.endpoint == TOKEN_PLAN && (api || credentials["authType"].is_null())
            && key.is_some() && token.starts_with("tp-") && token.len() > 3 => {
            let host = match data.get("region") {
                None => "sgp",
                Some(v) if matches!(v.as_str(), Some("sgp" | "ams" | "cn")) => v.as_str().ok_or(InvalidDestination)?,
                _ => return Err(InvalidDestination),
            };
            let (path, wire) = match format {
                RequestFormat::Claude => ("anthropic/v1/messages", "claude"),
                _ => ("v1/chat/completions", "openai"),
            };
            let url = Url::parse(&format!("https://token-plan-{host}.xiaomimimo.com/{path}"))
                .map_err(|_| InvalidDestination)?;
            return Ok((url, wire));
        }
        _ => return Err(InvalidDestination),
    };
    Ok((Url::parse(endpoint).map_err(|_| InvalidDestination)?, wire))
}
