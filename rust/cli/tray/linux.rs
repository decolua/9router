#![cfg(target_os = "linux")]

use std::{env, io, net::{IpAddr, SocketAddr}, process::Stdio, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::read::ZlibDecoder;
use ksni::{MenuItem, OfflineReason, TrayMethods, menu::StandardItem};
use tokio::{process::Command, sync::mpsc, time::timeout};

const READY_TIMEOUT: Duration = Duration::from_secs(3);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);

const SERVICE_CHECK: Duration = Duration::from_millis(500);
const ICON_SIZE: i32 = 32;
// StatusNotifierItem expects network-order ARGB, not PNG bytes.
const ICON_ARGB_ZLIB: &str = concat!(
    "eNrFl0lME2EUxzlJtNO9apTgiYSjiQcTuaiJN6MHE7i0gLKWpYVqgUQOGlE8oiBRMSTGAybGmJB4cEkIMdiyKAUVEbrRsrVT",
    "YLpRC12e39emU7CSfIPKvOSfNPMdft97839v+rKykpENmjxtqPng8HqLIhhsUkAAya9XgE8vB++1pJirclhDWtXJYUUnA0+j",
    "DGisBhm4kVxaGSxrpbCkkcIi0kJ9UvN10qCzTjI8VyvVOGok2WZN1tbICbXKJ0LNClhH+g9sQGxw1EpgDsleIzHZaiQ582p5",
    "Ku+9ZIMtKZO1WozrgGu+12ywqsVgUYvrLWrRCE9sMFeLjbPV4sC6nhc2YPZMlZgvNmD2jyoRr+zpShGvbKxdsbVy8Nw7D0yf",
    "FpgXzUA/uARO7WHO7O8VIs7slc6LEPHY4feIel1A95RyYk8hcWNfgHh0k2XGN0IQC66lLxGPgbu3jJj9rVzEoeYyiCzPsCjv",
    "6/ZkzdG7d/eUQDwSTjyPhbxg0+USsb+WC4m95r5TwLLDs0MZXvO+u8+e08/1ROwvZUJin3uQx1LhH+zJ8Jq7t4I9D4z3E7En",
    "kUh7zHX3dDp/22iGz5n3Xez5xuI0EXvyipC8vzVyiK4tsAzfwENwNOWBreEI0H26bb6MMItE7AnM5zBb6MdK5PE4/Cn8Yy8h",
    "6qcTvzdpGxHbdFnIea65ugthY2k63XIob2bgEZgbj6H2iySehayjROzxy9SuZ6q9JR8cN06CRXs04bW59rPsnZgPT4nYn0sp",
    "YrZdcwiYNx3AvO2A1f7bYFZLt/WYd+gZy3d2K4nYn5C45P3TbEjPn8EnYG3Kh9nGXKBf3WR9EUben6qUEbHHSihONXe2FaD5",
    "5oOdIhYOgq39HDEbi+s31HHrFITMxgw29py17Qwn9mgxtevvt+X6cZjvKgJnZxGYW08Qv++t7JFiwV/9dyDtsZ3YwypBgEe2",
    "z6gSjDjqeGEDYhuNSgrvY3ywwaAU1A+pKLwDmXhgmz4qBfumCpP7J9oF8T62l+wcQ8n+rTswvgvex4ypveRf+9yoOmAwKClc",
    "81TeOH4BhbvCFw==",
);

