// Minimal Chrome DevTools Protocol driver over a raw WebSocket.
//
// The Node server drives Chrome through playwright-core. This port speaks only
// the CDP commands the web-cookie providers need (contexts, cookies, navigate,
// evaluate, keyboard, target listing, close). A missing browser surfaces as a
// launch error.

use base64::Engine as _;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
pub(crate) mod tls;

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, tcp::{OwnedReadHalf, OwnedWriteHalf}},
    process::{Child, Command},
    sync::{Mutex, oneshot},
};

#[derive(Debug)]
pub(crate) struct BrowserError {
    pub(crate) status: u16,
    pub(crate) message: String,
}

pub(crate) type BrowserResult<T> = Result<T, BrowserError>;

pub(crate) fn failure(message: impl Into<String>) -> BrowserError {
    BrowserError {
        status: 502,
        message: message.into(),
    }
}

fn fail<T>(message: impl Into<String>) -> BrowserResult<T> {
    Err(failure(message))
}

/// Mirrors isMissingBrowserExecutable(): a host/config problem, not upstream.
pub(crate) fn is_missing_executable(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("executable doesn't exist")
        || lower.contains("executablenotfound")
        || lower.contains("playwright install")
        || (lower.contains("chromium") && lower.contains("download"))
        || lower.contains("install chrome/chromium")
}

struct Frame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
}

async fn read_frame(reader: &mut OwnedReadHalf) -> std::io::Result<Option<Frame>> {
    let mut head = [0u8; 2];
    if reader.read_exact(&mut head).await.is_err() {
        return Ok(None);
    }
    let fin = head[0] & 0x80 != 0;
    let opcode = head[0] & 0x0f;
    let masked = head[1] & 0x80 != 0;
    let mut len = u64::from(head[1] & 0x7f);
    if len == 126 {
        let mut ext = [0u8; 2];
        reader.read_exact(&mut ext).await?;
        len = u64::from(u16::from_be_bytes(ext));
    } else if len == 127 {
        let mut ext = [0u8; 8];
        reader.read_exact(&mut ext).await?;
        len = u64::from_be_bytes(ext);
    }
    if len > 64 * 1024 * 1024 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut mask = [0u8; 4];
    if masked {
        reader.read_exact(&mut mask).await?;
    }
    let mut payload = vec![0u8; len as usize];
    reader.read_exact(&mut payload).await?;
    if masked {
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
    }
    Ok(Some(Frame { fin, opcode, payload }))
}

