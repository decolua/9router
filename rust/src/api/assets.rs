use axum::{
    Json, Router,
    extract::{Extension, OriginalUri},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;
use sqlx::SqlitePool;
use std::path::{Path, PathBuf};
use std::{fs::File, io::{self, Read}};

#[derive(Clone)]
struct Root(Option<PathBuf>);

fn asset_root() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok().filter(|path| path.is_absolute())?;
    let dir = exe.parent()?;
    if option_env!("ROUTER9_DISTRIBUTION") == Some("npm")
        && dir.file_name()?.to_str()?.starts_with(format!("{}-", crate::cli::NPM_PACKAGE).as_str())
    {
        return npm_asset_root(dir);
    }
    #[cfg(debug_assertions)]
    if matches!(dir.join("web").symlink_metadata(), Err(err) if err.kind() == io::ErrorKind::NotFound) {
        let project = Path::new(env!("CARGO_MANIFEST_DIR"));
        if project.is_absolute() {
            return Some(project.to_owned());
        }
    }
    Some(dir.to_owned())
}

fn npm_asset_root(binary_dir: &Path) -> Option<PathBuf> {
    let modules = binary_dir.parent()?;
    let name = crate::cli::NPM_PACKAGE;
    let package = if let Some(root) = std::env::var_os("ROUTER9_NPM_ROOT") {
        PathBuf::from(root)
    } else if modules.file_name()? == "node_modules" && modules.parent()?.file_name()? == name {
        modules.parent()?.to_owned()
    } else {
        modules.join(name)
    };
    if !package.is_absolute() || package.canonicalize().ok()? != package { return None; }
    let manifest = package.join("package.json");
    if !manifest.symlink_metadata().ok()?.is_file() { return None; }
    let meta: serde_json::Value = serde_json::from_slice(&std::fs::read(manifest).ok()?).ok()?;
    let sidecar = binary_dir.file_name()?.to_str()?;
    (meta["name"] == name && meta["version"] == crate::cli::CLI_VERSION
        && meta["optionalDependencies"][sidecar] == crate::cli::CLI_VERSION).then_some(package)
}

pub(super) fn router() -> Router<SqlitePool> {
    pages(Root(asset_root()))
        .merge(super::settings::router())
        .merge(super::usage::router().layer(axum::middleware::map_response(usage_error)))
}

fn pages<S: Clone + Send + Sync + 'static>(root: Root) -> Router<S> {
    let mut app = Router::new();
    for path in [
        "/callback",
        "/dashboard",
        "/dashboard/basic-chat",
        "/dashboard/cli-tools",
        "/dashboard/cli-tools/{toolId}",
        "/dashboard/combos",
        "/dashboard/console-log",
        "/dashboard/endpoint",
        "/dashboard/media-providers/combo/{id}",
        "/dashboard/media-providers/web",
        "/dashboard/media-providers/{kind}",
        "/dashboard/media-providers/{kind}/{id}",
        "/dashboard/mitm",
        "/dashboard/profile",
        "/dashboard/providers",
        "/dashboard/providers/new",
        "/dashboard/providers/{id}",
        "/dashboard/proxy-pools",
        "/dashboard/pxpipe",
        "/dashboard/quota",
        "/dashboard/settings/pricing",
        "/dashboard/skills",
        "/dashboard/token-saver",
        "/dashboard/translator",
        "/dashboard/usage",
        "/landing",
        "/login",
    ] {
        app = app.route(path, get(index));
        app = app.route(&format!("{path}/"), get(index));
    }
    for path in [
        "/assets/{*file}",
        "/providers/{*file}",
        "/icons/{*file}",
        "/backgrounds/{*file}",
        "/i18n/literals/{*file}",
        "/favicon.ico",
        "/favicon.svg",
        "/file.svg",
        "/globe.svg",
        "/next.svg",
        "/vercel.svg",
        "/window.svg",
        "/manifest.webmanifest",
        "/sw.js",
    ] {
        app = app.route(path, get(asset));
    }
    app.nest("/dashboard", Router::new().fallback(missing_page))
        .layer(Extension(root))
}

