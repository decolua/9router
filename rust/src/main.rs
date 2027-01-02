use clap::{Parser, error::ErrorKind};
use router9::{
    cli::{self, Cli, Interface},
    db,
    lib::auth::AuthState,
};
use std::{error::Error, io::IsTerminal, net::SocketAddr, sync::Arc};
use tokio::{
    net::TcpListener,
    signal,
    sync::Mutex,
    time::{Duration, timeout},
};
use tokio_util::sync::CancellationToken;

const DRAIN_LIMIT: Duration = Duration::from_secs(5);
// Allow one in-flight delivery and its final database write.
const AUTO_PING_DRAIN_LIMIT: Duration = Duration::from_secs(60).saturating_add(DRAIN_LIMIT);
const DB_CLOSE_LIMIT: Duration = Duration::from_secs(5);

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn exchange_release() -> std::io::Result<()> {
    use std::{ffi::CString, fs, io, os::unix::{ffi::OsStrExt, fs::MetadataExt}};
    let invalid = || io::Error::other("Invalid release exchange");
    let exe = std::env::current_exe()?.canonicalize()?;
    let native = exe.parent().and_then(|p| p.parent()).ok_or_else(invalid)?;
    let package = native.parent().ok_or_else(invalid)?;
    let parent = package.parent().ok_or_else(invalid)?;
    let mut args = std::env::args_os().skip(2);
    let active = std::path::PathBuf::from(args.next().ok_or_else(invalid)?);
    let stage = std::path::PathBuf::from(args.next().ok_or_else(invalid)?);
    if active.parent() != Some(parent) || (package != active.as_path() && package != stage.as_path())
        || active.canonicalize()? != active || stage.canonicalize()? != stage
    { return Err(invalid()); }
    if native.file_name().and_then(|s| s.to_str()) != Some("native") || stage.parent() != Some(parent)
        || stage == active || !stage.file_name().and_then(|n| n.to_str()).and_then(|s| s.strip_prefix(".router9-update-"))
            .is_some_and(|id| id.len() == 6 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
    { return Err(invalid()); }
    let metadata = fs::symlink_metadata(&active)?;
    unsafe extern "C" { fn geteuid() -> u32; }
    // SAFETY: geteuid has no arguments and cannot fail.
    let owner = unsafe { geteuid() };
    if !metadata.is_dir() || metadata.uid() != owner { return Err(invalid()); }
    for ancestor in parent.ancestors() {
        let info = fs::symlink_metadata(ancestor)?;
        if !info.is_dir() || info.mode() & 0o022 != 0 || (info.uid() != owner && info.uid() != 0) {
            return Err(invalid());
        }
    }
    let next = fs::symlink_metadata(&stage)?;
    if !next.is_dir() || next.dev() != metadata.dev() || next.uid() != metadata.uid()
        || next.mode() & 0o022 != 0 || metadata.mode() & 0o022 != 0 || fs::metadata(parent)?.mode() & 0o022 != 0
        || ["package.json", "cli.js"].iter().any(|name| !fs::symlink_metadata(stage.join(name))
            .is_ok_and(|info| info.is_file() && info.nlink() == 1 && info.uid() == owner && info.mode() & 0o022 == 0))
    { return Err(invalid()); }
    for expected in [metadata.dev(), metadata.ino(), next.dev(), next.ino()] {
        if args.next().and_then(|v| v.to_str()?.parse::<u64>().ok()) != Some(expected) { return Err(invalid()); }
    }
    if args.next().is_some() { return Err(invalid()); }
    let left = CString::new(active.as_os_str().as_bytes()).map_err(|_| invalid())?;
    let right = CString::new(stage.as_os_str().as_bytes()).map_err(|_| invalid())?;
    #[cfg(target_os = "macos")]
    let result = {
        unsafe extern "C" { fn renamex_np(a: *const std::ffi::c_char, b: *const std::ffi::c_char, flags: u32) -> i32; }
        const RENAME_SWAP: u32 = 2;
        // SAFETY: both paths are owned, nul-terminated absolute sibling names.
        unsafe { renamex_np(left.as_ptr(), right.as_ptr(), RENAME_SWAP) }
    };
    #[cfg(target_os = "linux")]
    let result = {
        #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
        {
            unsafe extern "C" { fn syscall(number: std::ffi::c_long, ...) -> std::ffi::c_long; }
            #[cfg(target_arch = "x86_64")]
            const SYS_RENAMEAT2: std::ffi::c_long = 316;
            #[cfg(target_arch = "aarch64")]
            const SYS_RENAMEAT2: std::ffi::c_long = 276;
            const AT_FDCWD: i32 = -100;
            const RENAME_EXCHANGE: u32 = 2;
            // SAFETY: Linux renameat2 ABI on the two supported release architectures.
            unsafe { syscall(SYS_RENAMEAT2, AT_FDCWD, left.as_ptr(), AT_FDCWD, right.as_ptr(), RENAME_EXCHANGE) }
        }
        #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
        { return Err(invalid()); }
    };
    if result != 0 { return Err(io::Error::last_os_error()); }
    fs::File::open(parent)?.sync_all()
}

fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|s| s.to_str())
    {
        #[cfg(any(windows, target_os = "macos"))]
        Some("--native-tray") => return cli::tray::run().map_err(Into::into),
        #[cfg(target_os = "linux")]
        Some("--docker-healthcheck") if docker_health::enabled() => return docker_health::check(),
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Some("--exchange-release") => return exchange_release().map_err(Into::into),
        Some("--check-update-db") => {
            let dir = cli::data_dir()?;
            if std::env::var_os("HOME").as_deref() != Some(dir.as_os_str()) || !dir.is_absolute()
                || dir.file_name() != Some(std::ffi::OsStr::new("trial"))
                || !dir.parent().and_then(|p| p.file_name()).and_then(|s| s.to_str()).is_some_and(|s| s.starts_with(".router9-previous-"))
                || !dir.join("db/data.sqlite").is_file() || std::env::var("OFFLINE").as_deref() != Ok("1")
            { return Err("Isolated update snapshot required".into()); }
            return tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
                let pool = db::open(&dir).await?;
                db::check_integrity(&pool).await?;
                let result: Result<(), Box<dyn Error + Send + Sync>> = async {
                    db::get_settings(&pool).await?;
                    let state = AuthState::new(pool.clone(), &dir)?;
                    router9::api::update_probe(state).await?;
                    Ok(())
                }.await;
                db::close(&pool).await;
                result?;
                println!("router9-update-ready:{}", cli::CLI_VERSION);
                Ok(())
            });
        }
        Some("--mitm-priv-op") => {
            let args: Vec<String> = std::env::args().skip(2).collect();
            return router9::lib::mitm::manager::privileged_op(&args).map_err(Into::into);
        }
        Some("--mitm-server") => {
            return tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?
                .block_on(router9::lib::mitm::server::run());
        }
        Some("connect") => std::process::exit(cli::connect::run()),
        Some("xai") => std::process::exit(cli::xai::run()),
        Some("show") => std::process::exit(cli::show::run()),
        _ => (),
    }
    match parse_cli() {
        Ok(args) => {
            #[cfg(target_os = "linux")]
            if docker_health::enabled() {
                return launch_server(args);
            }
            let interface = args.interface(std::io::stdin().is_terminal(), std::io::stdout().is_terminal());
            if interface == Interface::Exit || std::env::var_os(SERVER_CHILD).is_some() {
                return launch_server(args);
            }
            let code = supervise(interface)?;
            std::process::exit(code);
        }
        Err(err) if err.kind() == ErrorKind::DisplayVersion => {
            println!("{}", cli::CLI_VERSION);
            Ok(())
        }
        Err(err) => err.exit(),
    }
}