async fn write_frame(writer: &mut OwnedWriteHalf, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut header = Vec::with_capacity(14);
    header.push(0x80 | opcode);
    if payload.len() < 126 {
        header.push(0x80 | payload.len() as u8);
    } else if payload.len() <= 0xffff {
        header.push(0x80 | 126);
        header.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        header.push(0x80 | 127);
        header.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    let mask = uuid::Uuid::new_v4().into_bytes();
    header.extend_from_slice(&mask[..4]);
    let mut out = Vec::with_capacity(header.len() + payload.len());
    out.extend_from_slice(&header);
    for (index, byte) in payload.iter().enumerate() {
        out.push(byte ^ mask[index % 4]);
    }
    writer.write_all(&out).await?;
    writer.flush().await
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

async fn dispatch_message(text: &str, pending: &Pending) {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(id) = value["id"].as_u64() else {
        return; // CDP events are not needed by the provider flows.
    };
    let sender = pending.lock().await.remove(&id);
    let Some(sender) = sender else { return };
    let result = if let Some(error) = value.get("error") {
        Err(error["message"].as_str().unwrap_or("browser command failed").to_owned())
    } else {
        Ok(value["result"].clone())
    };
    let _ = sender.send(result);
}

fn spawn_reader(mut reader: OwnedReadHalf, writer: Arc<Mutex<OwnedWriteHalf>>, pending: Pending) {
    tokio::spawn(async move {
        let mut fragments: Vec<u8> = Vec::new();
        loop {
            let frame = match read_frame(&mut reader).await {
                Ok(Some(frame)) => frame,
                _ => break,
            };
            match frame.opcode {
                0x8 => break,
                0x9 => {
                    let mut guard = writer.lock().await;
                    let _ = write_frame(&mut guard, 0xA, &frame.payload).await;
                }
                0xA => {}
                0x1 | 0x2 => {
                    if frame.fin {
                        if let Ok(text) = std::str::from_utf8(&frame.payload) {
                            dispatch_message(text, &pending).await;
                        }
                    } else {
                        fragments = frame.payload;
                    }
                }
                0x0 => {
                    fragments.extend_from_slice(&frame.payload);
                    if frame.fin {
                        if let Ok(text) = std::str::from_utf8(&fragments) {
                            dispatch_message(text, &pending).await;
                        }
                        fragments.clear();
                    }
                }
                _ => {}
            }
        }
    });
}

struct Cdp {
    next: AtomicU64,
    pending: Pending,
    writer: Arc<Mutex<OwnedWriteHalf>>,
}

impl Cdp {
    async fn command(&self, method: &str, params: Value, session: Option<&str>, timeout: Duration) -> BrowserResult<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut payload = json!({"id": id, "method": method, "params": params});
        if let Some(session) = session {
            payload["sessionId"] = json!(session);
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        {
            let mut writer = self.writer.lock().await;
            if write_frame(&mut writer, 0x1, payload.to_string().as_bytes()).await.is_err() {
                self.pending.lock().await.remove(&id);
                return fail("browser connection lost");
            }
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(message))) => fail(message),
            Ok(Err(_)) => fail("browser connection lost"),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                fail("browser command timed out")
            }
        }
    }

    async fn call(&self, method: &str, params: Value, session: Option<&str>) -> BrowserResult<Value> {
        self.command(method, params, session, Duration::from_secs(30)).await
    }
}

async fn connect_ws(host: &str, port: u16, path: &str) -> BrowserResult<(OwnedReadHalf, OwnedWriteHalf)> {
    let mut stream = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect((host, port)))
        .await
        .map_err(|_| failure("browser connection timed out"))?
        .map_err(|_| failure("browser connection failed"))?;
    let _ = stream.set_nodelay(true);
    let key = base64::engine::general_purpose::STANDARD.encode(uuid::Uuid::new_v4().into_bytes());
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|_| failure("browser handshake failed"))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        stream
            .read_exact(&mut byte)
            .await
            .map_err(|_| failure("browser handshake failed"))?;
        head.push(byte[0]);
        if head.len() > 65536 {
            return fail("browser handshake failed");
        }
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    if !head.starts_with(b"HTTP/1.1 101") {
        return fail("browser handshake failed");
    }
    Ok(stream.into_split())
}

pub(crate) struct Browser {
    cdp: Arc<Cdp>,
    child: std::sync::Mutex<Option<Child>>,
    dir: PathBuf,
    owns_dir: bool,
}

pub(crate) struct Cookie {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) domain: String,
    pub(crate) path: String,
    pub(crate) secure: bool,
    pub(crate) http_only: bool,
    pub(crate) same_site: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct CookieInfo {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) domain: String,
    pub(crate) path: String,
    pub(crate) secure: bool,
    pub(crate) http_only: bool,
    pub(crate) same_site: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct TargetInfo {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) url: String,
}

pub(crate) struct Context {
    browser: Arc<Browser>,
    context_id: String,
    target_id: String,
    session_id: String,
}

impl Context {
    pub(crate) async fn add_cookies(&self, cookies: &[Cookie]) -> BrowserResult<()> {
        if cookies.is_empty() {
            return Ok(());
        }
        let list: Vec<Value> = cookies
            .iter()
            .map(|cookie| {
                let mut entry = json!({
                    "name": cookie.name,
                    "value": cookie.value,
                    "domain": cookie.domain,
                    "path": cookie.path,
                    "secure": cookie.secure,
                    "httpOnly": cookie.http_only,
                });
                if let Some(same_site) = &cookie.same_site {
                    entry["sameSite"] = json!(same_site);
                }
                entry
            })
            .collect();
        self.browser
            .cdp
            .call("Network.setCookies", json!({"cookies": list}), Some(&self.session_id))
            .await?;
        Ok(())
    }

