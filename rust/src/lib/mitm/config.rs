// Port of src/mitm/config.js: which intercepted domain/URL belongs to which
// tool, and how a tool's raw model id maps onto a 9Router alias.
use serde_json::Value;

pub(crate) fn get_tool_for_host(host: &str) -> Option<&'static str> {
    let h = host.split(':').next().unwrap_or(host);
    match h {
        "api.individual.githubcopilot.com" => Some("copilot"),
        "daily-cloudcode-pa.googleapis.com" | "cloudcode-pa.googleapis.com" => Some("antigravity"),
        "q.us-east-1.amazonaws.com" | "codewhisperer.us-east-1.amazonaws.com" | "runtime.us-east-1.kiro.dev" => Some("kiro"),
        "api2.cursor.sh" => Some("cursor"),
        _ => None,
    }
}

fn url_patterns(tool: &str) -> &'static [&'static str] {
    match tool {
        "antigravity" => &[":generateContent", ":streamGenerateContent"],
        "copilot" => &["/chat/completions", "/v1/messages", "/responses"],
        "kiro" => &["/generateAssistantResponse"],
        "cursor" => &["/BidiAppend", "/RunSSE", "/RunPoll", "/Run"],
        _ => &[],
    }
}

/// Matches Node's `isChatRequest`: Kiro Runtime moved from a path-based
/// request to `POST /` + an `x-amz-target` header on newer IDE builds.
pub(crate) fn is_chat_request(tool: &str, url: &str, amz_target: Option<&str>) -> bool {
    if url_patterns(tool).iter().any(|p| url.contains(p)) {
        return true;
    }
    tool == "kiro" && amz_target.is_some_and(|t| t.contains("GenerateAssistantResponse"))
}

/// Models that must never be re-routed — e.g. Antigravity's latency-critical
/// tab-autocomplete. Matches Node's `MODEL_NO_MAP`.
pub(crate) fn is_never_mapped(tool: &str, model: &str) -> bool {
    tool == "antigravity" && (model.starts_with("tab_") || model.starts_with("tab-"))
}

const ANTIGRAVITY_SYNONYMS: &[(&str, &str)] = &[
    ("gemini-default", "gemini-3.8-flash-medium"),
    ("gemini-4-hydrogen", "gemini-4-hydrogen-high"),
    ("gemini-3.5-flash-high", "gemini-3.8-flash-high"),
    ("gemini-3.5-flash-medium", "gemini-3.8-flash-medium"),
    ("gemini-3.5-flash-low", "gemini-3.8-flash-low"),
    ("gemini-3.5-flash-extra-low", "gemini-3.8-flash-low"),
    ("gemini-3.8-flash", "gemini-3.8-flash-medium"),
    ("gemini-3.8-flash-high", "gemini-3.8-flash-high"),
    ("gemini-3.8-flash-medium", "gemini-3.8-flash-medium"),
    ("gemini-3.8-flash-low", "gemini-3.8-flash-low"),
    ("gemini-3.7-flash-high", "gemini-3.7-flash-high"),
    ("gemini-3.7-flash-medium", "gemini-3.7-flash-medium"),
    ("gemini-3.7-flash-low", "gemini-3.7-flash-low"),
    ("gemini-3.6-flash-high", "gemini-3.6-flash-high"),
    ("gemini-3.6-flash-medium", "gemini-3.6-flash-medium"),
    ("gemini-3.6-flash-low", "gemini-3.6-flash-low"),
    ("gemini-3.1-pro-high", "gemini-pro-agent"),
    ("gemini-3-pro-high", "gemini-pro-agent"),
    ("gemini-3-pro-low", "gemini-3.1-pro-low"),
    ("claude-sonnet-5-5-max", "claude-sonnet-5-5-max"),
    ("claude-sonnet-5-5-high", "claude-sonnet-5-5-high"),
    ("claude-sonnet-5-5-medium", "claude-sonnet-5-5-medium"),
    ("claude-sonnet-5-5-low", "claude-sonnet-5-5-low"),
    ("claude-sonnet-5-5", "claude-sonnet-5-5"),
    ("claude-sonnet-5.5", "claude-sonnet-5-5"),
    ("claude-sonnet-5.5-max", "claude-sonnet-5-5-max"),
    ("claude-sonnet-5.5-high", "claude-sonnet-5-5-high"),
    ("claude-sonnet-5.5-medium", "claude-sonnet-5-5-medium"),
    ("claude-sonnet-5.5-low", "claude-sonnet-5-5-low"),
    ("claude-sonnet-5-5-thinking", "claude-sonnet-5-5"),
    ("claude-sonnet-5.5-thinking", "claude-sonnet-5-5"),
    ("claude-opus-5-5-max", "claude-opus-5-5-max"),
    ("claude-opus-5-5-high", "claude-opus-5-5-high"),
    ("claude-opus-5-5-medium", "claude-opus-5-5-medium"),
    ("claude-opus-5-5-low", "claude-opus-5-5-low"),
    ("claude-opus-5-5", "claude-opus-5-5"),
    ("claude-opus-5.5", "claude-opus-5-5"),
    ("claude-opus-5.5-max", "claude-opus-5-5-max"),
    ("claude-opus-5.5-high", "claude-opus-5-5-high"),
    ("claude-opus-5.5-medium", "claude-opus-5-5-medium"),
    ("claude-opus-5.5-low", "claude-opus-5-5-low"),
    ("claude-opus-5-5-thinking", "claude-opus-5-5"),
    ("claude-opus-5.5-thinking", "claude-opus-5-5"),
    ("claude-sonnet-4.6", "claude-sonnet-4-6"),
    ("claude-opus-4.6", "claude-opus-4-6-thinking"),
    ("claude-opus-4.6-thinking", "claude-opus-4-6-thinking"),
];

