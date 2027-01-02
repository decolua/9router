#![cfg(unix)]

use reqwest::{Client, Method, StatusCode, redirect::Policy};
use router9::db;
use serde_json::{Value, json};
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use std::{
    env, fs,
    net::{Ipv4Addr, SocketAddrV4},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::Duration,
};
use tokio::time::{sleep, timeout};

const START_LIMIT: Duration = Duration::from_secs(15);
const STOP_LIMIT: Duration = Duration::from_secs(12);
const HTTP_LIMIT: Duration = Duration::from_secs(3);
const LISTENING: &str = "9router listening on http://";

fn isolated_root() -> PathBuf {
    assert_eq!(env::var("STARTUP_ISOLATED_LOOPBACK").as_deref(), Ok("1"));
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join(".sandbox/k03/health");
    let owner = fs::metadata(&root).unwrap().uid();
    assert_eq!(root.canonicalize().unwrap(), root);
    for (key, subdir) in [("HOME", "home"), ("DATA_DIR", "data"), ("TMPDIR", "tmp")] {
        let dir = root.join(subdir);
        assert_eq!(env::var_os(key).as_deref(), Some(dir.as_os_str()));
        assert_eq!(dir.canonicalize().unwrap(), dir);
        let meta = fs::metadata(dir).unwrap();
        assert!(meta.is_dir());
        assert_eq!(meta.uid(), owner);
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);
    }
    root.join("tmp")
}

fn startup_binary(root: &Path) -> PathBuf {
    use ring::digest::{Context, SHA256};
    use std::{io::Read, os::unix::fs::OpenOptionsExt};

    let direct = Path::new(env!("CARGO_MANIFEST_DIR")).join("target-direct/debug/router9");
    let Some(pin) = env::var_os("STARTUP_DIRECT_SHA256") else {
        let cargo = PathBuf::from(option_env!("CARGO_BIN_EXE_router9").expect("missing Cargo binary or STARTUP_DIRECT_SHA256"));
        assert_ne!(cargo.canonicalize().unwrap(), direct, "direct binary requires STARTUP_DIRECT_SHA256");
        return cargo;
    };
    let pin = pin.to_str().expect("invalid SHA256");
    assert!(pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(direct.canonicalize().unwrap(), direct);
    let meta = direct.symlink_metadata().unwrap();
    assert!(meta.is_file() && meta.uid() == root.metadata().unwrap().uid());
    assert_eq!(meta.mode() & 0o7122, 0o100);
    let mut source = fs::File::open(&direct).unwrap();
    let opened = source.metadata().unwrap();
    assert_eq!((opened.dev(), opened.ino()), (meta.dev(), meta.ino()));
    let snapshot = root.join("router9");
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o500).open(&snapshot).unwrap();
    assert_eq!(std::io::copy(&mut source, &mut file).unwrap(), meta.len());
    drop(file);
    let mut file = fs::File::open(&snapshot).unwrap();
    let mut digest = Context::new(&SHA256);
    let mut buffer = [0u8; 32768];
    loop {
        let n = file.read(&mut buffer).unwrap();
        if n == 0 { break; }
        digest.update(&buffer[..n]);
    }
    let actual: String = digest.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(actual, pin.to_ascii_lowercase(), "direct binary SHA256 mismatch");
    snapshot
}