    pub(crate) fn new_page(&self) -> Page {
        Page {
            browser: self.browser.clone(),
            target_id: self.target_id.clone(),
            session_id: self.session_id.clone(),
        }
    }

    pub(crate) async fn close(self) {
        self.dispose().await;
    }

    pub(crate) async fn dispose(&self) {
        let _ = self
            .browser
            .cdp
            .command(
                "Target.closeTarget",
                json!({"targetId": self.target_id}),
                None,
                Duration::from_secs(5),
            )
            .await;
        let _ = self
            .browser
            .cdp
            .command(
                "Target.disposeBrowserContext",
                json!({"browserContextId": self.context_id}),
                None,
                Duration::from_secs(5),
            )
            .await;
    }
}

#[derive(Clone)]
pub(crate) struct Page {
    browser: Arc<Browser>,
    target_id: String,
    session_id: String,
}

impl Page {
    pub(crate) fn target_id(&self) -> &str {
        &self.target_id
    }

    pub(crate) async fn add_init_script(&self, source: &str) -> BrowserResult<()> {
        self.browser
            .cdp
            .call(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({"source": source}),
                Some(&self.session_id),
            )
            .await?;
        Ok(())
    }

    pub(crate) async fn navigate(&self, url: &str, timeout_ms: u64) -> BrowserResult<()> {
        let started = Instant::now();
        let command_timeout = Duration::from_millis(timeout_ms.saturating_add(5000));
        let result = self
            .browser
            .cdp
            .command(
                "Page.navigate",
                json!({"url": url}),
                Some(&self.session_id),
                command_timeout,
            )
            .await?;
        if let Some(error) = result["errorText"].as_str().filter(|text| !text.is_empty()) {
            return fail(error.to_owned());
        }
        loop {
            if started.elapsed() > Duration::from_millis(timeout_ms) {
                return fail(format!("page.goto: Timeout {timeout_ms}ms exceeded"));
            }
            let state = self.evaluate("document.readyState", Duration::from_secs(10)).await.unwrap_or(Value::Null);
            if matches!(state.as_str(), Some("interactive" | "complete")) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub(crate) async fn evaluate(&self, expression: &str, timeout: Duration) -> BrowserResult<Value> {
        let result = self
            .browser
            .cdp
            .command(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "awaitPromise": true,
                    "returnByValue": true,
                    "userGesture": true,
                }),
                Some(&self.session_id),
                timeout,
            )
            .await?;
        let details = &result["exceptionDetails"];
        if !details.is_null() {
            let message = details["exception"]["description"]
                .as_str()
                .or_else(|| details["exception"]["value"].as_str())
                .or_else(|| details["text"].as_str())
                .unwrap_or("browser script failed")
                .to_owned();
            return fail(message);
        }
        Ok(result["result"]["value"].clone())
    }

    pub(crate) async fn eval(&self, expression: &str) -> BrowserResult<Value> {
        self.evaluate(expression, Duration::from_secs(180)).await
    }

    pub(crate) async fn insert_text(&self, text: &str) -> BrowserResult<()> {
        self.browser
            .cdp
            .call(
                "Input.insertText",
                json!({"text": text}),
                Some(&self.session_id),
            )
            .await?;
        Ok(())
    }

