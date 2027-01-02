use super::{FlowError, Url, Value, base64url, device, json, nonce, set_expiry};
use reqwest::{Client, RequestBuilder};
use ring::digest::{SHA256, digest};
use std::time::Duration;

pub(super) const CN: &str = "minimax-code";
pub(super) const GLOBAL: &str = "minimax-code-global";
const CLIENT: &str = "mcode-public";
const SCOPE: &str = "agent.default";
const AUDIENCE: &str = "agent-backend";
const TIMEOUT: Duration = Duration::from_secs(30);
const SIGN_IN_SECONDS: u64 = 600;
const TOKEN_SECONDS: i64 = 3600;
const EPOCH_MS: u64 = 1_000_000_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Site {
    China,
    Global,
}

pub(super) struct Proof {
    verifier: String,
    by_user: bool,
}

impl Site {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::China => CN,
            Self::Global => GLOBAL,
        }
    }

    fn origin(self) -> &'static str {
        match self {
            Self::China => "https://account.minimax.cn",
            Self::Global => "https://account.minimax.io",
        }
    }

    fn token(self, client: &Client) -> RequestBuilder {
        client
            .post(format!("{}/oauth2/token", self.origin()))
            .timeout(TIMEOUT)
    }

    pub(super) fn refresh(self, client: &Client, token: &str) -> RequestBuilder {
        self.token(client).form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", token),
            ("client_id", CLIENT),
            ("scope", SCOPE),
            ("audience", AUDIENCE),
        ])
    }

    pub(super) fn start(self, client: &Client) -> Result<(RequestBuilder, Proof), FlowError> {
        let verifier = nonce()?;
        let challenge = base64url(digest(&SHA256, verifier.as_bytes()).as_ref());
        let request = client
            .post(format!("{}/oauth2/device/code", self.origin()))
            .timeout(TIMEOUT)
            .form(&[
                ("client_id", CLIENT),
                ("scope", SCOPE),
                ("audience", AUDIENCE),
                ("code_challenge", challenge.as_str()),
                ("code_challenge_method", "S256"),
            ]);
        Ok((
            request,
            Proof {
                verifier,
                by_user: false,
            },
        ))
    }

    pub(super) fn normalize(self, body: &mut Value, proof: &mut Proof) -> Result<(), FlowError> {
        let user = device::secret(&body["user_code"])?;
        let code = match &body["device_code"] {
            Value::Null => None,
            Value::String(s) if s.trim().is_empty() => None,
            v => Some(device::secret(v)?),
        };
        proof.by_user = code.is_none();
        let raw = [
            "verification_uri_complete",
            "verification_uri",
            "verification_url",
        ]
        .iter()
        .filter_map(|k| body[*k].as_str().map(str::trim))
        .find(|s| !s.is_empty())
        .ok_or(FlowError::Upstream)?;
        let uri = Url::parse(raw).map_err(|_| FlowError::Upstream)?;
        if uri.origin().ascii_serialization() != self.origin()
            || uri.scheme() != "https"
            || !uri.username().is_empty()
            || uri.password().is_some()
            || uri.fragment().is_some()
            || code.is_some_and(|s| s == user || raw.contains(s))
            || raw.contains(proof.verifier.as_str())
            || uri.query_pairs().any(|(key, value)| {
                !matches!(key.as_ref(), "user_code" | "userCode" | "code") || value != user
            })
        {
            return Err(FlowError::Upstream);
        }
        let positive = |k: &str| body[k].as_u64().filter(|v| *v > 0);
        let ttl = match (positive("expires_in"), positive("expired_in")) {
            (Some(seconds), _) => seconds,
            (_, Some(ms)) if ms >= EPOCH_MS => ms
                .saturating_sub(chrono::Utc::now().timestamp_millis() as u64)
                .div_ceil(1000),
            (_, Some(seconds)) => seconds,
            _ => SIGN_IN_SECONDS,
        };
        let interval = positive("interval").map(|n| {
            if proof.by_user && n >= 60 {
                (n.saturating_add(500) / 1000).max(1)
            } else {
                n
            }
        });
        *body = json!({"user_code":user, "device_code":code.unwrap_or(user),
            "verification_uri":uri.as_str(), "expires_in":ttl});
        if let Some(seconds) = interval {
            body["interval"] = json!(seconds);
        }
        Ok(())
    }

    pub(super) fn poll(self, client: &Client, code: &str, proof: &Proof) -> RequestBuilder {
        let mut fields = device::grant(CLIENT, code).to_vec();
        if proof.by_user {
            for (name, _) in &mut fields {
                if *name == "device_code" {
                    *name = "user_code";
                }
            }
        }
        fields.push(("code_verifier", proof.verifier.as_str()));
        self.token(client).form(&fields)
    }
}