const PRE_DATABASE_EXIT: i32 = 76;
const CLOSED_STARTUP_EXIT: i32 = 77;
const TRIAL_CRASH_EXIT: i32 = 78;
static OPENING_DATABASE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn launch_server(args: Cli) -> Result<(), Box<dyn Error + Send + Sync>> {
    let result = serve(args);
    if result.is_err() && !OPENING_DATABASE.load(std::sync::atomic::Ordering::Acquire)
        && std::env::var("ROUTER9_UPDATE_TRIAL_VERSION").ok().as_deref() == Some(cli::CLI_VERSION)
    {
        eprintln!("Updated server failed before database startup");
        std::process::exit(PRE_DATABASE_EXIT);
    }
    result
}

const SERVER_CHILD: &str = "ROUTER9_SERVER_CHILD";
const MAX_RESTARTS: u32 = 2;
const STABLE_RUN: Duration = Duration::from_secs(30);
const RESTART_STEP: Duration = Duration::from_secs(1);
const PANIC_EXIT: i32 = 101;

fn crashed(status: std::process::ExitStatus) -> bool {
    if status.code() == Some(PANIC_EXIT) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        // ILL, TRAP, ABRT, FPE, SEGV; BUS differs between Linux and Darwin.
        #[cfg(target_os = "linux")]
        const BUS: i32 = 7;
        #[cfg(not(target_os = "linux"))]
        const BUS: i32 = 10;
        return matches!(status.signal(), Some(4 | 5 | 6 | 8 | 11 | BUS));
    }
    #[cfg(windows)]
    {
        // Access violation, illegal instruction, stack overflow or fail-fast.
        return matches!(status.code().map(|c| c as u32),
            Some(0xc0000005 | 0xc000001d | 0xc00000fd | 0xc0000409));
    }
    #[cfg(not(any(unix, windows)))]
    false
}

