// Port of src/mitm/handlers/copilot.js: Copilot's own endpoint picks which
// 9Router API shape the forwarded request expects.
const URL_MAP: &[(&str, &str)] = &[
    ("/chat/completions", "/v1/chat/completions"),
    ("/v1/messages", "/v1/messages"),
    ("/responses", "/v1/responses"),
];

/// Matches Node's `resolveRouterPath`.
pub(crate) fn resolve_router_path(request_url: &str) -> &'static str {
    URL_MAP
        .iter()
        .find(|&&(pattern, _)| request_url.contains(pattern))
        .map_or("/v1/chat/completions", |&(_, router_path)| router_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_copilot_endpoints() {
        assert_eq!(resolve_router_path("/chat/completions"), "/v1/chat/completions");
        assert_eq!(resolve_router_path("/v1/messages"), "/v1/messages");
        assert_eq!(resolve_router_path("/responses"), "/v1/responses");
    }

    #[test]
    fn unknown_endpoint_defaults_to_chat_completions() {
        assert_eq!(resolve_router_path("/something/else"), "/v1/chat/completions");
    }

    #[test]
    fn first_matching_pattern_in_declaration_order_wins_when_url_contains_several() {
        // "/chat/completions" is declared first in URL_MAP, so when a URL
        // contains both substrings, it wins over the later "/v1/messages"
        // entry — matching Node's Object.entries insertion-order iteration.
        assert_eq!(resolve_router_path("/v1/messages?via=/chat/completions"), "/v1/chat/completions");
    }
}
