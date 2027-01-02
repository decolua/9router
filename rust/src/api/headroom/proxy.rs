use super::{config, failure, local, local_client};
use axum::{
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{Method, StatusCode, header},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use std::time::Duration;

const PREFIX: &str = "/api/headroom/proxy";
const MAX_HTML: usize = 4 * 1024 * 1024;
const MAX_DATA: usize = 16 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

const TARGET: &str = "x-headroom-target";
const DASHBOARD_POLICY: &str = "default-src 'none'; frame-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const DATA_POLICY: &str = "default-src 'none'; sandbox; frame-ancestors 'none'";
const DATA_PATHS: &[&str] = &[
    "/health",
    "/stats",
    "/stats-history",
    "/transformations/feed",
];

fn dashboard_page(html: &[u8], target: &str) -> String {
    let page = STANDARD.encode(html);
    let paths = serde_json::json!(DATA_PATHS);
    let shell = r#"<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Headroom</title>
<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="Headroom dashboard"></iframe>
<script>"#;
    let bridge = r#"
const frame = document.querySelector('iframe');
const source = new TextDecoder().decode(Uint8Array.from(atob(page), c => c.charCodeAt(0)));
function isolatedFetch() {
  window.fetch = async (input, options = {}) => {
    const method = options.method ?? input?.method ?? 'GET';
    if (method !== 'GET') throw new TypeError('Read-only dashboard');
    const signal = options.signal ?? input?.signal;
    signal?.throwIfAborted();
    const path = String(input?.url ?? input);
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve, reject) => {
      const cancel = () => { port1.postMessage('cancel'); port1.close(); };
      const abort = () => { cancel(); reject(signal.reason); };
      signal?.addEventListener('abort', abort, {once:true});
      port1.onmessage = ({data}) => {
        signal?.removeEventListener('abort', abort);
        port1.close();
        if (!data || data.error) return reject(new TypeError('Headroom request failed'));
        resolve(new Response(data.body, {status:data.status, headers:{'content-type':data.type}}));
      };
      parent.postMessage(path, '*', [port2]);
    });
  };
}
let pending = 0;
window.addEventListener('message', async event => {
  if (event.source !== frame.contentWindow || event.origin !== 'null' || event.ports.length !== 1) return;
  const port = event.ports[0];
  const path = event.data;
  if (typeof path !== 'string' || path.length > 4096 || !paths.includes(path.split('?')[0]) || path.includes('#') || pending >= 8) {
    port.postMessage({error:true});
    port.close();
    return;
  }
  const controller = new AbortController();
  port.onmessage = () => controller.abort();
  pending++;
  try {
    const res = await fetch(prefix + path, {headers:{[targetHeader]:target}, signal:controller.signal, redirect:'error', cache:'no-store', mode:'same-origin'});
    const type = res.headers.get('content-type') || 'application/json';
    if (!res.ok || !(type === 'application/json' || type === 'text/event-stream')) throw new Error();
    const body = !res.body || res.status === 204 || res.status === 205 ? null
      : type === 'text/event-stream' ? res.body : await res.arrayBuffer();
    port.postMessage({body, status:res.status, type}, body ? [body] : []);
  } catch {
    controller.abort();
    port.postMessage({error:true});
  } finally {
    pending--;
    port.close();
  }
});
frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><script>(${isolatedFetch})();<\/script>` + source;
</script>"#;
    format!(
        "{shell}const page='{page}',paths={paths},prefix='{PREFIX}',targetHeader='{TARGET}',target='{target}';{bridge}"
    )
}

fn unavailable() -> Response {
    failure(StatusCode::BAD_GATEWAY, "Headroom proxy failed")
}

pub(super) async fn forward(
    State(pool): State<SqlitePool>,
    request: Request,
) -> Result<Response, Response> {
    let Some(peer) = request.extensions().get::<crate::proxy::Peer>() else {
        return Err(failure(StatusCode::FORBIDDEN, "Local only"));
    };
    if !super::host(peer, request.headers(), false) {
        return Err(failure(StatusCode::FORBIDDEN, "Local only"));
    }
    let path = request
        .uri()
        .path()
        .strip_prefix(PREFIX)
        .filter(|path| *path == "/dashboard" || DATA_PATHS.contains(path))
        .ok_or_else(|| failure(StatusCode::NOT_FOUND, "Unknown Headroom dashboard path"))?;
    let (mut url, _) = config(&pool).await?;
    let target = format!("{:x}", Sha256::digest(super::base_url(&url).as_bytes()));
    if request
        .headers()
        .get(TARGET)
        .is_some_and(|v| v.as_bytes() != target.as_bytes())
    {
        return Err(failure(
            StatusCode::CONFLICT,
            "Headroom URL changed. Reopen the dashboard.",
        ));
    }
    let is_local = local(&url);
    let owner = if is_local {
        Some(
            super::managed_owner(&pool, &url)
                .await
                .ok_or_else(unavailable)?,
        )
    } else {
        if !super::external_compressor(&url) {
            return Err(failure(StatusCode::FORBIDDEN, "Unsupported Headroom URL"));
        }
        None
    };
    super::append_path(&mut url, path);
    url.set_query(request.uri().query());
    let head = request.method() == Method::HEAD;
    let client = if is_local {
        local_client()
            .connect_timeout(TIMEOUT)
            .read_timeout(TIMEOUT)
            .build()
            .map_err(|_| unavailable())?
    } else {
        super::compression_client(&url)
            .await
            .ok_or_else(unavailable)?
    };
    if is_local && super::managed_owner(&pool, &url).await != owner {
        return Err(unavailable());
    }
    let upstream = tokio::time::timeout(
        TIMEOUT,
        client
            .request(request.method().clone(), url)
            .header(header::ACCEPT_ENCODING, "identity")
            .send(),
    )
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())?;
    let status = upstream.status();
    if status.is_redirection()
        || upstream
            .headers()
            .get(header::CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
    {
        return Err(unavailable());
    }
    let mime = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap_or_default()
        .trim();
    let dashboard =
        path == "/dashboard" && status.is_success() && mime.eq_ignore_ascii_case("text/html");
    let content = if dashboard {
        "text/html; charset=utf-8"
    } else if mime.eq_ignore_ascii_case("text/event-stream") {
        "text/event-stream"
    } else {
        "application/json"
    };
    let body = if head
        || matches!(
            status,
            StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
        ) {
        Body::empty()
    } else if content == "text/event-stream" {
        Body::from_stream(upstream.bytes_stream())
    } else {
        let limit = if dashboard { MAX_HTML } else { MAX_DATA };
        let bytes = tokio::time::timeout(
            TIMEOUT,
            to_bytes(Body::from_stream(upstream.bytes_stream()), limit),
        )
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;
        if dashboard {
            Body::from(dashboard_page(&bytes, &target))
        } else {
            Body::from(bytes)
        }
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content)
        .header(header::CACHE_CONTROL, "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header(
            "content-security-policy",
            if dashboard {
                DASHBOARD_POLICY
            } else {
                DATA_POLICY
            },
        )
        .body(body)
        .map_err(|_| unavailable())
}
