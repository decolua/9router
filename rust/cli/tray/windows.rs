use std::{
    fs, io,
    io::Write,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0},
    System::{
        Com::CoTaskMemFree,
        Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
    },
    UI::Shell::{FOLDERID_Startup, SHGetKnownFolderPath},
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
pub(super) struct Guard(HANDLE);
impl Drop for Guard {
    fn drop(&mut self) {
        // SAFETY: Only the acquiring event-loop thread holds the owned mutex.
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}
pub(super) fn acquire() -> io::Result<Guard> {
    const HANDOFF_MS: u32 = 2500;
    // SAFETY: The name is terminated and the handle is closed on either path.
    unsafe {
        let handle = CreateMutexW(
            std::ptr::null(),
            0,
            wide(r"Local\9Router.Rust.Tray").as_ptr(),
        );
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        match WaitForSingleObject(handle, HANDOFF_MS) {
            WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Guard(handle)),
            _ => {
                CloseHandle(handle);
                Err(io::Error::other("Tray already active"))
            }
        }
    }
}
fn startup() -> io::Result<PathBuf> {
    let mut ptr = std::ptr::null_mut();
    // SAFETY: The shell returns a terminated UTF-16 path allocated by COM.
    let path = unsafe {
        let status = SHGetKnownFolderPath(&FOLDERID_Startup, 0, std::ptr::null_mut(), &mut ptr);
        if status < 0 || ptr.is_null() {
            CoTaskMemFree(ptr.cast());
            return Err(io::Error::other("Startup unavailable"));
        }
        let mut len = 0;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let value = String::from_utf16(std::slice::from_raw_parts(ptr, len));
        CoTaskMemFree(ptr.cast());
        value.map_err(io::Error::other)?
    };
    if !local_path(&path) {
        return Err(io::Error::other("Invalid startup location"));
    }
    let dir = PathBuf::from(path);
    for part in dir.ancestors() {
        let meta = part.symlink_metadata()?;
        if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("Unsafe startup location"));
        }
    }
    Ok(dir.join("9router.vbs"))
}
fn local_path(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() > 3
        && b[0].is_ascii_alphabetic()
        && &b[1..3] == b":\\"
        && !value.contains(['%', '"', '/'])
        && !value.chars().any(char::is_control)
        && !value[3..].split('\\').any(|s| {
            s.is_empty() || s == "." || s == ".." || s.contains(':') || s.ends_with([' ', '.'])
        })
}
const HEADER: &str = "Set WshShell = CreateObject(\"WScript.Shell\")";
fn legacy(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let Some(args) = text
        .strip_prefix(HEADER)
        .and_then(|s| s.strip_prefix("\nWshShell.Run \"\"\""))
        .and_then(|s| s.strip_suffix("\"\" --tray --skip-update\", 0, False\n"))
    else {
        return false;
    };
    let Some((node, script)) = args.split_once("\"\" \"\"") else {
        return false;
    };
    local_path(node)
        && local_path(script)
        && node.ends_with(r"\node.exe")
        && script.ends_with(r"\node_modules\9router\cli.js")
}
#[derive(PartialEq)]
pub(super) struct LoginEntry {
    path: PathBuf,
    body: Vec<u8>,
    old: Option<Vec<u8>>,
}
impl LoginEntry {
    fn inspect() -> io::Result<Self> {
        let exe = std::env::current_exe()?;
        let exe = exe
            .to_str()
            .ok_or_else(|| io::Error::other("Invalid application path"))?
            .trim_start_matches(r"\\?\")
            .to_owned();
        if !local_path(&exe) || !Path::new(&exe).is_file() {
            return Err(io::Error::other("Invalid application"));
        }
        let path = startup()?;
        let body: Vec<u8> = format!(
            "\u{feff}{HEADER}\r\nWshShell.Run \"\"\"{exe}\"\" --tray --skip-update\", 0, False\r\n"
        )
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
        let old = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
            Ok(m) if m.is_file() && m.file_attributes() & 0x400 == 0 && m.len() <= 16384 => {
                let b = fs::read(&path)?;
                if b != body && !legacy(&b) {
                    return Err(io::Error::other("Unrecognized Startup entry"));
                }
                Some(b)
            }
            _ => return Err(io::Error::other("Unsafe Startup entry")),
        };
        Ok(Self {
            path,
            body,
            old,
        })
    }
    fn write_entry(&self) -> io::Result<()> {
        if self.old.as_ref().is_some_and(|old| old == &self.body) {
            return Ok(());
        }
        let mut tmp = tempfile::NamedTempFile::new_in(
            self.path
                .parent()
                .ok_or_else(|| io::Error::other("Missing Startup folder"))?,
        )?;
        tmp.write_all(&self.body)?;
        tmp.as_file().sync_all()?;
        if let Some(old) = &self.old {
            let backup = self
                .path
                .with_extension(format!("{}.node-backup", uuid::Uuid::new_v4()));
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(backup)?;
            file.write_all(old)?;
            file.sync_all()?;
            if Self::inspect()? != *self {
                return Err(io::Error::other("Startup changed"));
            }
            tmp.persist(&self.path).map_err(|e| e.error)?;
        } else {
            tmp.persist_noclobber(&self.path).map_err(|e| e.error)?;
        }
        Ok(())
    }

    pub(super) async fn menu() -> (&'static str, bool) {
        match Self::inspect() {
            Err(_) => ("Enable Auto-start", false),
            Ok(entry) if entry.old.is_some() => ("✓ Auto-start Enabled", true),
            Ok(_) => ("Enable Auto-start", true),
        }
    }

    pub(super) async fn enable() -> io::Result<()> {
        Self::inspect()?.write_entry()
    }

    pub(super) async fn toggle() -> io::Result<()> {
        let entry = Self::inspect()?;
        if entry.old.is_some() {
            return match fs::remove_file(entry.path) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            };
        }
        entry.write_entry()
    }
}