#[tokio::main(flavor = "current_thread")]
async fn supervise(interface: Interface) -> Result<i32, Box<dyn Error + Send + Sync>> {
    use std::io::Write;
    use tokio::time::Instant;

    let executable = std::env::current_exe()?;
    let mut command = tokio::process::Command::new(executable);
    command.args(std::env::args_os().skip(1))
        .env(SERVER_CHILD, std::process::id().to_string())
        .kill_on_drop(true);
    #[cfg(unix)]
    let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut interrupt = signal::unix::signal(signal::unix::SignalKind::interrupt())?;
    #[cfg(unix)]
    let mut hangup = signal::unix::signal(signal::unix::SignalKind::hangup())?;
    #[cfg(unix)]
    let shutdown = async {
        use signal::unix::SignalKind;
        tokio::select! {
            _ = interrupt.recv() => SignalKind::interrupt(),
            _ = terminate.recv() => SignalKind::terminate(),
            _ = hangup.recv(), if interface != Interface::Tray => SignalKind::hangup(),
        }
    };
    #[cfg(not(unix))]
    let shutdown = console_shutdown(interface)?;
    tokio::pin!(shutdown);
    let mut trial = std::env::var("ROUTER9_UPDATE_TRIAL_VERSION").ok().as_deref() == Some(cli::CLI_VERSION);
    let mut restarts = 0;
    loop {
        let started = Instant::now();
        let mut child = command.spawn()?;
        let status = tokio::select! {
            biased;
            _signal = &mut shutdown => {
                #[cfg(unix)]
                {
                    unsafe extern "C" {
                        fn kill(pid: i32, sig: i32) -> i32;
                    }
                    if let Some(status) = child.try_wait()? {
                        return Ok(status.code().unwrap_or(0));
                    }
                    let pid = child.id().and_then(|id| i32::try_from(id).ok())
                        .filter(|id| *id > 0).ok_or("Invalid server child PID")?;
                    // SAFETY: Only this handle reaps the child, so its positive PID cannot be reused before wait.
                    if unsafe { kill(pid, _signal.as_raw_value()) } != 0 {
                        let err = std::io::Error::last_os_error();
                        if child.try_wait()?.is_none() {
                            return Err(err.into());
                        }
                    }
                }
                // Windows delivers console events to both processes.
                let status = child.wait().await?;
                return Ok(status.code().unwrap_or(0));
            }
            status = child.wait() => status?,
        };
        if !crashed(status) {
            return Ok(status.code().unwrap_or(1));
        }
        if started.elapsed() >= STABLE_RUN {
            trial = false;
            restarts = 0;
        }
        if restarts >= MAX_RESTARTS {
            let _ = writeln!(std::io::stderr(), "Server crashed ({status}); restart limit reached.");
            // Only a series of confirmed, reaped crashes qualifies for trial rollback.
            return Ok(if trial { TRIAL_CRASH_EXIT } else { status.code().unwrap_or(1) });
        }
        // A previous child may already have written to the live database.
        command.env_remove("ROUTER9_UPDATE_TRIAL_VERSION");
        restarts += 1;
        let delay = RESTART_STEP * restarts;
        let _ = writeln!(std::io::stderr(),
            "Server exited ({status}). Restarting in {}s... ({restarts}/{MAX_RESTARTS})", delay.as_secs());
        tokio::select! {
            biased;
            _ = &mut shutdown => return Ok(0),
            _ = tokio::time::sleep(delay) => (),
        }
    }
}