// Ordered: first matching pattern wins. Matches Node's `MODEL_PATTERNS.antigravity`.
// Each regex alternation like `/opus.*5[.-]5.*max|5[.-]5.*opus.*max/i` reduces to
// "all of these fragments present, any order" since the alternatives only vary
// the order — so a fragment list checked order-independently (`matches_pattern`)
// is behaviorally equivalent. "5-5" stands for Node's `5[.-]5` (model names are
// normalized dot→dash before matching, see `matches_pattern`). Several Node
// alternatives include a bare fragment (e.g. `...|flash`, `...|oss`) that alone
// subsumes the other alternatives in that same rule — those collapse to just
// that one fragment here, which is why e.g. "flash+agent" has no separate entry
// from bare "flash" (same alias either way, so the unreachable split was removed
// rather than kept as dead weight).
const ANTIGRAVITY_PATTERNS: &[(&[&str], &str)] = &[
    (&["flash", "low"], "gemini-3.8-flash-low"),
    (&["flash", "medium"], "gemini-3.8-flash-medium"),
    (&["flash"], "gemini-3.8-flash-high"),
    (&["pro", "low"], "gemini-3.1-pro-low"),
    (&["gemini", "pro"], "gemini-pro-agent"),
    (&["opus", "5-5", "max"], "claude-opus-5-5-max"),
    (&["opus", "5-5", "high"], "claude-opus-5-5-high"),
    (&["opus", "5-5", "medium"], "claude-opus-5-5-medium"),
    (&["opus", "5-5", "low"], "claude-opus-5-5-low"),
    (&["sonnet", "5-5", "max"], "claude-sonnet-5-5-max"),
    (&["sonnet", "5-5", "high"], "claude-sonnet-5-5-high"),
    (&["sonnet", "5-5", "medium"], "claude-sonnet-5-5-medium"),
    (&["sonnet", "5-5", "low"], "claude-sonnet-5-5-low"),
    (&["opus", "5-5"], "claude-opus-5-5"),
    (&["sonnet", "5-5"], "claude-sonnet-5-5"),
    (&["opus"], "claude-opus-4-6-thinking"),
    (&["sonnet"], "claude-sonnet-4-6"),
    (&["claude"], "claude-sonnet-4-6"),
    (&["oss"], "gpt-oss-120b-medium"),
];

fn normalized_model(model: &str) -> &str {
    model.strip_prefix("models/").unwrap_or(model)
}

