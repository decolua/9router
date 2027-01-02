use crate::open_sse::lib::{NetworkPolicy, client, public_proxy_host};
use reqwest::{Response, StatusCode, Url, header::LOCATION};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{io::AsyncWriteExt, time::timeout};
use uuid::Uuid;

const MAX_REDIRECTS: usize = 5;
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const DEADLINE_MS: u64 = 120_000;
const INVALID_URL: &str = "Download failed: invalid video URL";
const TOO_LARGE: &str = "Download failed: video too large";
const WRITE_ERROR: &str = "Download failed: could not write video";

pub(super) struct Download {
    destination: PathBuf,
    deadline: Duration,
    direct: bool,
}

fn check_proxy(direct: bool) -> Result<(), String> {
    if direct { return Ok(()); }
    // CONNECT cannot pin an untrusted target. Do not fall back to a direct request.
    if ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .any(|key| env::var_os(key).is_some_and(|value| !value.is_empty()))
    {
        return Err("Cannot verify video destination through proxy; use --direct-download only if direct HTTPS downloads are permitted".into());
    }
    Ok(())
}

pub(super) fn prepare_public(destination: PathBuf, direct: bool) -> Result<Download, String> {
    check_proxy(direct)?;
    let millis = match env::var("VIDEO_FETCH_TIMEOUT_MS") {
        Ok(value) => value.parse::<u64>().ok().filter(|ms| *ms > 0)
            .ok_or("Invalid video download timeout")?,
        Err(env::VarError::NotPresent) => DEADLINE_MS,
        Err(_) => return Err("Invalid video download timeout".into()),
    };
    let deadline = Duration::from_millis(millis);
    if std::time::Instant::now().checked_add(deadline).is_none() {
        return Err("Invalid video download timeout".into());
    }
    // Probe actual write and no-clobber publication rights without touching the final name.
    let probe = part_path(&destination);
    let raw = private_file(&probe).map_err(|_| WRITE_ERROR)?;
    let part = Part(probe);
    drop(raw);
    let link = part_path(&destination);
    part.publish(&link).map_err(|_| "Cannot publish video in output directory")?;
    drop(Part(link));
    Ok(Download { destination, deadline, direct })
}

fn part_path(destination: &Path) -> PathBuf {
    destination.with_file_name(format!(".{}.part", Uuid::new_v4()))
}

impl Download {
    pub(super) async fn save(self, url: &str) -> Result<(), String> {
        check_proxy(self.direct)?;
        let part = timeout(self.deadline, transfer(url, &self.destination))
            .await
            .map_err(|_| "Download timed out")??;

        // Publish without a cancellation point or a check-then-rename race.
        part.publish(&self.destination).map_err(|error| match error.kind() {
            io::ErrorKind::AlreadyExists => "Download failed: destination already exists".to_owned(),
            _ => "Download failed: could not publish video".to_owned(),
        })
    }
}

async fn fetch(url: &str) -> Result<Response, String> {
    let mut target = Url::parse(url).map_err(|_| INVALID_URL)?;
    for hop in 0..=MAX_REDIRECTS {
        if target.scheme() != "https" || target.domain().is_none() || !public_proxy_host(&target) {
            return Err(INVALID_URL.into());
        }
        let http = client(&target, &NetworkPolicy::default(), false)
            .await
            .map_err(|_| "Download failed: could not verify destination")?;
        let response = http.get(target.clone()).send().await.map_err(|_| "Download failed")?;
        let status = response.status();
        if status == StatusCode::OK {
            return Ok(response);
        }
        if !status.is_redirection() || hop == MAX_REDIRECTS {
            return Err(format!("Download failed: HTTP {}", status.as_u16()));
        }
        let location = response.headers().get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .ok_or(INVALID_URL)?;
        target = target.join(location).map_err(|_| INVALID_URL)?;
    }
    Err(INVALID_URL.into())
}