fn parse_cli() -> Result<Cli, clap::Error> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("-p" | "--port" | "-H" | "--host") => {
                args.next();
            }
            Some("-h" | "--help" | "-v" | "--version") => {
                return Cli::try_parse_from(std::env::args_os().take(1).chain([arg]));
            }
            _ => (),
        }
    }
    Cli::try_parse()
}

async fn keep_h2c_on_http1(
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::http::{HeaderValue, Version, header};

    let headers = request.headers();
    if request.version() != Version::HTTP_11
        || !headers
            .get(header::UPGRADE)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"h2c"))
        || !headers.get_all(header::CONNECTION).iter().any(|value| {
            value
                .as_bytes()
                .split(|byte| *byte == b',')
                .any(|token| token.trim_ascii().eq_ignore_ascii_case(b"upgrade"))
        })
    {
        return next.run(request).await;
    }

    let headers = request.headers_mut();
    headers.remove(header::UPGRADE);
    headers.remove("http2-settings");
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));

    // Hyper already parsed the request, so signal closure on the response too.
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

fn database_startup_message(error: sqlx::Error) -> &'static str {
    const RECOVERY: &str = "Database integrity failure. Preserve the original and verify a backup before manual recovery.";
    match error {
        sqlx::Error::Protocol(reason) => match reason.as_str() {
            "SQLite integrity check failed" => RECOVERY,
            s if s.starts_with("Incomplete legacy JSON:")
                || s.starts_with("Possible interrupted Node JSON migration:") =>
            {
                "Possible interrupted Node migration. Stopped without importing; verify legacy JSON and backups manually."
            }
            "Legacy database requires explicit schema synchronization" => {
                "Older SQLite layout preserved. Back up the database and synchronize a copy with the original Node application before retrying."
            }
            "Legacy key restrictions require explicit migration" => {
                "Legacy key restrictions require explicit migration before restarting."
            }
            "Unexpected database schema" | "Invalid schema version" | "Unsupported schema version" => {
                "Check database schema compatibility before restarting."
            }
            "Concurrent migration" => "Stop other database writers before retrying migration.",
            "WAL unavailable" => "Check database directory permissions and WAL support.",
            _ => "Database setup failed. Verify data files and backups before retrying.",
        },
        sqlx::Error::Database(db) => {
            // SQLite extended codes retain the primary result in the low byte.
            match db.code().and_then(|code| code.parse::<i32>().ok()).map(|code| code & 0xff) {
                Some(11 | 26) => RECOVERY, // SQLITE_CORRUPT or SQLITE_NOTADB
                Some(5 | 6) => "Database busy or locked. Stop other writers before retrying.",
                _ => "Database open or migration failed. Check storage, permissions and backups.",
            }
        }
        _ => "Database open or migration failed. Check DATA_DIR, permissions and backups.",
    }
}