/// A rough stand-in for Node's per-pattern regexes (e.g.
/// `/flash.*extra.*low|extra.*low.*flash/i`): true when every fragment in
/// `parts` appears in `haystack`, in any order, case-insensitively. This
/// matches the common case all of Node's actual fallback patterns exercise
/// (an unordered AND of a handful of substrings) without hand-porting each
/// regex's exact alternation.
fn matches_pattern(haystack: &str, parts: &[&str]) -> bool {
    // Node's `5[.-]5` accepts either separator; normalize dots to dashes so a
    // single "5-5" fragment covers both "5.5" and "5-5" in the input.
    let normalized = haystack.to_ascii_lowercase().replace('.', "-");
    parts.iter().all(|p| normalized.contains(p))
}

fn synonym_lookup(tool: &str, model: &str) -> Option<&'static str> {
    if tool != "antigravity" {
        return None;
    }
    ANTIGRAVITY_SYNONYMS.iter().find(|&&(from, _)| from == model).map(|&(_, to)| to)
}

fn pattern_lookup(tool: &str, model: &str) -> Option<&'static str> {
    if tool != "antigravity" {
        return None;
    }
    ANTIGRAVITY_PATTERNS.iter().find(|&&(parts, _)| matches_pattern(model, parts)).map(|&(_, to)| to)
}

/// Matches Node's `getMappedModel`: synonym → exact alias key → prefix
/// fallback → pattern fallback → none. `aliases` is this tool's
/// alias-id → routed-model map (the dashboard-configured `mitmAlias` table).
pub(crate) fn get_mapped_model<'a>(tool: &str, model: Option<&str>, aliases: &'a Value) -> Option<&'a str> {
    let model = model?;
    if model.is_empty() {
        return None;
    }
    let normalized = normalized_model(model);
    let lookup = synonym_lookup(tool, normalized).unwrap_or(normalized);
    let aliases = aliases.as_object()?;
    if let Some(v) = aliases.get(lookup).and_then(Value::as_str) {
        return Some(v);
    }
    if let Some((_, v)) = aliases
        .iter()
        .find(|(k, v)| !k.is_empty() && v.as_str().is_some() && (lookup.starts_with(k.as_str()) || k.starts_with(lookup)))
    {
        return v.as_str();
    }
    let pattern_alias = pattern_lookup(tool, lookup)?;
    aliases.get(pattern_alias).and_then(Value::as_str)
}

/// Heuristic binary-content sniff — matches Node's `isBinaryData`.
pub(crate) fn is_binary_data(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample = &bytes[..bytes.len().min(100)];
    let non_printable = sample
        .iter()
        .filter(|&&b| (b < 0x20 && !matches!(b, 0x09 | 0x0a | 0x0d)) || b > 0x7e)
        .count();
    (non_printable as f64 / sample.len() as f64) > 0.3
}