fn icon() -> io::Result<ksni::Icon> {
    use std::io::Read;
    let compressed = STANDARD.decode(ICON_ARGB_ZLIB).map_err(io::Error::other)?;
    let mut data = vec![0; (ICON_SIZE * ICON_SIZE * 4) as usize];
    ZlibDecoder::new(compressed.as_slice()).read_exact(&mut data)?;
    Ok(ksni::Icon { width: ICON_SIZE, height: ICON_SIZE, data })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LoginState { Missing, Native, Node }

struct LoginEntry {
    path: std::path::PathBuf,
    body: String,
    present: LoginState,
}

impl LoginEntry {
    fn inspect() -> io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let uid = std::fs::metadata("/proc/self")?.uid();
        let home = env::home_dir().filter(|p| p.is_absolute())
            .ok_or_else(|| io::Error::other("Missing home directory"))?;
        let config = home.join(".config");
        let folder = config.join("autostart");
        for dir in [&home, &config, &folder] {
            match dir.symlink_metadata() {
                Ok(m) if m.is_dir() && uid != 0 && m.uid() == uid && m.mode() & 0o022 == 0 => (),
                Err(e) if dir != &home && e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
                _ => return Err(io::Error::other("Unsafe auto-start directory")),
            }
        }
        let exe = env::current_exe()?.canonicalize()?;
        let binary = exe.metadata()?;
        if !binary.is_file() || binary.mode() & 0o111 == 0 || binary.mode() & 0o6022 != 0
            || (binary.uid() != 0 && binary.uid() != uid)
        {
            return Err(io::Error::other("Untrusted application"));
        }
        for parent in exe.ancestors().skip(1) {
            let m = parent.symlink_metadata()?;
            if !m.is_dir() || m.mode() & 0o022 != 0 || (m.uid() != 0 && m.uid() != uid) {
                return Err(io::Error::other("Unsafe application directory"));
            }
        }
        // Desktop Exec field codes and quoting are interpreted even without a shell.
        let executable = exe.to_str().filter(|s| !s.chars().any(|c| {
            c.is_control() || matches!(c, '"' | '\\' | '`' | '$' | '%')
        })).ok_or_else(|| io::Error::other("Unsupported application path"))?;
        let body = format!(r#"[Desktop Entry]
Type=Application
Name=9Router
Comment=9Router API Proxy
Exec="{executable}" --tray --skip-update
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
"#);
        let path = folder.join("9router.desktop");
        let present = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => LoginState::Missing,
            Err(e) => return Err(e),
            Ok(m) if m.is_file() && m.uid() == uid && m.nlink() == 1 && m.mode() & 0o022 == 0 && m.len() <= 16384 => {
                let text = std::fs::read_to_string(&path)?;
                if text == body { LoginState::Native } else {
                    let invalid = || io::Error::other("Unrecognized auto-start entry");
                    let exec = text.lines().find_map(|line| line.strip_prefix("Exec=")).ok_or_else(invalid)?;
                    let (node, script) = exec.strip_suffix(" --tray --skip-update").and_then(|s| s.split_once(' ')).ok_or_else(invalid)?;
                    if !node.ends_with("/node") || !script.ends_with("/node_modules/9router/cli.js")
                        || [node, script].iter().any(|v| !v.starts_with('/') || !v.bytes().all(|b| b.is_ascii_alphanumeric() || b"/._-+".contains(&b))
                            || v.split('/').skip(1).any(|part| matches!(part, "" | "." | "..")))
                        || text != body.replacen(&format!("\"{executable}\""), &format!("{node} {script}"), 1)
                    { return Err(invalid()); }
                    LoginState::Node
                }
            }
            _ => return Err(io::Error::other("Unrecognized auto-start entry")),
        };
        Ok(Self { path, body, present })
    }

    fn write_body(entry: &Self) -> io::Result<()> {
        use std::{fs, io::Write, os::unix::fs::{DirBuilderExt, OpenOptionsExt}};
        if entry.present == LoginState::Native {
            return Ok(());
        }
        let folder = entry.path.parent().ok_or_else(|| io::Error::other("Missing folder"))?;
        if entry.present == LoginState::Missing {
            fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
            let current = Self::inspect()?;
            if current.present != LoginState::Missing || current.path != entry.path || current.body != entry.body {
                return Err(io::Error::other("Auto-start entry changed during setup"));
            }
            let tmp = folder.join(format!(".9router.{}.tmp", uuid::Uuid::new_v4()));
            let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
            let result = file.write_all(entry.body.as_bytes()).and_then(|_| file.sync_all())
                .and_then(|_| fs::hard_link(&tmp, &entry.path));
            fs::remove_file(tmp)?;
            return result;
        }
        let mut temp = tempfile::NamedTempFile::new_in(folder)?;
        temp.write_all(entry.body.as_bytes())?;
        temp.as_file().sync_all()?;
        if Self::inspect()?.present != LoginState::Node {
            return Err(io::Error::other("Auto-start entry changed during setup"));
        }
        temp.persist(&entry.path).map_err(|e| e.error)?;
        Ok(())
    }

    fn enable() -> io::Result<()> {
        let entry = Self::inspect()?;
        Self::write_body(&entry)
    }

    fn toggle(expected: LoginState) -> io::Result<()> {
        let entry = Self::inspect()?;
        if entry.present != expected {
            return Err(io::Error::other("Auto-start entry changed; reopen the menu"));
        }
        if entry.present != LoginState::Missing {
            return match std::fs::remove_file(entry.path) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            };
        }
        Self::write_body(&entry)
    }

    fn menu_item(present: Option<LoginState>, changing: bool) -> MenuItem<Item> {
        let label = match present {
            Some(LoginState::Native | LoginState::Node) => "✓ Auto-start Enabled",
            Some(LoginState::Missing) | None => "Enable Auto-start",
        };
        StandardItem {
            label: label.into(),
            enabled: present.is_some() && !changing,
            activate: Box::new(move |item: &mut Item| {
                if let Some(expected) = present {
                    if !item.changing && item.autostart == present {
                        item.changing = item.toggle.try_send(expected).is_ok();
                    }
                }
            }),
            ..Default::default()
        }.into()
    }
}