struct StartupSpinner {
    stop: Arc<std::sync::atomic::AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl StartupSpinner {
    fn start(text: String) -> Self {
        const FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = stop.clone();
        let handle = std::thread::spawn(move || {
            use std::io::Write;
            let mut index = 0;
            while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                print!("\r{} {}", FRAMES[index % FRAMES.len()], text);
                let _ = std::io::stdout().flush();
                index += 1;
                for _ in 0..8 {
                    if flag.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            print!("\r\x1b[K");
            let _ = std::io::stdout().flush();
        });
        Self { stop, handle: Some(handle) }
    }

    fn stop(mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for StartupSpinner {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

#[tokio::main]
async fn serve(args: Cli) -> Result<(), Box<dyn Error + Send + Sync>> {
    use std::io::Write;

    let interface = args.interface(std::io::stdin().is_terminal(), std::io::stdout().is_terminal());
    let tray_mode = interface == Interface::Tray;
    let interactive = interface == Interface::Terminal;
    let terminal = std::io::stdout().is_terminal();
    let startup_spinner = terminal.then(|| StartupSpinner::start(format!("Starting 9router v{}...", cli::CLI_VERSION)));
    router9::api::init_console(args.log);
    let dir = cli::data_dir()?;
    let listener = match TcpListener::bind((args.host.as_str(), args.port)).await {
        Ok(listener) => listener,
        Err(err) if err.kind() == std::io::ErrorKind::AddrInUse && args.port != 0 => {
            return Err(format!("Port {} is already in use", args.port).into());
        }
        Err(err) => return Err(err.into()),
    };
    let addr = listener.local_addr()?;
    if let Some(spinner) = startup_spinner {
        spinner.stop();
    }
    let server_spinner = terminal.then(|| StartupSpinner::start("Starting server...".to_owned()));
    #[cfg(target_os = "linux")]
    if docker_health::enabled() {
        docker_health::publish(addr)?;
    }
    #[cfg(unix)]
    let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut interrupt = signal::unix::signal(signal::unix::SignalKind::interrupt())?;
    #[cfg(unix)]
    let mut hangup = signal::unix::signal(signal::unix::SignalKind::hangup())?;
    #[cfg(not(unix))]
    let console = console_shutdown(interface)?;
    OPENING_DATABASE.store(true, std::sync::atomic::Ordering::Release);
    let pool = db::open(&dir).await.map_err(database_startup_message)?;
    router9::lib::mitm::manager::sync_aliases(&pool).await;
    tokio::spawn(router9::lib::mitm::manager::auto_start(pool.clone()));
    let stop = CancellationToken::new();
    let integrity_pool = pool.clone();
    let integrity_stop = stop.clone();
    tokio::spawn(async move {
        if db::check_integrity(&integrity_pool).await.is_err() {
            eprintln!("Database integrity check failed; shutting down server.");
            integrity_stop.cancel();
        }
    });
    let startup = || -> Result<_, Box<dyn Error + Send + Sync>> {
        let state = AuthState::new(pool.clone(), &dir)?;
        let usage_session = db::start_usage_writes()?;
        let (app, mut tasks) = router9::api::listener_router_with_tasks(&state, &listener, stop.clone())?;
        if args.port != 0 && interface != Interface::Exit {
            tasks.other.extend(state.start_background_token_refresh(stop.clone()));
        }
        Ok((state, usage_session, app, tasks))
    };
    let (state, usage_session, app, tasks) = match startup() {
        Ok(initialized) => initialized,
        Err(err) => {
            stop.cancel();
            if timeout(DB_CLOSE_LIMIT, db::close(&pool)).await.is_err() {
                let _ = writeln!(std::io::stderr(), "Database close timed out after startup failure");
            } else if std::env::var("ROUTER9_UPDATE_TRIAL_VERSION").ok().as_deref() == Some(cli::CLI_VERSION) {
                let _ = writeln!(std::io::stderr(), "Updated server failed before accepting requests");
                std::process::exit(CLOSED_STARTUP_EXIT);
            }
            return Err(err);
        }
    };
    if let Some(spinner) = server_spinner {
        spinner.stop();
    }
    if addr.ip().is_unspecified() {
        eprintln!("Listening on all interfaces. Use --host 127.0.0.1 for local-only access.");
    }
    // A detached terminal can reject writes during shutdown.
    macro_rules! shutdown_log {
        ($($arg:tt)*) => {{
            #[cfg(unix)]
            {
                let _ = writeln!(std::io::stderr(), $($arg)*);
            }
            #[cfg(not(unix))]
            eprintln!($($arg)*);
        }};
    }
    let shutdown = async move {
        #[cfg(unix)]
        tokio::select! {
            _ = interrupt.recv() => (),
            _ = async {
                loop {
                    hangup.recv().await;
                    if !cli::stay_in_tray() {
                        break;
                    }
                }
            }, if !tray_mode => (),
            _ = terminate.recv() => (),
        }
        #[cfg(not(unix))]
        console.await;
    };
    let shutdown_slot = Arc::new(Mutex::new(Some(stop.clone())));
    let app = app
        .layer(axum::Extension(shutdown_slot))
        .layer(axum::Extension(stop.child_token()));
    let menu = async {
        let latest = cli::npm_update(&app, &state, &dir, &args).await;
        if interface == Interface::Exit {
            return cli::MenuExit::Stop;
        }
        if !interactive {
            return std::future::pending().await;
        }
        match cli::menu(&app, &state, &dir, addr, latest).await {
            Ok(action) => action,
            Err(err) => {
                shutdown_log!("Terminal UI unavailable: {err}; server remains in the foreground");
                std::future::pending().await
            }
        }
    };
    let http = if args.log || interface == Interface::Server || (!terminal && std::env::var_os(SERVER_CHILD).is_some()) {
        app.clone().layer(axum::middleware::from_fn(router9::api::log_http_request))
    } else {
        app.clone()
    };
    let app = http
        .layer(axum::middleware::from_fn(keep_h2c_on_http1))
        .into_make_service_with_connect_info::<SocketAddr>();
    let dashboard = cli::dashboard_address(addr);
    // A service launcher may close its output pipe as soon as it sees the bound port.
    if !terminal {
        let _ = writeln!(std::io::stdout(), "9router listening on http://{addr}");
    }
    if tray_mode {
        let _ = writeln!(std::io::stdout(), "\n🚀 9router v{}", cli::CLI_VERSION);
        let _ = writeln!(std::io::stdout(), "Server: http://{dashboard}");
    }
    #[cfg(not(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64")))))]
    if tray_mode {
        shutdown_log!("No tray icon available; server running in the foreground.");
    }
    #[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
    let mut tray = None;
    let server = axum::serve(listener, app)
        .with_graceful_shutdown(stop.clone().cancelled_owned())
        .into_future();
    tokio::pin!(server);
    #[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
    let mut exit_message = "Exiting...";
    #[cfg(not(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64")))))]
    let exit_message = "Exiting...";
    let mut background = false;
    let server_result = tokio::select! {
        result = &mut server => Some(result),
        _ = shutdown => None,
        _ = async {
            #[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
            if tray_mode || interactive {
                tokio::task::yield_now().await;
                match watch_tray(addr, &mut tray, tray_mode).await {
                    Ok(()) => {
                        exit_message = "Shutting down from tray...";
                        return;
                    }
                    Err(err) if interactive => {
                        shutdown_log!("Tray unavailable: {err}; continuing with terminal menu");
                    }
                    Err(err) => {
                        let _ = writeln!(std::io::stdout(), "\n⚠️  No tray icon — the server keeps running.");
                        let _ = writeln!(std::io::stdout(), "   {err}");
                        let _ = writeln!(std::io::stdout(), "   Dashboard: http://{}/dashboard\n", cli::dashboard_address(addr));
                    }
                }
            }
            std::future::pending::<()>().await;
        } => None,
        _ = stop.cancelled() => None,
        action = menu => {
            background = matches!(action, cli::MenuExit::Background) && !stop.is_cancelled();
            None
        },
    };
    if !background && server_result.as_ref().is_none_or(|result| result.is_ok()) {
        let _ = writeln!(std::io::stdout(), "\n{exit_message}");
    }
    let started = tokio::time::Instant::now();
    stop.cancel();
    usage_session.flush_pending();
    let deadline = started + DRAIN_LIMIT;
    let workers_done = CancellationToken::new();
    let drain_http = async {
        let result = match server_result {
            Some(result) => Ok(result),
            None => tokio::time::timeout_at(deadline, &mut server).await,
        };
        if let Ok(result) = result {
            let stopped = result.is_ok();
            return (result, Some(stopped));
        }
        // Keep polling late HTTP connections while longer-lived workers are draining.
        let stopped = tokio::select! {
            _ = workers_done.cancelled() => None,
            late = &mut server => Some(late.is_ok()),
        };
        let err = std::io::Error::new(std::io::ErrorKind::TimedOut, "HTTP shutdown timed out");
        (Err(err), stopped)
    };
    let close_tray = async {
        #[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
        if let Some(tray) = tray {
            match tokio::time::timeout_at(deadline, tray.close()).await {
                Ok(Ok(())) => (),
                Ok(Err(err)) => return Err(std::io::Error::other(format!("Tray close failed: {err}"))),
                Err(_) => return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Tray close timed out",
                )),
            }
        }
        Ok::<(), std::io::Error>(())
    };
    let workers = std::iter::once((tasks.oauth, AuthState::OAUTH_DRAIN_LIMIT))
        .chain(tasks.auto_ping.map(|task| (task, AUTO_PING_DRAIN_LIMIT)))
        .chain(tasks.other.into_iter().map(|task| (task, DRAIN_LIMIT)));
    let drain_workers = futures_util::future::join_all(workers.map(|(mut task, limit)| async move {
        let outcome = tokio::time::timeout_at(started + limit, &mut task).await;
        if outcome.is_err() {
            task.abort();
        }
        (task, outcome)
    }));
    let wait_workers = async {
        let drained = drain_workers.await;
        workers_done.cancel();
        drained
    };
    let ((mut result, http_stopped), tray_result, drained) =
        tokio::join!(drain_http, close_tray, wait_workers);
    if let Err(err) = tray_result {
        shutdown_log!("{err}");
        result = result.and(Err(err));
    }
    let mut aborted = Vec::new();
    for (task, outcome) in drained {
        let err = match outcome {
            Ok(Ok(())) => continue,
            Ok(Err(_)) => std::io::Error::other("Background task stopped unexpectedly"),
            Err(_) => {
                aborted.push(task);
                std::io::Error::new(std::io::ErrorKind::TimedOut, "Background shutdown timed out")
            }
        };
        shutdown_log!("{err}");
        result = result.and(Err(err));
    }
    // HTTP, cancellation and SQLite close share the final shutdown budget.
    let deadline = tokio::time::Instant::now() + DB_CLOSE_LIMIT;
    let cancellations = futures_util::future::join_all(aborted.into_iter().map(|task| async move {
        match tokio::time::timeout_at(deadline, task).await {
            Ok(Ok(())) => (),
            Ok(Err(err)) if err.is_cancelled() => (),
            Ok(Err(_)) => shutdown_log!("Background task failed during cancellation"),
            Err(_) => {
                shutdown_log!("Background task cancellation still pending");
                return false;
            }
        }
        true
    }));
    let finish_http = async {
        if let Some(stopped) = http_stopped {
            return stopped;
        }
        match tokio::time::timeout_at(deadline, &mut server).await {
            Ok(Ok(())) => return true,
            Ok(Err(_)) => shutdown_log!("HTTP shutdown failed"),
            Err(_) => shutdown_log!("HTTP connections still pending"),
        }
        false
    };
    let (http_stopped, workers_stopped) = tokio::join!(finish_http, cancellations);
    if !http_stopped || workers_stopped.contains(&false) {
        shutdown_log!("Database close skipped: usage drain unconfirmed; writers may still be active");
        result?;
        return Err("Shutdown incomplete".into());
    }
    match tokio::time::timeout_at(deadline, db::drain_usage_writes()).await {
        Ok(true) => (),
        Ok(false) => {
            shutdown_log!("Shutdown incomplete: usage write failed");
            result = result.and(Err(std::io::Error::other("Usage write failed")));
        }
        Err(_) => {
            shutdown_log!("Database close skipped: usage writes still pending");
            result?;
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Usage shutdown timed out",
            ).into());
        }
    }
    if tokio::time::Instant::now() >= deadline
        || tokio::time::timeout_at(deadline, db::close(&pool)).await.is_err()
    {
        let err = std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "Database close timed out during shutdown",
        );
        shutdown_log!("{err}");
        result = result.and(Err(err));
    }
    result?;
    if router9::api::update_requested() {
        // Reserved launcher handoff only after successful drain and database close.
        const UPDATE_EXIT: i32 = 75;
        std::process::exit(UPDATE_EXIT);
    }
    if background {
        start_background(addr, args.no_browser).await?;
    }
    Ok(())
}