/// Matches Node's `extractModel`: URL path (Gemini), body (OpenAI/Anthropic),
/// or Kiro's `conversationState`.
pub(crate) fn extract_model(url: &str, body: &[u8]) -> Option<String> {
    let url_model = url
        .split("/models/")
        .nth(1)
        .map(|rest| rest.split(['/', ':']).next().unwrap_or(rest).to_owned());
    if is_binary_data(body) {
        return url_model;
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
        return url_model;
    };
    if !parsed["conversationState"].is_null() {
        return parsed["conversationState"]["currentMessage"]["userInputMessage"]["modelId"]
            .as_str()
            .map(str::to_owned);
    }
    let model = url_model.or_else(|| parsed["model"].as_str().map(str::to_owned))?;
    let clean = model.strip_prefix("models/").unwrap_or(&model);
    if let Some(version) = ["3.8", "3.7", "3.6"].iter().find(|v| clean == format!("gemini-{v}-flash-tiered")) {
        let level = parsed["request"]["generationConfig"]["thinkingConfig"]["thinkingLevel"]
            .as_str()
            .or_else(|| parsed["generationConfig"]["thinkingConfig"]["thinkingLevel"].as_str())
            .map(str::to_ascii_lowercase)
            .filter(|l| matches!(l.as_str(), "high" | "medium" | "low"))
            .unwrap_or_else(|| "medium".to_owned());
        return Some(format!("gemini-{version}-flash-{level}"));
    }
    Some(clean.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_routing_matches_each_tool() {
        assert_eq!(get_tool_for_host("api.individual.githubcopilot.com:443"), Some("copilot"));
        assert_eq!(get_tool_for_host("cloudcode-pa.googleapis.com"), Some("antigravity"));
        assert_eq!(get_tool_for_host("runtime.us-east-1.kiro.dev"), Some("kiro"));
        assert_eq!(get_tool_for_host("api2.cursor.sh"), Some("cursor"));
        assert_eq!(get_tool_for_host("example.com"), None);
    }

    #[test]
    fn kiro_chat_request_detected_by_path_or_header() {
        assert!(is_chat_request("kiro", "/generateAssistantResponse", None));
        assert!(is_chat_request("kiro", "/", Some("KiroRuntimeService.GenerateAssistantResponse")));
        assert!(!is_chat_request("kiro", "/", Some("KiroRuntimeService.ListModels")));
        assert!(!is_chat_request("kiro", "/", None));
    }

    #[test]
    fn tab_autocomplete_models_are_never_mapped() {
        assert!(is_never_mapped("antigravity", "tab_jump_flash_lite_preview"));
        assert!(!is_never_mapped("antigravity", "gemini-3.8-flash-high"));
        assert!(!is_never_mapped("copilot", "tab_jump_flash_lite_preview"));
    }

    #[test]
    fn synonym_then_alias_lookup_wins_over_pattern() {
        let aliases = json!({"gemini-3.8-flash-medium": "my-connection/flash"});
        assert_eq!(get_mapped_model("antigravity", Some("gemini-default"), &aliases), Some("my-connection/flash"));
    }

    #[test]
    fn pattern_fallback_catches_renamed_variants() {
        let aliases = json!({"gemini-pro-agent": "my-connection/pro"});
        assert_eq!(get_mapped_model("antigravity", Some("some-weird-gemini-pro-variant"), &aliases), Some("my-connection/pro"));
    }

    #[test]
    fn unmapped_model_returns_none() {
        let aliases = json!({"gemini-3.8-flash-medium": "my-connection/flash"});
        assert_eq!(get_mapped_model("antigravity", Some("totally-unknown"), &aliases), None);
    }

    #[test]
    fn bare_pro_without_gemini_or_low_does_not_match_any_pattern() {
        // Node has no bare `/pro/` fallback rule — only `pro.*low|low.*pro`
        // and `gemini.*pro|pro.*gemini`. A model that is just "...pro..." on
        // its own must fall through to no match, not silently become
        // "gemini-pro-agent".
        let aliases = json!({"gemini-pro-agent": "my-connection/pro", "gemini-3.1-pro-low": "my-connection/pro-low"});
        assert_eq!(get_mapped_model("antigravity", Some("custom-pro-variant"), &aliases), None);
    }

    #[test]
    fn five_five_tier_pattern_accepts_dot_or_dash_separator() {
        let aliases = json!({"claude-opus-5-5-high": "my-connection/opus"});
        assert_eq!(get_mapped_model("antigravity", Some("weird-opus-5.5-high-variant"), &aliases), Some("my-connection/opus"));
        assert_eq!(get_mapped_model("antigravity", Some("weird-opus-5-5-high-variant"), &aliases), Some("my-connection/opus"));
    }

    #[test]
    fn extract_model_reads_gemini_tiered_thinking_level() {
        let body = br#"{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}"#;
        assert_eq!(extract_model("x/models/gemini-3.8-flash-tiered:streamGenerateContent", body).as_deref(), Some("gemini-3.8-flash-high"));
    }

    #[test]
    fn extract_model_reads_kiro_conversation_state() {
        let body = br#"{"conversationState":{"currentMessage":{"userInputMessage":{"modelId":"claude-x"}}}}"#;
        assert_eq!(extract_model("/", body).as_deref(), Some("claude-x"));
    }

    #[test]
    fn extract_model_falls_back_to_body_model_field() {
        let body = br#"{"model":"gpt-x"}"#;
        assert_eq!(extract_model("/chat/completions", body).as_deref(), Some("gpt-x"));
    }

    #[test]
    fn binary_payload_short_circuits_to_url_model_only() {
        let binary = [0xffu8, 0x00, 0x01, 0x02, 0x80, 0x90, 0xa0, 0xb0];
        assert!(is_binary_data(&binary));
        assert_eq!(extract_model("x/models/gemini-pro:generateContent", &binary).as_deref(), Some("gemini-pro"));
    }
}
