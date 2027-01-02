// Port of src/mitm/antigravityIdeVersion.js: rewrite the Antigravity IDE's
// user-agent and request metadata to the impersonated client identity the
// upstream backend accepts, on generation requests only.
use serde_json::Value;

/// Official Antigravity Hub Desktop fingerprint captured from macOS arm64.
/// Keep this static even when 9Router runs on another OS: the provider
/// profile intentionally matches the Hub client, not the server host.
pub(crate) const ANTIGRAVITY_IDE_VERSION: &str = "2.33.0";

const UA_HUB_PREFIX: &str = "antigravity/hub/";
const UA_BARE_PREFIX: &str = "antigravity/";

fn trailing_suffix<'a>(user_agent: &'a str, prefix: &str) -> &'a str {
    let rest = &user_agent[prefix.len()..];
    match rest.find(' ') {
        Some(i) => &rest[i..],
        None => "",
    }
}

/// Matches Node's `rewriteAntigravityUserAgent`.
pub(crate) fn rewrite_user_agent(user_agent: &str, version: &str) -> String {
    if let Some(suffix) = user_agent.strip_prefix(UA_HUB_PREFIX).map(|_| trailing_suffix(user_agent, UA_HUB_PREFIX)) {
        return format!("{UA_HUB_PREFIX}{version}{suffix}");
    }
    if user_agent.starts_with(UA_BARE_PREFIX) {
        let suffix = trailing_suffix(user_agent, UA_BARE_PREFIX);
        return format!("{UA_BARE_PREFIX}{version}{suffix}");
    }
    user_agent.to_owned()
}

fn should_rewrite_metadata(metadata: &Value) -> bool {
    let Some(obj) = metadata.as_object() else { return false };
    if obj.get("ideName").and_then(Value::as_str).is_some_and(|s| s.eq_ignore_ascii_case("antigravity")) {
        return true;
    }
    if obj.get("ideType").and_then(Value::as_str).is_some_and(|s| s.eq_ignore_ascii_case("antigravity")) {
        return true;
    }
    obj.contains_key("ideVersion")
}

pub(crate) struct Override {
    pub(crate) body: Vec<u8>,
    pub(crate) user_agent: Option<String>,
}

/// Matches Node's `applyAntigravityIdeVersionOverride`. Returns `None` for
/// any field that doesn't need changing, so the caller can leave the
/// original request untouched where nothing was rewritten.
pub(crate) fn apply_override(body: &[u8], user_agent: Option<&str>, request_url: &str) -> Override {
    let is_generation_endpoint = request_url.contains(":generateContent") || request_url.contains(":streamGenerateContent");
    if !is_generation_endpoint {
        return Override { body: body.to_vec(), user_agent: None };
    }

    let next_user_agent = user_agent
        .map(|ua| rewrite_user_agent(ua, ANTIGRAVITY_IDE_VERSION))
        .filter(|next| Some(next.as_str()) != user_agent);

    let Ok(mut parsed) = serde_json::from_slice::<Value>(body) else {
        return Override { body: body.to_vec(), user_agent: next_user_agent };
    };
    if !should_rewrite_metadata(&parsed["metadata"]) {
        return Override { body: body.to_vec(), user_agent: next_user_agent };
    }
    parsed["metadata"]["ideVersion"] = Value::String(ANTIGRAVITY_IDE_VERSION.to_owned());
    Override {
        body: serde_json::to_vec(&parsed).unwrap_or_else(|_| body.to_vec()),
        user_agent: next_user_agent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rewrites_hub_user_agent_keeping_platform_suffix() {
        let rewritten = rewrite_user_agent("antigravity/hub/2.10.0 darwin/arm64", "2.33.0");
        assert_eq!(rewritten, "antigravity/hub/2.33.0 darwin/arm64");
    }

    #[test]
    fn rewrites_bare_user_agent_without_adding_hub() {
        let rewritten = rewrite_user_agent("antigravity/2.10.0 linux/x64", "2.33.0");
        assert_eq!(rewritten, "antigravity/2.33.0 linux/x64");
    }

    #[test]
    fn leaves_unrelated_user_agent_untouched() {
        assert_eq!(rewrite_user_agent("curl/8.0", "2.33.0"), "curl/8.0");
    }

    #[test]
    fn non_generation_endpoint_is_untouched() {
        let body = br#"{"metadata":{"ideName":"antigravity"}}"#;
        let result = apply_override(body, Some("antigravity/hub/1.0.0"), "/v1internal:catalog");
        assert_eq!(result.body, body);
        assert!(result.user_agent.is_none());
    }

    #[test]
    fn generation_endpoint_rewrites_metadata_and_user_agent() {
        let body = br#"{"metadata":{"ideName":"antigravity","ideVersion":"1.0.0"}}"#;
        let result = apply_override(body, Some("antigravity/hub/1.0.0 darwin/arm64"), "x:streamGenerateContent");
        assert_eq!(result.user_agent.as_deref(), Some("antigravity/hub/2.33.0 darwin/arm64"));
        let parsed: Value = serde_json::from_slice(&result.body).unwrap();
        assert_eq!(parsed["metadata"]["ideVersion"], "2.33.0");
    }

    #[test]
    fn passthrough_requests_without_antigravity_metadata_keep_body_unchanged() {
        let body = br#"{"metadata":{"ideName":"vscode"}}"#;
        let result = apply_override(body, None, "x:generateContent");
        assert_eq!(result.body, body);
    }
}