// Hand off only after the listener, tray and database have drained successfully.
async fn start_background(addr: SocketAddr, no_browser: bool) -> std::io::Result<()> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    let mut cmd = tokio::process::Command::new(std::env::current_exe()?);
    if no_browser { cmd.arg("--no-browser"); }
    cmd.args(["--tray", "--skip-update", "--host"])
        .arg(addr.ip().to_string()).arg("--port").arg(addr.port().to_string())
        .env_remove(SERVER_CHILD)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe extern "C" { fn setsid() -> i32; }
        // SAFETY: setsid is async-signal-safe and does not touch shared Rust state.
        unsafe { cmd.as_std_mut().pre_exec(|| {
            if setsid() < 0 { return Err(std::io::Error::last_os_error()); }
            Ok(())
        }); }
    }
    #[cfg(windows)]
    {
        const DETACHED_PROCESS: u32 = 0x00000008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    let mut child = cmd.spawn()?;
    let pipe = child.stdout.take().ok_or_else(|| std::io::Error::other("Missing startup pipe"))?;
    let expected = format!("9router listening on http://{addr}");
    let mut lines = BufReader::new(pipe).lines();
    let ready = timeout(Duration::from_secs(60), async {
        while let Some(line) = lines.next_line().await? {
            if line == expected { return Ok::<_, std::io::Error>(true); }
        }
        Ok(false)
    }).await;
    if !matches!(ready, Ok(Ok(true))) || child.try_wait()?.is_some() {
        let _ = child.kill().await;
        return Err(std::io::Error::other("Background server did not confirm startup"));
    }
    let pid = child.id().ok_or_else(|| std::io::Error::other("Background server exited"))?;
    drop(child);
    println!("\n🔔 9Router is now running in background (PID: {pid})");
    println!("   Server: http://{}", cli::dashboard_address(addr));
    println!("\n💡 You can close this terminal. Right-click tray icon to quit.\n");
    Ok(())
}