fn html_preference(item: &str) -> Option<((u8, bool), bool)> {
    let mut parts = item.split(';').map(str::trim);
    let mime = parts.next()?;
    let specificity = if mime.eq_ignore_ascii_case("text/html") { 2 }
        else if mime.eq_ignore_ascii_case("text/*") { 1 }
        else if mime == "*/*" { 0 }
        else { return None };
    let mut charset = false;
    let mut quality = None;
    for param in parts {
        if param.is_empty() { continue; }
        let (name, value) = param.split_once('=')?;
        let value = value.trim();
        if name.trim().eq_ignore_ascii_case("charset") {
            let encoding = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value);
            if !encoding.eq_ignore_ascii_case("utf-8") { return None; }
            charset = true;
            continue;
        }
        if quality.is_some() || !name.trim().eq_ignore_ascii_case("q") { return None; }
        let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
        if fraction.len() > 3 || !fraction.bytes().all(|b| b.is_ascii_digit()) { return None; }
        let nonzero = fraction.bytes().any(|b| b != b'0');
        quality = Some(match whole {
            "0" => nonzero,
            "1" if !nonzero => true,
            _ => return None,
        });
    }
    Some(((specificity, charset), quality.unwrap_or(true)))
}

fn accepts_document(headers: &axum::http::HeaderMap) -> bool {
    let dest = headers.get("sec-fetch-dest");
    if dest.is_some_and(|v| v != "document") { return false; }
    if !headers.contains_key(header::ACCEPT) { return dest.is_some(); }

    // A more specific refusal overrides a wildcard, even for document navigations.
    headers.get_all(header::ACCEPT).iter().filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(html_preference)
        .max_by_key(|&(rank, allowed)| (rank, !allowed))
        .is_some_and(|((specificity, _), allowed)| allowed && (dest.is_some() || specificity == 2))
}

fn dashboard_page_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/dashboard/") else { return false };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    rest.split('/').all(|segment| {
        if segment.is_empty() { return false; }
        let mut decoded = Vec::with_capacity(segment.len());
        let mut bytes = segment.bytes();
        while let Some(byte) = bytes.next() {
            if byte != b'%' {
                decoded.push(byte);
                continue;
            }
            // Only UTF-8 multibyte sequences may be escaped, never ASCII delimiters.
            let mut hex = || char::from(bytes.next()?).to_digit(16);
            let (Some(high), Some(low)) = (hex(), hex()) else { return false };
            let byte = (high * 16 + low) as u8;
            if byte.is_ascii() { return false; }
            decoded.push(byte);
        }
        std::str::from_utf8(&decoded).is_ok_and(|s| {
            s.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '~' | '\u{0300}'..='\u{036f}'))
        })
    })
}

