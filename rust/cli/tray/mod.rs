const ICON: &str = concat!(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABmJLR0QA/wD/AP+gvaeTAAADaElEQVRYhcXVz2uc",
    "RRzH8ffMPtlkmzTrpomJBEtjmkZMIEH8UcUGvAnNQYRQaoRStQbEIihSpH9AQWNBetBG8KLxYPWgEAP20FPBotCF",
    "pKHY1ChNYpOaJttks3l2s8/Hw8anP9KQWSnZuTw8M/PwembmO9+vYa3p6O7yTCzVJ6NXFdAuqJRACGltjkDhU+E7",
    "G/Tf/Z3SgcyokQaz3sJAyyl8AAOwfHxHIzkzJOi4H/IA8Hu+J1mmSPejn89NmcLKFy5sIV4YC5QMoqm9NhNL9W05",
    "LiFDp8lVH/GEerccD/tMryXgidLgINFuA0NViXCEqmwJcSSwpcQBvP+FG0v0sb14DzeDV0FudpyV38+jVb8oXAKv",
    "WDzaso/4wU/xandxZ8unZrj57TGWLv7gjAuwxeEvUPP2dyGubIYgPQ9AJF5P3ZtfUvnUK874Wgy4brsh3tOPiZQB",
    "kBo6weQHTVw71szsF4fQqg/GUnvwJCZW7YQLYZ1wwKt/HK9hDwD+lfOkfvqIYNVHgUhf/JFb504DYGNxqp454ITf",
    "dQs2i3YbbwjPOzs9ti7a/Wsj4XisdZ9zYrMuOEB+cS4Eojs710V7dGfH7fH6Pc65xbrgEmSnR8nPTwFQ3vQ0NT0n",
    "iFTVQjTG9q7Xib/YF/6A3VbtnFvM7Ls12gz/rz/WsZ+6I1+BMdzbFn/7nm2tXUS215G7McHV452b4hvego0yXDo5",
    "xMxnB8j+fTmElc+xcO40M4PvYSsTAKwu/uOcW7xi0+vy6FnSIz9j4w3Yiji5+UnyK2nKdz2JsR4A/tSYEy6B54rj",
    "RUns/xAMBCtpbg5/ghauh3Mf6jp8+zhGzjrXE8+5sKxmqWh+lordzwGFzDc31E8+t0yi6w3iz79WWP30ZRaTw064",
    "BGbqaEKb4hSuWlljG43vD2Nj1euCECDw0/x18mXSVy844bCWB1xwAf7kJSb7XyIz/ss6PPPHr/z5cXdRuARm8p3C",
    "DhRbz73aJsofaUUCf2Yc//q487bfueD73oLNcAlyNybIzk44R/tGcWaFlorF2aC/WFxwywrGSoSDzJgl4OtS4BLk",
    "DYM26y0MCJJbjQuSCX9pwLacwi9TpFuBkluJm0jQ3XaGbFjWLvUQLd9R/VYg0yvRLlT1YHEtSXYkMHyT8JcG2s6Q",
    "BfgXnN3r7nZeD2IAAAAASUVORK5CYII=",
);

use std::{io, net::SocketAddr, process::Stdio, time::Duration};
use tao::{
    event::{Event, StartCause},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::run_return::EventLoopExtRunReturn,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    time::timeout,
};
use tray_icon::{
    Icon, TrayIconBuilder,
    menu::{Menu, MenuEvent, MenuItem},
};
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos::LoginEntry;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::LoginEntry;
const READY: u8 = b'R';
const QUIT: u8 = b'Q';
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

