use super::{File, MAX_CONFIG_BYTES, Path, io};
#[cfg(unix)]
use std::{
    ffi::CString,
    io::Write,
    os::fd::{AsRawFd, FromRawFd},
    os::raw::{c_char, c_int},
};
#[cfg(windows)]
use std::{
    ffi::{OsStr, c_void},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::PathBuf,
};

// Platform handle to a pinned parent directory and a validated leaf name.
#[cfg(unix)]
type Dir = File;
#[cfg(unix)]
type Name = CString;

#[cfg(unix)]
unsafe extern "C" {
    fn openat(dir: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
    fn mkdirat(dir: c_int, name: *const c_char, mode: u32) -> c_int;
    fn renameat(dir: c_int, name: *const c_char, dest: c_int, target: *const c_char) -> c_int;
    fn unlinkat(dir: c_int, name: *const c_char, flags: c_int) -> c_int;
}

#[cfg(target_vendor = "apple")]
const CREATE: c_int = 1 | 0x200 | 0x800 | 0x100 | 0x1000000;
#[cfg(target_os = "linux")]
const CREATE: c_int = 1 | 0x40 | 0x80 | 0x80000;

#[cfg(unix)]
fn check(rc: c_int) -> io::Result<()> {
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn leaf(name: &str) -> io::Result<Name> {
    Ok(CString::new(name)?)
}

#[cfg(unix)]
fn rename(dir: &Dir, from: &Name, to: &Name) -> io::Result<()> {
    let fd = dir.as_raw_fd();
    check(unsafe { renameat(fd, from.as_ptr(), fd, to.as_ptr()) })
}

// Open each ancestor relative to the previous descriptor, including HOME itself.
#[cfg(unix)]
fn parent(home: &Path, relative: &str, create: bool) -> io::Result<(File, CString)> {
    use std::path::Component;
    let path = Path::new(relative);
    if !home.is_absolute()
        || home.parent().is_none()
        || !path.components().all(|p| matches!(p, Component::Normal(_)))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut dir = File::open("/")?;
    let mut descend = |component: Component<'_>, allow_create: bool| -> io::Result<()> {
        if !matches!(component, Component::Normal(_)) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let name = component
            .as_os_str()
            .to_str()
            .ok_or(io::ErrorKind::InvalidInput)?;
        let open = |dir: &File| -> io::Result<File> {
            #[cfg(target_vendor = "apple")]
            const FLAGS: i32 = 0x100 | 0x1000000 | 0x100000;
            #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
            const FLAGS: i32 = 0x8000 | 0x80000 | 0x4000;
            #[cfg(all(
                target_os = "linux",
                not(any(target_arch = "arm", target_arch = "aarch64"))
            ))]
            const FLAGS: i32 = 0x20000 | 0x80000 | 0x10000;
            let part = CString::new(name)?;
            // SAFETY: live parent descriptor and single terminated component without O_CREAT.
            let fd = unsafe { openat(dir.as_raw_fd(), part.as_ptr(), FLAGS) };
            check(fd)?;
            Ok(unsafe { File::from_raw_fd(fd) })
        };
        dir = match open(&dir) {
            Err(e) if allow_create && e.kind() == io::ErrorKind::NotFound => {
                let part = CString::new(name)?;
                match check(unsafe { mkdirat(dir.as_raw_fd(), part.as_ptr(), 0o700) }) {
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                    result => result?,
                }
                open(&dir)?
            }
            other => other?,
        };
        Ok(())
    };
    for part in home.components().skip(1) {
        descend(part, false)?;
    }
    for part in path
        .parent()
        .ok_or(io::ErrorKind::InvalidInput)?
        .components()
    {
        descend(part, create)?;
    }
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    Ok((dir, CString::new(name)?))
}