#[cfg(any(windows, target_os = "linux", all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64"))))]
async fn watch_tray(addr: SocketAddr, tray: &mut Option<cli::tray::Tray>, announce: bool) -> std::io::Result<()> {
    let active = tray.insert(cli::tray::Tray::start(addr).await?);
    if announce {
        let message = "\n💡 Router is now running in system tray. Close this terminal if you want.\n   Right-click tray icon to open dashboard or quit.\n\n";
        let _ = std::io::Write::write_all(&mut std::io::stdout(), message.as_bytes());
    }
    active.wait_for_exit_request().await
}

#[cfg(windows)]
fn console_shutdown(interface: Interface) -> std::io::Result<impl Future<Output = ()>> {
    use signal::windows;

    let mut interrupt = windows::ctrl_c()?;
    let mut close = windows::ctrl_close()?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => (),
            _ = close.recv(), if interface != Interface::Tray => (),
        }
    })
}

#[cfg(not(any(unix, windows)))]
fn console_shutdown(_: Interface) -> std::io::Result<impl Future<Output = ()>> {
    Ok(async {
        if let Err(err) = signal::ctrl_c().await {
            eprintln!("Signal handler failed: {err}; shutting down");
        }
    })
}

#[cfg(target_os = "linux")]
mod docker_health {
    use std::{
        error::Error,
        fs::{self, OpenOptions},
        io::{self, Read, Write},
        net::{Ipv4Addr, Ipv6Addr, SocketAddr},
        os::unix::fs::{MetadataExt, OpenOptionsExt},
        time::Duration,
    };