struct Server(Child, #[allow(dead_code)] tempfile::TempDir);

impl Drop for Server {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

impl Server {
    async fn start(root: &Path) -> (Self, SocketAddrV4) {
        use std::io::{BufRead, BufReader};
        let executable = tempfile::tempdir_in(root).unwrap();
        let mut server = Self(Command::new(startup_binary(executable.path()))
            .env_clear()
            .current_dir(root)
            .env("HOME", root.join("home"))
            .env("DATA_DIR", root.join("data"))
            .env("TMPDIR", root.join("tmp"))
            .args(["--host", "127.0.0.1", "--port", "0", "--no-browser", "--skip-update"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn().unwrap(), executable);
        let stdout = server.0.stdout.take().unwrap();
        let (send, recv) = tokio::sync::oneshot::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(value) = line.strip_prefix(LISTENING) {
                    let _ = send.send(value.parse::<SocketAddrV4>());
                    break;
                }
            }
        });
        let addr = timeout(START_LIMIT, recv).await.expect("startup timeout")
            .expect("missing bound address").expect("invalid bound address");
        assert_eq!(*addr.ip(), Ipv4Addr::LOCALHOST);
        assert_ne!(addr.port(), 0);
        assert!(server.0.try_wait().unwrap().is_none());
        (server, addr)
    }

    async fn stop(mut self) {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        const SIGTERM: i32 = 15;
        let pid = i32::try_from(self.0.id()).unwrap();
        assert!(pid > 1 && self.0.try_wait().unwrap().is_none());
        // SAFETY: only signal our unreaped child; no other thread owns its handle.
        assert_eq!(unsafe { kill(pid, SIGTERM) }, 0);
        timeout(STOP_LIMIT, async {
            loop {
                if let Some(status) = self.0.try_wait().unwrap() {
                    assert!(status.success(), "unexpected exit: {status}");
                    break;
                }
                sleep(Duration::from_millis(25)).await;
            }
        }).await.expect("graceful shutdown timeout");
    }
}

async fn check_health(addr: SocketAddrV4) {
    let client = Client::builder().no_proxy().redirect(Policy::none())
        .timeout(HTTP_LIMIT).build().unwrap();
    for (method, status) in [(Method::GET, StatusCode::OK), (Method::OPTIONS, StatusCode::NO_CONTENT)] {
        let response = client.request(method, format!("http://{addr}/api/health"))
            .send().await.unwrap();
        assert_eq!(response.status(), status);
        for (key, value) in [
            ("access-control-allow-origin", "*"),
            ("access-control-allow-methods", "GET, OPTIONS"),
            ("access-control-allow-headers", "*"),
        ] {
            assert_eq!(response.headers()[key], value);
        }
        let body = response.bytes().await.unwrap();
        if status == StatusCode::OK {
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"ok":true}));
        } else {
            assert!(body.is_empty());
        }
    }
}

#[tokio::test]
#[ignore = "requires verified K-03 health sandbox and STARTUP_ISOLATED_LOOPBACK=1"]
async fn cli_health_shutdown_and_reopen() {
    let run = tempfile::tempdir_in(isolated_root()).unwrap();
    let root = run.path();
    for dir in ["home", "data", "tmp"] {
        fs::create_dir(root.join(dir)).unwrap();
    }
    let data = root.join("data");
    let marker = uuid::Uuid::new_v4().to_string();
    let password = uuid::Uuid::new_v4().to_string();
    let hash = bcrypt::hash(&password, bcrypt::DEFAULT_COST).unwrap();
    let pool = db::open(&data).await.unwrap();
    db::update_settings(&pool, &json!({"startupMarker":marker,"requireLogin":true,"password":hash})).await.unwrap();
    pool.close().await;

    for _ in 0..2 {
        let (server, addr) = Server::start(root).await;
        check_health(addr).await;
        let client = Client::builder().no_proxy().redirect(Policy::none()).build().unwrap();
        let login = client.post(format!("http://{addr}/api/auth/login"))
            .timeout(START_LIMIT).json(&json!({"password":password})).send().await.unwrap();
        assert_eq!(login.status(), StatusCode::OK);
        let cookie = login.headers()["set-cookie"].to_str().unwrap().split_once(';').unwrap().0;
        let mut stream = timeout(HTTP_LIMIT, async {
            let mut response = client.get(format!("http://{addr}/api/usage/stream"))
                .header("cookie", cookie).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["content-type"], "text/event-stream");
            let mut first = Vec::new();
            while !first.windows(2).any(|pair| pair == b"\n\n") {
                let chunk = response.chunk().await.unwrap().expect("missing usage activity");
                first.extend_from_slice(&chunk);
            }
            assert!(first.starts_with(b"event: activity\ndata: []\n\n"));
            response
        }).await.expect("usage stream startup timeout");

        const OPEN_PROBE: Duration = Duration::from_millis(100);
        const STREAM_STOP_LIMIT: Duration = Duration::from_secs(4);
        let read_to_eof = async {
            while stream.chunk().await?.is_some() {}
            Ok::<(), reqwest::Error>(())
        };
        tokio::pin!(read_to_eof);
        if let Ok(result) = timeout(OPEN_PROBE, &mut read_to_eof).await {
            result.expect("usage stream interrupted before SIGTERM");
            panic!("usage stream closed before SIGTERM");
        }

        // Poll stop first to send SIGTERM, then time EOF separately from process exit.
        let ((), eof) = tokio::join!(biased; server.stop(), timeout(STREAM_STOP_LIMIT, read_to_eof));
        eof.expect("usage stream EOF timeout after SIGTERM")
            .expect("usage stream interrupted after SIGTERM");
        let options = SqliteConnectOptions::new().filename(data.join("db/data.sqlite")).read_only(true);
        let mut conn = SqliteConnection::connect_with(&options).await.unwrap();
        let check: String = sqlx::query_scalar("PRAGMA quick_check(1)").fetch_one(&mut conn).await.unwrap();
        assert_eq!(check, "ok");
        let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_one(&mut conn).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&raw).unwrap()["startupMarker"], marker);
        conn.close().await.unwrap();
    }
}
