use super::{Owner, Peer, reply};
use crate::{api::BoundPort, lib::auth::AuthState, proxy::header};
use axum::{
    Extension,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(super) const PROXY: &str = "0.18.4";
const TOKENIZER: &str = "4.0.0";
const NATIVE: &str = "native";
const CONFIG: &str = "runtime.json";
const CONFLICT: Failure = ("VERSION_CONFLICT", "Existing PXPIPE installation cannot be replaced");
type Failure = (&'static str, &'static str);
const FAILED: Failure = ("INSTALL_FAILED", "Cannot install PXPIPE");
pub(super) const RECOVERY_REQUIRED: Failure = ("ROLLBACK_FAILED", "PXPIPE recovery required");

pub(super) async fn post(
    State(pool): State<SqlitePool>,
    owner: Owner,
    Extension(peer): Extension<Peer>,
    bound: Option<Extension<BoundPort>>,
    headers: HeaderMap,
) -> Response {
    let denied = || {
        reply(
            StatusCode::FORBIDDEN,
            json!({"error":"Direct admin session required"}),
        )
    };
    let Some(Extension(BoundPort(port))) = bound else {
        return denied();
    };
    let Some(host) = header(&headers, "host") else {
        return denied();
    };
    if !peer.local
        || peer.via_proxy
        || !peer.socket.is_some_and(|ip| ip.is_loopback())
        || !["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|h| host == format!("{h}:{port}"))
        || headers.get_all("host").iter().count() != 1
        || headers.get_all("origin").iter().count() != 1
        || header(&headers, "origin") != Some(format!("http://{host}").as_str())
        || headers.keys().any(|k| k.as_str().starts_with("cf-"))
        || !headers.contains_key("cookie")
    {
        return denied();
    }
    let db = pool.clone();
    let root = tokio::task::spawn_blocking(move || {
        let options = db.connect_options();
        let db_dir = options.get_filename().parent()?;
        if !db_dir.ends_with("db") {
            return None;
        }
        let root = db_dir.parent()?;
        if !root.is_absolute() || !root.symlink_metadata().ok()?.is_dir() {
            return None;
        }
        #[cfg(windows)]
        let original = Directory(Directory::handle(root).ok()?);
        let root = root.canonicalize().ok()?;
        #[cfg(windows)]
        original.check(&root).ok()?;
        // Never bootstrap missing session material from an install request.
        if !root.join("auth").symlink_metadata().ok()?.is_dir()
            || ["machine-id", "auth/cli-secret"]
                .iter()
                .any(|p| !regular(&root.join(p)))
            || (!std::env::var("JWT_SECRET").is_ok_and(|s| !s.is_empty())
                && !regular(&root.join("jwt-secret")))
        {
            return None;
        }
        AuthState::new(db, &root).ok()?.session(&headers)?;
        Some(root)
    })
    .await;
    let Ok(Some(root)) = root else {
        return denied();
    };
    if !super::super::provider_schedule_enabled(port) {
        return reply(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error":"Installation unavailable","code":"OFFLINE"}),
        );
    }
    super::manager(&pool, owner).install(root).await
}

fn regular(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_file())
}

fn configuration() -> Vec<u8> {
    json!({"engine":"rust", "version":PROXY, "schema":1}).to_string().into_bytes()
}

fn valid_config(dir: &Path) -> io::Result<()> {
    let handle = Directory::open(dir)?;
    let path = dir.join(CONFIG);
    let expected = configuration();
    if !regular(&path) || path.canonicalize()? != path || path.metadata()?.len() != expected.len() as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut actual = vec![0; expected.len()];
    std::io::Read::read_exact(&mut fs::File::open(path)?, &mut actual)?;
    if actual != expected {
        return Err(io::ErrorKind::InvalidData.into());
    }
    handle.check(dir)
}

pub(super) fn configured(dir: &Path) -> io::Result<bool> {
    let target = dir.join(NATIVE);
    match target.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Ok(meta) if meta.is_dir() => valid_config(&target).map(|_| true),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

pub(super) fn private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

#[cfg(windows)]
fn plain_directory(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

#[cfg(windows)]
fn directory_id(file: &fs::File) -> io::Result<(u64, [u8; 16])> {
    use std::{ffi::c_void, os::windows::io::AsRawHandle};

    #[repr(C)]
    struct FileIdInfo {
        volume: u64,
        id: [u8; 16],
    }
    const FILE_ID_INFO: i32 = 18;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandleEx(
            handle: *mut c_void,
            class: i32,
            buffer: *mut c_void,
            size: u32,
        ) -> i32;
    }

    if !plain_directory(&file.metadata()?) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut info = FileIdInfo { volume: 0, id: [0; 16] };
    // SAFETY: The borrowed file stays open and the buffer matches Win32 FILE_ID_INFO.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FILE_ID_INFO,
            (&raw mut info).cast(),
            std::mem::size_of::<FileIdInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.volume == 0 || info.id == [0; 16] {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok((info.volume, info.id))
}

struct Directory(fs::File);

impl Directory {
    fn handle(path: &Path) -> io::Result<fs::File> {
        let mut options = fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
            options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        }
        options.open(path)
    }

    fn open(path: &Path) -> io::Result<Self> {
        let dir = Self(Self::handle(path)?);
        dir.check(path)?;
        Ok(dir)
    }

    fn check(&self, path: &Path) -> io::Result<()> {
        let current = path.symlink_metadata()?;
        #[cfg(windows)]
        if !plain_directory(&current) || directory_id(&self.0)? != directory_id(&Self::handle(path)?)? {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(not(windows))]
        let held = self.0.metadata()?;
        #[cfg(not(windows))]
        if !current.is_dir() || !held.is_dir() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if path.canonicalize()? != path {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (current.dev(), current.ino()) != (held.dev(), held.ino())
                || current.mode() & 0o022 != 0
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        #[cfg(not(any(unix, windows)))]
        if current.created()? != held.created()? {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    }
}

const STAGE_PREFIX: &str = ".install-";

pub(super) fn check_recovery(dir: &Path) -> Result<(), Failure> {
    match dir.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Ok(meta) if meta.is_dir() => (),
        _ => return Err(RECOVERY_REQUIRED),
    }
    let parent = Directory::open(dir).map_err(|_| RECOVERY_REQUIRED)?;
    for entry in fs::read_dir(dir).map_err(|_| RECOVERY_REQUIRED)? {
        let name = entry.map_err(|_| RECOVERY_REQUIRED)?.file_name();
        if name.as_encoded_bytes().starts_with(STAGE_PREFIX.as_bytes()) {
            return Err(RECOVERY_REQUIRED);
        }
    }
    parent.check(dir).map_err(|_| RECOVERY_REQUIRED)
}

struct Workspace {
    root: Directory,
    parent: Directory,
    staging: Directory,
    stage: PathBuf,
}

impl Workspace {
    fn check(&self) -> io::Result<()> {
        let dir = self.stage.parent().ok_or(io::ErrorKind::InvalidInput)?;
        self.root.check(dir.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        self.parent.check(dir)?;
        self.staging.check(&self.stage)
    }

    fn cleanup(self) {
        if self.check().and_then(|_| fs::remove_dir_all(&self.stage)).is_err() {
            tracing::warn!("PXPIPE staging cleanup failed");
        }
    }
}

pub(super) struct Transaction {
    workspace: Option<Workspace>,
    target: PathBuf,
    saved: Option<Directory>,
    active: Option<Directory>,
    existing: Option<Directory>,
    _lock: fs::File,
}

impl Transaction {
    fn new(root: &Path) -> io::Result<Self> {
        let root_handle = Directory::open(root)?;
        let dir = root.join("pxpipe");
        match private_dir(&dir) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e),
        }
        let parent = Directory::open(&dir)?;
        #[cfg(unix)]
        let lock = parent.0.try_clone()?;
        #[cfg(not(unix))]
        let lock = {
            let path = dir.join(".install.lock");
            let mut options = fs::File::options();
            options.read(true).write(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                const FILE_SHARE_READ_WRITE: u32 = 3;
                options.share_mode(FILE_SHARE_READ_WRITE);
            }
            match options.create_new(true).open(&path) {
                Ok(file) => file,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists
                    && regular(&path) && path.canonicalize()? == path => {
                    options.create_new(false).open(path)?
                }
                Err(e) => return Err(e),
            }
        };
        lock.try_lock().map_err(io::Error::from)?;
        root_handle.check(root)?;
        parent.check(&dir)?;
        check_recovery(&dir).map_err(|_| io::ErrorKind::InvalidData)?;
        let stage = dir.join(format!("{STAGE_PREFIX}{}", uuid::Uuid::new_v4()));
        private_dir(&stage)?;
        let staging = Directory::open(&stage)?;
        Ok(Self {
            workspace: Some(Workspace { root: root_handle, parent, staging, stage }),
            target: dir.join("node_modules"),
            saved: None,
            active: None,
            existing: None,
            _lock: lock,
        })
    }

    fn workspace(&self) -> io::Result<&Workspace> {
        let workspace = self.workspace.as_ref().ok_or(io::ErrorKind::InvalidInput)?;
        workspace.check()?;
        Ok(workspace)
    }

    pub(super) fn activate(&mut self) -> io::Result<()> {
        let stage = self.workspace()?.stage.clone();
        if let Some(existing) = &self.existing {
            existing.check(&self.target)?;
            return valid_config(&self.target);
        }
        let modules = stage.join(self.target.file_name().ok_or(io::ErrorKind::InvalidInput)?);
        let candidate = Directory::open(&modules)?;
        if self.target.ends_with(NATIVE) {
            valid_config(&modules)?;
        } else {
            for (name, version) in [("pxpipe-proxy", PROXY), ("gpt-tokenizer", TOKENIZER)] {
                let path = modules.join(name).join("package.json");
                if !regular(&path) || path.canonicalize()? != path || path.metadata()?.len() > 65536 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                let data: Value = serde_json::from_slice(&fs::read(path)?)?;
                if data["name"] != name || data["version"] != version {
                    return Err(io::ErrorKind::InvalidData.into());
                }
            }
        }
        self.workspace()?;
        match self.target.symlink_metadata() {
            Ok(meta) if meta.is_dir() && !self.target.ends_with(NATIVE) => {
                let original = Directory::open(&self.target)?;
                let backup = stage.join("previous");
                vacant(&backup)?;
                fs::rename(&self.target, &backup)?;
                self.saved.insert(original).check(&backup)?;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => return Err(io::ErrorKind::InvalidData.into()),
        }
        self.workspace()?;
        candidate.check(&modules)?;
        vacant(&self.target)?;
        fs::rename(modules, &self.target)?;
        self.active.insert(candidate).check(&self.target)
    }

    fn rollback(&mut self) -> io::Result<()> {
        if let Some(active) = &self.active {
            let modules = self.workspace()?.stage.join(self.target.file_name().ok_or(io::ErrorKind::InvalidInput)?);
            active.check(&self.target)?;
            vacant(&modules)?;
            fs::rename(&self.target, &modules)?;
            active.check(&modules)?;
            self.active = None;
        }
        if let Some(saved) = &self.saved {
            let backup = self.workspace()?.stage.join("previous");
            saved.check(&backup)?;
            vacant(&self.target)?;
            fs::rename(backup, &self.target)?;
            saved.check(&self.target)?;
            self.saved = None;
        }
        Ok(())
    }

    fn check_activation(&self) -> io::Result<()> {
        let workspace = self.workspace()?;
        self.active.as_ref().or(self.existing.as_ref()).ok_or(io::ErrorKind::InvalidData)?.check(&self.target)?;
        if self.target.ends_with(NATIVE) {
            valid_config(&self.target)?;
            let dir = self.target.parent().ok_or(io::ErrorKind::InvalidInput)?;
            ensure_compatible(dir).map_err(|_| io::ErrorKind::InvalidData)?;
        }
        if let Some(saved) = &self.saved {
            saved.check(&workspace.stage.join("previous"))?;
        }
        Ok(())
    }

    pub(super) fn commit(&mut self) -> Result<(), Failure> {
        let verified = self.check_activation();
        // Neither outcome permits Drop to rename the active or saved directory.
        self.active = None;
        self.saved = None;
        if verified.is_err() {
            self.workspace = None;
            tracing::error!("PXPIPE installation changed during self-test; preserving backup");
            return Err(RECOVERY_REQUIRED);
        }
        // Success requires the recovery marker to be gone before runtime unlocks.
        self.retire().map_err(|_| RECOVERY_REQUIRED)
    }

    pub(super) fn failure(&mut self, message: &str) -> Response {
        let (code, error) = if self.rollback().is_err() {
            self.workspace = None;
            RECOVERY_REQUIRED
        } else {
            (FAILED.0, message)
        };
        reply(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"code":code,"error":error}),
        )
    }
}

fn vacant(path: &Path) -> io::Result<()> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
    }
}

