use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Request, header},
    response::Response,
};
use router9::{api, db, lib::auth::AuthState};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::Path, process::Command};
use tower::ServiceExt;

const LOCAL: [u8; 4] = [127, 0, 0, 1];
const REMOTE: [u8; 4] = [192, 0, 2, 10];
const DEFAULT: &str = "123456";
const CHANGED: &str = "synthetic-changed-password";

async fn open(path: &Path) -> (Router, sqlx::SqlitePool) {
    let pool = db::open(path).await.unwrap();
    let state = AuthState::new(pool.clone(), path).unwrap();
    (api::router(state), pool)
}

async fn send(app: &Router, ip: [u8; 4], request: Request<Body>, expected: u16) -> Response {
    let mut request = request;
    request.extensions_mut().insert(ConnectInfo(SocketAddr::from((ip, 1234))));
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), expected);
    response
}

async fn login(app: &Router, ip: [u8; 4], password: &str, expected: u16) -> Response {
    let request = Request::post("/api/auth/login")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"password": password}).to_string()))
        .unwrap();
    let response = send(app, ip, request, expected).await;
    if expected != 200 {
        assert!(!response.headers().contains_key(header::SET_COOKIE));
    }
    response
}

fn cookie(response: &Response) -> &str {
    response.headers().get_all(header::SET_COOKIE).iter()
        .filter_map(|v| v.to_str().ok()?.split(';').next())
        .find(|v| v.starts_with("auth_token="))
        .expect("session cookie")
}

async fn body(response: Response) -> Value {
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn password_lifecycle() {
    // Isolate the default-password contract without mutating the test runner's environment.
    const CHILD: &str = "ROUTER9_AUTH_CONTRACT_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "password_lifecycle"])
            .env(CHILD, "1")
            .env_remove("INITIAL_PASSWORD")
            .env_remove("JWT_SECRET")
            .status().unwrap();
        assert!(status.success());
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let (app, pool) = open(dir.path()).await;
    db::update_settings(&pool, &json!({"requireLogin": true})).await.unwrap();
    let first = login(&app, LOCAL, DEFAULT, 200).await;
    let change = Request::patch("/api/settings")
        .header(header::COOKIE, cookie(&first))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"currentPassword": DEFAULT, "newPassword": CHANGED}).to_string()))
        .unwrap();
    assert_eq!(body(send(&app, LOCAL, change, 200).await).await["hasPassword"], true);
    let logout = Request::post("/api/auth/logout")
        .header(header::COOKIE, cookie(&first))
        .body(Body::empty()).unwrap();
    let cleared = send(&app, LOCAL, logout, 200).await;
    assert_eq!(cookie(&cleared), "auth_token=");
    drop(app);
    pool.close().await;

    let (app, pool) = open(dir.path()).await;
    let settings = Request::get("/api/settings").header(header::COOKIE, cookie(&cleared))
        .body(Body::empty()).unwrap();
    send(&app, LOCAL, settings, 401).await;
    login(&app, LOCAL, DEFAULT, 401).await;
    let changed = login(&app, REMOTE, CHANGED, 200).await;
    let reset = Request::post("/api/auth/reset-password")
        .header(header::COOKIE, cookie(&changed))
        .body(Body::empty()).unwrap();
    send(&app, LOCAL, reset, 200).await;
    drop(app);
    pool.close().await;

    let (app, pool) = open(dir.path()).await;
    let status = Request::get("/api/auth/status").body(Body::empty()).unwrap();
    let flags = body(send(&app, LOCAL, status, 200).await).await;
    assert_eq!(flags["requireLogin"], true);
    assert_eq!(flags["hasPassword"], false);
    assert_eq!(flags["authenticated"], false);
    let anonymous = Request::get("/api/settings").body(Body::empty()).unwrap();
    send(&app, LOCAL, anonymous, 401).await;
    login(&app, LOCAL, CHANGED, 401).await;
    let denied = login(&app, REMOTE, DEFAULT, 403).await;
    assert_eq!(body(denied).await["mustChangePassword"], true);
    let restored = login(&app, LOCAL, DEFAULT, 200).await;
    let settings = Request::get("/api/settings").header(header::COOKIE, cookie(&restored))
        .body(Body::empty()).unwrap();
    send(&app, LOCAL, settings, 200).await;
    drop(app);
    pool.close().await;
}

#[tokio::test]
async fn password_change_across_processes() {
    use std::{io::Write, process::Stdio};

    const CHILD: &str = "ROUTER9_PASSWORD_WRITER";
    const OPTIONS: [&str; 2] = ["synthetic-left", "synthetic-right"];
    const COORDINATOR: &str = "ROUTER9_PASSWORD_COORDINATOR";
    if std::env::var_os(COORDINATOR).is_none() {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "password_change_across_processes"])
            .env(COORDINATOR, "1")
            .env_remove(CHILD)
            .env_remove("JWT_SECRET")
            .env_remove("INITIAL_PASSWORD")
            .status().unwrap();
        assert!(status.success());
        return;
    }
    if let Ok(index) = std::env::var(CHILD) {
        let index = index.parse::<usize>().unwrap();
        let mut session = String::new();
        std::io::stdin().read_line(&mut session).unwrap();
        assert!(session.starts_with("auth_token="));
        let dir = std::env::current_dir().unwrap();
        let (app, pool) = open(&dir).await;
        let input = json!({"currentPassword": CHANGED, "newPassword": OPTIONS[index]});
        let request = Request::patch("/api/settings")
            .extension(ConnectInfo(SocketAddr::from((LOCAL, 1234))))
            .header(header::COOKIE, session.trim_end())
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(input.to_string())).unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        if status != 200 {
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            let error = body(response).await;
            match status {
                401 => assert!(error == json!({"error":"Invalid current password"}) || error == json!({"error":"Unauthorized"})),
                409 => assert_eq!(error, json!({"error":"Password changed. Please sign in again."})),
                _ => panic!("unexpected password change status: {status}"),
            }
        }
        pool.close().await;
        std::fs::write(dir.join(format!("status-{index}")), status.to_string()).unwrap();
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let (app, pool) = open(dir.path()).await;
    let hash = bcrypt::hash(CHANGED, bcrypt::DEFAULT_COST).unwrap();
    db::update_settings(&pool, &json!({"password":hash, "requireLogin":true})).await.unwrap();
    let first = login(&app, LOCAL, CHANGED, 200).await;
    // Both writers use the same session but cannot share the process-local mutex.
    let mut writers = [0, 1].map(|index| {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "password_change_across_processes"])
            .current_dir(dir.path())
            .env(CHILD, index.to_string())
            .stdin(Stdio::piped())
            .spawn().unwrap()
    });
    for writer in &mut writers {
        writeln!(writer.stdin.take().unwrap(), "{}", cookie(&first)).unwrap();
    }
    let exits = writers.map(|mut writer| writer.wait().unwrap());
    assert!(exits.iter().all(|exit| exit.success()));
    let statuses = [0, 1].map(|index| {
        std::fs::read_to_string(dir.path().join(format!("status-{index}"))).unwrap()
    });
    let winner = match statuses.each_ref().map(String::as_str) {
        ["200", "401" | "409"] => 0,
        ["401" | "409", "200"] => 1,
        _ => panic!("unexpected writer statuses: {statuses:?}"),
    };
    login(&app, LOCAL, CHANGED, 401).await;
    login(&app, LOCAL, OPTIONS[1 - winner], 401).await;
    login(&app, LOCAL, OPTIONS[winner], 200).await;
    drop(app);
    pool.close().await;
}