// The same executable owns the native main thread and exits on parent pipe closure.
pub struct Tray {
    child: Child,
}
impl Tray {
    pub async fn start(bound: SocketAddr) -> io::Result<Self> {
        let addr = super::dashboard_address(bound);
        validate(addr)?;
        let mut cmd = Command::new(std::env::current_exe()?);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let child = cmd
            .arg("--native-tray")
            .arg(addr.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut tray = Self { child };
        if timeout(READY_TIMEOUT, tray.read()).await?? != READY {
            return Err(io::Error::other("Tray failed to register"));
        }
        Ok(tray)
    }
    async fn read(&mut self) -> io::Result<u8> {
        self.child
            .stdout
            .as_mut()
            .ok_or_else(|| io::Error::other("Missing tray output"))?
            .read_u8()
            .await
    }
    pub async fn wait_for_exit_request(&mut self) -> io::Result<()> {
        if self.read().await? == QUIT {
            Ok(())
        } else {
            Err(io::Error::other("Invalid tray event"))
        }
    }
    pub async fn close(mut self) -> io::Result<()> {
        drop(self.child.stdin.take());
        match timeout(CLOSE_TIMEOUT, self.child.wait()).await {
            Ok(status) => {
                if status?.success() {
                    Ok(())
                } else {
                    Err(io::Error::other("Tray exited unexpectedly"))
                }
            }
            Err(_) => self.child.kill().await,
        }
    }
}
fn validate(addr: SocketAddr) -> io::Result<()> {
    if addr.port() == 0
        || matches!(addr,SocketAddr::V6(v) if v.scope_id()!=0)
        || (cfg!(target_os = "macos") && !addr.ip().is_loopback())
    {
        return Err(io::Error::other("Invalid tray address"));
    }
    Ok(())
}
fn icon() -> io::Result<Icon> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(ICON)
        .map_err(io::Error::other)?;
    let mut decoder = png::Decoder::new(bytes.as_slice());
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(io::Error::other)?;
    let mut rgba = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut rgba).map_err(io::Error::other)?;
    rgba.truncate(info.buffer_size());
    Icon::from_rgba(rgba, info.width, info.height).map_err(io::Error::other)
}
enum Action {
    Open,
    Login,
    Quit,
    Stop,
    Updated(&'static str, bool),
}
fn signal(byte: u8) -> io::Result<()> {
    use std::io::Write;
    let mut out = io::stdout().lock();
    out.write_all(&[byte])?;
    out.flush()
}
pub fn run() -> io::Result<()> {
    use std::io::{IsTerminal, Read};
    if io::stdin().is_terminal() || io::stdout().is_terminal() {
        return Err(io::Error::other("Private tray pipes required"));
    }
    let addr = std::env::args()
        .nth(2)
        .and_then(|v| v.parse::<SocketAddr>().ok())
        .ok_or_else(|| io::Error::other("Missing tray address"))?;
    validate(addr)?;
    #[cfg(windows)]
    let _guard = windows::acquire()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let mut events = EventLoopBuilder::<Action>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        events.set_activation_policy(ActivationPolicy::Accessory);
    }
    let stop = events.create_proxy();
    std::thread::spawn(move || {
        let _ = io::stdin().read(&mut [0]);
        let _ = stop.send_event(Action::Stop);
    });
    let proxy = events.create_proxy();
    MenuEvent::set_event_handler(Some(move |e: MenuEvent| {
        let action = match e.id.0.as_str() {
            "open" => Action::Open,
            "login" => Action::Login,
            "quit" => Action::Quit,
            _ => return,
        };
        let _ = proxy.send_event(action);
    }));
    #[cfg(windows)]
    {
        let proxy = events.create_proxy();
        tray_icon::TrayIconEvent::set_event_handler(Some(move |e| {
            if matches!(e, tray_icon::TrayIconEvent::DoubleClick { .. }) {
                let _ = proxy.send_event(Action::Open);
            }
        }));
    }
    let proxy = events.create_proxy();
    let mut active = None;
    let mut result = Ok(());
    let mut busy = false;
    events.run_return(|event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => match make_menu(addr.port(), &runtime) {
                Ok(items) => active = Some(items),
                Err(error) => {
                    result = Err(error);
                    *flow = ControlFlow::Exit;
                }
            },
            Event::UserEvent(Action::Stop) => *flow = ControlFlow::Exit,
            Event::UserEvent(Action::Quit) => {
                result = signal(QUIT);
                *flow = ControlFlow::Exit;
            }
            Event::UserEvent(Action::Open) => {
                runtime.spawn(open_dashboard(addr));
            }
            Event::UserEvent(Action::Login) if !busy => {
                if let Some((_, item)) = &active {
                    if !item.is_enabled() {
                        return;
                    }
                    item.set_enabled(false);
                    busy = true;
                    let proxy = proxy.clone();
                    runtime.spawn(async move {
                        if let Err(error) = LoginEntry::toggle().await {
                            eprintln!("Auto-start failed: {error}");
                        }
                        let (title, enabled) = LoginEntry::menu().await;
                        let _ = proxy.send_event(Action::Updated(title, enabled));
                    });
                }
            }
            Event::UserEvent(Action::Updated(title, enabled)) => {
                busy = false;
                if let Some((_, item)) = &active {
                    item.set_text(title);
                    item.set_enabled(enabled);
                }
            }
            _ => (),
        }
    });
    drop(active);
    runtime.shutdown_background();
    result
}

pub async fn enable_auto_start() -> io::Result<()> {
    LoginEntry::enable().await
}

fn make_menu(
    port: u16,
    runtime: &tokio::runtime::Runtime,
) -> io::Result<(tray_icon::TrayIcon, MenuItem)> {
    let menu = Menu::new();
    let status = MenuItem::new(format!("9Router (Port {port})"), false, None);
    let open = MenuItem::with_id("open", "Open Dashboard", true, None);
    let (title, enabled) = runtime.block_on(LoginEntry::menu());
    let login = MenuItem::with_id("login", title, enabled, None);
    let quit = MenuItem::with_id("quit", "Quit", true, None);
    menu.append_items(&[&status, &open, &login, &quit])
        .map_err(io::Error::other)?;
    let tray = TrayIconBuilder::new()
        .with_tooltip(format!("9Router - Port {port}"))
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(cfg!(target_os = "macos"))
        .with_icon(icon()?)
        .build()
        .map_err(io::Error::other)?;
    signal(READY)?;
    Ok((tray, login))
}

async fn open_dashboard(addr: SocketAddr) {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(windows)]
    let mut cmd = Command::new(r"C:\Windows\explorer.exe");
    let command = cmd
        .arg(format!("http://{addr}/dashboard"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if !matches!(timeout(Duration::from_secs(5),command.status()).await,Ok(Ok(status)) if status.success())
    {
        eprintln!("Cannot open dashboard");
    }
}