pub(super) fn normalize_status(body: &mut Value) -> Result<(), FlowError> {
    let Some(status) = body.get("status") else {
        return Ok(());
    };
    let reason = match status.as_str().map(str::trim) {
        Some("pending") => "authorization_pending",
        Some("slow_down") => "slow_down",
        Some("denied" | "access_denied") => "access_denied",
        Some("expired" | "expired_token") => "expired_token",
        _ => return Err(FlowError::Upstream),
    };
    let interval = body["interval"].as_u64();
    *body = json!({"error":reason, "interval":interval});
    Ok(())
}

pub(super) fn credentials(site: Site, access: &str, result: &Value) -> Result<Value, FlowError> {
    let mut data = json!({"provider":site.name(), "authType":"oauth", "allowOverwrite":false,
        "testStatus":"active", "accessToken":access});
    if !result["refresh_token"].is_null() && result["refresh_token"] != "" {
        data["refreshToken"] = json!(device::secret(&result["refresh_token"])?);
    }
    let seconds = result["expires_in"]
        .as_i64()
        .filter(|s| *s > 0)
        .unwrap_or(TOKEN_SECONDS);
    set_expiry(&mut data, Some(seconds), chrono::Utc::now())?;
    Ok(data)
}


pub(crate) fn desktop_dir() -> Option<std::path::PathBuf> {
    let path = match std::env::var_os("MINIMAX_DESKTOP_DATA_DIR") {
        Some(s) if !s.is_empty() => std::path::PathBuf::from(s),
        _ => std::env::home_dir()?.join(".minimax"),
    };
    (path.is_absolute() && path.to_str().is_some()).then_some(path)
}

#[cfg(unix)]
async fn broker_request(dir: &std::path::Path, lease: bool) -> Option<Value> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use tokio::io::AsyncReadExt;
    unsafe extern "C" { fn geteuid() -> u32; }
    // SAFETY: geteuid has no arguments and only reads the process identity.
    let uid = unsafe { geteuid() };
    if uid == 0 || desktop_dir()?.as_path() != dir { return None; }
    let run = dir.join("run");
    for path in run.ancestors() {
        let m = tokio::fs::symlink_metadata(path).await.ok()?;
        if !m.is_dir() || ![0,uid].contains(&m.uid()) || m.mode() & 0o022 != 0 { return None; }
    }
    let socket = run.join("mcode-auth-lease-v1.sock");
    let m = tokio::fs::symlink_metadata(&socket).await.ok()?;
    if !m.file_type().is_socket() || m.uid() != uid { return None; }
    let stream = tokio::net::UnixStream::connect(socket).await.ok()?;
    if stream.peer_cred().ok()?.uid() != uid { return None; }
    let cap = run.join("mcode-auth-lease-v1.cap");
    let m = tokio::fs::symlink_metadata(&cap).await.ok()?;
    if !m.is_file() || m.nlink()!=1 || m.uid()!=uid || m.mode() & 0o077 != 0 || m.len()>128 { return None; }
    let file = tokio::fs::File::open(cap).await.ok()?;
    let actual = file.metadata().await.ok()?;
    if (actual.dev(),actual.ino()) != (m.dev(),m.ino()) { return None; }
    let mut key = String::new();
    file.take(129).read_to_string(&mut key).await.ok()?;
    broker_exchange(stream, dir, lease, &key).await
}

