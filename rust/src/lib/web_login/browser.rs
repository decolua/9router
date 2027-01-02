// Chrome profile helpers and login polling loop (port of webLogin.js).

use super::capture::{Cookie, PageStorage, extract_credential, harvest};
use super::config::{TokenKind, WebLoginConfig};
use super::js;
use super::session::{self, LoginStatus, SharedSession};
use crate::open_sse::browser as cdp;
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

pub const POLL_INTERVAL_MS: u64 = 1500;
pub const LOGIN_TIMEOUT_MS: u64 = 300_000;
pub const TIMEOUT_ERROR: &str = "Login window timed out after 5 minutes — try again";
pub const NO_CHROME_ERROR: &str =
    "No Chrome/Chromium executable found — set CHROME_PATH or install Google Chrome";

const CACHE_DIRS: [&str; 10] = [
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnWebGPUCache",
    "Default/DawnGraphiteCache",
    "Default/GrShaderCache",
    "Default/ShaderCache",
    "Default/Service Worker/CacheStorage",
    "Default/Service Worker/ScriptCache",
    "GraphiteDawnCache",
];

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn writable_data_dir() -> PathBuf {
    DATA_DIR.get_or_init(resolve_writable_data_dir).clone()
}

fn resolve_writable_data_dir() -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(value) = std::env::var_os("DATA_DIR") {
        if !value.is_empty() {
            candidates.push(PathBuf::from(value));
        }
    }
    if let Some(home) = home_dir() {
        if !home.as_os_str().is_empty() {
            candidates.push(home.join(".9router"));
        }
    }
    candidates.push(std::env::temp_dir().join("9router"));
    for candidate in candidates {
        if writable_dir(&candidate) {
            return candidate;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    }
}

fn writable_dir(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    if !std::fs::metadata(dir)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
    {
        return false;
    }
    let probe = dir.join(format!(".write-probe-{}", uuid::Uuid::new_v4()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn sanitize_profile_name(name: &str) -> String {
    let mut cleaned = String::new();
    for unit in js::trim(name).encode_utf16() {
        if cleaned.len() >= 40 {
            break;
        }
        match char::from_u32(u32::from(unit)) {
            Some(character)
                if character.is_ascii_alphanumeric() || character == '_' || character == '-' =>
            {
                cleaned.push(character);
            }
            _ => cleaned.push('-'),
        }
    }
    if cleaned.is_empty() {
        "default".to_owned()
    } else {
        cleaned
    }
}

pub fn browser_profiles_root() -> PathBuf {
    writable_data_dir().join("browser-profiles")
}

pub fn profile_dir(profile_name: &str) -> PathBuf {
    browser_profiles_root().join(sanitize_profile_name(profile_name))
}

pub fn list_web_login_profiles() -> Vec<String> {
    let root = browser_profiles_root();
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut profiles: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name != "web-login").then_some(name)
        })
        .collect();
    profiles.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    profiles
}

fn env_text(key: &str) -> Option<String> {
    std::env::var_os(key)
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
}

pub fn resolve_system_chrome_executable() -> Option<PathBuf> {
    let mut candidates: Vec<String> = Vec::new();
    for key in ["NINEROUTER_BROWSER_BIN", "CHROME_PATH"] {
        if let Some(value) = env_text(key) {
            candidates.push(value);
        }
    }
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ] {
        candidates.push(path.to_owned());
    }
    for key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
        if let Some(base) = env_text(key) {
            candidates.push(
                Path::new(&base)
                    .join("Google")
                    .join("Chrome")
                    .join("Application")
                    .join("chrome.exe")
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    candidates.into_iter().find_map(|candidate| {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && Path::new(trimmed).exists() {
            Some(PathBuf::from(trimmed))
        } else {
            None
        }
    })
}

pub fn clear_stale_singleton_locks(dir: &Path) {
    for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

fn directory_size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir {
            total = total.saturating_add(directory_size(&path));
        } else if let Ok(meta) = std::fs::metadata(&path) {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn remove_path(target: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(target)?;
    if meta.file_type().is_dir() {
        std::fs::remove_dir_all(target)
    } else {
        std::fs::remove_file(target)
    }
}

#[derive(Clone, Debug, Default)]
pub struct PruneReport {
    pub freed_bytes: u64,
    pub removed: Vec<String>,
}

pub fn prune_profile_caches(profile_dir: &Path) -> PruneReport {
    let mut report = PruneReport::default();
    for relative in CACHE_DIRS {
        let target = profile_dir.join(relative);
        if !target.exists() {
            continue;
        }
        let before = directory_size(&target);
        if remove_path(&target).is_ok() {
            report.removed.push(relative.to_owned());
            report.freed_bytes = report.freed_bytes.saturating_add(before);
        }
    }
    report
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes == 0 {
        return "0 B".to_owned();
    }
    let units = ["B", "KB", "MB", "GB"];
    let mut value = bytes as f64;
    let mut unit = 0usize;
    while value >= 1024.0 && unit < units.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    let precision = if value >= 10.0 || unit == 0 { 0 } else { 1 };
    let rounded = if precision == 0 {
        value.round()
    } else {
        (value * 10.0).round() / 10.0
    };
    format!("{:.*} {}", precision, rounded, units[unit])
}

pub trait LoginContext: Send {
    fn cookies(
        &mut self,
    ) -> impl std::future::Future<Output = Result<Vec<Cookie>, String>> + Send + '_;

    fn page_storages(
        &mut self,
    ) -> impl std::future::Future<Output = Result<Vec<PageStorage>, String>> + Send + '_;

    fn close(&mut self) -> impl std::future::Future<Output = ()> + Send + '_;
}

pub struct LoginBrowser {
    browser: std::sync::Arc<cdp::Browser>,
    names: Vec<String>,
    _context: Option<cdp::Context>,
}

impl LoginContext for LoginBrowser {
    fn cookies(
        &mut self,
    ) -> impl std::future::Future<Output = Result<Vec<Cookie>, String>> + Send + '_ {
        async move {
            let cookies = self.browser.cookies().await.map_err(|error| error.message)?;
            Ok(cookies
                .into_iter()
                .map(|cookie| Cookie {
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                })
                .collect())
        }
    }

    fn page_storages(
        &mut self,
    ) -> impl std::future::Future<Output = Result<Vec<PageStorage>, String>> + Send + '_ {
        async move {
            let targets = self.browser.targets().await.map_err(|error| error.message)?;
            let mut storages = Vec::new();
            for target in targets.iter().filter(|target| target.kind == "page") {
                let Ok(page) = self.browser.attach(&target.id).await else {
                    continue; // Page may be mid-navigation; try the next one.
                };
                let values = page.local_storage(&self.names).await.unwrap_or_default();
                storages.push(PageStorage {
                    url: target.url.clone(),
                    values,
                });
            }
            Ok(storages)
        }
    }

    fn close(&mut self) -> impl std::future::Future<Output = ()> + Send + '_ {
        async move {
            if let Some(context) = self._context.take() {
                context.close().await;
            }
            self.browser.close().await;
        }
    }
}