enum Exit {
    Quit,
    Offline,
}

struct Item {
    port: u16,
    icon: Option<ksni::Icon>,
    autostart: Option<LoginState>,
    changing: bool,
    toggle: mpsc::Sender<LoginState>,
    open: mpsc::Sender<()>,
    exit: mpsc::Sender<Exit>,
}

impl ksni::Tray for Item {
    const MENU_ON_ACTIVATE: bool = true;

    fn id(&self) -> String {
        "9router".into()
    }

    fn title(&self) -> String {
        format!("9Router (Port {})", self.port)
    }

    fn tool_tip(&self) -> ksni::ToolTip {
        ksni::ToolTip {
            title: format!("9Router - Port {}", self.port),
            description: "Server is running".into(),
            ..Default::default()
        }
    }

    fn icon_name(&self) -> String {
        if self.icon.is_none() { "network-server".into() } else { String::new() }
    }

    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        self.icon.iter().cloned().collect()
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        vec![
            StandardItem::<Self> {
                label: self.title(),
                enabled: false,
                ..Default::default()
            }.into(),
            StandardItem {
                label: "Open Dashboard".into(),
                activate: Box::new(|item: &mut Self| {
                    let _ = item.open.try_send(());
                }),
                ..Default::default()
            }.into(),
            LoginEntry::menu_item(self.autostart, self.changing),
            StandardItem {
                label: "Quit".into(),
                activate: Box::new(|item: &mut Self| {
                    let _ = item.exit.try_send(Exit::Quit);
                }),
                ..Default::default()
            }.into(),
        ]
    }

    fn watcher_offline(&self, _: OfflineReason) -> bool {
        let _ = self.exit.try_send(Exit::Offline);
        false
    }
}

pub async fn enable_auto_start() -> io::Result<()> {
    tokio::task::spawn_blocking(LoginEntry::enable).await.map_err(io::Error::other)?
}

pub struct Tray {
    handle: ksni::Handle<Item>,
    dashboard: String,
    toggle: mpsc::Receiver<LoginState>,
    open: mpsc::Receiver<()>,
    exit: mpsc::Receiver<Exit>,
    pending_quit: bool,
}

