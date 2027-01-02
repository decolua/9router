// Shared browser-backed executor classification and Chrome path resolution.
use std::path::Path;

pub(super) const MISSING_BROWSER_MESSAGE: &str =
    "ChatGPT Web requires a Chrome/Chromium browser (headed). Install Google Chrome on the host \
     (or set CHATGPT_WEB_CHROME_PATH), and run `npx playwright-core install chromium`.";

pub(super) fn is_missing_browser_executable(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("executable doesn't exist")
        || lower.contains("executablenotfound")
        || lower.contains("playwright install")
        || (lower.contains("chromium") && lower.contains("download"))
}

#[allow(dead_code)]
pub(super) fn is_missing_display(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("xserver")
        || lower.contains("x server")
        || lower.contains("headed browser without")
        || lower.contains("$display")
}

fn existing(candidate: Option<&str>) -> Option<String> {
    let candidate = candidate?;
    let trimmed = candidate.trim();
    if trimmed.is_empty() || !Path::new(trimmed).exists() {
        return None;
    }
    Some(candidate.to_string())
}

fn chrome_candidates(explicit: Option<&str>, explicit_env: &str) -> Option<String> {
    let env = |name: &str| std::env::var(name).ok();
    let program_files = env("PROGRAMFILES")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let program_files_x86 = env("PROGRAMFILES(X86)")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let local_app_data = env("LOCALAPPDATA")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let candidates: Vec<Option<String>> = vec![
        explicit.map(str::to_string),
        env(explicit_env),
        env("CHROME_PATH"),
        Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()),
        Some("/usr/bin/google-chrome".into()),
        Some("/usr/bin/google-chrome-stable".into()),
        Some("/usr/bin/chromium".into()),
        Some("/usr/bin/chromium-browser".into()),
        program_files,
        program_files_x86,
        local_app_data,
    ];
    candidates.iter().find_map(|candidate| existing(candidate.as_deref()))
}

pub(crate) fn resolve_chatgpt_web_chrome_executable(explicit: Option<&str>) -> Option<String> {
    chrome_candidates(explicit, "CHATGPT_WEB_CHROME_PATH")
}

#[allow(dead_code)]
pub(super) fn resolve_system_chrome_executable() -> Option<String> {
    let env = |name: &str| std::env::var(name).ok();
    let program_files = env("PROGRAMFILES")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let program_files_x86 = env("PROGRAMFILES(X86)")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let local_app_data = env("LOCALAPPDATA")
        .map(|root| format!("{root}\\Google\\Chrome\\Application\\chrome.exe"));
    let candidates: Vec<Option<String>> = vec![
        env("NINEROUTER_BROWSER_BIN"),
        env("CHROME_PATH"),
        Some("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()),
        Some("/usr/bin/google-chrome".into()),
        Some("/usr/bin/google-chrome-stable".into()),
        Some("/usr/bin/chromium".into()),
        Some("/usr/bin/chromium-browser".into()),
        program_files,
        program_files_x86,
        local_app_data,
    ];
    candidates.iter().find_map(|candidate| existing(candidate.as_deref()))
}