    pub fn enabled() -> bool {
        option_env!("ROUTER9_DISTRIBUTION") == Some("docker")
    }

    const ENDPOINT: &str = "/run/router9/health";
    const MAX_ENDPOINT_BYTES: u64 = 64;

    pub fn publish(mut addr: SocketAddr) -> io::Result<()> {
        if addr.ip().is_unspecified() {
            addr.set_ip(if addr.is_ipv4() {
                Ipv4Addr::LOCALHOST.into()
            } else {
                Ipv6Addr::LOCALHOST.into()
            });
        }
        let tmp = format!("{ENDPOINT}.{}", uuid::Uuid::new_v4());
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        write!(file, "{addr}")?;
        fs::rename(tmp, ENDPOINT)
    }

    #[tokio::main(flavor = "current_thread")]
    pub async fn check() -> Result<(), Box<dyn Error + Send + Sync>> {
        let meta = fs::symlink_metadata(ENDPOINT)?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.mode() & 0o7777 != 0o600
            || meta.uid() != fs::metadata("/run/router9")?.uid()
            || meta.len() > MAX_ENDPOINT_BYTES
        {
            return Err("Invalid health endpoint file".into());
        }
        let file = fs::File::open(ENDPOINT)?;
        let opened = file.metadata()?;
        if opened.dev() != meta.dev() || opened.ino() != meta.ino() {
            return Err("Health endpoint changed".into());
        }
        let mut text = String::new();
        file.take(MAX_ENDPOINT_BYTES + 1).read_to_string(&mut text)?;
        let addr: SocketAddr = text.parse()?;
        let ip = addr.ip().to_canonical();
        if addr.port() == 0
            || ip.is_unspecified()
            || ip.is_multicast()
            || ip == Ipv4Addr::BROADCAST
            || addr.to_string() != text
        {
            return Err("Invalid health address".into());
        }
        // Keep even a stale or tampered destination on the container loopback device.
        let mut response = reqwest::Client::builder()
            .interface("lo")
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(4))
            .build()?
            .get(format!("http://{addr}/api/health"))
            .send()
            .await?;
        let expected = br#"{"ok":true}"#;
        if response.status() != reqwest::StatusCode::OK {
            return Err("Health status failed".into());
        }
        let mut remaining = expected.as_slice();
        while let Some(chunk) = response.chunk().await? {
            remaining = remaining
                .strip_prefix(chunk.as_ref())
                .ok_or("Invalid health body")?;
        }
        if !remaining.is_empty() {
            return Err("Incomplete health body".into());
        }
        Ok(())
    }
}