    pub(crate) async fn press_enter(&self) -> BrowserResult<()> {
        for event in [
            json!({"type":"rawKeyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}),
            json!({"type":"char","text":"\r","key":"Enter","code":"Enter","windowsVirtualKeyCode":13}),
            json!({"type":"keyUp","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"nativeVirtualKeyCode":13}),
        ] {
            let _ = self
                .browser
                .cdp
                .call("Input.dispatchKeyEvent", event, Some(&self.session_id))
                .await;
        }
        Ok(())
    }

    pub(crate) async fn press_key(&self, key: &str, code: &str, virtual_key: i64) -> BrowserResult<()> {
        for event in [
            json!({"type":"rawKeyDown","key":key,"code":code,"windowsVirtualKeyCode":virtual_key,"nativeVirtualKeyCode":virtual_key}),
            json!({"type":"keyUp","key":key,"code":code,"windowsVirtualKeyCode":virtual_key,"nativeVirtualKeyCode":virtual_key}),
        ] {
            self.browser
                .cdp
                .call("Input.dispatchKeyEvent", event, Some(&self.session_id))
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn url(&self) -> String {
        self.evaluate("location.href", Duration::from_secs(10))
            .await
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    /// Reads `window.localStorage` entries for the requested names.
    pub(crate) async fn local_storage(&self, names: &[String]) -> BrowserResult<HashMap<String, String>> {
        let wanted = serde_json::to_string(names).map_err(|_| failure("browser script failed"))?;
        let script = format!(
            "(() => {{ const names = {wanted}; const out = {{}}; \
             for (const name of names) {{ const value = window.localStorage?.getItem(name); \
             if (value) out[name] = value; }} return out; }})()"
        );
        let value = self.evaluate(&script, Duration::from_secs(10)).await?;
        let mut out = HashMap::new();
        if let Some(map) = value.as_object() {
            for (name, value) in map {
                if let Some(text) = value.as_str() {
                    out.insert(name.clone(), text.to_owned());
                }
            }
        }
        Ok(out)
    }

    pub(crate) async fn close(&self) {
        let _ = self
            .browser
            .cdp
            .command(
                "Target.closeTarget",
                json!({"targetId": self.target_id}),
                None,
                Duration::from_secs(5),
            )
            .await;
    }
}

impl Browser {
    pub(crate) async fn new_context(self: &Arc<Self>, user_agent: Option<&str>) -> BrowserResult<Context> {
        let created = self
            .cdp
            .call("Target.createBrowserContext", json!({"disposeOnDetach": true}), None)
            .await?;
        let context_id = created["browserContextId"]
            .as_str()
            .ok_or_else(|| failure("browser context failed"))?
            .to_owned();
        let target = self
            .cdp
            .call(
                "Target.createTarget",
                json!({"url": "about:blank", "browserContextId": context_id}),
                None,
            )
            .await?;
        let target_id = target["targetId"]
            .as_str()
            .ok_or_else(|| failure("browser page failed"))?
            .to_owned();
        let attached = self
            .cdp
            .call(
                "Target.attachToTarget",
                json!({"targetId": target_id, "flatten": true}),
                None,
            )
            .await?;
        let session_id = attached["sessionId"]
            .as_str()
            .ok_or_else(|| failure("browser session failed"))?
            .to_owned();
        self.cdp.call("Page.enable", json!({}), Some(&session_id)).await?;
        self.cdp.call("Network.enable", json!({}), Some(&session_id)).await?;
        let _ = self
            .cdp
            .call(
                "Emulation.setDeviceMetricsOverride",
                json!({"width": 1280, "height": 720, "deviceScaleFactor": 1, "mobile": false}),
                Some(&session_id),
            )
            .await;
        if let Some(user_agent) = user_agent {
            let _ = self
                .cdp
                .call(
                    "Emulation.setUserAgentOverride",
                    json!({"userAgent": user_agent}),
                    Some(&session_id),
                )
                .await;
        }
        Ok(Context {
            browser: self.clone(),
            context_id,
            target_id,
            session_id,
        })
    }

    /// Page targets of the browser (the login flow reuses the default tab).
    pub(crate) async fn targets(&self) -> BrowserResult<Vec<TargetInfo>> {
        let result = self.cdp.call("Target.getTargets", json!({}), None).await?;
        Ok(result["targetInfos"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(TargetInfo {
                            id: item["targetId"].as_str()?.to_owned(),
                            kind: item["type"].as_str().unwrap_or_default().to_owned(),
                            url: item["url"].as_str().unwrap_or_default().to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Attaches to an existing target without creating a browser context.
    pub(crate) async fn attach(self: &Arc<Self>, target_id: &str) -> BrowserResult<Page> {
        let attached = self
            .cdp
            .call(
                "Target.attachToTarget",
                json!({"targetId": target_id, "flatten": true}),
                None,
            )
            .await?;
        let session_id = attached["sessionId"]
            .as_str()
            .ok_or_else(|| failure("browser session failed"))?
            .to_owned();
        let _ = self.cdp.call("Page.enable", json!({}), Some(&session_id)).await;
        let _ = self.cdp.call("Network.enable", json!({}), Some(&session_id)).await;
        Ok(Page {
            browser: self.clone(),
            target_id: target_id.to_owned(),
            session_id,
        })
    }

    pub(crate) async fn cookies(&self) -> BrowserResult<Vec<CookieInfo>> {
        let result = self.cdp.call("Storage.getCookies", json!({}), None).await?;
        Ok(result["cookies"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(CookieInfo {
                            name: item["name"].as_str()?.to_owned(),
                            value: item["value"].as_str()?.to_owned(),
                            domain: item["domain"].as_str().unwrap_or_default().to_owned(),
                            path: item["path"].as_str().unwrap_or("/").to_owned(),
                            secure: item["secure"] == Value::Bool(true),
                            http_only: item["httpOnly"] == Value::Bool(true),
                            same_site: item["sameSite"].as_str().map(str::to_owned),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub(crate) async fn close(&self) {
        let _ = self
            .cdp
            .command("Browser.close", json!({}), None, Duration::from_secs(2))
            .await;
        if let Ok(mut guard) = self.child.lock()
            && let Some(mut child) = guard.take()
        {
            let _ = child.start_kill();
        }
        if self.owns_dir {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.child.lock()
            && let Some(mut child) = guard.take()
        {
            let _ = child.start_kill();
        }
        if self.owns_dir {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

fn chrome_candidates() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push_env = |key: &str| {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                let path = PathBuf::from(trimmed);
                if path.exists() {
                    out.push(path);
                }
            }
        }
    };
    push_env("NINEROUTER_BROWSER_BIN");
    push_env("CHROME_PATH");
    push_env("CHATGPT_WEB_CHROME_PATH");
    for path in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ] {
        if Path::new(path).exists() {
            out.push(PathBuf::from(path));
        }
    }
    for (env_key, suffix) in [
        ("PROGRAMFILES", "Google\\Chrome\\Application\\chrome.exe"),
        ("PROGRAMFILES(X86)", "Google\\Chrome\\Application\\chrome.exe"),
        ("LOCALAPPDATA", "Google\\Chrome\\Application\\chrome.exe"),
    ] {
        if let Ok(base) = std::env::var(env_key) {
            let path = PathBuf::from(base).join(suffix);
            if path.exists() {
                out.push(path);
            }
        }
    }
    let mut caches: Vec<PathBuf> = Vec::new();
    if let Ok(custom) = std::env::var("PLAYWRIGHT_BROWSERS_PATH")
        && !custom.trim().is_empty()
        && custom != "0"
    {
        caches.push(PathBuf::from(custom));
    }
    if let Ok(home) = std::env::var("HOME") {
        caches.push(PathBuf::from(&home).join("Library/Caches/ms-playwright"));
        caches.push(PathBuf::from(&home).join(".cache/ms-playwright"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        caches.push(PathBuf::from(local).join("ms-playwright"));
    }
    for cache in caches {
        let Ok(entries) = std::fs::read_dir(&cache) else { continue };
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("chromium-"))
            })
            .collect();
        dirs.sort();
        dirs.reverse();
        for dir in dirs {
            for relative in [
                "chrome-linux/chrome",
                "chrome-linux64/chrome",
                "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
                "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
                "chrome-win/chrome.exe",
                "chrome-win64/chrome.exe",
            ] {
                let candidate = dir.join(relative);
                if candidate.exists() {
                    out.push(candidate);
                    break;
                }
            }
        }
    }
    let mut seen = HashSet::new();
    out.retain(|path| seen.insert(path.clone()));
    out
}

async fn launch_one(
    executable: &Path,
    headless: bool,
    profile: Option<&Path>,
    extra: &[String],
) -> BrowserResult<Arc<Browser>> {
    let (dir, owns_dir) = match profile {
        Some(dir) => (dir.to_path_buf(), false),
        None => (
            std::env::temp_dir().join(format!("router9-chrome-{}", uuid::Uuid::new_v4().simple())),
            true,
        ),
    };
    std::fs::create_dir_all(&dir).map_err(|_| failure("browser launch failed"))?;
    let mut command = Command::new(executable);
    if headless {
        command.arg("--headless=new");
    }
    command
        .arg("--no-sandbox")
        .arg("--disable-dev-shm-usage")
        .arg("--disable-gpu")
        .arg("--disable-blink-features=AutomationControlled")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--remote-debugging-port=0")
        .arg(format!("--user-data-dir={}", dir.display()))
        .args(extra)
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| failure(format!("browser launch failed: {error}")))?;
    let port_file = dir.join("DevToolsActivePort");
    let started = Instant::now();
    let mut endpoint: Option<(u16, String)> = None;
    while started.elapsed() < Duration::from_secs(15) {
        if let Ok(content) = std::fs::read_to_string(&port_file) {
            let mut lines = content.lines();
            let port = lines.next().and_then(|line| line.trim().parse::<u16>().ok());
            let path = lines.next().map(|line| line.trim().to_owned());
            if let (Some(port), Some(path)) = (port, path)
                && !path.is_empty()
            {
                endpoint = Some((port, path));
                break;
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            if owns_dir {
                let _ = std::fs::remove_dir_all(&dir);
            }
            return fail(format!("browser launch failed: exited with {status}"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let Some((port, path)) = endpoint else {
        let _ = child.start_kill();
        if owns_dir {
            let _ = std::fs::remove_dir_all(&dir);
        }
        return fail("browser launch failed: DevToolsActivePort not created");
    };
    let (reader, write_half) = match connect_ws("127.0.0.1", port, &path).await {
        Ok(parts) => parts,
        Err(error) => {
            let _ = child.start_kill();
            if owns_dir {
                let _ = std::fs::remove_dir_all(&dir);
            }
            return Err(error);
        }
    };
    let writer = Arc::new(Mutex::new(write_half));
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    spawn_reader(reader, writer.clone(), pending.clone());
    let cdp = Arc::new(Cdp {
        next: AtomicU64::new(0),
        pending,
        writer,
    });
    Ok(Arc::new(Browser {
        cdp,
        child: std::sync::Mutex::new(Some(child)),
        dir,
        owns_dir,
    }))
}

pub(crate) async fn launch(headless: bool) -> BrowserResult<Arc<Browser>> {
    launch_with(headless, None, &[]).await
}

/// Launches Chrome with extra command-line flags (proxy, window sizing).
pub(crate) async fn launch_args(headless: bool, extra: &[String]) -> BrowserResult<Arc<Browser>> {
    launch_with(headless, None, extra).await
}

/// Launches Chrome from an explicit executable when one is configured.
pub(crate) async fn launch_exec(
    headless: bool,
    executable: Option<&str>,
    extra: &[String],
) -> BrowserResult<Arc<Browser>> {
    if let Some(executable) = executable.map(str::trim).filter(|path| !path.is_empty()) {
        let path = Path::new(executable);
        if path.exists() {
            return launch_one(path, headless, None, extra).await;
        }
    }
    launch_with(headless, None, extra).await
}

/// Launches Chrome on a caller-owned profile directory (persistent login profile).
pub(crate) async fn launch_profile(headless: bool, dir: &Path) -> BrowserResult<Arc<Browser>> {
    launch_with(headless, Some(dir), &[]).await
}

async fn launch_with(headless: bool, profile: Option<&Path>, extra: &[String]) -> BrowserResult<Arc<Browser>> {
    let candidates = chrome_candidates();
    if candidates.is_empty() {
        return fail("browser launch failed: Executable doesn't exist — install Chrome/Chromium, set NINEROUTER_BROWSER_BIN or CHROME_PATH");
    }
    let mut last = String::from("browser launch failed");
    for executable in candidates {
        match launch_one(&executable, headless, profile, extra).await {
            Ok(browser) => return Ok(browser),
            Err(error) => last = error.message,
        }
    }
    fail(last)
}

// ─── Playwright-shaped helpers shared by the web executors ──────────────────

#[derive(Clone, Debug)]
pub(crate) struct PwCookie {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) domain: String,
    pub(crate) path: String,
    pub(crate) secure: bool,
}

const COOKIE_ATTRIBUTES: [&str; 7] = ["path", "domain", "expires", "max-age", "secure", "httponly", "samesite"];

/// Mirrors `toPlaywrightCookies` in webCookieAuth.js.
pub(crate) fn playwright_cookies(raw: &str, default_domain: &str) -> Vec<PwCookie> {
    let bare = default_domain.strip_prefix('.').unwrap_or(default_domain);
    let mut entries = Vec::new();
    for part in raw.split(';') {
        let Some((name, value)) = part.trim().split_once('=') else {
            continue;
        };
        let (name, value) = (name.trim(), value.trim());
        if name.is_empty() || value.is_empty() {
            continue;
        }
        if COOKIE_ATTRIBUTES.contains(&name.to_lowercase().as_str()) {
            continue;
        }
        let domain = if name.starts_with("__Host-") { bare } else { default_domain };
        entries.push(PwCookie {
            name: name.to_owned(),
            value: value.to_owned(),
            domain: domain.to_owned(),
            path: "/".into(),
            secure: true,
        });
    }
    entries
}

impl From<PwCookie> for Cookie {
    fn from(cookie: PwCookie) -> Self {
        Self {
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path,
            secure: cookie.secure,
            http_only: false,
            same_site: None,
        }
    }
}

fn json_literal(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
}

impl Page {
    /// Waits until `selector` matches at least one element (Playwright waitForSelector).
    pub(crate) async fn wait_for_selector(&self, selector: &str, timeout_ms: u64) -> BrowserResult<()> {
        let script = format!(
            "(() => document.querySelectorAll({}).length)()",
            json_literal(selector)
        );
        let started = Instant::now();
        let deadline = Duration::from_millis(timeout_ms);
        loop {
            let count = self
                .evaluate(&script, Duration::from_secs(10))
                .await
                .ok()
                .and_then(|value| value.as_u64())
                .unwrap_or(0);
            if count > 0 {
                return Ok(());
            }
            if started.elapsed() >= deadline {
                return fail(format!("page.waitForSelector: Timeout {timeout_ms}ms exceeded"));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub(crate) async fn count(&self, selector: &str) -> u64 {
        let script = format!(
            "(() => document.querySelectorAll({}).length)()",
            json_literal(selector)
        );
        self.evaluate(&script, Duration::from_secs(10))
            .await
            .ok()
            .and_then(|value| value.as_u64())
            .unwrap_or(0)
    }

    /// Clicks the first match; returns false when the selector matches nothing.
    pub(crate) async fn click(&self, selector: &str) -> bool {
        let script = format!(
            "(() => {{ const el = document.querySelector({}); if (!el) return false; el.click(); return true; }})()",
            json_literal(selector)
        );
        self.evaluate(&script, Duration::from_secs(10))
            .await
            .ok()
            .map(|value| value == Value::Bool(true))
            .unwrap_or(false)
    }

    pub(crate) async fn text_content(&self, selector: &str) -> Option<String> {
        let script = format!(
            "(() => {{ const el = document.querySelector({}); return el ? (el.innerText ?? el.textContent ?? '') : null; }})()",
            json_literal(selector)
        );
        self.evaluate(&script, Duration::from_secs(10))
            .await
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
    }

    pub(crate) async fn body_text(&self, limit: usize) -> String {
        let script = format!(
            "(() => (document.body?.innerText ?? '').slice(0, {limit}))()"
        );
        self.evaluate(&script, Duration::from_secs(10))
            .await
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default()
    }
}