async fn open_login_context(
    dir: &Path,
    config: &'static WebLoginConfig,
) -> Result<LoginBrowser, String> {
    std::fs::create_dir_all(dir).map_err(|_| "browser profile unavailable".to_owned())?;
    // Node fails early with an actionable message instead of a launch stack trace.
    if resolve_system_chrome_executable().is_none() {
        return Err(NO_CHROME_ERROR.to_owned());
    }
    let names: Vec<String> = config
        .token_sources
        .iter()
        .filter(|source| source.kind == TokenKind::LocalStorage)
        .map(|source| source.name.to_owned())
        .collect();
    let browser = match open(dir, config.login_url).await {
        Ok(browser) => browser,
        Err(error) if error.message.contains("ProcessSingleton") || error.message.contains("SingletonLock") => {
            // Chromium leaves lock files behind when a launch is killed.
            clear_stale_singleton_locks(dir);
            open(dir, config.login_url).await.map_err(|error| error.message)?
        }
        Err(error) => return Err(error.message),
    };
    Ok(LoginBrowser {
        browser,
        names,
        _context: None,
    })
}

async fn open(
    dir: &Path,
    login_url: &str,
) -> Result<std::sync::Arc<cdp::Browser>, cdp::BrowserError> {
    let browser = cdp::launch_profile(false, dir).await?;
    let targets = browser.targets().await?;
    let page = match targets.iter().find(|target| target.kind == "page") {
        Some(target) => browser.attach(&target.id).await?,
        None => browser.new_context(None).await?.new_page(),
    };
    let _ = tokio::time::timeout(Duration::from_secs(60), page.navigate(login_url, 60_000)).await;
    Ok(browser)
}

pub async fn run_login_loop<C: LoginContext>(
    session: &SharedSession,
    config: &'static WebLoginConfig,
    context: &mut C,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(LOGIN_TIMEOUT_MS);
    while tokio::time::Instant::now() < deadline {
        let cancelled = session::lock_session(session).cancelled;
        if cancelled {
            let mut data = session::lock_session(session);
            data.status = LoginStatus::Cancelled;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)).await;
        let cookies = context.cookies().await?;
        let pages = context.page_storages().await?;
        let found = harvest(&cookies, &pages, config);
        if !found.ready {
            continue;
        }
        let credential = extract_credential(config, &found);
        let mut data = session::lock_session(session);
        data.credential = Some(credential);
        data.status = LoginStatus::Success;
        return Ok(());
    }
    let mut data = session::lock_session(session);
    data.status = LoginStatus::Timeout;
    data.error = Some(TIMEOUT_ERROR.to_owned());
    Ok(())
}

pub async fn run_login(
    session: SharedSession,
    config: &'static WebLoginConfig,
) -> Result<(), String> {
    let (profile, dir) = {
        let data = session::lock_session(&session);
        let dir = profile_dir(&data.profile);
        (data.profile.clone(), dir)
    };
    let mut context = open_login_context(&dir, config).await?;
    let result = run_login_loop(&session, config, &mut context).await;
    context.close().await;
    clear_stale_singleton_locks(&dir);
    let pruned = prune_profile_caches(&dir);
    if pruned.freed_bytes > 0 {
        tracing::info!(
            "[webLogin] pruned {} from profile {}",
            format_bytes(pruned.freed_bytes),
            profile
        );
    }
    result
}