impl Transaction {
    fn retire(&mut self) -> io::Result<()> {
        let mut workspace = self.workspace.take().ok_or(io::ErrorKind::InvalidData)?;
        let retired = workspace.stage.with_file_name(format!(".retired-{}", uuid::Uuid::new_v4()));
        workspace.check()?;
        vacant(&retired)?;
        fs::rename(&workspace.stage, &retired)?;
        workspace.stage = retired;
        workspace.check()?;
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn_blocking(move || workspace.cleanup());
            }
            Err(_) => workspace.cleanup(),
        }
        Ok(())
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        if self.rollback().is_err() {
            tracing::error!("PXPIPE rollback failed; preserving staging directory");
            return;
        }
        if self.workspace.is_some() && self.retire().is_err() {
            tracing::warn!("PXPIPE staging retirement failed; preserving directory");
        }
    }
}

fn ensure_compatible(dir: &Path) -> Result<(), Failure> {
    let modules = dir.join("node_modules");
    if vacant(&modules).is_ok() {
        return Ok(());
    }
    let root = dir.parent().ok_or(CONFLICT)?;
    if Directory::open(&modules).is_err() || !super::runtime::supported_legacy(root) {
        return Err(CONFLICT);
    }
    Ok(())
}

pub(super) fn prepare(root: &Path) -> Result<Transaction, Failure> {
    use std::io::Write;
    let mut tx = Transaction::new(root).map_err(|e| match e.kind() {
        io::ErrorKind::WouldBlock => ("INSTALLING", "PXPIPE busy"),
        io::ErrorKind::InvalidData => RECOVERY_REQUIRED,
        _ => FAILED,
    })?;
    let dir = root.join("pxpipe");
    tx.target = dir.join(NATIVE);
    let existing = configured(&dir).map_err(|_| CONFLICT)?;
    ensure_compatible(&dir)?;
    if existing {
        // Recheck the existing activation without replacing any files.
        tx.existing = Some(Directory::open(&tx.target).map_err(|_| CONFLICT)?);
        return Ok(tx);
    }
    let stage = tx.workspace().map_err(|_| FAILED)?.stage.join(NATIVE);
    private_dir(&stage).map_err(|_| FAILED)?;
    let mut config = fs::File::create_new(stage.join(CONFIG)).map_err(|_| FAILED)?;
    config.write_all(&configuration()).and_then(|_| config.sync_all()).map_err(|_| FAILED)?;
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn directory_id_follows_rename_not_same_name_and_creation_time() -> io::Result<()> {
        use std::os::windows::fs::{FileTimesExt, OpenOptionsExt};

        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("modules");
        let saved = root.join("saved");
        private_dir(&path)?;
        let held = Directory::open(&path)?;
        let (volume, id) = directory_id(&held.0)?;
        let created = held.0.metadata()?.created()?;
        fs::rename(&path, &saved)?;
        held.check(&saved)?;
        assert_eq!(directory_id(&Directory::handle(&saved)?)?, (volume, id));

        private_dir(&path)?;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
        fs::File::options()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&path)?
            .set_times(fs::FileTimes::new().set_created(created))?;
        let replacement = Directory::open(&path)?;
        assert_eq!(replacement.0.metadata()?.created()?, created);
        let (new_volume, new_id) = directory_id(&replacement.0)?;
        assert_eq!(new_volume, volume);
        assert_ne!(new_id, id);
        assert_eq!(held.check(&path).unwrap_err().kind(), io::ErrorKind::InvalidData);
        Ok(())
    }

    #[tokio::test]
    async fn replaced_target_blocks_commit_and_preserves_original() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("data");
        private_dir(&root)?;
        let mut tx = Transaction::new(&root)?;
        let stage = tx.workspace()?.stage.clone();
        let target = tx.target.clone();
        private_dir(&target)?;
        fs::write(target.join("original"), b"keep")?;
        let modules = stage.join("node_modules");
        private_dir(&modules)?;
        for (name, version) in [("pxpipe-proxy", PROXY), ("gpt-tokenizer", TOKENIZER)] {
            let package = modules.join(name);
            private_dir(&package)?;
            fs::write(
                package.join("package.json"),
                json!({"name":name,"version":version}).to_string(),
            )?;
        }
        tx.activate()?;
        tx.check_activation()?;
        let displaced = root.join("displaced");
        fs::rename(&target, &displaced)?;
        private_dir(&target)?;
        fs::write(target.join("replacement"), b"untouched")?;

        let response = super::super::runtime::finish_install(&mut tx, || {
            panic!("installation published despite replaced target")
        });
        drop(tx);
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(response.extensions().get::<super::super::RollbackFailed>().is_some());
        let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        let data: Value = serde_json::from_slice(&body)?;
        assert_eq!(data["code"], "ROLLBACK_FAILED");
        assert!(data.get("installed").is_none());
        assert_eq!(fs::read(stage.join("previous/original"))?, b"keep");
        assert_eq!(fs::read(target.join("replacement"))?, b"untouched");
        assert!(displaced.join("pxpipe-proxy/package.json").is_file());
        assert_eq!(check_recovery(&root.join("pxpipe")), Err(RECOVERY_REQUIRED));
        Ok(())
    }

    #[test]
    fn interrupted_install_blocks_reuse_after_restart() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("data");
        private_dir(&root)?;
        let dir = root.join("pxpipe");
        assert_eq!(check_recovery(&dir), Ok(()));
        private_dir(&dir)?;
        private_dir(&dir.join(format!(".retired-{}", uuid::Uuid::new_v4())))?;
        assert_eq!(check_recovery(&dir), Ok(()));

        let stage = {
            let mut tx = Transaction::new(&root)?;
            let stage = tx.workspace()?.stage.clone();
            private_dir(&stage.join("previous"))?;
            private_dir(&tx.target)?;
            // Release all handles without retiring the interrupted installation.
            drop(tx.workspace.take());
            stage
        };

        assert_eq!(check_recovery(&dir), Err(RECOVERY_REQUIRED));
        assert!(matches!(
            Transaction::new(&root),
            Err(e) if e.kind() == io::ErrorKind::InvalidData
        ));
        assert!(stage.join("previous").is_dir());
        assert!(dir.join("node_modules").is_dir());
        assert_eq!(check_recovery(&dir), Err(RECOVERY_REQUIRED));
        Ok(())
    }
}