async fn missing_page(
    method: axum::http::Method,
    OriginalUri(uri): OriginalUri,
    headers: axum::http::HeaderMap,
) -> Response {
    use axum::{http::Method, response::Html};

    let document = accepts_document(&headers);
    if !matches!(method, Method::GET | Method::HEAD) || !document || !dashboard_page_path(uri.path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    const PAGE: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>404: This page could not be found.</title><main><h1>404</h1><p>This page could not be found.</p></main></html>";
    (
        StatusCode::NOT_FOUND,
        [
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        [(header::CONTENT_LENGTH, PAGE.len().to_string())],
        Html(if method == Method::HEAD { "" } else { PAGE }),
    ).into_response()
}

pub(super) fn response(status: StatusCode, data: serde_json::Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(data)).into_response()
}
pub(super) fn failure(status: StatusCode, message: &str) -> Response {
    response(status, json!({"error":message}))
}

async fn usage_error(OriginalUri(uri): OriginalUri, res: Response) -> Response {
    if res.status() != StatusCode::INTERNAL_SERVER_ERROR { return res; }
    let message = match uri.path() {
        "/api/usage/chart" => "Failed to fetch chart data",
        "/api/usage/providers" => "Failed to fetch providers",
        "/api/usage/logs" | "/api/usage/request-logs" => "Failed to fetch logs",
        _ => return res,
    };
    failure(res.status(), message)
}

async fn index(
    Extension(root): Extension<Root>,
    OriginalUri(uri): OriginalUri,
    params: crate::proxy::PageParams,
    headers: axum::http::HeaderMap,
) -> Response {
    let path = uri.path();
    // Imported provider and combo IDs can resemble filenames on document navigations.
    let file_request = params.as_ref().is_ok_and(|axum::extract::Path(parts)| {
        parts.iter().any(|(key, part)| {
            if key == "id" && accepts_document(&headers) { return false; }
            part.rsplit_once('.').is_some_and(|(_, ext)| matches!(ext.to_ascii_lowercase().as_str(),
                "js" | "mjs" | "css" | "map" | "html" | "json" | "webmanifest" | "wasm"
                | "woff" | "woff2" | "ttf" | "otf" | "png" | "svg" | "jpg" | "jpeg"
                | "webp" | "avif" | "ico" | "gif" | "txt" | "xml"))
        })
    });
    if let Err(status) = crate::proxy::validate_page(path, params) {
        return status.into_response();
    }
    if file_request { return StatusCode::NOT_FOUND.into_response(); }
    let mut response = serve(root, "index.html").await;
    let headers = response.headers_mut();
    if path == "/dashboard" || path.starts_with("/dashboard/") {
        headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("private, no-store"));
    } else if matches!(path, "/callback" | "/callback/") {
        headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
        headers.insert(header::REFERRER_POLICY, header::HeaderValue::from_static("no-referrer"));
    }
    response
}

async fn asset(Extension(root): Extension<Root>, OriginalUri(uri): OriginalUri) -> Response {
    serve(root, &uri.path()[1..]).await
}

#[cfg(any(target_vendor = "apple", all(any(target_os = "linux", target_os = "android"), any(target_arch = "x86", target_arch = "x86_64", target_arch = "arm", target_arch = "aarch64", target_arch = "riscv64"))))]
fn open_asset(root: &Path, file: &str) -> io::Result<File> {
    use std::{ffi::{CString, c_char, c_int}, os::{fd::{AsRawFd, FromRawFd}, unix::fs::OpenOptionsExt}};

    unsafe extern "C" {
        fn openat(dir: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }
    // Native O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC and O_DIRECTORY.
    #[cfg(target_vendor = "apple")]
    const FLAGS: (c_int, c_int) = (0x100 | 0x4 | 0x1000000, 0x100000);
    #[cfg(all(not(target_vendor = "apple"), any(target_arch = "arm", target_arch = "aarch64")))]
    const FLAGS: (c_int, c_int) = (0x8000 | 0x800 | 0x80000, 0x4000);
    #[cfg(all(not(target_vendor = "apple"), not(any(target_arch = "arm", target_arch = "aarch64"))))]
    const FLAGS: (c_int, c_int) = (0x20000 | 0x800 | 0x80000, 0x10000);
    let (flags, directory) = FLAGS;
    let mut handle = File::options().read(true).custom_flags(flags | directory).open(root)?;
    let mut parts = ["web", "dist"].into_iter().chain(file.split('/')).peekable();
    while let Some(part) = parts.next() {
        let name = CString::new(part)?;
        let mode = if parts.peek().is_some() { flags | directory } else { flags };
        // SAFETY: the parent and NUL-terminated name stay live; O_CREAT is never set.
        let fd = unsafe { openat(handle.as_raw_fd(), name.as_ptr(), mode) };
        if fd < 0 { return Err(io::Error::last_os_error()); }
        // SAFETY: openat returned a fresh descriptor owned solely by this File.
        handle = unsafe { File::from_raw_fd(fd) };
    }
    Ok(handle)
}

#[cfg(windows)]
fn open_asset(root: &Path, file: &str) -> io::Result<File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const OPEN_REPARSE_POINT: u32 = 0x00200000;
    const BACKUP_SEMANTICS: u32 = 0x02000000;
    const REPARSE_POINT: u32 = 0x400;
    const SHARE_READ: u32 = 1;
    let mut path = root.to_owned();
    // Keep each ancestor open without write/delete sharing until the leaf is pinned.
    let mut parents = Vec::new();
    let mut parts = ["web", "dist"].into_iter().chain(file.split('/'));
    loop {
        let handle = File::options().read(true).share_mode(SHARE_READ)
            .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS).open(&path)?;
        let meta = handle.metadata()?;
        if meta.file_attributes() & REPARSE_POINT != 0 { return Err(io::ErrorKind::PermissionDenied.into()); }
        let Some(part) = parts.next() else { return Ok(handle) };
        if !meta.is_dir() { return Err(io::ErrorKind::NotADirectory.into()); }
        parents.push(handle);
        path.push(part);
    }
}