#[cfg(unix)]
pub(super) fn lock_parent(home: &Path, path: &str, create: bool) -> io::Result<Option<File>> {
    let (dir, _) = match parent(home, path, create) {
        Err(e) if !create && e.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    dir.try_lock().map_err(io::Error::from)?;
    Ok(Some(dir))
}

// Blocks other Cowork writers across processes; the directory lock needs no new file.
#[cfg(unix)]
pub(super) fn lock_home(home: &Path) -> io::Result<Option<File>> {
    let (dir, _) = match parent(home, ".9router-cowork-lock", false) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    dir.lock()?;
    Ok(Some(dir))
}

#[cfg(windows)]
pub(super) fn load(home: &Path, path: &str) -> io::Result<Option<Vec<u8>>> {
    let snapshot = match PrivateSnapshot::open(home, path) {
        Ok(snapshot) => snapshot,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let bytes = snapshot.bytes()?;
    snapshot.recheck()?;
    Ok(bytes)
}

#[cfg(unix)]
pub(super) use read_config_bytes as load;

pub(super) fn read_config_bytes(home: &Path, path: &str) -> io::Result<Option<Vec<u8>>> {
    read_config_bytes_with_limit(home, path, MAX_CONFIG_BYTES)
}

pub(super) fn read_config_bytes_with_limit(
    home: &Path,
    path: &str,
    limit: u64,
) -> io::Result<Option<Vec<u8>>> {
    match parent(home, path, false) {
        Ok((dir, name)) => read_with_limit(&dir, &name, limit.min(MAX_CONFIG_BYTES)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(unix)]
pub(super) fn managed_mode(home: &Path, relative: &str) -> io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    unsafe extern "C" { fn geteuid() -> u32; }
    let meta = super::open_config(home, relative)?.metadata()?;
    if !meta.is_file() || meta.uid() != unsafe { geteuid() } || meta.nlink() != 1
        || meta.mode() & 0o622 != PRIVATE_MODE {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(meta.mode() & 0o777)
}

#[cfg(unix)]
fn read(dir: &File, name: &CString) -> io::Result<Option<Vec<u8>>> {
    read_with_limit(dir, name, MAX_CONFIG_BYTES)
}

#[cfg(unix)]
fn read_with_limit(dir: &File, name: &CString, limit: u64) -> io::Result<Option<Vec<u8>>> {
    read_entry(dir, name, limit, false)
}

#[cfg(unix)]
const PRIVATE_MODE: u32 = 0o600;

#[cfg(unix)]
fn read_entry(dir: &Dir, name: &Name, limit: u64, writable: bool) -> io::Result<Option<Vec<u8>>> {
    use std::{io::Read, os::unix::fs::MetadataExt};
    #[cfg(target_vendor = "apple")]
    const FLAGS: i32 = 0x100 | 0x4 | 0x1000000;
    #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
    const FLAGS: i32 = 0x8000 | 0x800 | 0x80000;
    #[cfg(all(
        target_os = "linux",
        not(any(target_arch = "arm", target_arch = "aarch64"))
    ))]
    const FLAGS: i32 = 0x20000 | 0x800 | 0x80000;
    const O_RDWR: c_int = 2;
    let flags = if writable { FLAGS | O_RDWR } else { FLAGS };
    let fd = unsafe { openat(dir.as_raw_fd(), name.as_ptr(), flags) };
    if let Err(e) = check(fd) {
        return if e.kind() == io::ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(e)
        };
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if writable {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        // Replacement creates an owner-only file; never grant new owner access, even as root.
        if meta.uid() != unsafe { geteuid() } || meta.mode() & PRIVATE_MODE != PRIVATE_MODE {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(bytes))
}

#[cfg(unix)]
fn replace(dir: &File, name: &CString, bytes: Option<&[u8]>) -> io::Result<()> {
    replace_checked(dir, name, bytes, |_| Ok(()))
}

#[cfg(unix)]
fn replace_checked(
    dir: &File, name: &CString, bytes: Option<&[u8]>, check_pair: impl FnOnce(Option<&File>) -> io::Result<()>,
) -> io::Result<()> {
    let fd = dir.as_raw_fd();
    let Some(bytes) = bytes else {
        check_pair(None)?;
        return check(unsafe { unlinkat(fd, name.as_ptr(), 0) });
    };
    // Recovery must be able to read back every replacement.
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let tmp = CString::new(format!(".9router-{}", uuid::Uuid::new_v4()))?;
    // O_CREAT | O_EXCL refuses existing names, including symlinks.
    let raw = unsafe { openat(fd, tmp.as_ptr(), CREATE, PRIVATE_MODE) };
    check(raw)?;
    let mut file = unsafe { File::from_raw_fd(raw) };
    let result = file
        .write_all(bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| check_pair(Some(&file)))
        .and_then(|_| check(unsafe { renameat(fd, tmp.as_ptr(), fd, name.as_ptr()) }));
    if result.is_err() {
        check(unsafe { unlinkat(fd, tmp.as_ptr(), 0) })?;
    }
    result
}

// Windows backend: std handles only, no extra crates. Every ancestor is opened as
// a reparse-point-aware handle without delete/rename sharing and kept alive, so the
// resolved path cannot be redirected by a symlink, junction or rename mid-operation.
#[cfg(windows)]
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const REPARSE_POINT: u32 = 0x400;
#[cfg(windows)]
const SHARE_READ: u32 = 1;

#[cfg(windows)]
struct Dir {
    path: PathBuf,
    _pins: Vec<File>,
    home_index: usize,
}
#[cfg(windows)]
type Name = String;

// Layout of BY_HANDLE_FILE_INFORMATION; only `links` is read.
#[cfg(windows)]
#[allow(dead_code)]
#[repr(C)]
struct FileInfo {
    attributes: u32,
    times: [u32; 6],
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandle(file: *mut c_void, info: *mut FileInfo) -> i32;
}

#[cfg(windows)]
#[allow(unused_imports)]
pub(super) use windows_write::PrivateSnapshot;

#[cfg(windows)]
fn links(file: &File) -> io::Result<u32> {
    Ok(file_info(file)?.links)
}

#[cfg(windows)]
fn file_info(file: &File) -> io::Result<FileInfo> {
    // SAFETY: all-zero is a valid value for this plain-integer struct.
    let mut info: FileInfo = unsafe { std::mem::zeroed() };
    // SAFETY: the handle stays live and the out-parameter matches the Win32 layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

// Reject stream syntax, separators, device names and names Win32 would normalize.
#[cfg(windows)]
fn valid_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|rest| {
            let mut chars = rest.chars();
            matches!(chars.next(), Some('0'..='9' | '¹' | '²' | '³')) && chars.next().is_none()
        })
    };
    !name.is_empty()
        && !name.ends_with(['.', ' '])
        && !name
            .chars()
            .any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !numbered("COM")
        && !numbered("LPT")
}

