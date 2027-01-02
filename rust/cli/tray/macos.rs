use std::{env, io, os::unix::fs::MetadataExt, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

const READY_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_EVENT_BYTES: u64 = 16 * 1024;
const LABEL: &str = "com.9router.autostart";

fn trusted_owner(uid: u32) -> bool {
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: geteuid takes no arguments and returns the current effective user.
    uid == 0 || uid == unsafe { geteuid() }
}

fn trusted_tree(path: &std::path::Path) -> io::Result<()> {
    for part in path.ancestors().skip(1) {
        let meta = part.symlink_metadata()?;
        if !meta.is_dir() || !trusted_owner(meta.uid()) || meta.mode() & 0o022 != 0 {
            return Err(io::Error::other("Untrusted application directory"));
        }
    }
    Ok(())
}

pub(super) struct LoginEntry {
    path: std::path::PathBuf,
    body: String,
    present: bool,
    legacy: Option<String>,
}

fn legacy_login(text: &str) -> bool {
    let mut args = text
        .split("<array>")
        .nth(1)
        .unwrap_or_default()
        .split("<string>")
        .skip(1)
        .filter_map(|s| s.split_once("</string>").map(|v| v.0));
    let (Some(node), Some(script)) = (args.next(), args.next()) else {
        return false;
    };
    for value in [node, script] {
        if !value.starts_with('/')
            || value.contains(['<', '>', '&', ':'])
            || value.chars().any(char::is_control)
            || value
                .split('/')
                .skip(1)
                .any(|part| matches!(part, "" | "." | ".."))
        {
            return false;
        }
    }
    let Some(bin) = node.strip_suffix("/node") else {
        return false;
    };
    if !script.ends_with("/node_modules/9router/cli.js") {
        return false;
    }
    text == format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{node}</string>
        <string>{script}</string>
        <string>--tray</string>
        <string>--skip-update</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>{bin}:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
    <key>StandardOutPath</key>
    <string>/tmp/9router.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/9router.error.log</string>
</dict>
</plist>"#
    )
}

impl LoginEntry {
    fn inspect() -> io::Result<Self> {
        let exe = env::current_exe()?.canonicalize()?;
        let executable = exe
            .to_str()
            .filter(|s| !s.chars().any(char::is_control))
            .ok_or_else(|| io::Error::other("Unsupported application path"))?
            .to_owned();
        let binary = exe.metadata()?;
        trusted_tree(&exe)?;
        if !trusted_file(&binary) || binary.mode() & 0o111 == 0 {
            return Err(io::Error::other("Untrusted application"));
        }
        let escaped = executable
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let body = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>ProgramArguments</key><array><string>{escaped}</string><string>--tray</string><string>--skip-update</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
</dict></plist>
"#
        );
        let home = env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or_else(|| io::Error::other("Missing home directory"))?;
        let uid = home.symlink_metadata()?.uid();
        let library = home.join("Library");
        let folder = library.join("LaunchAgents");
        for dir in [&home, &library, &folder] {
            match dir.symlink_metadata() {
                Ok(m) if m.is_dir() && uid != 0 && m.uid() == uid && m.mode() & 0o022 == 0 => (),
                Err(e) if dir == &folder && e.kind() == io::ErrorKind::NotFound => (),
                _ => return Err(io::Error::other("Unsafe LaunchAgents directory")),
            }
        }
        let path = folder.join(format!("{LABEL}.plist"));
        let legacy = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok(Self {
                    path,
                    body,
                    present: false,
                    legacy: None,
                });
            }
            Err(e) => return Err(e),
            Ok(m)
                if m.is_file()
                    && m.uid() == uid
                    && trusted_owner(uid)
                    && m.nlink() == 1
                    && m.mode() & 0o022 == 0
                    && m.len() <= MAX_EVENT_BYTES =>
            {
                let text = std::fs::read_to_string(&path)?;
                if text == body {
                    None
                } else if legacy_login(&text) {
                    Some(text)
                } else {
                    return Err(io::Error::other("Unrecognized login item"));
                }
            }
            _ => return Err(io::Error::other("Unrecognized login item")),
        };
        Ok(Self {
            path,
            body,
            present: true,
            legacy,
        })
    }

    fn write_body(entry: &Self) -> io::Result<()> {
        use std::{fs as disk, io::Write, os::unix::fs::OpenOptionsExt};
        if let Some(old) = &entry.legacy {
            let folder = entry
                .path
                .parent()
                .ok_or_else(|| io::Error::other("Missing folder"))?;
            let mut replacement = tempfile::NamedTempFile::new_in(folder)?;
            replacement.write_all(entry.body.as_bytes())?;
            replacement.as_file().sync_all()?;
            let backup = entry.path.with_extension("plist.node-backup");
            let mut copy = disk::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(backup)?;
            copy.write_all(old.as_bytes())?;
            copy.sync_all()?;
            if Self::inspect()?.legacy != entry.legacy {
                return Err(io::Error::other("Login item changed"));
            }
            replacement.persist(&entry.path).map_err(|e| e.error)?;
            return Ok(());
        }
        if entry.present {
            return Ok(());
        }
        let folder = entry
            .path
            .parent()
            .ok_or_else(|| io::Error::other("Missing folder"))?;
        if !folder.try_exists()? {
            use std::os::unix::fs::DirBuilderExt;
            disk::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
        }
        let tmp = folder.join(format!(".{LABEL}.{}.tmp", std::process::id()));
        let mut file = disk::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let result = file
            .write_all(entry.body.as_bytes())
            .and_then(|_| file.sync_all())
            .and_then(|_| disk::hard_link(&tmp, &entry.path));
        disk::remove_file(tmp)?;
        result
    }

    pub(super) async fn menu() -> (&'static str, bool) {
        match Self::inspect() {
            Err(_) => ("Enable Auto-start", false),
            Ok(entry) if entry.present && entry.legacy.is_none() => ("✓ Auto-start Enabled", true),
            Ok(_) => ("Enable Auto-start", true),
        }
    }

    pub(super) async fn enable() -> io::Result<()> {
        let entry = Self::inspect()?;
        Self::write_body(&entry)
    }

    pub(super) async fn toggle() -> io::Result<()> {
        let entry = Self::inspect()?;
        if entry.present && entry.legacy.is_none() {
            use std::fs as disk;
            return match disk::remove_file(entry.path) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            };
        }
        Self::write_body(&entry)
    }
}

fn trusted_file(meta: &std::fs::Metadata) -> bool {
    meta.is_file() && trusted_owner(meta.uid()) && meta.nlink() == 1 && meta.mode() & 0o6022 == 0
}
