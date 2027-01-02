use super::WebError;
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Playwright `addCookies()` shape for the browser driver.
#[derive(Clone, Debug)]
pub struct BrowserCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: &'static str,
    /// `-1` for a session cookie (Playwright `expires: -1`).
    #[allow(dead_code)]
    pub expires_ms: i64,
}

#[derive(Clone, Debug)]
pub struct BrowserOptions {
    pub cookie_domain: String,
    pub cookie_string: String,
    pub executable_path: Option<String>,
    /// Outbound proxy resolved by the router, when one is configured.
    pub proxy: Option<String>,
}

#[derive(Clone, Debug)]
pub struct GotoOptions {
    #[allow(dead_code)]
    pub wait_until: &'static str,
    pub timeout_ms: u64,
}

/// Pooled browser (Chromium/CDP) for muse.ai DOM flows; `CdpBrowserDriver`
/// below is the built-in implementation, and integration may substitute one.
///
/// Driver contract:
/// - `acquire` returns (or creates) the context for `key`, seeding its cookies
///   from `options.cookie_string` on `options.cookie_domain` and honoring
///   `options.proxy` when set (fail closed if it cannot).
/// - `release` closes/disposes that context.
/// - Dropping a context handle must not destroy a context the driver still pools.
pub trait BrowserDriver: Send + Sync {
    fn acquire<'a>(
        &'a self,
        key: &'a str,
        options: BrowserOptions,
    ) -> BoxFuture<'a, Result<Box<dyn BrowserContext>, WebError>>;

    fn release<'a>(&'a self, key: &'a str) -> BoxFuture<'a, ()>;
}

pub trait BrowserContext: Send + Sync {
    fn add_cookies<'a>(
        &'a self,
        cookies: Vec<BrowserCookie>,
    ) -> BoxFuture<'a, Result<(), WebError>>;

    fn new_page(&self) -> BoxFuture<'_, Result<Box<dyn BrowserPage>, WebError>>;
}

pub trait BrowserPage: Send + Sync {
    fn goto<'a>(
        &'a self,
        url: &'a str,
        options: GotoOptions,
    ) -> BoxFuture<'a, Result<(), WebError>>;

    /// Evaluate an in-page script that returns JSON-serializable data.
    fn evaluate<'a>(&'a self, script: &'a str) -> BoxFuture<'a, Result<Value, WebError>>;

    fn press<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), WebError>>;

    fn close(&self) -> BoxFuture<'_, ()>;
}

// ─── Built-in CDP driver ────────────────────────────────────────────────────
//
// Node keeps a shared Chromium process warm (browserPool.js) and hands out one
// context per isolation key. This driver launches one headless Chrome per key
// and closes it on release: same isolation and cookie seeding, no idle timer.

use super::ErrorKind;
use crate::open_sse::browser as cdp;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub(crate) struct CdpBrowserDriver {
    pooled: Mutex<HashMap<String, Arc<cdp::Browser>>>,
}

impl CdpBrowserDriver {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

fn web_error(error: cdp::BrowserError) -> WebError {
    let kind = if cdp::is_missing_executable(&error.message) {
        ErrorKind::Upstream
    } else {
        ErrorKind::Upstream
    };
    WebError::with_status(error.status, kind, error.message)
}

struct CdpContext {
    /// Keeps the Chrome process alive for the pooled browser's lifetime.
    _browser: Arc<cdp::Browser>,
    context: cdp::Context,
}

impl BrowserContext for CdpContext {
    fn add_cookies<'a>(
        &'a self,
        cookies: Vec<BrowserCookie>,
    ) -> BoxFuture<'a, Result<(), WebError>> {
        Box::pin(async move {
            let list: Vec<cdp::Cookie> = cookies
                .into_iter()
                .map(|cookie| cdp::Cookie {
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                    path: cookie.path,
                    secure: cookie.secure,
                    http_only: cookie.http_only,
                    same_site: Some(cookie.same_site.to_owned()),
                })
                .collect();
            self.context.add_cookies(&list).await.map_err(web_error)
        })
    }

    fn new_page(&self) -> BoxFuture<'_, Result<Box<dyn BrowserPage>, WebError>> {
        Box::pin(async move {
            let page: Box<dyn BrowserPage> = Box::new(CdpPage {
                page: self.context.new_page(),
            });
            Ok(page)
        })
    }
}

struct CdpPage {
    page: cdp::Page,
}

impl BrowserPage for CdpPage {
    fn goto<'a>(&'a self, url: &'a str, options: GotoOptions) -> BoxFuture<'a, Result<(), WebError>> {
        Box::pin(async move { self.page.navigate(url, options.timeout_ms).await.map_err(web_error) })
    }

    fn evaluate<'a>(&'a self, script: &'a str) -> BoxFuture<'a, Result<Value, WebError>> {
        Box::pin(async move { self.page.eval(script).await.map_err(web_error) })
    }

    fn press<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), WebError>> {
        Box::pin(async move {
            let result = match key {
                "Enter" => self.page.press_enter().await,
                "Escape" => self.page.press_key("Escape", "Escape", 27).await,
                "Tab" => self.page.press_key("Tab", "Tab", 9).await,
                _ => Ok(()),
            };
            result.map_err(web_error)
        })
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move { self.page.close().await })
    }
}

impl BrowserDriver for CdpBrowserDriver {
    fn acquire<'a>(
        &'a self,
        key: &'a str,
        options: BrowserOptions,
    ) -> BoxFuture<'a, Result<Box<dyn BrowserContext>, WebError>> {
        Box::pin(async move {
            let mut extra: Vec<String> = Vec::new();
            if let Some(proxy) = options.proxy.as_deref().filter(|proxy| !proxy.is_empty()) {
                extra.push(format!("--proxy-server={proxy}"));
            }
            let browser = match self.pooled.lock().ok().and_then(|map| map.get(key).cloned()) {
                Some(browser) => browser,
                None => {
                    let browser = cdp::launch_exec(true, options.executable_path.as_deref(), &extra)
                        .await
                        .map_err(web_error)?;
                    if let Ok(mut map) = self.pooled.lock() {
                        map.insert(key.to_owned(), browser.clone());
                    }
                    browser
                }
            };
            let context = browser
                .new_context(Some(super::muse_session::MUSE_USER_AGENT))
                .await
                .map_err(web_error)?;
            let seeded: Vec<cdp::Cookie> =
                cdp::playwright_cookies(&options.cookie_string, &options.cookie_domain)
                    .into_iter()
                    .map(Into::into)
                    .collect();
            if !seeded.is_empty() {
                context.add_cookies(&seeded).await.map_err(web_error)?;
            }
            Ok(Box::new(CdpContext { _browser: browser, context }) as Box<dyn BrowserContext>)
        })
    }

    fn release<'a>(&'a self, key: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let browser = self.pooled.lock().ok().and_then(|mut map| map.remove(key));
            match browser {
                Some(browser) => browser.close().await,
                None => {},
            }
        })
    }
}