#[cfg(windows)]
fn leaf(name: &str) -> io::Result<Name> {
    if !valid_name(name) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(name.to_owned())
}

#[cfg(windows)]
fn open_dir(path: &Path) -> io::Result<File> {
    let handle = File::options()
        .read(true)
        .share_mode(SHARE_READ)
        .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
        .open(path)?;
    let meta = handle.metadata()?;
    if meta.file_attributes() & REPARSE_POINT != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    if !meta.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    Ok(handle)
}

#[cfg(windows)]
fn enter(path: &mut PathBuf, pins: &mut Vec<File>, part: &OsStr) -> io::Result<()> {
    if !part.to_str().is_some_and(valid_name) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    path.push(part);
    pins.push(open_dir(path)?);
    Ok(())
}

// Pin the drive root and every component down to the parent of the leaf.
#[cfg(windows)]
fn parent(home: &Path, relative: &str, create: bool) -> io::Result<(Dir, Name)> {
    use std::path::{Component, Prefix};
    let mut head = home.components();
    let drive = matches!(
        head.next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    );
    if !drive || !matches!(head.next(), Some(Component::RootDir)) || home.parent().is_none() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut parts = relative.split(['/', '\\']);
    let file = leaf(parts.next_back().ok_or(io::ErrorKind::InvalidInput)?)?;
    let mut path: PathBuf = home.components().take(2).collect();
    let mut pins = vec![open_dir(&path)?];
    for part in head {
        let Component::Normal(part) = part else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        enter(&mut path, &mut pins, part)?;
    }
    if !parts.clone().all(valid_name) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let home_index = pins.len() - 1;
    for part in parts {
        match enter(&mut path, &mut pins, OsStr::new(part)) {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                windows_write::check_tree(&pins, home_index)?;
                pins.push(windows_write::create_private_dir(&path, &pins)?);
            }
            result => result?,
        }
    }
    Ok((Dir { path, _pins: pins, home_index }, file))
}

#[cfg(windows)]
fn read_with_limit(dir: &Dir, name: &Name, limit: u64) -> io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    // Open the entry itself (never its target) and validate the pinned handle.
    let file = match File::options()
        .read(true)
        .share_mode(SHARE_READ)
        .custom_flags(OPEN_REPARSE_POINT)
        .open(dir.path.join(name))
    {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if meta.file_attributes() & REPARSE_POINT != 0
        || !meta.is_file()
        || meta.len() > limit
        || links(&file)? != 1
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(bytes))
}

// Windows mutations require protected owner-only ACLs and handle-based replacement.
#[cfg(windows)]
#[allow(dead_code)]
mod windows_write {
    use super::*;
    use std::{
        io::Write,
        mem::{offset_of, size_of},
        os::windows::{ffi::OsStrExt, io::FromRawHandle},
        ptr::{null_mut, read_unaligned},
    };

    type Handle = *mut c_void;
    const TOKEN_USER: u32 = 1;
    const MAX_SID_BYTES: usize = 68;
    const FILE_ALL_ACCESS: u32 = 0x001f_01ff;
    const CREATE_NEW: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const OWNER_AND_DACL: u32 = 1 | 4;
    const PROTECTED_DACL: u16 = 0x1000;
    const FILE_RENAME_INFO: u32 = 3;
    const FILE_DISPOSITION_INFO: u32 = 4;

    #[repr(C)]
    struct TokenUser {
        sid: Handle,
        attributes: u32,
        storage: [u8; MAX_SID_BYTES],
    }

    #[repr(C)]
    struct SecurityAttributes {
        length: u32,
        descriptor: Handle,
        inherit: i32,
    }

    #[repr(C)]
    struct RenameInfo {
        replace: u32,
        root: Handle,
        bytes: u32,
        name: [u16; 1],
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn GetTokenInformation(token: Handle, class: u32, data: Handle, len: u32, used: *mut u32) -> i32;
        fn ConvertSidToStringSidW(sid: Handle, text: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text: *const u16, revision: u32, descriptor: *mut Handle, size: *mut u32,
        ) -> i32;
        fn GetSecurityInfo(
            file: Handle, kind: u32, flags: u32, owner: *mut Handle, group: *mut Handle,
            dacl: *mut Handle, sacl: *mut Handle, descriptor: *mut Handle,
        ) -> u32;
        fn GetSecurityDescriptorControl(descriptor: Handle, control: *mut u16, revision: *mut u32) -> i32;
        fn EqualSid(first: Handle, second: Handle) -> i32;
        fn GetAce(acl: Handle, index: u32, ace: *mut Handle) -> i32;
        fn IsValidAcl(acl: Handle) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(memory: Handle) -> Handle;
        fn CreateFileW(
            path: *const u16, access: u32, share: u32, security: *const SecurityAttributes,
            disposition: u32, flags: u32, template: Handle,
        ) -> Handle;
        fn SetFileInformationByHandle(file: Handle, class: u32, data: Handle, len: u32) -> i32;
    }