#[cfg(not(any(windows, target_vendor = "apple", all(any(target_os = "linux", target_os = "android"), any(target_arch = "x86", target_arch = "x86_64", target_arch = "arm", target_arch = "aarch64", target_arch = "riscv64")))))]
fn open_asset(_: &Path, _: &str) -> io::Result<File> {
    Err(io::ErrorKind::Unsupported.into())
}

async fn serve(Root(path): Root, file: &str) -> Response {
    let missing = || (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")]).into_response();
    let Some(path) = path else { return missing() };
    let mime = match Path::new(file).extension().and_then(|s| s.to_str()) {
        Some("html") if file == "index.html" => "text/html; charset=utf-8",
        Some("webmanifest") if file == "manifest.webmanifest" => "application/manifest+json",
        Some("css") => "text/css",
        Some("js") => "text/javascript",
        Some("json") => "application/json",
        Some("woff2") => "font/woff2",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        _ => return missing(),
    };
    for part in file.split('/') {
        if part.is_empty() || part.starts_with('.') || part.ends_with('.')
            || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return missing();
        }
    }
    let file = file.to_owned();
    let result = tokio::task::spawn_blocking(move || -> io::Result<Vec<u8>> {
        let mut handle = open_asset(&path, &file)?;
        if !handle.metadata()?.is_file() { return Err(io::ErrorKind::InvalidInput.into()); }
        let mut body = Vec::new();
        handle.read_to_end(&mut body)?;
        Ok(body)
    }).await;
    let Ok(Ok(body)) = result else { return missing() };
    let mime = if mime == "image/png" && body.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else {
        mime
    };
    ([
        (header::CONTENT_TYPE, mime),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CACHE_CONTROL, "no-cache"),
    ], body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::{Body, to_bytes}, http::Request};
    use tokio::fs;
    use tower::ServiceExt;

    async fn fetch(app: &Router, uri: &str) -> Response {
        app.clone().oneshot(Request::get(uri).body(Body::empty()).unwrap()).await.unwrap()
    }

    async fn assert_head_matches(app: &Router, uri: &str, get: &Response) {
        let head = app.clone().oneshot(Request::head(uri).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(head.status(), get.status(), "{uri}");
        for name in [header::CONTENT_TYPE, header::CACHE_CONTROL, header::REFERRER_POLICY,
                     header::X_CONTENT_TYPE_OPTIONS, header::CONTENT_LENGTH] {
            assert_eq!(head.headers().get(&name), get.headers().get(&name), "{uri}: {name}");
        }
        assert!(to_bytes(head.into_body(), 0).await.unwrap().is_empty(), "{uri}");
    }

    #[tokio::test]
    async fn vite_pages_and_missing_resources_are_distinct() {
        let tmp = tempfile::tempdir().unwrap();
        let app = pages(Root(Some(tmp.path().to_owned())));
        #[cfg(not(debug_assertions))]
        {
            let exe = std::env::current_exe().unwrap();
            assert_eq!(asset_root().as_deref(), exe.parent());
        }
        let web = tmp.path().join("web");
        let dist = web.join("dist");
        fs::create_dir_all(web.join("assets")).await.unwrap();
        fs::write(web.join("index.html"), "source").await.unwrap();
        fs::write(web.join("assets/app.js"), "source").await.unwrap();
        let unavailable = pages(Root(None));
        for router in [&app, &unavailable] {
            for uri in ["/login", "/dashboard", "/callback", "/assets/app.js"] {
                let res = fetch(router, uri).await;
                assert_eq!(res.status(), StatusCode::NOT_FOUND, "{uri}");
                assert_head_matches(router, uri, &res).await;
                assert!(to_bytes(res.into_body(), 0).await.unwrap().is_empty(), "{uri}");
            }
        }
        fs::create_dir_all(dist.join("assets")).await.unwrap();
        fs::write(dist.join("index.html"), "shell").await.unwrap();
        fs::write(dist.join("assets/app.js"), "script").await.unwrap();
        fs::create_dir(dist.join("assets/%2e%2e")).await.unwrap();
        fs::write(dist.join("assets/%2e%2e/app.js"), "private").await.unwrap();
        fs::write(dist.join("assets/.env.js"), "private").await.unwrap();
        for uri in ["/assets/../../assets/app.js", "/assets/./app.js", "/assets/../assets/app.js"] {
            let res = fetch(&app, uri).await;
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{uri}");
            assert_head_matches(&app, uri, &res).await;
            assert!(to_bytes(res.into_body(), 0).await.unwrap().is_empty(), "{uri}");
        }
        for (name, mime, body) in [
            ("manifest.webmanifest", "application/manifest+json", "{}"),
            ("sw.js", "text/javascript", "worker"),
        ] {
            let uri = format!("/{name}");
            let missing = fetch(&app, &uri).await;
            assert_eq!(missing.status(), StatusCode::NOT_FOUND);
            assert_head_matches(&app, &uri, &missing).await;
            assert!(to_bytes(missing.into_body(), 0).await.unwrap().is_empty());
            fs::write(dist.join(name), body).await.unwrap();
            let res = fetch(&app, &uri).await;
            assert_eq!(res.status(), StatusCode::OK);
            assert_head_matches(&app, &uri, &res).await;
            assert_eq!(res.headers()[header::CONTENT_TYPE], mime);
            assert_eq!(res.headers()[header::CACHE_CONTROL], "no-cache");
            assert_eq!(res.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert_eq!(to_bytes(res.into_body(), 16).await.unwrap().as_ref(), body.as_bytes());
        }
        for name in ["other.js", "other.webmanifest", "assets/other.webmanifest"] {
            fs::write(dist.join(name), "private").await.unwrap();
            assert_eq!(fetch(&app, &format!("/{name}")).await.status(), StatusCode::NOT_FOUND);
        }
        for uri in ["/login", "/landing", "/dashboard/providers/new", "/dashboard/cli-tools/codex",
                    "/dashboard/providers/my%20provider", "/dashboard/media-providers/webSearch",
                    "/dashboard/media-providers/combo/b", "/dashboard/media-providers/image/c",
                    "/dashboard/media-providers/web/", "/dashboard/media-providers/web/search/",
                    "/dashboard/media-providers/combo/b/?tab=models",
                    "/dashboard/media-providers/image/my%20provider/"] {
            let res = fetch(&app, uri).await;
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            assert_head_matches(&app, uri, &res).await;
            assert_eq!(to_bytes(res.into_body(), 16).await.unwrap().as_ref(), b"shell");
        }
        let uri = "/callback?error=cancelled";
        let callback = fetch(&app, uri).await;
        assert_head_matches(&app, uri, &callback).await;
        assert_eq!(callback.status(), StatusCode::OK);
        assert_eq!(callback.headers()[header::CONTENT_TYPE], "text/html; charset=utf-8");
        assert_eq!(callback.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(callback.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(to_bytes(callback.into_body(), 16).await.unwrap().as_ref(), b"shell");
        assert_eq!(fetch(&app, "/assets/app.js?v=1").await.headers()[header::CONTENT_TYPE], "text/javascript");
        for uri in ["/api/missing", "/api/auth/oidc/callback", "/v1/models", "/callback/extra",
                    "/dashboard/unknown", "/dashboard/providers/a%2Fb", "/dashboard/providers/a%5Cb", "/dashboard/providers/%2e%2e", "/assets/missing.js",
                    "/dashboard/media-providers/image/a%2Fb/", "/dashboard/media-providers/%2e%2e/c/",
                    "/dashboard/media-providers/image/c/extra/", "/assets/app.js/", "/assets/",
                    "/assets/../index.html", "/assets/%2e%2e/app.js", "/assets//app.js", "/assets/.env.js"] {
            assert_eq!(fetch(&app, uri).await.status(), StatusCode::NOT_FOUND, "{uri}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dist.join("index.html"), dist.join("assets/link.js")).unwrap();
            assert_eq!(fetch(&app, "/assets/link.js").await.status(), StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test]
    async fn merged_dashboard_keeps_vite_and_api_routes_distinct() {
        let tmp = tempfile::tempdir().unwrap();
        let pool = crate::db::open(tmp.path()).await.unwrap();
        crate::db::update_settings(&pool, &json!({"requireLogin": true})).await.unwrap();
        let state = crate::lib::auth::AuthState::new(pool, tmp.path()).unwrap();
        let cookie = format!("auth_token={}", state.issue());
        let app = crate::api::router(state);

        // Probe registration without depending on a local Vite build.
        for uri in ["/dashboard/usage", "/dashboard/settings/pricing", "/assets/app.js"] {
            let req = Request::post(uri).header(header::COOKIE, &cookie).body(Body::empty()).unwrap();
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED, "{uri}");
            let allow = res.headers()[header::ALLOW].to_str().unwrap();
            assert!(allow.split(',').any(|method| method.trim() == "GET"), "{uri}");
        }

        let settings = fetch(&app, "/api/settings/require-login").await;
        assert_eq!(settings.status(), StatusCode::OK);
        let body = to_bytes(settings.into_body(), 4096).await.unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()["requireLogin"], true);

        let uri = "/api/usage/chart?period=bad";
        assert_eq!(fetch(&app, uri).await.status(), StatusCode::UNAUTHORIZED);
        let req = Request::get(uri).header(header::COOKIE, cookie).body(Body::empty()).unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
    }

    #[tokio::test]
    async fn usage_errors_are_json_not_the_vite_shell() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        pool.close().await;
        let app = router().with_state(pool);
        for (uri, status, message) in [
            ("/api/usage/chart?period=bad", 400, "Invalid period"),
            ("/api/usage/stats?keyId=", 400, "Invalid keyId"),
            ("/api/usage/providers", 500, "Failed to fetch providers"),
            ("/api/usage/chart", 500, "Failed to fetch chart data"),
            ("/api/usage/logs", 500, "Failed to fetch logs"),
            ("/api/usage/request-logs", 500, "Failed to fetch logs"),
            ("/api/usage/stats", 500, "Failed to fetch usage stats"),
        ] {
            let res = fetch(&app, uri).await;
            assert_eq!(res.status().as_u16(), status, "{uri}");
            assert_head_matches(&app, uri, &res).await;
            assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
            assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
            let body = to_bytes(res.into_body(), 256).await.unwrap();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap(), json!({"error":message}), "{uri}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn replacement_after_open_cannot_redirect_asset_reads() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let dist = tmp.path().join("web/dist");
        let assets = dist.join("assets");
        fs::create_dir_all(&assets).await.unwrap();
        fs::write(assets.join("app.js"), "original").await.unwrap();
        fs::write(tmp.path().join("app.js"), "outside").await.unwrap();
        let mut handle = open_asset(tmp.path(), "assets/app.js").unwrap();
        fs::rename(&assets, dist.join("old")).await.unwrap();
        symlink(tmp.path(), &assets).unwrap();
        let mut body = String::new();
        handle.read_to_string(&mut body).unwrap();
        assert_eq!(body, "original");
        let app = pages(Root(Some(tmp.path().to_owned())));
        assert_eq!(fetch(&app, "/assets/app.js").await.status(), StatusCode::NOT_FOUND);
    }
}