#[cfg(windows)]
async fn broker_request(dir: &std::path::Path, lease: bool) -> Option<Value> {
    use sha2::{Digest, Sha256};
    use std::os::windows::{fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle};
    use tokio::net::windows::named_pipe::ClientOptions;
    use std::path::{Component, Prefix};
    if desktop_dir()?.as_path() != dir || !matches!(dir.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        || dir.components().any(|c| matches!(c, Component::ParentDir)) { return None; }
    let run = dir.join("run");
    const REPARSE: u32 = 0x400;
    for path in run.ancestors() {
        let m = tokio::fs::symlink_metadata(path).await.ok()?;
        if !m.is_dir() || m.file_attributes() & REPARSE != 0 { return None; }
    }
    let canonical = dir.components().collect::<std::path::PathBuf>();
    let name = canonical.to_str()?.replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let pipe_hash = format!("{:x}", Sha256::digest(name.as_bytes()));
    let pipe = format!(r"\\.\pipe\mcode-auth-lease-{}", &pipe_hash[..16]);
    const SECURITY_IDENTIFICATION: u32 = 0x10000;
    let stream = ClientOptions::new().security_qos_flags(SECURITY_IDENTIFICATION).open(pipe).ok()?;
    let cap = run.join("mcode-auth-lease-v1.cap");
    let handle = std::fs::OpenOptions::new().read(true).share_mode(1)
        .custom_flags(0x0020_0000).open(cap).ok()?;
    let m = handle.metadata().ok()?;
    if !m.is_file() || m.file_attributes() & REPARSE != 0 || m.len() > 128
        || !same_broker_user(stream.as_raw_handle(), handle.as_raw_handle()) { return None; }
    let mut key = String::new();
    use std::io::Read;
    handle.take(129).read_to_string(&mut key).ok()?;
    broker_exchange(stream, dir, lease, &key).await
}

#[cfg(windows)]
fn same_broker_user(pipe: std::os::windows::io::RawHandle, file: std::os::windows::io::RawHandle) -> bool {
    use std::os::windows::io::{RawHandle as Handle, FromRawHandle, OwnedHandle, AsRawHandle};
    use std::ptr::null_mut;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetNamedPipeServerProcessId(pipe: Handle, pid: *mut u32) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn GetCurrentProcess() -> Handle;
        fn LocalFree(memory: Handle) -> Handle;
    }
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
        fn GetTokenInformation(token: Handle, class: u32, buffer: Handle, size: u32, needed: *mut u32) -> i32;
        fn EqualSid(a: Handle, b: Handle) -> i32;
        fn GetSecurityInfo(handle: Handle, kind: u32, flags: u32, owner: *mut Handle, group: *mut Handle,
            dacl: *mut Handle, sacl: *mut Handle, desc: *mut Handle) -> u32;
    }
    fn user(process: Handle, storage: &mut [usize; 64]) -> Option<Handle> {
        let mut token = null_mut();
        let mut needed = 0;
        // SAFETY: TOKEN_USER starts with a SID pointer backed by the caller's aligned storage.
        unsafe {
            if OpenProcessToken(process, 8, &mut token) == 0 { return None; }
            let token = OwnedHandle::from_raw_handle(token);
            if GetTokenInformation(token.as_raw_handle(), 1, storage.as_mut_ptr().cast(),
                std::mem::size_of_val(storage) as u32, &mut needed) == 0 { return None; }
            Some(*storage.as_ptr().cast::<Handle>())
        }
    }
    let (mut pid, mut mine, mut theirs) = (0, [0usize; 64], [0usize; 64]);
    // SAFETY: handles remain live during SID comparison; each descriptor owns its owner SID.
    unsafe {
        if GetNamedPipeServerProcessId(pipe, &mut pid) == 0 || pid == 0 { return false; }
        let process = OpenProcess(0x1000, 0, pid);
        if process.is_null() { return false; }
        let process = OwnedHandle::from_raw_handle(process);
        let Some(me) = user(GetCurrentProcess(), &mut mine) else { return false };
        let Some(peer) = user(process.as_raw_handle(), &mut theirs) else { return false };
        if me.is_null() || peer.is_null() || EqualSid(me, peer) == 0 { return false; }
        for handle in [file, pipe] {
            let (mut owner, mut desc) = (null_mut(), null_mut());
            if GetSecurityInfo(handle, 1, 1, &mut owner, null_mut(), null_mut(), null_mut(), &mut desc) != 0 { return false; }
            let valid = !owner.is_null() && EqualSid(owner, me) != 0;
            LocalFree(desc);
            if !valid { return false; }
        }
    }
    true
}