async fn transfer(url: &str, destination: &Path) -> Result<Part, String> {
    let mut response = fetch(url).await?;
    let expected = response.content_length();
    if expected.is_some_and(|size| size > MAX_BYTES) {
        return Err(TOO_LARGE.into());
    }
    let path = part_path(destination);
    // Create and arm cleanup synchronously so cancellation cannot strand a late open.
    let raw = private_file(&path).map_err(|_| WRITE_ERROR)?;
    let part = Part(path);
    let mut file = tokio::fs::File::from_std(raw);
    let mut written = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| "Download interrupted")? {
        if chunk.len() as u64 > MAX_BYTES - written {
            return Err(TOO_LARGE.into());
        }
        file.write_all(&chunk).await.map_err(|_| WRITE_ERROR)?;
        written += chunk.len() as u64;
    }
    if written == 0 || expected.is_some_and(|size| size != written) {
        return Err("Download failed: incomplete video".into());
    }
    file.flush().await.map_err(|_| WRITE_ERROR)?;
    file.sync_all().await.map_err(|_| WRITE_ERROR)?;
    Ok(part)
}

struct Part(PathBuf);

impl Part {
    fn publish(mut self, destination: &Path) -> io::Result<()> {
        // Use exclusive rename where supported, with a no-clobber fallback.
        let path = tempfile::TempPath::try_from_path(&self.0)?;
        self.0.clear();
        path.persist_noclobber(destination).map_err(|err| err.error)
    }
}

impl Drop for Part {
    fn drop(&mut self) {
        if self.0.as_os_str().is_empty() { return; }
        if let Err(error) = fs::remove_file(&self.0) {
            if error.kind() != io::ErrorKind::NotFound {
                eprintln!("Could not remove temporary video file");
            }
        }
    }
}

#[cfg(unix)]
fn private_file(path: &Path) -> io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(windows)]
fn private_file(path: &Path) -> io::Result<fs::File> {
    use std::{ffi::c_void, os::windows::{ffi::OsStrExt, io::FromRawHandle}, ptr};

    const GENERIC_WRITE: u32 = 0x4000_0000;
    const SHARE_DELETE: u32 = 4;
    const CREATE_NEW: u32 = 1;
    const NORMAL: u32 = 0x80;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            path: *const u16, access: u32, share: u32, attributes: *mut SecurityAttributes,
            disposition: u32, flags: u32, template: *mut c_void,
        ) -> *mut c_void;
    }
    let mut name: Vec<u16> = path.as_os_str().encode_wide().collect();
    if name.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    name.push(0);

    #[repr(C)]
    struct SecurityAttributes {
        length: u32,
        descriptor: *mut c_void,
        inherit: i32,
    }
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text: *const u16, revision: u32, descriptor: *mut *mut c_void, size: *mut u32,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    // Protected DACL: only the owner has access, even under a shared parent directory.
    let owner_only: Vec<u16> = "D:P(A;;FA;;;OW)\0".encode_utf16().collect();
    let mut attributes = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: ptr::null_mut(),
        inherit: 0,
    };
    // SAFETY: the NUL-terminated input and output pointers live through the call.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            owner_only.as_ptr(), 1, &mut attributes.descriptor, ptr::null_mut(),
        )
    } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: both the attributes and the allocated descriptor outlive the synchronous open.
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(), GENERIC_WRITE, SHARE_DELETE, &mut attributes,
            CREATE_NEW, NORMAL, ptr::null_mut(),
        )
    };
    let result = if handle as isize == -1 {
        Err(io::Error::last_os_error())
    } else {
        // SAFETY: CreateFileW returned a fresh, owned handle, transferred exactly once.
        Ok(unsafe { fs::File::from_raw_handle(handle) })
    };
    // SAFETY: the conversion returned one LocalAlloc allocation, no longer in use.
    unsafe { LocalFree(attributes.descriptor) };
    result
}