impl Tray {
    pub async fn start(bound: SocketAddr) -> io::Result<Self> {
        // The JS tray requires DISPLAY even when the browser supports Wayland alone.
        if env::var_os("DISPLAY").is_none_or(|value| value.as_encoded_bytes().trim_ascii().is_empty()) {
            return Err(io::Error::other("Linux tray requires a non-empty DISPLAY"));
        }
        let address = match bound.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() || ip == std::net::Ipv4Addr::LOCALHOST => "127.0.0.1",
            IpAddr::V6(ip) if ip.is_unspecified() || ip.is_loopback() => "[::1]",
            _ => return Err(io::Error::other("Tray requires a loopback-accessible listener")),
        };
        let port = bound.port();
        if port == 0 {
            return Err(io::Error::other("Tray requires the bound port"));
        }
        // Coalesce repeated clicks without letting browser requests crowd out Quit.
        let (open_tx, open) = mpsc::channel(1);
        let (exit_tx, exit) = mpsc::channel(1);
        let (toggle_tx, toggle) = mpsc::channel(1);
        let autostart = tokio::task::spawn_blocking(LoginEntry::inspect).await
            .map_err(io::Error::other)?.ok().map(|entry| entry.present);
        let item = Item {
            port,
            icon: icon().ok(),
            autostart,
            changing: false,
            toggle: toggle_tx,
            open: open_tx,
            exit: exit_tx,
        };
        // Keep the default watcher and host checks enabled during registration.
        let handle = timeout(READY_TIMEOUT, item.spawn()).await
            .map_err(|_| io::Error::new(
                io::ErrorKind::TimedOut,
                format!("Linux tray registration timed out after {}ms", READY_TIMEOUT.as_millis()),
            ))?
            .map_err(|_| io::Error::other(
                "Linux tray registration failed. Check the session bus and StatusNotifier support on your desktop.",
            ))?;
        let mut tray = Self {
            handle,
            dashboard: format!("http://{address}:{port}/dashboard"),
            open,
            exit,
            toggle,
            pending_quit: false,
        };
        match tray.exit.try_recv() {
            Ok(Exit::Quit) => tray.pending_quit = true,
            Err(mpsc::error::TryRecvError::Empty) if !tray.handle.is_closed() => {}
            _ => return Err(tray.stopped("Linux tray stopped during registration").await),
        }
        Ok(tray)
    }

    pub async fn wait_for_exit_request(&mut self) -> io::Result<()> {
        if std::mem::take(&mut self.pending_quit) {
            return Ok(());
        }
        let event = tokio::select! {
            biased;
            event = self.exit.recv() => event,
            // A stopped service can retain its item and keep the event senders alive.
            _ = async {
                while !self.handle.is_closed() {
                    tokio::time::sleep(SERVICE_CHECK).await;
                }
            } => self.exit.try_recv().ok(),
            _ = async {
                while let Some(expected) = self.toggle.recv().await {
                    let result = tokio::task::spawn_blocking(move || {
                        if let Err(err) = LoginEntry::toggle(expected) {
                            eprintln!("Could not change auto-start: {err}");
                        }
                        LoginEntry::inspect().map(|entry| entry.present)
                    }).await.map_err(io::Error::other).and_then(|state| state);
                    let state = match result {
                        Ok(present) => Some(present),
                        Err(err) => {
                            eprintln!("Could not read auto-start: {err}");
                            None
                        }
                    };
                    if self.handle.update(move |item| {
                        item.autostart = state;
                        item.changing = false;
                    }).await.is_none() {
                        break;
                    }
                }
            } => self.exit.try_recv().ok(),
            _ = async {
                while self.open.recv().await.is_some() {
                    open_dashboard(&self.dashboard).await;
                }
            } => self.exit.try_recv().ok(),
        };
        match event {
            Some(Exit::Quit) => Ok(()),
            Some(Exit::Offline) => Err(self.stopped("Linux tray watcher disconnected").await),
            None => Err(self.stopped("Linux tray stopped").await),
        }
    }

    async fn stopped(&self, reason: &'static str) -> io::Error {
        match self.shutdown().await {
            Ok(()) => io::Error::other(reason),
            Err(err) => io::Error::new(err.kind(), format!("{reason}: {err}")),
        }
    }

    async fn shutdown(&self) -> io::Result<()> {
        if !self.handle.is_closed() {
            timeout(CLOSE_TIMEOUT, self.handle.shutdown()).await.map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "Linux tray shutdown timed out")
            })?;
        }
        Ok(())
    }

    pub async fn close(self) -> io::Result<()> {
        self.shutdown().await
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        if !self.handle.is_closed() {
            drop(self.handle.shutdown());
        }
    }
}

async fn open_dashboard(url: &str) {
    let Some((program, args)) = super::dashboard_opener() else {
        println!("Dashboard: {url}");
        return;
    };
    let mut command = Command::new(program);
    command.args(args).arg(url)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .kill_on_drop(true);
    if !matches!(timeout(OPEN_TIMEOUT, command.status()).await, Ok(Ok(status)) if status.success()) {
        eprintln!("Could not open browser. Open {url} manually.");
    }
}