    struct Local(Handle);
    impl Drop for Local {
        fn drop(&mut self) {
            // SAFETY: each successful Win32 allocation is owned by one Local.
            unsafe { LocalFree(self.0) };
        }
    }

    fn check(ok: i32) -> io::Result<()> {
        if ok == 0 { return Err(io::Error::last_os_error()); }
        Ok(())
    }

    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let mut value: Vec<_> = path.as_os_str().encode_wide().collect();
        if value.contains(&0) || value.len() >= 32767 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        value.push(0);
        Ok(value)
    }

    fn private_descriptor(user: &mut TokenUser) -> io::Result<Local> {
        let mut used = 0;
        let mut text = null_mut();
        // SAFETY: GetCurrentProcessToken pseudo-handle; the SID stays inside the caller's buffer.
        unsafe {
            check(GetTokenInformation(
                -4isize as Handle, TOKEN_USER, (user as *mut TokenUser).cast(),
                size_of::<TokenUser>() as u32, &mut used,
            ))?;
            check(ConvertSidToStringSidW(user.sid, &mut text))?;
        }
        let _sid = Local(text.cast());
        let mut len = 0;
        // SAFETY: successful conversion returns a terminated wide string owned by _sid.
        while unsafe { *text.add(len) } != 0 { len += 1; }
        let sid = String::from_utf16(unsafe { std::slice::from_raw_parts(text, len) })
            .map_err(|_| io::ErrorKind::InvalidData)?;
        let sddl: Vec<_> = format!("O:{sid}D:P(A;;FA;;;{sid})\0").encode_utf16().collect();
        let mut descriptor = null_mut();
        // SAFETY: terminated SDDL and writable output pointer, revision 1.
        check(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut descriptor, null_mut())
        })?;
        Ok(Local(descriptor))
    }

    fn verify(file: &File, user: &TokenUser) -> io::Result<()> {
        let meta = file.metadata()?;
        if !meta.is_file() || meta.file_attributes() & REPARSE_POINT != 0 || links(file)? != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        verify_acl(file, user)
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateDirectoryW(path: *const u16, security: *const SecurityAttributes) -> i32;
        fn GetFinalPathNameByHandleW(file: Handle, path: *mut u16, len: u32, flags: u32) -> u32;
    }

    fn verify_pins(pins: &[File]) -> io::Result<&File> {
        const VOLUME_NAME_GUID: u32 = 1;
        let root = pins.first().ok_or(io::ErrorKind::InvalidInput)?;
        let mut path = [0u16; 64];
        // SAFETY: the live root handle and writable UTF-16 buffer outlive this call.
        let len = unsafe {
            GetFinalPathNameByHandleW(root.as_raw_handle(), path.as_mut_ptr(), path.len() as u32, VOLUME_NAME_GUID)
        } as usize;
        if len == 0 {
            return Err(io::Error::last_os_error());
        }
        // A substituted drive pointing into a directory is not a volume root.
        if len >= path.len() || !path[..len].ends_with(&[b'}' as u16, b'\\' as u16])
            || path[..len].iter().filter(|&&c| c == b'\\' as u16).count() != 4
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        for pin in pins {
            let meta = pin.metadata()?;
            if !meta.is_dir() || meta.file_attributes() & REPARSE_POINT != 0 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        pins.last().ok_or_else(|| io::ErrorKind::InvalidInput.into())
    }

    pub(super) fn create_private_dir(path: &Path, pins: &[File]) -> io::Result<File> {
        let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
        let descriptor = private_descriptor(&mut user)?;
        let security = SecurityAttributes {
            length: size_of::<SecurityAttributes>() as u32,
            descriptor: descriptor.0,
            inherit: 0,
        };
        let name = wide(path)?;
        verify_acl(verify_pins(pins)?, &user)?;
        // SAFETY: the terminated name and protected descriptor remain live throughout creation.
        check(unsafe { CreateDirectoryW(name.as_ptr(), &security) })?;
        let dir = open_dir(path)?;
        verify_acl(&dir, &user)?;
        Ok(dir)
    }

    pub(super) fn check_tree(pins: &[File], home_index: usize) -> io::Result<()> {
        let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
        let _descriptor = private_descriptor(&mut user)?;
        verify_tree(pins, home_index, &user)
    }

    fn verify_tree(pins: &[File], home_index: usize, user: &TokenUser) -> io::Result<()> {
        verify_pins(pins)?;
        for pin in &pins[home_index..] {
            verify_acl(pin, user)?;
        }
        Ok(())
    }

    fn verify_parent(dir: &Dir, user: &TokenUser) -> io::Result<()> {
        verify_tree(&dir._pins, dir.home_index, user)
    }

    fn verify_acl(file: &File, user: &TokenUser) -> io::Result<()> {
        let (mut owner, mut acl, mut descriptor) = (null_mut(), null_mut(), null_mut());
        // SAFETY: the returned owner and ACL borrow the descriptor until Local drops it.
        let status = unsafe {
            GetSecurityInfo(file.as_raw_handle(), SE_FILE_OBJECT, OWNER_AND_DACL, &mut owner,
                null_mut(), &mut acl, null_mut(), &mut descriptor)
        };
        if status != 0 { return Err(io::Error::from_raw_os_error(status as i32)); }
        let _descriptor = Local(descriptor);
        let (mut control, mut revision, mut ace) = (0, 0, null_mut());
        // SAFETY: validate the ACL before reading AceCount at byte 4 or the sole allow ACE.
        unsafe {
            check(GetSecurityDescriptorControl(descriptor, &mut control, &mut revision))?;
            if owner.is_null() || EqualSid(owner, user.sid) == 0 || control & PROTECTED_DACL == 0
                || acl.is_null() || IsValidAcl(acl) == 0 || *acl.cast::<u16>().add(2) != 1
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            check(GetAce(acl, 0, &mut ace))?;
            let bytes = ace.cast::<u8>();
            // ACCESS_ALLOWED_ACE: type and flags zero, full access, then the user SID.
            if *bytes != 0 || *bytes.add(1) != 0
                || read_unaligned(bytes.add(4).cast::<u32>()) != FILE_ALL_ACCESS
                || EqualSid(bytes.add(8).cast(), user.sid) == 0
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        Ok(())
    }

    fn publish(file: &File, target: &[u16], existing: Option<&File>, user: &TokenUser) -> io::Result<()> {
        const FILE_RENAME_INFO_EX: u32 = 22;
        const REPLACE_IF_EXISTS: u32 = 1;
        const POSIX_SEMANTICS: u32 = 2;
        let bytes = std::mem::size_of_val(target);
        let size = (offset_of!(RenameInfo, name) + bytes).max(size_of::<RenameInfo>());
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let info = storage.as_mut_ptr().cast::<RenameInfo>();
        verify(file, user)?;
        let (class, flags) = if let Some(old) = existing {
            // Keep the exclusive handle open; never retry by parking or unlocking the target.
            verify(old, user)?;
            (FILE_RENAME_INFO_EX, REPLACE_IF_EXISTS | POSIX_SEMANTICS)
        } else {
            (FILE_RENAME_INFO, 0)
        };
        // SAFETY: pointer-aligned zeroed buffer includes the entire variable-length absolute name.
        unsafe {
            (*info).replace = flags;
            (*info).bytes = bytes as u32;
            std::ptr::copy_nonoverlapping(target.as_ptr(), (&raw mut (*info).name).cast(), target.len());
            check(SetFileInformationByHandle(file.as_raw_handle(), class, info.cast(), size as u32))
        }
    }

    fn discard(file: &File) -> io::Result<()> {
        let mut delete = 1u8;
        // SAFETY: FILE_DISPOSITION_INFO is one BOOLEAN; never reopen a temporary path.
        check(unsafe {
            SetFileInformationByHandle(file.as_raw_handle(), FILE_DISPOSITION_INFO, (&raw mut delete).cast(), 1)
        })
    }

    fn temporary(dir: &Dir) -> io::Result<Vec<u16>> {
        wide(&dir.path.join(format!(".9router-{}", uuid::Uuid::new_v4())))
    }

    fn stage(dir: &Dir, bytes: &[u8], user: &TokenUser, descriptor: &Local) -> io::Result<File> {
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let tmp = temporary(dir)?;
        let security = SecurityAttributes {
            length: size_of::<SecurityAttributes>() as u32,
            descriptor: descriptor.0,
            inherit: 0,
        };
        // SAFETY: create exclusively with a protected DACL, no sharing, and no reparse traversal.
        let raw = unsafe {
            CreateFileW(tmp.as_ptr(), FILE_ALL_ACCESS, 0, &security, CREATE_NEW, OPEN_REPARSE_POINT, null_mut())
        };
        if raw == -1isize as Handle { return Err(io::Error::last_os_error()); }
        // SAFETY: transfer the newly created handle to exactly one File.
        let mut file = unsafe { File::from_raw_handle(raw) };
        let result = (|| {
            verify(&file, user)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            verify(&file, user)
        })();
        if let Err(error) = result {
            discard(&file)?;
            return Err(error);
        }
        Ok(file)
    }

    fn original(dir: &Dir, name: &Name, user: &TokenUser) -> io::Result<Option<File>> {
        let file = match File::options()
            .access_mode(FILE_ALL_ACCESS)
            .share_mode(0)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(dir.path.join(name))
        {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        verify(&file, user)?;
        Ok(Some(file))
    }

    fn contents(file: Option<&File>) -> io::Result<Option<Vec<u8>>> {
        use std::io::Read;
        let Some(file) = file else { return Ok(None) };
        if file.metadata()?.len() > MAX_CONFIG_BYTES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Some(bytes))
    }

    // Read-only preflight: deny writes and renames until the caller drops the snapshot.
    pub(in super::super) struct PrivateSnapshot {
        dir: Dir,
        name: Name,
        file: Option<File>,
        home_index: usize,
    }

    impl PrivateSnapshot {
        fn verify_dirs(&self, user: &TokenUser) -> io::Result<()> {
            verify_pins(&self.dir._pins)?;
            for pin in &self.dir._pins[self.home_index..] {
                verify_acl(pin, user)?;
            }
            Ok(())
        }

        fn open_leaf(&self, user: &TokenUser) -> io::Result<Option<File>> {
            self.verify_dirs(user)?;
            let file = match File::options()
                .read(true)
                .share_mode(SHARE_READ)
                .custom_flags(OPEN_REPARSE_POINT)
                .open(self.dir.path.join(&self.name))
            {
                Ok(file) => file,
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e),
            };
            verify(&file, user)?;
            Ok(Some(file))
        }

        pub(in super::super) fn open(home: &Path, relative: &str) -> io::Result<Self> {
            let (dir, name) = parent(home, relative, false)?;
            let home_index = dir._pins.len().checked_sub(relative.split(['/', '\\']).count())
                .ok_or(io::ErrorKind::InvalidInput)?;
            let mut snapshot = Self { dir, name, file: None, home_index };
            let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
            let _descriptor = private_descriptor(&mut user)?;
            snapshot.file = snapshot.open_leaf(&user)?;
            Ok(snapshot)
        }

        pub(in super::super) fn bytes(&self) -> io::Result<Option<Vec<u8>>> {
            contents(self.file.as_ref())
        }

        pub(in super::super) fn recheck(&self) -> io::Result<()> {
            let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
            let _descriptor = private_descriptor(&mut user)?;
            let current = self.open_leaf(&user)?;
            match (&self.file, current) {
                (None, None) => Ok(()),
                (Some(pin), Some(file)) => {
                    verify(pin, &user)?;
                    if file_identity(pin)? != file_identity(&file)? {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    Ok(())
                }
                _ => Err(io::ErrorKind::InvalidData.into()),
            }
        }
    }

    fn file_identity(file: &File) -> io::Result<(u32, u64)> {
        let info = file_info(file)?;
        let index = (u64::from(info.index_high) << 32) | u64::from(info.index_low);
        if info.links != 1 || info.volume == 0 || index == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok((info.volume, index))
    }

    pub(in super::super) struct Change {
        pub path: String,
        pub before: Option<Vec<u8>>,
        pub after: Option<Vec<u8>>,
    }

    struct Applied {
        target: Vec<u16>,
        previous: Option<File>,
        current: Option<File>,
    }

    impl Applied {
        fn restore(self, dir: &Dir, user: &TokenUser) -> io::Result<()> {
            verify_parent(dir, user)?;
            if let Some(previous) = self.previous {
                return publish(&previous, &self.target, self.current.as_ref(), user);
            }
            if let Some(current) = self.current {
                verify(&current, user)?;
                discard(&current)?;
            }
            Ok(())
        }
    }

    fn apply(
        dir: &Dir, change: Change, user: &TokenUser, descriptor: &Local,
        check_pair: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<Applied> {
        let name = leaf(&change.path)?;
        verify_parent(dir, user)?;
        let mut target = wide(&dir.path.join(&name))?;
        target.pop();
        let old = original(dir, &name, user)?;
        if contents(old.as_ref())? != change.before {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let Some(bytes) = change.after.as_deref() else {
            if let Some(file) = &old {
                let saved = temporary(dir)?;
                verify_parent(dir, user)?;
                check_pair()?;
                publish(file, &saved[..saved.len() - 1], None, user)?;
            }
            return Ok(Applied { target, previous: old, current: None });
        };
        // Stage rollback bytes separately so the live name never has to be vacated.
        let current = stage(dir, bytes, user, descriptor)?;
        let previous = match change.before.as_deref().map(|b| stage(dir, b, user, descriptor)).transpose() {
            Ok(file) => file,
            Err(error) => {
                discard(&current)?;
                return Err(error);
            }
        };
        let result = verify_parent(dir, user)
            .and_then(|_| check_pair())
            .and_then(|_| publish(&current, &target, old.as_ref(), user));
        if let Err(error) = result {
            let cleanup = discard(&current);
            if let Some(file) = &previous { discard(file)?; }
            cleanup?;
            return Err(error);
        }
        Ok(Applied { target, previous, current: Some(current) })
    }

    fn transaction<D: std::borrow::Borrow<Dir>>(
        changes: Vec<Change>, resolve: impl Fn(&mut Change) -> io::Result<D>,
        check_pair: impl Fn() -> io::Result<()>,
    ) -> io::Result<()> {
        let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
        let descriptor = private_descriptor(&mut user)?;
        let mut done: Vec<(D, Applied)> = Vec::new();
        for mut change in changes {
            let result = resolve(&mut change).and_then(|dir| {
                apply(dir.borrow(), change, &user, &descriptor, &check_pair).map(|entry| (dir, entry))
            });
            match result {
                Ok(entry) => done.push(entry),
                Err(error) => {
                    let mut recovery = None;
                    for (dir, entry) in done.into_iter().rev() {
                        let result = entry.restore(dir.borrow(), &user);
                        if let Err(err) = result { recovery.get_or_insert(err); }
                    }
                    return Err(recovery.unwrap_or(error));
                }
            }
        }
        let mut cleanup = None;
        for (_, entry) in &done {
            if let Some(old) = &entry.previous {
                if let Err(err) = discard(old) { cleanup.get_or_insert(err); }
            }
        }
        // All targets are committed; cleanup failures cannot be reported as a rollback.
        if let Some(error) = cleanup {
            tracing::warn!(kind = ?error.kind(), "CLI configuration committed; old file cleanup incomplete");
        }
        Ok(())
    }

    pub(in super::super) fn commit(home: &Path, changes: Vec<Change>) -> io::Result<()> {
        commit_checked(home, changes, || Ok(()))
    }

    pub(super) fn commit_checked(
        home: &Path, changes: Vec<Change>, check_pair: impl Fn() -> io::Result<()>,
    ) -> io::Result<()> {
        transaction(changes, |change| {
            let create = change.before.is_none() && change.after.is_some();
            let (dir, name) = parent(home, &change.path, create)?;
            change.path = name;
            Ok(dir)
        }, check_pair)
    }

    pub(in super::super) struct Profile(Dir);

    impl Profile {
        pub(in super::super) fn open(home: &Path, root: &str, create: bool) -> io::Result<Self> {
            let (dir, _) = parent(home, &format!("{root}/config.yaml"), create)?;
            check_tree(&dir._pins, dir.home_index)?;
            Ok(Self(dir))
        }

        pub(in super::super) fn load(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
            let mut user = TokenUser { sid: null_mut(), attributes: 0, storage: [0; MAX_SID_BYTES] };
            let _descriptor = private_descriptor(&mut user)?;
            verify_parent(&self.0, &user)?;
            let file = original(&self.0, &leaf(name)?, &user)?;
            contents(file.as_ref())
        }

        pub(in super::super) fn commit(&self, changes: Vec<Change>) -> io::Result<()> {
            let mut prepared = Vec::new();
            for change in &changes {
                let name = leaf(&change.path)?;
                if let Some(bytes) = &change.before {
                    let path = leaf(&format!("{name}.9router.bak"))?;
                    prepared.push(Change {
                        before: self.load(&path)?,
                        path,
                        after: Some(bytes.clone()),
                    });
                }
            }
            prepared.extend(changes);
            transaction(prepared, |_| Ok(&self.0), || Ok(()))
        }
    }
}

#[cfg(windows)]
#[allow(unused_imports)]
pub(super) use windows_write::{Change, Profile, commit};

#[cfg(unix)]
pub(super) struct Change {
    pub path: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

// Keep unchanged companions in the precondition, not in the write set.
pub(super) fn commit_pair(home: &Path, [first, second]: [Change; 2]) -> io::Result<()> {
    if first.before == first.after && second.before == second.after {
        return Ok(());
    }
    if Path::new(&first.path).parent() != Path::new(&second.path).parent() || first.path == second.path {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    let dir = lock_parent(home, &first.path, true)?.ok_or(io::ErrorKind::NotFound)?;
    let write = |target: &Change, companion: &Change, expected: &Option<Vec<u8>>, _pending: bool| -> io::Result<()> {
        #[cfg(unix)]
        {
            let name = |path: &str| {
                leaf(Path::new(path).file_name().and_then(|s| s.to_str()).ok_or(io::ErrorKind::InvalidInput)?)
            };
            let dest = name(&target.path)?;
            let other = name(&companion.path)?;
            // Only a pending companion needs write access; recovery must still work if it lost access.
            let check_pair = |staged: Option<&File>| -> io::Result<()> {
                use std::os::unix::fs::MetadataExt;
                if let Some(file) = staged {
                    let meta = file.metadata()?;
                    if meta.nlink() != 1 || meta.mode() & 0o777 != PRIVATE_MODE {
                        return Err(io::ErrorKind::PermissionDenied.into());
                    }
                }
                if read_entry(&dir, &other, MAX_CONFIG_BYTES, _pending)? != *expected
                    || read_entry(&dir, &dest, MAX_CONFIG_BYTES, true)? != target.before
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                Ok(())
            };
            check_pair(None)?;
            replace_checked(&dir, &dest, target.after.as_deref(), check_pair)
        }
        #[cfg(windows)]
        {
            let change = Change {
                path: target.path.clone(), before: target.before.clone(), after: target.after.clone(),
            };
            let guard = std::cell::OnceCell::new();
            // Hold the companion open through publication, including during recovery.
            let check_pair = || -> io::Result<()> {
                let snapshot = PrivateSnapshot::open(home, &companion.path)?;
                if snapshot.bytes()? != *expected {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                snapshot.recheck()?;
                guard.set(snapshot).map_err(|_| io::ErrorKind::InvalidData)?;
                Ok(())
            };
            windows_write::commit_checked(home, vec![change], check_pair)
        }
    };
    if first.before != first.after {
        write(&first, &second, &second.before, second.before != second.after)?;
    }
    if second.before != second.after {
        if let Err(error) = write(&second, &first, &first.after, false) {
            if first.before != first.after {
                let undo = Change { path: first.path, before: first.after, after: first.before };
                write(&undo, &second, &second.before, false)?;
            }
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(unix)]
fn restore(dir: &Dir, name: &Name, backup: Option<&Name>, old: &Change) -> io::Result<()> {
    if read(dir, name)? != old.after {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if let Some(backup) = backup.filter(|_| old.before.is_some()) {
        if read(dir, backup)? != old.before {
            return Err(io::ErrorKind::InvalidData.into());
        }
        return rename(dir, backup, name);
    }
    replace(dir, name, old.before.as_deref())
}

#[cfg(unix)]
pub(super) fn commit(home: &Path, changes: Vec<Change>) -> io::Result<()> {
    commit_managed(home, changes, &[])
}

#[cfg(unix)]
pub(super) fn commit_managed(home: &Path, changes: Vec<Change>, modes: &[(String, u32)]) -> io::Result<()> {
    commit_with_modes(home, changes, modes, false)
}

#[cfg(unix)]
pub(super) fn commit_with_modes(home: &Path, changes: Vec<Change>, modes: &[(String, u32)], preserve: bool) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut done: Vec<(Dir, Name, Change)> = Vec::new();
    for change in changes {
        let apply = || -> io::Result<(Dir, Name)> {
            let (dir, name) = parent(home, &change.path, true)?;
            let mode = modes.iter().find(|(path, _)| path == &change.path).map(|(_, mode)| *mode);
            if read(&dir, &name)? != change.before { return Err(io::ErrorKind::InvalidData.into()); }
            if let Some(mode) = mode {
                if mode > 0o777 || mode & 0o622 != PRIVATE_MODE { return Err(io::ErrorKind::PermissionDenied.into()); }
                replace_checked(&dir, &name, change.after.as_deref(), |staged| {
                    if read_entry(&dir, &name, MAX_CONFIG_BYTES, true)? != change.before
                        || preserve && change.before.is_some() && managed_mode(home, &change.path)? != mode
                    {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    if let Some(file) = staged {
                        file.set_permissions(std::fs::Permissions::from_mode(mode))?;
                        file.sync_all()?;
                    }
                    Ok(())
                })?;
            } else {
                replace(&dir, &name, change.after.as_deref())?;
            }
            Ok((dir, name))
        };
        match apply() {
            Ok((dir, name)) => done.push((dir, name, change)),
            Err(e) => {
                let mut recovery_error = None;
                for (dir, name, old) in done.into_iter().rev() {
                    if let Err(err) = restore(&dir, &name, None, &old) {
                        recovery_error.get_or_insert(err);
                    }
                }
                return Err(recovery_error.unwrap_or(e));
            }
        }
    }
    Ok(())
}

// Pin the selected profile for both files, including backup and recovery.
#[cfg(unix)]
pub(super) struct Profile(Dir);

#[cfg(unix)]
impl Profile {
    pub(super) fn open(home: &Path, root: &str, create: bool) -> io::Result<Self> {
        parent(home, &format!("{root}/config.yaml"), create).map(|(dir, _)| Self(dir))
    }

    pub(super) fn load(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
        read(&self.0, &leaf(name)?)
    }

    pub(super) fn commit(&self, changes: Vec<Change>) -> io::Result<()> {
        let dir = &self.0;
        let mut prepared = Vec::new();
        for change in changes {
            let name = leaf(&change.path)?;
            let backup = leaf(&format!("{}.9router.bak", change.path))?;
            if read(dir, &name)? != change.before {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let previous = if change.before.is_some() {
                read(dir, &backup)?
            } else {
                None
            };
            prepared.push((name, backup, previous, change));
        }
        // Keep prior backups in memory until both profile writes succeed.
        let mut backed_up = 0;
        let mut applied = 0;
        let result = (|| -> io::Result<()> {
            for (_, backup, previous, change) in &prepared {
                if let Some(original) = &change.before {
                    if read(dir, backup)? != *previous {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    replace(dir, backup, Some(original))?;
                }
                backed_up += 1;
            }
            for (name, _, _, change) in &prepared {
                if read(dir, name)? != change.before {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                replace(dir, name, change.after.as_deref())?;
                applied += 1;
            }
            Ok(())
        })();
        if let Err(error) = result {
            let mut recovery_error = None;
            for (i, (name, backup, previous, old)) in prepared[..backed_up].iter().enumerate().rev() {
                let recover = || -> io::Result<()> {
                    if i < applied {
                        restore(dir, name, Some(backup), old)?;
                    }
                    if old.before.is_none() {
                        return Ok(());
                    }
                    // Restoring a live file consumes its backup by rename.
                    let expected = if i < applied { None } else { old.before.as_deref() };
                    if read(dir, backup)?.as_deref() != expected {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    if previous.as_deref() != expected {
                        replace(dir, backup, previous.as_deref())?;
                    }
                    Ok(())
                };
                if let Err(err) = recover() {
                    recovery_error.get_or_insert(err);
                }
            }
            return Err(recovery_error.unwrap_or(error));
        }
        Ok(())
    }
}