#[cfg(any(unix, windows))]
async fn broker_exchange<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    mut stream: S, dir: &std::path::Path, lease: bool, key: &str,
) -> Option<Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    const LIMIT: usize = 64 * 1024;
    let capability = key.trim();
    if capability.len()!=43 || !capability.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'_'|b'-')) { return None; }
    let method = if lease { "lease" } else { "status" };
    let id = format!("9r-{method}-{}",uuid::Uuid::new_v4().simple());
    let mut request = json!({"version":1,"requestId":id,"method":method,"capability":capability});
    if lease { request["minValidityMs"] = json!(300_000); }
    let payload = serde_json::to_vec(&request).ok()?;
    stream.write_u32(payload.len() as u32).await.ok()?;
    stream.write_all(&payload).await.ok()?;
    let len = stream.read_u32().await.ok()? as usize;
    if !(1..=LIMIT).contains(&len) { return None; }
    let mut bytes = vec![0;len];
    stream.read_exact(&mut bytes).await.ok()?;
    let reply: Value = serde_json::from_slice(&bytes).ok()?;
    if reply["ok"] != true || reply["requestId"] != id || reply["version"] != 1 { return None; }
    let result = &reply["result"];
    if lease {
        let token = result["accessToken"].as_str()?;
        if token.is_empty() || token == capability || !token.bytes().all(|b| b.is_ascii_graphic())
            || result["expiresAtMs"].as_i64()? <= chrono::Utc::now().timestamp_millis() { return None; }
        return Some(json!({"accessToken":token,"expiresAtMs":result["expiresAtMs"]}));
    }
    let status = result["status"].as_str().filter(|s| s.len()<=32 && s.bytes().all(|b| b.is_ascii_alphabetic() || matches!(b,b'_'|b'-')))?;
    Some(json!({"found":true,"dataDir":dir,"status":status,"generation":result["generation"].as_u64(),"expiresAtMs":result["expiresAtMs"].as_i64()}))
}

pub(crate) async fn desktop(dir: &std::path::Path, lease: bool) -> Option<Value> {
    #[cfg(any(unix, windows))] {
        let budget = Duration::from_secs(if lease { 10 } else { 5 });
        tokio::time::timeout(budget,broker_request(dir,lease)).await.ok().flatten()
    }
    #[cfg(not(any(unix, windows)))] { let _ = (dir,lease); None }
}

// Serialize concurrent leases for the configured desktop installation only.
static DESKTOP_LEASE: tokio::sync::Mutex<Option<(std::path::PathBuf, Value)>> = tokio::sync::Mutex::const_new(None);

pub(crate) async fn reconnect_desktop(dir: &std::path::Path) -> bool {
    let mut cache = DESKTOP_LEASE.lock().await;
    *cache = None;
    let Some(grant) = desktop(dir, true).await else { return false };
    *cache = Some((dir.to_owned(), grant));
    true
}

fn reusable_lease<'a>(cache: &'a Option<(std::path::PathBuf, Value)>, dir: &std::path::Path) -> Option<&'a str> {
    const MARGIN_MS: i64 = 60_000;
    let (path, grant) = cache.as_ref()?;
    if path != dir || grant["expiresAtMs"].as_i64()? <= chrono::Utc::now().timestamp_millis() + MARGIN_MS {
        return None;
    }
    grant["accessToken"].as_str().filter(|token| !token.is_empty())
}

pub(crate) async fn cached_lease(dir: &std::path::Path) -> Option<String> {
    if desktop_dir()?.as_path() != dir { return None; }
    let cache = DESKTOP_LEASE.lock().await;
    reusable_lease(&cache, dir).map(str::to_owned)
}

pub(crate) async fn leased_token(dir: &std::path::Path, rejected: Option<&str>) -> Option<String> {
    if desktop_dir()?.as_path() != dir { return None; }
    let mut cache = DESKTOP_LEASE.lock().await;
    if let Some(token) = reusable_lease(&cache, dir).filter(|token| Some(*token) != rejected) {
        return Some(token.to_owned());
    }
    *cache = None;
    let grant = desktop(dir, true).await?;
    let token = grant["accessToken"].as_str()?.to_owned();
    if rejected == Some(token.as_str()) { return None; }
    *cache = Some((dir.to_owned(),grant));
    Some(token)
}

pub(crate) async fn invalidate_lease(dir: &std::path::Path, token: &str) {
    let mut cache = DESKTOP_LEASE.lock().await;
    if cache.as_ref().is_some_and(|(path, grant)| path == dir && grant["accessToken"] == token) {
        *cache = None;
    }
}
