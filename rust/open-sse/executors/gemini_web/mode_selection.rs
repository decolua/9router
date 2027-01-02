// Per-model Gemini Web UI mode descriptors and verification helpers
// (port of gemini-web/modeSelection.js). Live DOM interaction is blocked on browser automation.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IndicatorPattern {
    FlashNotLite,
    FlashLite,
    ThinkingOrDeepThink,
}

pub(crate) struct GeminiUiMode {
    pub(crate) id: &'static str,
    pub(crate) is_default: bool,
    pub(crate) toggle_selector: &'static str,
    pub(crate) active_indicator_selector: &'static str,
    pub(crate) pattern: IndicatorPattern,
}

const MODE_TOGGLE: &str =
    "[data-test-id=\"bard-mode-menu-button\"], button[aria-haspopup=\"menu\"][aria-label*=\"model\" i]";
const MODE_INDICATOR: &str =
    "[data-test-id=\"bard-mode-menu-button\"] .mode-title, [data-test-id=\"bard-mode-menu-button\"]";

pub(crate) static GEMINI_WEB_MODEL_MODES: [GeminiUiMode; 3] = [
    GeminiUiMode {
        id: "gemini-3.1-pro",
        is_default: true,
        toggle_selector: "",
        active_indicator_selector: "",
        pattern: IndicatorPattern::FlashNotLite,
    },
    GeminiUiMode {
        id: "gemini-3.7-flash",
        is_default: false,
        toggle_selector: MODE_TOGGLE,
        active_indicator_selector: MODE_INDICATOR,
        pattern: IndicatorPattern::FlashNotLite,
    },
    GeminiUiMode {
        id: "gemini-3.1-flash-lite",
        is_default: false,
        toggle_selector: MODE_TOGGLE,
        active_indicator_selector: MODE_INDICATOR,
        pattern: IndicatorPattern::FlashLite,
    },
];

pub(crate) static GEMINI_WEB_EXTENDED_THINKING_MODE: GeminiUiMode = GeminiUiMode {
    id: "extended-thinking",
    is_default: false,
    toggle_selector: "[data-test-id=\"deep-think-toggle\"], button[aria-label*=\"extended thinking\" i], button[aria-label*=\"deep think\" i]",
    active_indicator_selector: "[data-test-id=\"deep-think-toggle\"][aria-pressed=\"true\"], [data-test-id=\"deep-think-toggle\"].is-active",
    pattern: IndicatorPattern::ThinkingOrDeepThink,
};

pub(crate) fn resolve_gemini_model_mode(model_id: &str) -> Option<&'static GeminiUiMode> {
    GEMINI_WEB_MODEL_MODES.iter().find(|mode| mode.id == model_id)
}

fn is_word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn word_boundary_before(chars: &[char], index: usize) -> bool {
    index == 0 || !is_word(chars[index - 1])
}

fn word_boundary_after(chars: &[char], end: usize) -> bool {
    end >= chars.len() || !is_word(chars[end])
}

fn starts_with_at(chars: &[char], index: usize, pattern: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    chars.len() >= index + pattern.len() && chars[index..index + pattern.len()] == pattern[..]
}

fn line_end(chars: &[char], from: usize) -> usize {
    let mut end = from;
    while end < chars.len() && !matches!(chars[end], '\n' | '\r' | '\u{2028}' | '\u{2029}') {
        end += 1;
    }
    end
}

fn has_word_in(chars: &[char], word: &str, from: usize, end: usize) -> bool {
    let word_len = word.chars().count();
    let mut index = from;
    while index + word_len <= end {
        if starts_with_at(chars, index, word)
            && word_boundary_before(chars, index)
            && word_boundary_after(chars, index + word_len)
        {
            return true;
        }
        index += 1;
    }
    false
}

fn flash_not_lite(chars: &[char]) -> bool {
    let mut index = 0;
    while index + 5 <= chars.len() {
        if starts_with_at(chars, index, "flash")
            && word_boundary_before(chars, index)
            && word_boundary_after(chars, index + 5)
        {
            let end = line_end(chars, index + 5);
            if !has_word_in(chars, "lite", index + 5, end) {
                return true;
            }
        }
        index += 1;
    }
    false
}

fn flash_lite(chars: &[char]) -> bool {
    let mut index = 0;
    while index + 5 <= chars.len() {
        if starts_with_at(chars, index, "flash") {
            let end = line_end(chars, index + 5);
            if has_word_in(chars, "lite", index + 5, end) {
                return true;
            }
        }
        index += 1;
    }
    false
}

pub(crate) fn indicator_matches(pattern: IndicatorPattern, text: &str) -> bool {
    let lowered = text.to_lowercase();
    match pattern {
        IndicatorPattern::FlashNotLite => {
            let chars: Vec<char> = lowered.chars().collect();
            flash_not_lite(&chars)
        }
        IndicatorPattern::FlashLite => {
            let chars: Vec<char> = lowered.chars().collect();
            flash_lite(&chars)
        }
        IndicatorPattern::ThinkingOrDeepThink => {
            lowered.contains("thinking") || lowered.contains("deep think")
        }
    }
}

const UNKNOWN_MODEL: &str = "it is not one of the advertised, selectable gweb models";
const CONTROL_NOT_FOUND: &str = "the Gemini UI control used to switch modes was not found";
const INDICATOR_NOT_FOUND: &str = "the active-mode indicator used to confirm the switch was not found";
const INDICATOR_MISMATCH: &str = "the active-mode indicator did not confirm the switch after attempting it";

pub(crate) fn describe_mode_selection_failure(control_label: &str, reason: Option<&str>) -> String {
    let detail = match reason {
        Some("unknown_model") => UNKNOWN_MODEL,
        Some("control_not_found") => CONTROL_NOT_FOUND,
        Some("indicator_not_found") => INDICATOR_NOT_FOUND,
        Some("indicator_mismatch") => INDICATOR_MISMATCH,
        _ => "the switch could not be verified",
    };
    format!(
        "Model provider \"gemini-web\" could not verify that \"{control_label}\" is actually active in \
         the Gemini web UI ({detail}). Rather than silently answering under a model/mode label that \
         may not be accurate, the request was rejected with \"unsupported_control_for_provider\"."
    )
}
