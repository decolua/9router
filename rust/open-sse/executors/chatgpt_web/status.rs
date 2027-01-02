// Message-based status classification matching chatgpt-web.js statusForAdapterError.

fn is_word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn is_js_space(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

fn boundary_before(chars: &[char], index: usize) -> bool {
    index == 0 || !is_word(chars[index - 1])
}

fn boundary_after(chars: &[char], end: usize) -> bool {
    end >= chars.len() || !is_word(chars[end])
}

fn starts_with_at(chars: &[char], index: usize, pattern: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    chars.len() >= index + pattern.len() && chars[index..index + pattern.len()] == pattern[..]
}

fn skip_space(chars: &[char], mut index: usize) -> (usize, bool) {
    let start = index;
    while index < chars.len() && is_js_space(chars[index]) {
        index += 1;
    }
    (index, index > start)
}

fn contains_http_429(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !starts_with_at(chars, index, "http") || !boundary_before(chars, index) {
            continue;
        }
        let mut cursor = index + 4;
        while cursor < chars.len()
            && (chars[cursor] == '_' || chars[cursor] == '-' || is_js_space(chars[cursor]))
        {
            cursor += 1;
        }
        if starts_with_at(chars, cursor, "429") && boundary_after(chars, cursor + 3) {
            return true;
        }
    }
    false
}

fn contains_status_429(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !starts_with_at(chars, index, "status")
            || !boundary_before(chars, index)
            || !boundary_after(chars, index + 6)
        {
            continue;
        }
        let (cursor, spaced) = skip_space(chars, index + 6);
        if spaced && starts_with_at(chars, cursor, "429") && boundary_after(chars, cursor + 3) {
            return true;
        }
    }
    false
}

fn contains_rate_limit(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !starts_with_at(chars, index, "rate") || !boundary_before(chars, index) {
            continue;
        }
        let mut cursor = index + 4;
        if cursor < chars.len()
            && (chars[cursor] == '_' || chars[cursor] == '-' || is_js_space(chars[cursor]))
        {
            cursor += 1;
        }
        if !starts_with_at(chars, cursor, "limit") {
            continue;
        }
        let mut end = cursor + 5;
        if starts_with_at(chars, end, "ed") {
            end += 2;
        }
        if boundary_after(chars, end) {
            return true;
        }
    }
    false
}

fn contains_quota_term(chars: &[char], start: usize) -> bool {
    for term in ["exhausted", "reached", "exceeded"] {
        if starts_with_at(chars, start, term) && boundary_after(chars, start + term.len()) {
            return true;
        }
    }
    false
}

fn contains_quota_phrase(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !starts_with_at(chars, index, "quota")
            || !boundary_before(chars, index)
            || !boundary_after(chars, index + 5)
        {
            continue;
        }
        let (cursor, spaced) = skip_space(chars, index + 5);
        if spaced && contains_quota_term(chars, cursor) {
            return true;
        }
    }
    false
}

// Advances past an entity (`image`, `image upload`, `upload`, `usage`).
fn match_limit_entity(chars: &[char], index: usize) -> Option<usize> {
    if starts_with_at(chars, index, "image") {
        let after_image = index + 5;
        let (cursor, spaced) = skip_space(chars, after_image);
        if spaced && starts_with_at(chars, cursor, "upload") {
            return Some(cursor + 6);
        }
        return Some(after_image);
    }
    for entity in ["upload", "usage"] {
        if starts_with_at(chars, index, entity) {
            return Some(index + entity.len());
        }
    }
    None
}

fn contains_limit_phrase(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !boundary_before(chars, index) {
            continue;
        }
        let Some(mut cursor) = match_limit_entity(chars, index) else {
            continue;
        };
        let (next, spaced) = skip_space(chars, cursor);
        if !spaced {
            continue;
        }
        cursor = next;
        if !starts_with_at(chars, cursor, "limit") {
            continue;
        }
        cursor += 5;
        let (next, spaced) = skip_space(chars, cursor);
        if !spaced {
            continue;
        }
        cursor = next;
        for tail in ["reached", "exceeded"] {
            if starts_with_at(chars, cursor, tail) && boundary_after(chars, cursor + tail.len()) {
                return true;
            }
        }
    }
    false
}

fn contains_reached_limit_phrase(chars: &[char]) -> bool {
    for index in 0..chars.len() {
        if !starts_with_at(chars, index, "reached") || !boundary_before(chars, index) {
            continue;
        }
        let mut cursor = index + 7;
        let (next, spaced) = skip_space(chars, cursor);
        if !spaced {
            continue;
        }
        cursor = next;
        if starts_with_at(chars, cursor, "your") {
            let (after_your, spaced_after) = skip_space(chars, cursor + 4);
            if spaced_after {
                cursor = after_your;
            }
        }
        let Some(mut entity_end) = match_limit_entity(chars, cursor) else {
            continue;
        };
        let (next, spaced) = skip_space(chars, entity_end);
        if !spaced {
            continue;
        }
        entity_end = next;
        if !starts_with_at(chars, entity_end, "limit") {
            continue;
        }
        if boundary_after(chars, entity_end + 5) {
            return true;
        }
    }
    false
}

pub(super) fn is_rate_limit_message(message: &str) -> bool {
    let lowered = message.to_lowercase();
    let chars: Vec<char> = lowered.chars().collect();
    contains_http_429(&chars)
        || contains_status_429(&chars)
        || contains_rate_limit(&chars)
        || contains_quota_phrase(&chars)
        || contains_limit_phrase(&chars)
        || contains_reached_limit_phrase(&chars)
}

pub(super) fn status_for_adapter_error(message: &str) -> u16 {
    let lowered = message.to_lowercase();
    if lowered.contains("storage state") || lowered.contains("credentials") || lowered.contains("connection id") {
        return 401;
    }
    if is_rate_limit_message(message) {
        return 429;
    }
    if ["request", "messages", "prompt", "model", "tools", "text content", "reasoning effort"]
        .iter()
        .any(|needle| lowered.contains(*needle))
    {
        return 400;
    }
    502
}
