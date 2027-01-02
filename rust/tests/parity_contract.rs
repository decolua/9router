use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use router9::open_sse::transformer::{ChatCollector, parse_sse_to_openai_response};
use serde_json::Value;
use sqlx::SqlitePool;
use tower::ServiceExt;

const KEY: &str = "synthetic-parity-only";
const STAMP: &str = "2001-01-01T00:00:00.000Z";

// Keep measured Node output independent of the editable fixture expectations.
const NODE: &str = r#"{
  "health-get": {
    "status": 200,
    "headers": ["application/json", "*", "GET, OPTIONS", "*", null],
    "bytes": [123, 34, 111, 107, 34, 58, 116, 114, 117, 101, 125]
  },
  "health-options": {
    "status": 204,
    "headers": [null, "*", "GET, OPTIONS", "*", null],
    "bytes": []
  },
  "chat-invalid-json": {
    "status": 400,
    "headers": [
      "application/json",
      "*",
      null,
      null,
      null
    ],
    "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 73, 110, 118, 97, 108, 105, 100, 32, 74, 83, 79, 78, 32, 98, 111, 100, 121, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 105, 110, 118, 97, 108, 105, 100, 95, 114, 101, 113, 117, 101, 115, 116, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 98, 97, 100, 95, 114, 101, 113, 117, 101, 115, 116, 34, 125, 125]
  },
  "chat-missing-model": {
    "status": 400,
    "headers": ["application/json", "*", null, null, null],
    "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 77, 105, 115, 115, 105, 110, 103, 32, 109, 111, 100, 101, 108, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 105, 110, 118, 97, 108, 105, 100, 95, 114, 101, 113, 117, 101, 115, 116, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 98, 97, 100, 95, 114, 101, 113, 117, 101, 115, 116, 34, 125, 125]
  },
  "chat-expired-required": {"status": 401, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 73, 110, 118, 97, 108, 105, 100, 32, 65, 80, 73, 32, 107, 101, 121, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 97, 117, 116, 104, 101, 110, 116, 105, 99, 97, 116, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 118, 97, 108, 105, 100, 95, 97, 112, 105, 95, 107, 101, 121, 34, 125, 125]},
  "chat-expired-optional": {"status": 401, "headers": ["application/json", "*", null, null, null, "false", null], "bytes": [123, 34, 116, 121, 112, 101, 34, 58, 34, 101, 114, 114, 111, 114, 34, 44, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 116, 121, 112, 101, 34, 58, 34, 97, 117, 116, 104, 101, 110, 116, 105, 99, 97, 116, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 107, 101, 121, 95, 101, 120, 112, 105, 114, 101, 100, 34, 44, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 65, 80, 73, 32, 107, 101, 121, 32, 92, 34, 112, 114, 111, 98, 101, 92, 34, 32, 101, 120, 112, 105, 114, 101, 100, 32, 97, 116, 32, 50, 48, 48, 49, 45, 48, 49, 45, 48, 49, 84, 48, 48, 58, 48, 48, 58, 48, 48, 46, 48, 48, 48, 90, 46, 34, 125, 125]},
  "chat-tokens": {"status": 429, "headers": ["application/json", "*", null, null, null, "false", null], "bytes": [123, 34, 116, 121, 112, 101, 34, 58, 34, 101, 114, 114, 111, 114, 34, 44, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 116, 121, 112, 101, 34, 58, 34, 114, 97, 116, 101, 95, 108, 105, 109, 105, 116, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 113, 117, 111, 116, 97, 95, 101, 120, 99, 101, 101, 100, 101, 100, 34, 44, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 65, 80, 73, 32, 107, 101, 121, 32, 92, 34, 112, 114, 111, 98, 101, 92, 34, 32, 114, 101, 97, 99, 104, 101, 100, 32, 105, 116, 115, 32, 116, 111, 116, 97, 108, 32, 108, 105, 109, 105, 116, 32, 111, 102, 32, 49, 48, 32, 116, 111, 107, 101, 110, 115, 32, 40, 49, 48, 32, 116, 111, 107, 101, 110, 115, 32, 117, 115, 101, 100, 41, 46, 32, 82, 97, 105, 115, 101, 32, 116, 104, 101, 32, 108, 105, 109, 105, 116, 32, 105, 110, 32, 116, 104, 101, 32, 100, 97, 115, 104, 98, 111, 97, 114, 100, 32, 116, 111, 32, 99, 111, 110, 116, 105, 110, 117, 101, 46, 34, 125, 125]},
  "chat-usd": {"status": 429, "headers": ["application/json", "*", null, null, null, "false", null], "bytes": [123, 34, 116, 121, 112, 101, 34, 58, 34, 101, 114, 114, 111, 114, 34, 44, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 116, 121, 112, 101, 34, 58, 34, 114, 97, 116, 101, 95, 108, 105, 109, 105, 116, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 113, 117, 111, 116, 97, 95, 101, 120, 99, 101, 101, 100, 101, 100, 34, 44, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 65, 80, 73, 32, 107, 101, 121, 32, 92, 34, 112, 114, 111, 98, 101, 92, 34, 32, 114, 101, 97, 99, 104, 101, 100, 32, 105, 116, 115, 32, 116, 111, 116, 97, 108, 32, 108, 105, 109, 105, 116, 32, 111, 102, 32, 36, 49, 46, 50, 53, 32, 40, 36, 49, 46, 50, 53, 32, 117, 115, 101, 100, 41, 46, 32, 82, 97, 105, 115, 101, 32, 116, 104, 101, 32, 108, 105, 109, 105, 116, 32, 105, 110, 32, 116, 104, 101, 32, 100, 97, 115, 104, 98, 111, 97, 114, 100, 32, 116, 111, 32, 99, 111, 110, 116, 105, 110, 117, 101, 46, 34, 125, 125]},
  "chat-tokens-zero": {"status": 403, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 84, 104, 105, 115, 32, 65, 80, 73, 32, 107, 101, 121, 32, 105, 115, 32, 110, 111, 116, 32, 97, 108, 108, 111, 119, 101, 100, 32, 116, 111, 32, 117, 115, 101, 32, 109, 111, 100, 101, 108, 32, 92, 34, 111, 102, 102, 108, 105, 110, 101, 47, 112, 114, 111, 98, 101, 92, 34, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 112, 101, 114, 109, 105, 115, 115, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 115, 117, 102, 102, 105, 99, 105, 101, 110, 116, 95, 113, 117, 111, 116, 97, 34, 125, 125]},
  "chat-usd-zero": {"status": 403, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 84, 104, 105, 115, 32, 65, 80, 73, 32, 107, 101, 121, 32, 105, 115, 32, 110, 111, 116, 32, 97, 108, 108, 111, 119, 101, 100, 32, 116, 111, 32, 117, 115, 101, 32, 109, 111, 100, 101, 108, 32, 92, 34, 111, 102, 102, 108, 105, 110, 101, 47, 112, 114, 111, 98, 101, 92, 34, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 112, 101, 114, 109, 105, 115, 115, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 115, 117, 102, 102, 105, 99, 105, 101, 110, 116, 95, 113, 117, 111, 116, 97, 34, 125, 125]},
  "chat-no-account": {"status": 404, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 78, 111, 32, 97, 99, 116, 105, 118, 101, 32, 99, 114, 101, 100, 101, 110, 116, 105, 97, 108, 115, 32, 102, 111, 114, 32, 112, 114, 111, 118, 105, 100, 101, 114, 58, 32, 111, 112, 101, 110, 97, 105, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 105, 110, 118, 97, 108, 105, 100, 95, 114, 101, 113, 117, 101, 115, 116, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 109, 111, 100, 101, 108, 95, 110, 111, 116, 95, 102, 111, 117, 110, 100, 34, 125, 125]},
  "chat-blocked-model": {"status": 403, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 84, 104, 105, 115, 32, 65, 80, 73, 32, 107, 101, 121, 32, 105, 115, 32, 110, 111, 116, 32, 97, 108, 108, 111, 119, 101, 100, 32, 116, 111, 32, 117, 115, 101, 32, 109, 111, 100, 101, 108, 32, 92, 34, 111, 112, 101, 110, 97, 105, 47, 103, 112, 116, 45, 52, 111, 92, 34, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 112, 101, 114, 109, 105, 115, 115, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 115, 117, 102, 102, 105, 99, 105, 101, 110, 116, 95, 113, 117, 111, 116, 97, 34, 125, 125]},
  "chat-invalid-key": {"status": 401, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 73, 110, 118, 97, 108, 105, 100, 32, 65, 80, 73, 32, 107, 101, 121, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 97, 117, 116, 104, 101, 110, 116, 105, 99, 97, 116, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 118, 97, 108, 105, 100, 95, 97, 112, 105, 95, 107, 101, 121, 34, 125, 125]},
  "chat-alias-empty": {"status": 403, "headers": ["application/json", "*", null, null, null, null, null], "bytes": [123, 34, 101, 114, 114, 111, 114, 34, 58, 123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 84, 104, 105, 115, 32, 65, 80, 73, 32, 107, 101, 121, 32, 105, 115, 32, 110, 111, 116, 32, 97, 108, 108, 111, 119, 101, 100, 32, 116, 111, 32, 117, 115, 101, 32, 109, 111, 100, 101, 108, 32, 92, 34, 112, 97, 114, 105, 116, 121, 45, 97, 108, 105, 97, 115, 92, 34, 34, 44, 34, 116, 121, 112, 101, 34, 58, 34, 112, 101, 114, 109, 105, 115, 115, 105, 111, 110, 95, 101, 114, 114, 111, 114, 34, 44, 34, 99, 111, 100, 101, 34, 58, 34, 105, 110, 115, 117, 102, 102, 105, 99, 105, 101, 110, 116, 95, 113, 117, 111, 116, 97, 34, 125, 125]},
  "sse-no-chunks": null,
  "sse-first-choice": {
    "id": "sample",
    "object": "chat.completion",
    "created": 1,
    "model": "fixture",
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": "Bầu trời"
        },
        "finish_reason": "length"
      }
    ]
  },
  "sse-late-call-id": {
    "id": "sample",
    "object": "chat.completion",
    "created": 2,
    "model": "fixture",
    "choices": [
      {
        "index": 0,
        "message": {
          "role": "assistant",
          "content": null,
          "tool_calls": [
            {
              "id": "call_sample",
              "type": "function",
              "function": {
                "name": "read",
                "arguments": "{}"
              }
            }
          ]
        },
        "finish_reason": "tool_calls"
      }
    ]
  }
}"#;

fn fixture(raw: &str, id: &str) -> Value {
    let cases: Vec<Value> = serde_json::from_str(raw).unwrap();
    cases.into_iter().find(|case| case["id"] == id).unwrap()
}

fn check_stream(id: &str) {
    let case = fixture(include_str!("node_parity/sse.json"), id);
    let node: Value = serde_json::from_str(NODE).unwrap();
    let observed = node.get(id).unwrap();
    assert_eq!(case.get("response"), Some(observed));
    let expected = (!observed.is_null()).then_some(observed);
    let raw = case["raw"].as_str().unwrap().as_bytes();
    let model = case["model"].as_str().unwrap();
    assert_eq!(parse_sse_to_openai_response(raw, model).as_ref(), expected);
    for split in 0..=raw.len() {
        let mut collector = ChatCollector::default();
        collector.push(&raw[..split]);
        collector.push(&raw[split..]);
        assert_eq!(collector.finish(model).as_ref(), expected, "{id}: {split}");
    }
}

#[test]
fn sse_no_chunks() {
    check_stream("sse-no-chunks");
}

#[test]
fn sse_first_choice() {
    check_stream("sse-first-choice");
}

#[test]
fn sse_late_call_id() {
    check_stream("sse-late-call-id");
}

#[tokio::test]
async fn unreadable_settings_never_advertise_password_mode_or_issue_a_session() {
    use axum::extract::ConnectInfo;
    use router9::lib::auth::AuthState;
    use std::net::SocketAddr;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    assert!(std::env::var_os("INITIAL_PASSWORD").is_none(), "isolate INITIAL_PASSWORD");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
    let app = router9::api::router(auth);
    pool.close().await;

    let local = ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 12345)));
    let status = Request::get("/api/auth/status")
        .extension(local)
        .body(Body::empty())
        .unwrap();
    let login = Request::post("/api/auth/login")
        .extension(local)
        .header("content-type", "application/json")
        .body(Body::from(r#"{"password":"123456"}"#))
        .unwrap();
    // JS's /api/auth/status catch block still answers 200 with safe password-mode
    // defaults (never advertising a real mode or issuing a session) — only login hard-fails.
    for (request, status_code, body) in [
        (status, 200, serde_json::json!({
            "requireLogin":true, "authMode":"password", "ssoType":"oidc",
            "oidcConfigured":false, "oidcLoginLabel":"Sign in with OIDC",
            "samlConfigured":false, "samlLoginLabel":"Sign in with SAML SSO",
            "hasPassword":false, "displayName":"Password user", "loginMethod":"Password",
            "authenticated":false, "oidcName":null, "oidcEmail":null, "oidcLogin":false,
            "samlName":null, "samlEmail":null, "samlLogin":false
        })),
        (login, 500, serde_json::json!({"error":"Authentication unavailable"})),
    ] {
        let path = request.uri().path().to_owned();
        let response = app.clone().oneshot(request).await.unwrap();
        assert!(!response.headers().contains_key("set-cookie"), "{path}");
        assert_eq!(response.status().as_u16(), status_code, "{path}");
        assert_eq!(response.headers()["cache-control"], "no-store", "{path}");
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let actual: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(actual, body, "{path}");
    }
}

#[tokio::test]
async fn anonymous_auth_status_matches_node_except_for_saml_readiness_and_cache_policy() {
    use router9::lib::auth::AuthState;
    use serde_json::json;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    // Frozen Node results-0bmwsu7t: mode, provider, OIDC configured, SAML configured.
    for (mode, provider, node_oidc, node_saml) in [
        ("password", "oidc", true, false),
        ("both", "oidc", true, true),
        ("sso", "saml", false, true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let pool = router9::db::open(dir.path()).await.unwrap();
        let config = json!({
            "authMode": mode, "ssoType": provider, "requireLogin": true,
            "oidcIssuerUrl": "https://issuer.invalid/", "oidcClientId": "sample",
            "oidcClientSecret": if mode == "sso" { "   " } else { "synthetic" },
            "oidcLoginLabel": "  Offline  ", "samlLoginLabel": "   ",
            "samlEntryPoint": "https://idp.invalid/login",
            "samlCert": if mode == "password" { "" } else { "synthetic" }
        });
        router9::db::update_settings(&pool, &config).await.unwrap();
        let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
        let request = Request::get("/api/auth/status").body(Body::empty()).unwrap();
        let response = router9::api::router(auth).oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), 200, "{mode}");
        assert_eq!(response.headers()["content-type"], "application/json", "{mode}");
        // Rust adds no-store to Node's JSON response and must not issue a session.
        assert_eq!(response.headers()["cache-control"], "no-store", "{mode}");
        assert!(!response.headers().contains_key("set-cookie"), "{mode}");
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains("synthetic"), "{mode}");
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let actual: Value = serde_json::from_slice(&bytes).unwrap();
        let node = json!({
            "requireLogin": true, "authMode": mode, "ssoType": provider,
            "oidcConfigured": node_oidc, "oidcLoginLabel": "Offline",
            "samlConfigured": node_saml, "samlLoginLabel": "Sign in with SAML SSO",
            "hasPassword": false, "displayName": "Password user", "loginMethod": "Password",
            "authenticated": false, "oidcName": null, "oidcEmail": null, "oidcLogin": false,
            "samlName": null, "samlEmail": null, "samlLogin": false
        });
        assert_eq!(actual.as_object().unwrap().len(), 17, "{mode}");
        for (key, expected) in node.as_object().unwrap() {
            // Node reports presence; Rust must not advertise unavailable SAML sign-in.
            if key == "samlConfigured" && node_saml {
                assert_eq!(actual.get(key), Some(&Value::Bool(false)), "{mode}: {key}");
            } else {
                assert_eq!(actual.get(key), Some(expected), "{mode}: {key}");
            }
        }
        pool.close().await;
    }
}

#[tokio::test]
async fn node_web_login_and_cursor_import_metadata() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    assert!(std::env::var_os("INITIAL_PASSWORD").is_none(), "isolate INITIAL_PASSWORD");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", auth.issue());
    let app = router9::api::router(auth);

    // Cursor parity covers the public projection, not the local import instructions.
    for path in ["/api/providers/web-login", "/api/oauth/cursor/import"] {
        let request = Request::get(path)
            .header("host", "dashboard.test")
            .header("origin", "http://dashboard.test")
            .header("cookie", &session)
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200, "{path}");
        let headers = response.headers();
        assert_eq!(headers["content-type"], "application/json", "{path}");
        for name in ["access-control-allow-origin", "access-control-allow-methods",
                     "access-control-allow-headers", "set-cookie"] {
            assert!(!headers.contains_key(name), "{path}: {name}");
        }
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if path == "/api/providers/web-login" {
            assert!(body == json!({
                "providers": ["grok-web", "chatgpt-web", "gemini-web", "muse-web", "deepseek-web", "uc-web"],
                "profiles": []
            }), "{path}");
        } else {
            assert!(body["provider"] == "cursor", "{path}");
            assert_eq!(body["requiredFields"].as_array().map(Vec::len), Some(2), "{path}");
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn xai_manual_code_rejects_missing_and_unknown_state_without_disclosure() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    const CODE: &str = "synthetic-xai-manual-code";
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", auth.issue());
    // No OAuth attempt is registered, so neither request can reach token exchange.
    let app = router9::api::router(auth);
    for (case, input) in [
        ("missing", json!({"code": CODE})),
        ("unknown", json!({"code": CODE, "state": "unregistered-xai-state"})),
    ] {
        let request = Request::post("/api/oauth/xai/manual-code")
            .header("cookie", &session)
            .header("content-type", "application/json")
            .body(Body::from(input.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), 500, "{case}");
        assert_eq!(response.headers()["cache-control"], "no-store", "{case}");
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains(CODE), "{case}");
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(CODE), "{case}");
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error": "xAI OAuth session not found; restart the login flow and paste the code again"}),
            "{case}"
        );
        let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(accounts, 0, "{case}");
    }
    pool.close().await;
}

#[tokio::test]
async fn oauth_stop_without_listener_preserves_both_tabs_in_one_session() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    async fn check(response: axum::response::Response, status: u16, expected: Value, secrets: &[&str]) {
        assert_eq!(response.status().as_u16(), status);
        assert_eq!(response.headers()["cache-control"], "no-store");
        for value in response.headers().values() {
            let text = String::from_utf8_lossy(value.as_bytes());
            assert!(secrets.iter().all(|secret| !text.contains(*secret)));
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(serde_json::from_slice::<Value>(&bytes).unwrap() == expected);
    }

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
    let token = auth.issue();
    let cookie = format!("{SESSION_COOKIE}={token}");
    let app = router9::api::router(auth);
    for (provider, redirect) in [
        ("codex", "http://localhost:1455/auth/callback"),
        ("xai", "http://127.0.0.1:56121/callback"),
    ] {
        let get = |action: &str| {
            app.clone().oneshot(
                Request::get(format!("/api/oauth/{provider}/{action}"))
                    .header("cookie", &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let authorize = || async {
            let response = get(&format!("authorize?redirect_uri={redirect}")).await.unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(response.headers()["cache-control"], "no-store");
            let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let first = authorize().await;
        let second = authorize().await;
        let a = first["state"].as_str().unwrap();
        let b = second["state"].as_str().unwrap();
        assert!(a != b);
        let secrets = [
            token.as_str(), a, b, first["codeVerifier"].as_str().unwrap(),
            second["codeVerifier"].as_str().unwrap(), "unregistered-state", "synthetic-denial",
        ];
        for (query, status, expected) in [
            (String::new(), 400, json!({"error":"Missing state"})),
            ("?state=".into(), 400, json!({"error":"Missing state"})),
            (format!("?state={a}&state={b}"), 400, json!({"error":"Invalid query"})),
            ("?state=unregistered-state".into(), 200, json!({"success":true})),
            (format!("?state={a}"), 200, json!({"success":true})),
            (format!("?state={a}"), 200, json!({"success":true})),
        ] {
            let response = get(&format!("stop-proxy{query}")).await.unwrap();
            check(response, status, expected, &secrets).await;
        }

        // Denial consumes a pending attempt locally; replay distinguishes it from a lost state.
        for state in [a, b] {
            for error in ["OAuth authorization denied", "Invalid or expired OAuth session"] {
                let input = json!({"state":state, "error":"synthetic-denial"});
                let request = Request::post(format!("/api/oauth/{provider}/exchange"))
                    .header("cookie", &cookie)
                    .header("content-type", "application/json")
                    .body(Body::from(input.to_string()))
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                check(response, 400, json!({"error":error}), &secrets).await;
            }
        }
    }
    let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    pool.close().await;
}

// Frozen Node results-vquum07o: prefix/alias × omitted/false stream for each format.
const PREVIEW_ALIAS: &str = "preview-alias";

async fn check_cross_preview(input: Value, messages: Value, responses: bool) {
    use serde_json::json;

    for model in [TARGET, PREVIEW_ALIAS] {
        for explicit_false in [false, true] {
            let mut body = input.clone();
            body["model"] = model.into();
            let mut expected = json!({"model": "gpt-4o", "messages": messages});
            if responses {
                expected["model"] = model.into();
            } else {
                expected["stream"] = true.into();
            }
            if explicit_false {
                body["stream"] = false.into();
                expected["stream"] = false.into();
            }
            check_unconnected_preview(
                2,
                json!({"body": body}),
                200,
                json!({"success": true, "result": {"body": expected}}),
            )
            .await;
        }
    }
}

#[tokio::test]
async fn preview_step_two_claude_resolves_model_and_prepends_system() {
    use serde_json::json;

    check_cross_preview(
        json!({"messages": [{"role": "user", "content": "Hello"}], "system": "Guide"}),
        json!([{"role": "system", "content": "Guide"}, {"role": "user", "content": "Hello"}]),
        false,
    )
    .await;
}

#[tokio::test]
async fn preview_step_two_gemini_resolves_model_and_converts_parts() {
    use serde_json::json;

    let request = json!({
        "contents": [{"role": "user", "parts": [{"text": "Hello"}]}],
        "generationConfig": {"topK": 17}
    });
    let messages = json!([{"role": "user", "content": "Hello"}]);
    check_cross_preview(request.clone(), messages.clone(), false).await;

    let mut body = json!({"model": TARGET, "userAgent": "antigravity", "request": request});
    let expected = json!({"success": true, "result": {"body": {
        "model": "gpt-4o", "messages": messages, "stream": true, "top_k": 17
    }}});
    // Request.json() strips a leading UTF-8 BOM and ignores the declared charset.
    for (prefix, content_type) in [
        ("", "application/json"),
        ("\u{feff}", "application/json"),
        ("", "application/json; charset=invalid-charset"),
    ] {
        check_preview_encoding(2, json!({"body": body}), 200, expected.clone(), prefix, content_type)
            .await;
    }

    body["userAgent"] = "gemini-cli".into();
    check_unconnected_preview(
        2,
        json!({"body": body}),
        200,
        json!({"success": true, "result": {"body": body}}),
    )
    .await;
}

#[tokio::test]
async fn preview_step_two_responses_preserves_model_and_stream_presence() {
    use serde_json::json;

    check_cross_preview(
        json!({"input": "Hello"}),
        json!([{"role": "user", "content": [{"type": "text", "text": "Hello"}]}]),
        true,
    )
    .await;
}

async fn check_unconnected_preview(step: u8, envelope: Value, status: u16, expected: Value) {
    check_preview_encoding(step, envelope, status, expected, "", "application/json").await;
}

async fn check_preview_encoding(
    step: u8,
    envelope: Value,
    status: u16,
    expected: Value,
    prefix: &str,
    content_type: &str,
) {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    if step == 2 && envelope["body"]["model"] == PREVIEW_ALIAS {
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('modelAliases',?,?)")
            .bind(PREVIEW_ALIAS)
            .bind(serde_json::to_string(TARGET).unwrap())
            .execute(&pool)
            .await
            .unwrap();
    }
    let auth = AuthState::new(pool.clone(), dir.path()).unwrap();
    let request = Request::post("/api/translator/translate")
        .header("cookie", format!("{SESSION_COOKIE}={}", auth.issue()))
        .header("content-type", content_type)
        .body(Body::from(format!("{prefix}{}", json!({"step": step, "body": envelope}))))
        .unwrap();
    let response = router9::api::router(auth).oneshot(request).await.unwrap();
    assert_eq!(response.status().as_u16(), status);
    assert_eq!(response.headers()["content-type"], "application/json");
    if let Some(provider) = envelope["provider"].as_str() {
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains(provider));
        }
    }
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM providerConnections), (SELECT COUNT(*) FROM usageHistory)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0));
    pool.close().await;
}

#[tokio::test]
async fn preview_step_three_without_model_rejects_before_connection_lookup() {
    use serde_json::json;

    check_unconnected_preview(
        3,
        json!({
            "provider": "ollama",
            "body": {"messages": [{"role": "user", "content": "Hello"}]}
        }),
        400,
        json!({"success": false, "error": "provider and model required"}),
    )
    .await;
}

// Security invariant, not a measured Node response.
#[tokio::test]
async fn preview_step_three_does_not_reflect_secret_like_provider() {
    use serde_json::json;

    check_unconnected_preview(
        3,
        json!({
            "provider": "sk-synthetic-preview-only", "model": "gpt-oss:20b",
            "body": {"messages": [{"role": "user", "content": "Hello"}]}
        }),
        400,
        json!({"success": false, "error": "No active connection for provider"}),
    )
    .await;
}

#[tokio::test]
async fn preview_step_one_without_model_returns_null_identity() {
    use serde_json::json;

    check_unconnected_preview(
        1,
        json!({"messages": [{"role": "user", "content": "Hello"}]}),
        200,
        json!({"success": true, "result": {
            "provider": null, "model": null, "sourceFormat": "openai", "targetFormat": "openai"
        }}),
    )
    .await;
}

#[tokio::test]
async fn preview_step_two_without_model_preserves_openai_body() {
    use serde_json::json;

    let body = json!({"messages": [{"role": "user", "content": "Hello"}]});
    check_unconnected_preview(
        2,
        json!({"body": body}),
        200,
        json!({"success": true, "result": {"body": body}}),
    )
    .await;
}

#[tokio::test]
async fn preview_step_two_preserves_openai_model_and_stream_presence() {
    use serde_json::json;

    for stream in [None, Some(false), Some(true)] {
        let mut body = json!({
            "model": "openai/gpt-4o",
            "messages": [{"role": "user", "content": "Hello"}]
        });
        if let Some(value) = stream {
            body["stream"] = value.into();
        }
        check_unconnected_preview(
            2,
            json!({"body": body}),
            200,
            json!({"success": true, "result": {"body": body}}),
        )
        .await;
    }
}

#[tokio::test]
async fn preview_step_three_without_connection_returns_provider_error() {
    use serde_json::json;

    check_unconnected_preview(
        3,
        json!({
            "provider": "unsupported-preview", "model": "gpt-oss:20b",
            "body": {"messages": [{"role": "user", "content": "Hello"}]}
        }),
        400,
        json!({"success": false, "error": "No active connection for provider: unsupported-preview"}),
    )
    .await;
}

async fn preview_body(provider: &str, model: &str, data: Value, body: Value) -> Value {
    use serde_json::json;

    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    sqlx::query(
        "INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
         VALUES ('preview',?2,'apikey','offline',1,?3,?1,?1)",
    )
    .bind(STAMP)
    .bind(provider)
    .bind(data.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let payload = json!({
        "step": 3,
        "body": {"provider": provider, "model": model, "body": body}
    });
    let request = Request::post("/api/translator/translate")
        .header("cookie", session)
        .header("content-type", "application/json")
        .body(Body::from(payload.to_string()))
        .unwrap();
    let response = router9::api::router(state).oneshot(request).await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    let preview: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(preview["success"], true);
    pool.close().await;
    preview["result"]["body"].clone()
}

async fn preview_tool_turns(provider: &str) -> Value {
    use serde_json::json;

    let body = json!({"stream": false, "messages": [
        {"role": "user", "content": "Read item 7"},
        {"role": "assistant", "content": null, "tool_calls": [{
            "id": "call_sample", "type": "function",
            "function": {"name": "read_item", "arguments": r#"{"item":7}"#}
        }]},
        {"role": "tool", "tool_call_id": "call_sample", "content": r#"{"value":"blue"}"#}
    ]});
    preview_body(provider, "gemini-2.5-flash", json!({}), body).await
}

fn expected_vertex_contents() -> Value {
    use serde_json::json;

    json!([
        {"role": "user", "parts": [{"text": "Read item 7"}]},
        {"role": "model", "parts": [{"functionCall": {
            "name": "read_item", "args": {"item": 7}
        }}]},
        {"role": "user", "parts": [{"functionResponse": {
            "name": "read_item", "response": {"result": {"value": "blue"}}
        }}]}
    ])
}

#[tokio::test]
async fn preview_openai_to_vertex_pairs_tool_turns_without_ids() {
    let body = preview_tool_turns("vertex").await;
    assert_eq!(body["contents"], expected_vertex_contents());
}

#[tokio::test]
async fn preview_openai_to_gemini_keeps_paired_tool_ids() {
    let body = preview_tool_turns("gemini").await;
    let mut expected = expected_vertex_contents();
    expected[1]["parts"][0]["functionCall"]["id"] = "call_sample".into();
    expected[2]["parts"][0]["functionResponse"]["id"] = "call_sample".into();
    assert_eq!(body["contents"], expected);
}

#[tokio::test]
async fn preview_openai_to_commandcode_forces_stream_without_working_dir() {
    use serde_json::json;

    let model = "deepseek/deepseek-v4-flash";
    let body = preview_body(
        "commandcode",
        model,
        json!({}),
        json!({"stream": false, "messages": [
            {"role": "system", "content": "Read only"},
            {"role": "user", "content": "Read item 7"},
            {"role": "assistant", "content": null, "tool_calls": [{
                "id": "call_sample", "type": "function",
                "function": {"name": "read_item", "arguments": r#"{"item":7}"#}
            }]},
            {"role": "tool", "tool_call_id": "call_sample", "content": "blue"}
        ]}),
    )
    .await;
    assert!(body["config"].is_object());
    assert!(body["config"].get("workingDir").is_none());
    assert_eq!(
        body["params"],
        json!({
            "model": model, "stream": true, "system": "Read only",
            "max_tokens": 64000, "temperature": 0.3,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "Read item 7"}]},
                {"role": "assistant", "content": [{
                    "type": "tool-call", "toolCallId": "call_sample",
                    "toolName": "read_item", "input": {"item": 7}
                }]},
                {"role": "tool", "content": [{
                    "type": "tool-result", "toolCallId": "call_sample",
                    "toolName": "read_item", "output": {"type": "text", "value": "blue"}
                }]}
            ]
        })
    );
}

#[tokio::test]
async fn preview_openai_to_ollama_maps_images_options_and_tool_names() {
    use serde_json::json;

    let model = "gpt-oss:20b";
    let body = preview_body(
        "ollama",
        model,
        json!({}),
        json!({
            "stream": false, "temperature": 0, "max_tokens": 32, "top_p": 0.8,
            "messages": [
                {"role": "user", "content": [
                    {"type": "text", "text": "Read item 7"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,AQID"}}
                ]},
                {"role": "assistant", "content": null, "tool_calls": [{
                    "id": "call_sample", "type": "function",
                    "function": {"name": "read_item", "arguments": r#"{"item":7}"#}
                }]},
                {"role": "tool", "tool_call_id": "call_sample", "content": "blue"}
            ]
        }),
    )
    .await;
    assert_eq!(
        body,
        json!({
            "model": model, "stream": false,
            "options": {"temperature": 0, "num_predict": 32, "top_p": 0.8},
            "messages": [
                {"role": "user", "content": "Read item 7", "images": ["AQID"]},
                {"role": "assistant", "content": "", "tool_calls": [{
                    "type": "function",
                    "function": {"index": 0, "name": "read_item", "arguments": {"item": 7}}
                }]},
                {"role": "tool", "tool_name": "read_item", "content": "blue"}
            ]
        })
    );
}

#[tokio::test]
async fn preview_openai_to_ollama_keeps_inline_images_in_order_and_skips_image_only_turns() {
    use serde_json::json;

    let body = preview_body(
        "ollama",
        "gpt-oss:20b",
        json!({}),
        json!({"messages": [
            {"role": "user", "content": [
                {"type": "image_url", "image_url": "data:image/png;base64,AA=="}
            ]},
            {"role": "user", "content": [
                {"type": "text", "text": "First"},
                {"type": "image_url", "image_url": "data:image/png;base64,AQID"},
                {"type": "image_url", "image_url": {"url": "https://example.invalid/image.png"}},
                {"type": "text", "text": "Second"},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,BAUG"}}
            ]}
        ]}),
    )
    .await;
    assert_eq!(
        body["messages"],
        json!([{"role": "user", "content": "First\nSecond", "images": ["AQID", "BAUG"]}])
    );
}

#[tokio::test]
async fn preview_openai_to_ollama_pairs_parallel_results_by_id_and_defaults_invalid_arguments() {
    use serde_json::json;

    let body = preview_body(
        "ollama",
        "gpt-oss:20b",
        json!({}),
        json!({"messages": [
            {"role": "user", "content": "Compare items"},
            {"role": "assistant", "content": "Checking", "tool_calls": [
                {"id": "call_a", "type": "function", "index": 0,
                 "function": {"name": "read_item", "arguments": "{"}},
                {"id": "call_b", "type": "function", "index": 1,
                 "function": {"name": "list_items", "arguments": {"limit": 2}}}
            ]},
            {"role": "tool", "tool_call_id": "call_b", "name": "ignored", "content": "two"},
            {"role": "tool", "tool_call_id": "call_a", "content": [{"type": "text", "text": "one"}]}
        ]}),
    )
    .await;
    assert_eq!(
        body["messages"],
        json!([
            {"role": "user", "content": "Compare items"},
            {"role": "assistant", "content": "Checking", "tool_calls": [
                {"type": "function", "function": {"index": 0, "name": "read_item", "arguments": {}}},
                {"type": "function", "function": {"index": 1, "name": "list_items", "arguments": {"limit": 2}}}
            ]},
            {"role": "tool", "tool_name": "list_items", "content": "two"},
            {"role": "tool", "tool_name": "read_item", "content": "one"}
        ])
    );
}

#[tokio::test]
async fn preview_vertex_partner_preserves_openai_messages() {
    use serde_json::json;

    let model = "deepseek-ai/deepseek-v3.2-maas";
    let messages = json!([{"role": "user", "content": "Read item 7"}]);
    let body = preview_body(
        "vertex-partner",
        model,
        json!({"providerSpecificData": {"projectId": "offline-preview"}}),
        json!({"model": model, "stream": false, "messages": messages}),
    )
    .await;
    assert_eq!(body["messages"], messages);
    assert_eq!(body["model"], model);
    assert_eq!(body["stream"], false);
    assert!(body.get("contents").is_none());
}

#[tokio::test]
async fn chat_invalid_json() {
    let id = "chat-invalid-json";
    let case = fixture(include_str!("node_parity/cases.json"), id);
    let body = case["body"].as_str().unwrap();
    assert!(serde_json::from_str::<Value>(body).is_err());
    let pool = SqlitePool::connect_lazy("sqlite::memory:").unwrap();
    check_chat(id, &case, pool).await;
}

#[tokio::test]
async fn chat_missing_model() {
    let id = "chat-missing-model";
    let case = fixture(include_str!("node_parity/cases.json"), id);
    assert_eq!(case["body"], "{}");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireApiKey": false}))
        .await
        .unwrap();
    check_chat(id, &case, pool.clone()).await;
    pool.close().await;
}

async fn check_chat(id: &str, case: &Value, pool: SqlitePool) {
    assert_eq!(case["method"], "POST");
    assert_eq!(case["path"], "/api/v1/chat/completions");
    check_routes(id, case["body"].as_str().unwrap(), pool, None, None).await;
}

async fn check_routes(
    id: &str,
    body: &str,
    pool: SqlitePool,
    key: Option<&str>,
    accept: Option<&str>,
) {
    let app = router9::sse::router().with_state(pool);
    for path in ["/api/v1/chat/completions", "/v1/chat/completions"] {
        let mut request = Request::builder()
            .method("POST")
            .uri(path)
            .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1],
                41000,
            ))))
            .header("content-type", "application/json");
        if let Some(accept) = accept {
            request = request.header("accept", accept);
        }
        if let Some(key) = key {
            request = request.header("authorization", format!("Bearer {key}"));
        }
        let request = request.body(Body::from(body.to_owned())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        check_response(id, response, key.is_some()).await;
    }
}

async fn check_key(id: &str, required: bool, kind: Option<&str>, value: Option<f64>) {
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireApiKey": required}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow,
                             limitType,limitValue,limitReset,expiresAt)
         VALUES ('probe',?,'probe','offline',1,?,1,'[]',?,?,?,?)",
    )
    .bind(KEY)
    .bind(STAMP)
    .bind(kind)
    .bind(value)
    .bind(kind.map(|_| "never"))
    .bind(kind.is_none().then_some(STAMP))
    .execute(&pool)
    .await
    .unwrap();
    if value.is_some_and(|v| v > 0.0) {
        sqlx::query(
            "INSERT INTO usageHistory(timestamp,provider,model,apiKey,promptTokens,completionTokens,
                                      cost,status,tokens,meta)
             VALUES (?,'offline','probe',?,6,4,1.25,'success','{}','{}')",
        )
        .bind(STAMP)
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
    }
    check_routes(id, r#"{"model":"offline/probe"}"#, pool.clone(), Some(KEY), None).await;
    pool.close().await;
}

// Node returned identical bytes and headers for each JSON/SSE pair.
async fn check_error(id: &str, restricted: Option<bool>, stream: bool) {
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireApiKey": true}))
        .await
        .unwrap();
    let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    if let Some(restricted) = restricted {
        sqlx::query(
            "INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow)
             VALUES ('probe',?,'probe','offline',1,?,?,'[]')",
        )
        .bind(KEY)
        .bind(STAMP)
        .bind(restricted)
        .execute(&pool)
        .await
        .unwrap();
    }
    let body = serde_json::json!({
        "model": "openai/gpt-4o",
        "stream": stream,
        "messages": [{"role": "user", "content": "probe"}]
    });
    let accept = if stream {
        "text/event-stream"
    } else {
        "application/json"
    };
    check_routes(id, &body.to_string(), pool.clone(), Some(KEY), Some(accept)).await;
    pool.close().await;
}

#[tokio::test]
async fn chat_no_account_json() {
    check_error("chat-no-account", Some(false), false).await;
}

#[tokio::test]
async fn chat_no_account_sse() {
    check_error("chat-no-account", Some(false), true).await;
}

#[tokio::test]
async fn chat_blocked_model_json() {
    check_error("chat-blocked-model", Some(true), false).await;
}

#[tokio::test]
async fn chat_blocked_model_sse() {
    check_error("chat-blocked-model", Some(true), true).await;
}

#[tokio::test]
async fn chat_invalid_key_json() {
    check_error("chat-invalid-key", None, false).await;
}

#[tokio::test]
async fn chat_invalid_key_sse() {
    check_error("chat-invalid-key", None, true).await;
}

const ALIAS: &str = "parity-alias";
const TARGET: &str = "openai/gpt-4o";

enum Access<'a> {
    Default,
    Restricted(Option<&'a [&'a str]>),
}

async fn alias_pool(required: bool, active: bool, access: Access<'_>) -> (tempfile::TempDir, SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireApiKey": required}))
        .await
        .unwrap();
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('modelAliases',?,?)")
        .bind(ALIAS)
        .bind(serde_json::to_string(TARGET).unwrap())
        .execute(&pool)
        .await
        .unwrap();
    let mut insert = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt",
    );
    if let Access::Restricted(allow) = &access {
        insert.push(",accessRestricted");
        if allow.is_some() {
            insert.push(",accessAllow");
        }
    }
    insert.push(") VALUES ('probe',").push_bind(KEY).push(",'probe','offline',")
        .push_bind(active).push(",").push_bind(STAMP);
    if let Access::Restricted(allow) = access {
        insert.push(",1");
        if let Some(list) = allow {
            insert.push(",").push_bind(serde_json::to_string(list).unwrap());
        }
    }
    insert.push(")").build().execute(&pool).await.unwrap();
    (dir, pool)
}

async fn check_alias(expected: &str, required: bool, active: bool, access: Access<'_>, model: &str) {
    let (_dir, pool) = alias_pool(required, active, access).await;
    let body = serde_json::json!({
        "model": model,
        "stream": false,
        "messages": [{"role": "user", "content": "probe"}]
    });
    let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    check_routes(expected, &body.to_string(), pool.clone(), Some(KEY), Some("application/json")).await;
    pool.close().await;
}

#[tokio::test]
async fn chat_alias_empty() {
    check_alias(
        "chat-alias-empty",
        true,
        true,
        Access::Restricted(Some(&[])),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_missing_allow() {
    check_alias(
        "chat-alias-empty",
        true,
        true,
        Access::Restricted(None),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_default_access() {
    check_alias(
        "chat-no-account",
        true,
        true,
        Access::Default,
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_disabled_required() {
    check_alias(
        "chat-invalid-key",
        true,
        false,
        Access::Restricted(Some(&[TARGET])),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_disabled_optional() {
    check_alias(
        "chat-no-account",
        false,
        false,
        Access::Restricted(Some(&[TARGET])),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_disabled_denied() {
    check_alias(
        "chat-alias-empty",
        false,
        false,
        Access::Restricted(Some(&[])),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_alias_listed_target() {
    check_alias(
        "chat-no-account",
        true,
        true,
        Access::Restricted(Some(&[TARGET])),
        ALIAS,
    ).await;

    let (_dir, pool) = alias_pool(true, true, Access::Restricted(Some(&[TARGET]))).await;
    let node = "openai-compatible-parity";
    let custom = "parity-local/gpt-4o";
    let collision = "openai-compatible-collision";
    for (id, prefix) in [
        (collision, node),
        (node, "parity-local"),
        ("openai-compatible-shadow", "openai"),
        ("openai-compatible-reserved", "cf"),
    ] {
        sqlx::query(
            "INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt)
             VALUES (?,'openai-compatible',?,?,?,?)",
        )
        .bind(id)
        .bind(prefix)
        .bind(serde_json::json!({"prefix":prefix}).to_string())
        .bind(STAMP)
        .bind(STAMP)
        .execute(&pool)
        .await
        .unwrap();
    }
    let app = router9::sse::router().with_state(pool.clone());
    let node_target = format!("{node}/gpt-4o");
    let collision_target = format!("{collision}/gpt-4o");
    for (allow, model, owner) in [
        (node_target.as_str(), node_target.as_str(), Some(node)),
        (collision_target.as_str(), node_target.as_str(), None),
        (node_target.as_str(), collision_target.as_str(), None),
        (TARGET, TARGET, Some("openai")),
        (TARGET, custom, None),
        (node_target.as_str(), custom, Some(node)),
        (node_target.as_str(), TARGET, None),
        ("openai-compatible-reserved/gpt-4o", "cf/gpt-4o", None),
    ] {
        sqlx::query("UPDATE apiKeys SET accessAllow=? WHERE key=?")
            .bind(serde_json::json!([allow]).to_string())
            .bind(KEY)
            .execute(&pool)
            .await
            .unwrap();
        let body = serde_json::json!({
            "model":model, "stream":false, "messages":[{"role":"user","content":"probe"}]
        });
        let request = Request::post("/v1/chat/completions")
            .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                [127, 0, 0, 1], 41000,
            ))))
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {KEY}"))
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), if owner.is_some() { 404 } else { 403 }, "{allow} -> {model}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        match owner {
            Some(id) => assert_eq!(payload["error"]["message"], format!("No active credentials for provider: {id}")),
            None => assert_eq!(payload["error"]["type"], "permission_error"),
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn chat_alias_listed_name() {
    check_alias(
        "chat-no-account",
        true,
        true,
        Access::Restricted(Some(&[ALIAS])),
        TARGET,
    ).await;
}

#[tokio::test]
async fn chat_alias_other_target() {
    check_alias(
        "chat-alias-empty",
        true,
        true,
        Access::Restricted(Some(&["openai/gpt-4o-mini"])),
        ALIAS,
    ).await;
}

#[tokio::test]
async fn chat_expired_required() {
    check_key("chat-expired-required", true, None, None).await;
}

#[tokio::test]
async fn chat_expired_optional() {
    check_key("chat-expired-optional", false, None, None).await;
}

#[tokio::test]
async fn chat_tokens() {
    check_key("chat-tokens", true, Some("tokens"), Some(10.0)).await;
}

#[tokio::test]
async fn chat_usd() {
    check_key("chat-usd", true, Some("usd"), Some(1.25)).await;
}

#[tokio::test]
async fn chat_tokens_zero() {
    check_key("chat-tokens-zero", true, Some("tokens"), Some(0.0)).await;
}

#[tokio::test]
async fn chat_usd_zero() {
    check_key("chat-usd-zero", true, Some("usd"), Some(0.0)).await;
}

#[tokio::test]
async fn health_get() {
    check_health("health-get", "GET").await;
}

#[tokio::test]
async fn health_options() {
    check_health("health-options", "OPTIONS").await;
}

async fn check_health(id: &str, method: &str) {
    let case = fixture(include_str!("node_parity/cases.json"), id);
    assert_eq!(case["method"], method);
    assert_eq!(case["path"], "/api/health");
    assert!(case.get("body").is_none());
    let request = Request::builder()
        .method(method)
        .uri(case["path"].as_str().unwrap())
        .body(Body::empty())
        .unwrap();
    let response = router9::api::health::router::<()>()
        .oneshot(request)
        .await
        .unwrap();
    check_response(id, response, false).await;
}

async fn check_response(id: &str, response: axum::response::Response, check_retry: bool) {
    let node: Value = serde_json::from_str(NODE).unwrap();
    let expected = node.get(id).unwrap();
    assert_eq!(expected["status"], response.status().as_u16());
    let mut names = vec![
        "content-type",
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "set-cookie",
    ];
    if check_retry {
        names.extend(["x-should-retry", "retry-after"]);
    }
    let headers = expected["headers"].as_array().unwrap();
    assert_eq!(names.len(), headers.len());
    for (name, value) in names.into_iter().zip(headers) {
        let all = response.headers().get_all(name);
        let mut values = all.iter();
        let actual = values.next().map(|v| v.to_str().unwrap());
        assert_eq!(actual, value.as_str(), "{name}");
        assert!(values.next().is_none(), "duplicate {name}");
    }
    let bytes: Vec<u8> = serde_json::from_value(expected["bytes"].clone()).unwrap();
    let actual = to_bytes(response.into_body(), bytes.len()).await.unwrap();
    assert_eq!(&actual[..], bytes.as_slice());
}

// Frozen Node results-rmepsqta; replay in order against one isolated profile.
#[tokio::test]
async fn node_combos() {
    let cases: Vec<Value> = serde_json::from_str(r#"[
      {"method":"GET","path":"/api/combos","status":200,"payload":{"combos":[]}},
      {"method":"POST","path":"/api/combos","body":"{}","status":400,"payload":{"error":"Name is required"}},
      {"method":"POST","path":"/api/combos","body":"{\"name\":\"bad name\"}","status":400,"payload":{"error":"Name can only contain letters, numbers, -, _ and ."}},
      {"method":"POST","path":"/api/combos","body":"{","status":500,"payload":{"error":"Failed to create combo"}},
      {"method":"POST","path":"/api/combos","body":"{\"name\":\"demo.A-1_b\"}","status":201,"payload":{"id":"371708d2-b414-4eab-9145-94232c8fd6f3","name":"demo.A-1_b","kind":null,"models":[],"createdAt":"2026-12-23T07:09:40.880Z","updatedAt":"2026-12-23T07:09:40.880Z"}},
      {"method":"POST","path":"/api/combos","body":"{\"name\":\"demo.A-1_b\"}","status":400,"payload":{"error":"Combo name already exists"}},
      {"method":"POST","path":"/api/combos","body":"{\"name\":\"second\",\"models\":[\"example/b\"],\"kind\":\"chat\"}","status":201,"payload":{"id":"6f98e074-30c8-4761-89e2-88672bc14bbc","name":"second","kind":"chat","models":["example/b"],"createdAt":"2026-12-23T07:09:40.883Z","updatedAt":"2026-12-23T07:09:40.883Z"}},
      {"method":"GET","path":"/api/combos","status":200,"payload":{"combos":[{"id":"371708d2-b414-4eab-9145-94232c8fd6f3","name":"demo.A-1_b","kind":null,"models":[],"createdAt":"2026-12-23T07:09:40.880Z","updatedAt":"2026-12-23T07:09:40.880Z"},{"id":"6f98e074-30c8-4761-89e2-88672bc14bbc","name":"second","kind":"chat","models":["example/b"],"createdAt":"2026-12-23T07:09:40.883Z","updatedAt":"2026-12-23T07:09:40.883Z"}]}},
      {"method":"PUT","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","body":"{\"name\":\"second\"}","status":400,"payload":{"error":"Combo name already exists"}},
      {"method":"PUT","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","body":"{\"name\":\"bad/name\"}","status":400,"payload":{"error":"Name can only contain letters, numbers, -, _ and ."}},
      {"method":"PUT","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","body":"{","status":500,"payload":{"error":"Failed to update combo"}},
      {"method":"GET","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","status":200,"payload":{"id":"371708d2-b414-4eab-9145-94232c8fd6f3","name":"demo.A-1_b","kind":null,"models":[],"createdAt":"2026-12-23T07:09:40.880Z","updatedAt":"2026-12-23T07:09:40.880Z"}},
      {"method":"PUT","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","body":"{\"name\":\"renamed\",\"models\":[\"example/a\",\"example/b\"]}","status":200,"payload":{"id":"371708d2-b414-4eab-9145-94232c8fd6f3","name":"renamed","kind":null,"models":["example/a","example/b"],"createdAt":"2026-12-23T07:09:40.880Z","updatedAt":"2026-12-23T07:09:40.884Z"}},
      {"method":"GET","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","status":200,"payload":{"id":"371708d2-b414-4eab-9145-94232c8fd6f3","name":"renamed","kind":null,"models":["example/a","example/b"],"createdAt":"2026-12-23T07:09:40.880Z","updatedAt":"2026-12-23T07:09:40.884Z"}},
      {"method":"DELETE","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","status":200,"payload":{"success":true}},
      {"method":"DELETE","path":"/api/combos/6f98e074-30c8-4761-89e2-88672bc14bbc","status":200,"payload":{"success":true}},
      {"method":"GET","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","status":404,"payload":{"error":"Combo not found"}},
      {"method":"PUT","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","body":"{}","status":404,"payload":{"error":"Combo not found"}},
      {"method":"DELETE","path":"/api/combos/371708d2-b414-4eab-9145-94232c8fd6f3","status":404,"payload":{"error":"Combo not found"}},
      {"method":"GET","path":"/api/combos","status":200,"payload":{"combos":[]}}
    ]"#).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireLogin": false}))
        .await
        .unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let app = router9::api::router(state);
    let mut ids = std::collections::HashMap::<String, String>::new();
    let mut times = std::collections::HashMap::<String, String>::new();
    for (step, case) in cases.into_iter().enumerate() {
        let method = case["method"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        let label = format!("{step}: {method} {path}");
        let mut expected = case["payload"].clone();
        let uri = match path.strip_prefix("/api/combos/") {
            Some(id) => format!("/api/combos/{}", ids[id]),
            None => path.to_owned(),
        };
        let mut request = Request::builder().method(method).uri(uri);
        let body = match case.get("body") {
            Some(raw) => {
                request = request.header("content-type", "application/json");
                Body::from(raw.as_str().unwrap().to_owned())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        assert_eq!(case["status"], response.status().as_u16(), "{label}");
        for name in response.headers().keys() {
            assert!(
                matches!(name.as_str(), "content-type" | "content-length"),
                "{label}: {name}"
            );
        }
        let content_types = response.headers().get_all("content-type");
        let mut types = content_types.iter();
        assert_eq!(types.next().unwrap(), "application/json", "{label}");
        assert!(types.next().is_none(), "{label}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let actual: Value = serde_json::from_slice(&bytes).unwrap();
        // Bind generated values only at creation and successful update, never on reads.
        if case["status"] == 201 {
            let id = actual["id"].as_str().unwrap();
            let uuid = uuid::Uuid::parse_str(id).unwrap();
            assert_eq!(uuid.get_version_num(), 4, "{label}");
            assert_eq!(uuid.to_string(), id, "{label}");
            assert!(!ids.values().any(|other| other == id), "{label}");
            ids.insert(expected["id"].as_str().unwrap().to_owned(), id.to_owned());
        }
        if case["status"] == 201 || (method == "PUT" && case["status"] == 200) {
            let stamp = actual["updatedAt"].as_str().unwrap();
            let date = chrono::DateTime::parse_from_rfc3339(stamp).unwrap();
            assert_eq!(
                date.to_utc()
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                stamp,
                "{label}"
            );
            assert!(
                times.values().all(|previous| previous.as_str() <= stamp),
                "{label}"
            );
            times.insert(
                expected["updatedAt"].as_str().unwrap().to_owned(),
                stamp.to_owned(),
            );
        }
        let rows = if expected.get("combos").is_some() {
            expected["combos"].as_array_mut().unwrap().as_mut_slice()
        } else {
            std::slice::from_mut(&mut expected)
        };
        for row in rows {
            if let Some(id) = row["id"].as_str() {
                let mapped = ids[id].clone();
                row["id"] = Value::String(mapped);
                for field in ["createdAt", "updatedAt"] {
                    let mapped = times[row[field].as_str().unwrap()].clone();
                    row[field] = Value::String(mapped);
                }
            }
        }
        assert_eq!(actual, expected, "{label}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_keys() {
    use ring::digest;
    use serde_json::json;
    use std::process::Command;

    // Run with the same default salt as the offline Node probe, without inheriting secrets.
    const CHILD: &str = "ROUTER9_PARITY_KEYS_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let sandbox = tempfile::tempdir().unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "node_keys"])
            .env_clear()
            .env(CHILD, "1")
            .env("TMPDIR", sandbox.path())
            .env("TEMP", sandbox.path())
            .env("TMP", sandbox.path())
            .status()
            .unwrap();
        assert!(result.success());
        return;
    }
    assert!(
        [
            "MACHINE_ID_SALT",
            "JWT_SECRET",
            "API_KEY_SECRET",
            "DATA_DIR"
        ]
        .iter()
        .all(|name| std::env::var_os(name).is_none())
    );
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let pool = router9::db::open(root).await.unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), root).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    let seed = std::fs::read_to_string(root.join("machine-id")).unwrap();
    let hash = digest::digest(
        &digest::SHA256,
        format!("{}endpoint-proxy-salt", seed.trim()).as_bytes(),
    );
    let machine: String = hash.as_ref()[..8]
        .iter()
        .map(|n| format!("{n:02x}"))
        .collect();

    let call = async |method: &str, path: &str, input: Option<Value>, status: u16| {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "localhost:20128")
            .header("origin", "http://localhost:20128")
            .header("cookie", &session)
            .header("content-type", "application/json")
            .body(input.map_or_else(Body::empty, |v| Body::from(v.to_string())))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "{method} {path}");
        let headers = response.headers();
        assert!(headers["content-type"] == "application/json");
        assert!(headers["cache-control"] == "no-store");
        assert!(headers.keys().all(|h| matches!(
            h.as_str(),
            "content-type" | "content-length" | "cache-control"
        )));
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    // Never include response bodies in assertion diagnostics.
    const KEYS: &str = "/api/keys";
    assert!(call("GET", KEYS, None, 200).await == json!({"keys":[]}));
    assert!(call("POST", KEYS, Some(json!({})), 400).await == json!({"error":"Name is required"}));
    let input = json!({"name":" sample ","machineId":"ignored","access":{"restricted":true},
        "limit":{"type":"tokens","value":"10","reset":"never"}});
    let created = call("POST", KEYS, Some(input), 201).await;
    assert!(created["machineId"] == machine && created["name"] == " sample ");
    let key = created["key"].as_str().unwrap();
    assert!(key.starts_with(&format!("sk-{machine}-")));
    let id = created["id"].as_str().unwrap();
    assert!(uuid::Uuid::parse_str(id).is_ok());
    let path = &format!("{KEYS}/{id}");
    let first = &call("GET", path, None, 200).await["key"];
    assert!(first["key"] == key && first["isActive"] == true);
    assert!(first["access"]["restricted"] == false && first.get("limitStatus").is_none());
    let list = call("GET", KEYS, None, 200).await;
    let rows = list["keys"].as_array().unwrap();
    assert!(
        rows.len() == 1
            && rows[0]["key"] == key
            && rows[0]["limitStatus"]["used"].as_f64() == Some(0.0)
    );
    let invalid = json!({"access":{"restricted":1}});
    assert!(
        call("PUT", path, Some(invalid), 400).await
            == json!({"error":"access.restricted must be a boolean"})
    );
    let change = json!({"name":" changed ","note":" note ","isActive":false,
        "access":{"restricted":true,"allow":[" Foo ","foo",""]},"limit":null});
    let updated = &call("PUT", path, Some(change), 200).await["key"];
    assert!(
        updated["key"] == key
            && updated["isActive"] == false
            && updated.get("limit") == Some(&Value::Null)
    );
    assert!(updated["name"] == "changed" && updated["note"] == "note");
    assert!(updated["access"] == json!({"restricted":true,"allow":["Foo"]}));
    let odd = call("PUT", path, Some(json!({"isActive":"false"})), 200).await;
    assert!(odd["key"]["isActive"] == true);
    let limit = json!({"limit":{"type":"tokens","value":"0x10","reset":"never"}});
    let numeric = call("PUT", path, Some(limit), 200).await;
    assert!(numeric["key"]["limit"]["value"].as_f64() == Some(16.0));
    assert!(call("GET", path, None, 200).await["key"]["isActive"] == true);
    assert!(call("DELETE", path, None, 200).await == json!({"message":"Key deleted successfully"}));
    for method in ["GET", "PUT", "DELETE"] {
        let input = (method == "PUT").then(|| json!({}));
        assert!(call(method, path, input, 404).await == json!({"error":"Key not found"}));
    }
    assert!(call("GET", KEYS, None, 200).await == json!({"keys":[]}));
    pool.close().await;
}

// Frozen Node results-xbzahny3, in capture order.
#[tokio::test]
async fn node_model_aliases_and_disabled() {
    let cases: Vec<Value> = serde_json::from_str(r#"[
      {"method":"GET","path":"/api/models/alias","status":200,"headers":[["content-type","application/json"]],"payload":{"aliases":{}}},
      {"method":"PUT","path":"/api/models/alias","body":"{\"model\":\"example/a\",\"alias\":\"short name\"}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true,"model":"example/a","alias":"short name"}},
      {"method":"GET","path":"/api/models/alias","status":200,"headers":[["content-type","application/json"]],"payload":{"aliases":{"short name":"example/a"}}},
      {"method":"PUT","path":"/api/models/alias","body":"{\"model\":\"example/b\",\"alias\":\"short name\"}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true,"model":"example/b","alias":"short name"}},
      {"method":"GET","path":"/api/models/alias","status":200,"headers":[["content-type","application/json"]],"payload":{"aliases":{"short name":"example/b"}}},
      {"method":"PUT","path":"/api/models/alias","body":"{\"alias\":\"short name\"}","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"Model and alias required"}},
      {"method":"PUT","path":"/api/models/alias","body":"{\"model\":\"example/b\",\"alias\":\"\"}","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"Model and alias required"}},
      {"method":"PUT","path":"/api/models/alias","body":"{","status":500,"headers":[["content-type","application/json"]],"payload":{"error":"Failed to update alias"}},
      {"method":"DELETE","path":"/api/models/alias?alias=","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"Alias required"}},
      {"method":"GET","path":"/api/models/alias","status":200,"headers":[["content-type","application/json"]],"payload":{"aliases":{"short name":"example/b"}}},
      {"method":"DELETE","path":"/api/models/alias?alias=short%20name","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"DELETE","path":"/api/models/alias?alias=short%20name","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/alias","status":200,"headers":[["content-type","application/json"]],"payload":{"aliases":{}}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{}}},
      {"method":"GET","path":"/api/models/disabled?providerAlias=example","status":200,"headers":[["content-type","application/json"]],"payload":{"ids":[]}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"providerAlias\":\"example\",\"ids\":[]}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{"example":[]}}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"providerAlias\":\"example\",\"ids\":[\"a\",\"a\",\"b\"]}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{"example":["a","b"]}}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"providerAlias\":\"example\",\"ids\":[\"b\",\"c\"]}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{"example":["a","b","c"]}}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"providerAlias\":\"other\",\"ids\":[\"a\"]}","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"ids\":[]}","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"providerAlias and ids[] required"}},
      {"method":"POST","path":"/api/models/disabled","body":"{\"providerAlias\":\"example\",\"ids\":\"a\"}","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"providerAlias and ids[] required"}},
      {"method":"POST","path":"/api/models/disabled","body":"{","status":500,"headers":[["content-type","application/json"]],"payload":{"error":"Failed to disable models"}},
      {"method":"DELETE","path":"/api/models/disabled","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"providerAlias required"}},
      {"method":"GET","path":"/api/models/disabled?providerAlias=example","status":200,"headers":[["content-type","application/json"]],"payload":{"ids":["a","b","c"]}},
      {"method":"DELETE","path":"/api/models/disabled?providerAlias=example&id=b","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{"example":["a","c"],"other":["a"]}}},
      {"method":"DELETE","path":"/api/models/disabled?providerAlias=example","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{"other":["a"]}}},
      {"method":"DELETE","path":"/api/models/disabled?providerAlias=other&id=a","status":200,"headers":[["content-type","application/json"]],"payload":{"success":true}},
      {"method":"GET","path":"/api/models/disabled","status":200,"headers":[["content-type","application/json"]],"payload":{"disabled":{}}}
    ]"#).unwrap();
    assert_eq!(cases.len(), 33);
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    check_model_cases(app, cases, session).await;
    pool.close().await;
}

#[tokio::test]
async fn node_model_availability() {
    let cases: Vec<Value> = serde_json::from_str(r#"[
      {"method":"GET","path":"/api/models/availability","status":200,"headers":[["content-type","application/json"]],"payload":{"models":[{"provider":"sample","model":"demo","status":"cooldown","until":"2099-01-01T00:00:00Z","connectionId":"a","connectionName":"offline","lastError":"busy"},{"provider":"sample","model":"__all","status":"unavailable","connectionId":"b","connectionName":"offline","lastError":null}],"unavailableCount":2}},
      {"method":"POST","path":"/api/models/availability","body":"{\"action\":\"clearCooldown\",\"provider\":\"sample\"}","status":400,"headers":[["content-type","application/json"]],"payload":{"error":"Invalid request"}},
      {"method":"POST","path":"/api/models/availability","body":"{","status":500,"headers":[["content-type","application/json"]],"payload":{"error":"Failed to clear cooldown"}},
      {"method":"POST","path":"/api/models/availability","body":"{\"action\":\"clearCooldown\",\"provider\":\"sample\",\"model\":\"demo\"}","status":200,"headers":[["content-type","application/json"]],"payload":{"ok":true}},
      {"method":"GET","path":"/api/models/availability","status":200,"headers":[["content-type","application/json"]],"payload":{"models":[{"provider":"sample","model":"__all","status":"unavailable","connectionId":"b","connectionName":"offline","lastError":null}],"unavailableCount":1}}
    ]"#).unwrap();
    assert_eq!(cases.len(), 5);
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    sqlx::query(
        r#"INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
           VALUES ('a','sample','oauth','offline',1,
                   '{"testStatus":"unavailable","modelLock_demo":"2099-01-01T00:00:00Z","lastError":"busy"}',?1,?1),
                  ('b','sample','oauth','offline',1,
                   '{"testStatus":"unavailable","modelLock_old":"2000-01-01T00:00:00Z"}',?1,?1)"#,
    )
    .bind("2026-01-01T00:00:00Z")
    .execute(&pool)
    .await
    .unwrap();
    // Node captured handlers only; Rust also requires a dashboard session.
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    check_model_cases(app, cases, session).await;
    pool.close().await;
}

async fn check_model_cases(app: axum::Router, cases: Vec<Value>, session: String) {
    for (step, case) in cases.into_iter().enumerate() {
        let method = case["method"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        let label = format!("{step}: {method} {path}");
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("cookie", &session);
        let body = match case.get("body") {
            Some(raw) => {
                request = request.header("content-type", "application/json");
                Body::from(raw.as_str().unwrap().to_owned())
            }
            None => Body::empty(),
        };
        let response = app
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        assert_eq!(case["status"], response.status().as_u16(), "{label}");
        let headers: Vec<_> = response
            .headers()
            .iter()
            .filter(|(name, _)| name.as_str() != "content-length")
            .map(|(name, value)| [name.as_str(), value.to_str().unwrap()])
            .collect();
        // Dashboard responses must also forbid caching beyond the Node handler headers.
        let mut expected = case["headers"].as_array().unwrap().clone();
        expected.push(serde_json::json!(["cache-control", "no-store"]));
        assert_eq!(
            serde_json::json!(expected),
            serde_json::json!(headers),
            "{label}"
        );
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let actual: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(case["payload"], actual, "{label}");
    }
}

#[tokio::test]
async fn node_provider_status() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    const UNTIL: &str = "2099-01-01T00:00:00.000Z";
    const NEW_ERROR_AT: &str = "2002-01-01T00:00:00.000Z";
    let initial = json!({
        "testStatus":"unavailable", "lastError":"busy", "lastErrorAt":STAMP,
        "errorCode":429, "rateLimitedUntil":UNTIL, "backoffLevel":3,
        "modelLock_demo":UNTIL, "modelLock___all":UNTIL, "modelLockOther":"keep"
    });
    let mut success = initial.clone();
    success["testStatus"] = json!("success");
    let mut error = initial.clone();
    error["testStatus"] = json!("error");
    let active = json!({
        "testStatus":"active", "lastError":null, "lastErrorAt":null,
        "errorCode":null, "rateLimitedUntil":null, "backoffLevel":0,
        "modelLock_demo":null, "modelLock___all":null, "modelLockOther":"keep"
    });
    let mut both = active.clone();
    both["lastError"] = json!("new");
    both["lastErrorAt"] = json!(NEW_ERROR_AT);
    // Frozen Node results-pca5ucne: compare persisted data, including explicit nulls.
    let cases = [
        ("enable", false, json!({"isActive":true}), true, &initial),
        ("disable", true, json!({"isActive":false}), false, &initial),
        ("success", false, json!({"testStatus":"success"}), false, &success),
        ("error", false, json!({"testStatus":"error"}), false, &error),
        ("active", false, json!({"testStatus":"active"}), false, &active),
        (
            "both",
            false,
            json!({"isActive":true, "testStatus":"active", "lastError":"new", "lastErrorAt":NEW_ERROR_AT}),
            true,
            &both,
        ),
    ];
    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    for (id, before, patch, enabled, expected) in cases {
        sqlx::query(
            "INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
             VALUES (?1,'sample','oauth','offline',?2,?3,?4,?4)",
        )
        .bind(id)
        .bind(before)
        .bind(initial.to_string())
        .bind(STAMP)
        .execute(&pool)
        .await
        .unwrap();
        let request = Request::put(format!("/api/providers/{id}"))
            .header("cookie", &session)
            .header("content-type", "application/json")
            .body(Body::from(patch.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), 200, "{id}");
        assert_eq!(response.headers()["cache-control"], "no-store", "{id}");
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        let row = &payload["connection"];
        assert_eq!(row["id"], id, "{id}");
        assert_eq!(row["isActive"], enabled, "{id}");
        assert_eq!(row["testStatus"], expected["testStatus"], "{id}");
        let (stored, raw): (i64, String) = sqlx::query_as(
            "SELECT isActive, data FROM providerConnections WHERE id = ?",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, i64::from(enabled), "{id}");
        assert_eq!(&serde_json::from_str::<Value>(&raw).unwrap(), expected, "{id}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_provider_priority_tie_and_repeated_delete() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    sqlx::query(
        "INSERT INTO providerConnections(id,provider,authType,name,isActive,priority,data,createdAt,updatedAt)
         VALUES ('first','ranked','apikey','first',1,2,'{}',?1,?1),
                ('middle','ranked','apikey','middle',1,5,'{}',?1,?1),
                ('last','ranked','apikey','last',1,8,'{}',?1,?1),
                ('other','offline','apikey','other',1,7,'{}',?1,?1)",
    )
    .bind(STAMP)
    .execute(&pool)
    .await
    .unwrap();

    let send = |method: &'static str, path: &'static str, body: &'static str, status: u16| {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("cookie", &session)
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let service = app.clone();
        async move {
            let response = service.oneshot(request).await.unwrap();
            assert_eq!(response.status().as_u16(), status, "{method} {path}");
            let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        }
    };
    let before = send("GET", "/api/providers", "", 200).await;
    let other = before["connections"].as_array().unwrap().iter()
        .find(|row| row["id"] == "other").unwrap();
    let moved = json!([["last", 1], ["first", 2], ["middle", 3]]);
    let remaining = json!([["last", 1], ["middle", 2]]);
    for (case, expected) in [
        ("priority-tie", &moved),
        ("delete-middle", &remaining),
        ("delete-missing", &remaining),
    ] {
        if case == "priority-tie" {
            let result = send("PUT", "/api/providers/last", r#"{"priority":2}"#, 200).await;
            assert_eq!(result["connection"]["id"], "last");
            assert_eq!(result["connection"]["priority"], 2);
            let saved = send("GET", "/api/providers/last", "", 200).await;
            assert_eq!(saved["connection"]["priority"], 1);
        } else {
            let (status, payload) = if case == "delete-middle" {
                (200, json!({"message":"Connection deleted successfully"}))
            } else {
                (404, json!({"error":"Connection not found"}))
            };
            assert_eq!(send("DELETE", "/api/providers/first", "", status).await, payload);
        }
        let list = send("GET", "/api/providers", "", 200).await;
        let rows = list["connections"].as_array().unwrap();
        assert_eq!(rows.len(), expected.as_array().unwrap().len() + 1, "{case}");
        assert!(rows.contains(other), "{case}");
        let order: Vec<_> = rows.iter().filter(|row| row["provider"] == "ranked")
            .map(|row| json!([row["id"], row["priority"]])).collect();
        assert_eq!(&Value::Array(order), expected, "{case}");
        let stored: Vec<(String, i64)> = sqlx::query_as(
            "SELECT id, priority FROM providerConnections WHERE provider='ranked' ORDER BY priority",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(&json!(stored), expected, "{case}");
    }
    let usage: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(usage, 0);
    pool.close().await;
}

mod overrides {
    use super::*;
    use serde_json::json;

    const ALIAS: &str = "/api/providers/gh/overrides";
    const PROVIDER: &str = "/api/providers/github/overrides";

    fn put(path: &str, body: &str, status: u16, payload: Value) -> Value {
        json!({"method":"PUT","path":path,"body":body,"status":status,
            "headers":[["content-type","application/json"]],"payload":payload})
    }

    fn get(path: &str, headers: &Value) -> Value {
        json!({"method":"GET","path":path,"status":200,
            "headers":[["content-type","application/json"]],
            "payload":{"headers":headers,"builtinHeaders":{
                "copilot-integration-id":"vscode-chat","editor-version":"vscode/1.110.0",
                "editor-plugin-version":"copilot-chat/0.38.0","user-agent":"GitHubCopilotChat/0.38.0",
                "openai-intent":"conversation-panel","x-github-api-version":"2025-04-01",
                "x-vscode-user-agent-library-version":"electron-fetch","X-Initiator":"user",
                "Accept":"application/json","Content-Type":"application/json"
            }}})
    }

    fn invalid_headers() -> Vec<Value> {
        let many = (0..=20)
            .map(|i| format!(r#""X-{i}":"x""#))
            .collect::<Vec<_>>()
            .join(",");
        let reject = |headers: Value, error: &str| {
            put(
                ALIAS,
                &json!({"headers":headers}).to_string(),
                400,
                json!({"error":error}),
            )
        };
        vec![
            reject(json!([]), "headers must be an object"),
            reject(json!({"X Space":"x"}), "Invalid header name: X Space"),
            reject(json!({"X-Number":1}), "Invalid value for header X-Number"),
            reject(json!({"X-Text":"a\nb"}), "Invalid value for header X-Text"),
            reject(
                json!({"X-Long":"x".repeat(8193)}),
                "Header X-Long value too long (max 8192)",
            ),
            reject(json!({"HoSt":"sample"}), "Header HoSt cannot be overridden"),
            put(
                ALIAS,
                &format!(r#"{{"headers":{{{many}}}}}"#),
                400,
                json!({"error":"Too many headers (max 20)"}),
            ),
        ]
    }

    async fn check(cases: Vec<Value>) {
        assert!(
            std::env::var_os("JWT_SECRET").is_none(),
            "isolate JWT_SECRET"
        );
        let dir = tempfile::tempdir().unwrap();
        let pool = router9::db::open(dir.path()).await.unwrap();
        let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
        let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
        check_model_cases(router9::api::router(state), cases, session).await;
        pool.close().await;
    }

    #[tokio::test]
    async fn node_provider_overrides() {
        let headers = json!({"X-Sample":"one"});
        let mut cases = vec![
            put(
                ALIAS,
                r#"{"headers":{"X-Sample":"one","X-Empty":"","X-Null":null}}"#,
                200,
                json!({"headers":headers}),
            ),
            get(PROVIDER, &headers),
        ];
        cases.extend(invalid_headers());
        cases.push(get(ALIAS, &headers));
        assert_eq!(cases.len(), 10);
        check(cases).await;
    }

    #[tokio::test]
    async fn rust_security_rejects_invalid_overrides_without_clearing() {
        // Seed an allowed header independently of the Node X-Sample parity gap.
        let headers = json!({"User-Agent":"one"});
        let mut cases = vec![
            put(
                ALIAS,
                r#"{"headers":{"User-Agent":"one","X-Empty":"","X-Null":null}}"#,
                200,
                json!({"headers":headers}),
            ),
            get(PROVIDER, &headers),
        ];
        for invalid in invalid_headers() {
            cases.push(invalid);
            cases.push(get(ALIAS, &headers));
        }
        // Node steps 11–12: malformed JSON returned 200 and cleared; Rust requires explicit deletion.
        cases.extend([
            put(PROVIDER, "{", 400, json!({"error":"Invalid request body"})),
            get(ALIAS, &headers),
            put(PROVIDER, "{}", 200, json!({"headers":{}})),
            get(ALIAS, &json!({})),
        ]);
        check(cases).await;
    }
}

#[tokio::test]
async fn cli_mitm_aliases_filter_by_tool_and_require_local_session() {
    use axum::extract::ConnectInfo;
    use serde_json::json;
    use std::net::SocketAddr;

    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let aliases = json!({
        "antigravity": {"fast": "offline/a", "slow": "offline/b"},
        "copilot": {"fast": "offline/c"}
    });
    for (tool, mappings) in aliases.as_object().unwrap() {
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('mitmAlias',?,?)")
            .bind(tool)
            .bind(mappings.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    let local = SocketAddr::from(([127, 0, 0, 1], 12345));
    let remote = SocketAddr::from(([192, 0, 2, 1], 12345));
    let denied = json!({"error": "Local only: CLI token required"});
    let all = json!({"aliases": aliases});
    let filtered = json!({"aliases": aliases["copilot"]});
    let missing = json!({"aliases": {}});
    for (query, peer, signed_in, status, expected) in [
        ("", local, true, 200, &all),
        ("?tool=", local, true, 200, &all),
        ("?tool=copilot", local, true, 200, &filtered),
        ("?tool=missing", local, true, 200, &missing),
        ("", local, false, 403, &denied),
        ("?tool=copilot", remote, true, 403, &denied),
    ] {
        let mut request = Request::get(format!("/api/cli-tools/antigravity-mitm/alias{query}"))
            .extension(ConnectInfo(peer));
        if signed_in {
            request = request.header("cookie", &session);
        }
        let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        let case = format!("{query} {peer} signed_in={signed_in}");
        assert_eq!(response.status().as_u16(), status, "{case}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(&payload, expected, "{case}");
    }
    pool.close().await;
}

#[tokio::test(flavor = "current_thread")]
async fn pxpipe_install_denies_remote_and_missing_session_before_install() {
    use axum::extract::ConnectInfo;
    use serde_json::json;
    use std::net::{Ipv4Addr, SocketAddr};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    for name in ["JWT_SECRET", "PXPIPE_NODE"] {
        assert!(std::env::var_os(name).is_none(), "isolate {name}");
    }
    let dir = tempfile::tempdir().unwrap();
    let install_dir = dir.path().join("pxpipe");
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    // Supply the real bound port without serving requests or polling background jobs.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let stop = CancellationToken::new();
    let (app, tasks) = router9::api::listener_router(&state, &listener, stop.clone()).unwrap();
    stop.cancel();
    for task in &tasks {
        task.abort();
    }
    drop(listener);
    for task in tasks {
        if let Err(err) = task.await {
            assert!(err.is_cancelled(), "{err}");
        }
    }

    let local = SocketAddr::from(([127, 0, 0, 1], 12345));
    let remote = SocketAddr::from(([192, 0, 2, 1], 12345));
    assert!(!install_dir.try_exists().unwrap());
    for (login, peer, signed_in, status, error) in [
        (true, remote, true, 403, "Local only"),
        (true, remote, false, 401, "Unauthorized"),
        (true, local, false, 401, "Unauthorized"),
        (false, local, false, 403, "Direct admin session required"),
    ] {
        router9::db::update_settings(&pool, &json!({"requireLogin":login}))
            .await
            .unwrap();
        let mut request = Request::post("/api/pxpipe/install")
            .extension(ConnectInfo(peer))
            .header("host", &host)
            .header("origin", format!("http://{host}"));
        if signed_in {
            request = request.header("cookie", &session);
        }
        let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
        let case = format!("{peer} login={login} signed_in={signed_in}");
        assert!(!install_dir.try_exists().unwrap(), "{case}");
        assert_eq!(response.status().as_u16(), status, "{case}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload, json!({"error":error}), "{case}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_shutdown_and_proxy_test_access_denials() {
    use axum::extract::ConnectInfo;
    use serde_json::json;
    use std::net::SocketAddr;

    for name in ["JWT_SECRET", "SHUTDOWN_SECRET"] {
        assert!(std::env::var_os(name).is_none(), "isolate {name}");
    }
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    let local = SocketAddr::from(([127, 0, 0, 1], 12345));
    let remote = SocketAddr::from(([192, 0, 2, 1], 12345));
    let unauthorized = json!({"error":"Unauthorized"});
    let local_only = json!({"success":false,"message":"Local access required"});
    let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
    let production_denied = json!({"success":false,"message":"Not allowed in production"});
    let missing_bearer = json!({"success":false,"message":"Unauthorized"});
    let proxy = "/api/settings/proxy-test";
    let shutdown = "/api/shutdown";
    let update = "/api/version/shutdown";
    for login in [true, false] {
        router9::db::update_settings(&pool, &json!({"requireLogin":login}))
            .await
            .unwrap();
        let mut cases = vec![
            (shutdown, local, false, 401, &unauthorized),
            (update, local, false, 401, &unauthorized),
        ];
        if login {
            cases.push((proxy, local, false, 401, &unauthorized));
            cases.push((update, remote, true, 403, &local_only));
            if production {
                cases.push((shutdown, local, true, 403, &production_denied));
            } else {
                cases.push((shutdown, local, true, 401, &missing_bearer));
                cases.push((shutdown, remote, true, 403, &local_only));
            }
        }
        for (path, peer, signed_in, status, expected) in cases {
            let mut request = Request::post(path)
                .extension(ConnectInfo(peer))
                .header("content-type", "application/json");
            if signed_in {
                request = request.header("cookie", &session);
            }
            let request = request.body(Body::from("{}")).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let case = format!("{path} {peer} login={login} signed_in={signed_in}");
            assert_eq!(response.status().as_u16(), status, "{case}");
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload, *expected, "{case}");
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn node_settings() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::hmac;
    use router9::lib::auth::{SESSION_COOKIE, SESSION_SECONDS};
    use serde_json::json;

    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let secret = std::fs::read(dir.path().join("jwt-secret")).unwrap();
    let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
    let cookie_at = |iat: i64| {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256"}"#);
        let claims = json!({"authenticated":true,"iat":iat,"exp":iat + SESSION_SECONDS});
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signed = format!("{header}.{payload}");
        let signature = URL_SAFE_NO_PAD.encode(hmac::sign(&key, signed.as_bytes()).as_ref());
        format!("{SESSION_COOKIE}={signed}.{signature}")
    };
    let app = router9::api::router(state);
    let strategy = |entry: Value| json!({"comboStrategy":entry["fallbackStrategy"],"comboStrategies":{"sample":entry}});
    let smart = json!({"fallbackStrategy":"smart","routerModel":"example/a","smartPolicy":"custom",
        "confidenceThreshold":0.8,"sessionSticky":true});
    let fusion = json!({"fallbackStrategy":"fusion","judgeModel":"example/b",
        "fusionTuning":{"minPanel":2,"stragglerGraceMs":0,"panelHardTimeoutMs":500}});
    let mut zero = smart.clone();
    zero["confidenceThreshold"] = json!(0);
    let mut one = fusion.clone();
    one["fusionTuning"] = json!({"minPanel":1});
    let empty = json!({"active":"","presets":[]});
    let config = json!({"active":"Demo","presets":[{"name":"Demo","system":"s",
        "pairs":[{"user":"u","assistant":"a"}]}]});
    let mut extra = config.clone();
    extra["x"] = json!(1);
    extra["presets"][0]["x"] = json!(1);
    extra["presets"][0]["pairs"][0]["x"] = json!(1);
    let mut updated = config.clone();
    updated["presets"][0]["system"] = json!("t");
    let mut duplicate = config.clone();
    let mut second = config["presets"][0].clone();
    second["name"] = json!("demo");
    duplicate["presets"].as_array_mut().unwrap().push(second);
    let preset = |field: &str, value: Value| {
        let mut changed = config.clone();
        changed["presets"][0][field] = value;
        json!({"customPromptConfig":changed})
    };
    let mut expected =
        json!({"customPromptConfig":empty,"customPrompt":"","customPromptEnabled":false});
    const MAX_CONFIG_BYTES: usize = 1024 * 1024;
    let mut boundary = config.clone();
    boundary["presets"][0]["system"] = json!("");
    let available = MAX_CONFIG_BYTES - boundary.to_string().len();
    boundary["presets"][0]["system"] = json!("x".repeat(available));
    assert_eq!(boundary.to_string().len(), MAX_CONFIG_BYTES);
    let cases = [
        ("smart", strategy(smart), None),
        ("fusion", strategy(fusion.clone()), None),
        (
            "fusion-zero-timeout",
            json!({"comboStrategy":"smart","comboStrategies":{
                "other":fusion,"sample":{"fallbackStrategy":"fusion",
                    "fusionTuning":{"panelHardTimeoutMs":0}}
            }}),
            Some("Invalid settings"),
        ),
        (
            "thinking-dynamic",
            json!({"providerThinking":{"codex":{"mode":"high"},"opencode-go":{"mode":"future-v2"}}}),
            None,
        ),
        (
            "thinking-type",
            json!({"providerThinking":{"codex":{"mode":"auto"},"opencode-go":{"mode":false}}}),
            Some("Invalid settings"),
        ),
        (
            "thinking-auto",
            json!({"providerThinking":{"codex":{"mode":"auto"},"opencode-go":{"mode":"future-v2"}}}),
            None,
        ),
        ("filter-on", json!({"ccFilterNaming":true}), None),
        (
            "filter-type",
            json!({"ccFilterNaming":"false","comboStrategy":"smart"}),
            Some("Invalid settings"),
        ),
        ("filter-off", json!({"ccFilterNaming":false}), None),
        ("custom-zero", strategy(zero), None),
        ("minPanel-one", strategy(one), None),
        ("boundary", json!({"customPromptConfig":boundary}), None),
        ("empty", json!({"customPromptConfig":empty}), None),
        ("strip-extra", json!({"customPromptConfig":extra}), None),
        (
            "enabled",
            json!({"customPromptEnabled":true,"customPrompt":"t"}),
            None,
        ),
        (
            "enabled-type",
            json!({"customPromptEnabled":1}),
            Some("Invalid custom prompt settings"),
        ),
        (
            "prompt-type",
            json!({"customPrompt":1}),
            Some("Invalid custom prompt settings"),
        ),
        (
            "shape",
            json!({"customPromptConfig":null}),
            Some("Invalid prompt presets"),
        ),
        (
            "config-first",
            json!({"customPrompt":1,"customPromptConfig":null}),
            Some("Invalid prompt presets"),
        ),
        (
            "active",
            json!({"customPromptConfig":{"active":"demo","presets":config["presets"]}}),
            Some("Invalid active preset"),
        ),
        (
            "duplicate",
            json!({"customPromptConfig":duplicate}),
            Some("Preset names must be unique"),
        ),
        (
            "trim",
            preset("name", json!(" Demo")),
            Some("Enter a preset name"),
        ),
        (
            "system",
            preset("system", json!(1)),
            Some("Invalid prompt preset"),
        ),
        (
            "pair",
            preset("pairs", json!([{"user":" ","assistant":"a"}])),
            Some("Complete both messages in each pair"),
        ),
        (
            "oversize",
            preset("system", json!("x".repeat(available + 1))),
            Some("Prompt presets exceed 1 MB"),
        ),
    ];
    let mut saved_config = false;
    for (label, patch, error) in cases {
        saved_config |= patch.get("customPromptConfig").is_some() && error.is_none();
        if error.is_none() {
            for (key, value) in patch.as_object().unwrap() {
                expected[key.as_str()] = value.clone();
            }
            if label == "thinking-auto" {
                expected["providerThinking"] = json!({"opencode-go":{"mode":"future-v2"}});
            } else if label == "boundary" {
                expected["customPrompt"] = boundary["presets"][0]["system"].clone();
            } else if label == "empty" {
                expected["customPrompt"] = json!("");
            } else if label == "strip-extra" {
                expected["customPromptConfig"] = config.clone();
                expected["customPrompt"] = json!("s");
            } else if label == "enabled" {
                expected["customPromptConfig"] = updated.clone();
            }
        }
        for method in ["PATCH", "GET"] {
            let body = if method == "PATCH" {
                Body::from(patch.to_string())
            } else {
                Body::empty()
            };
            let request = Request::builder()
                .method(method)
                .uri("/api/settings")
                .header("cookie", &session)
                .header("content-type", "application/json")
                .body(body)
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let failure = error.filter(|_| method == "PATCH");
            let status = if failure.is_some() { 400 } else { 200 };
            assert_eq!(response.status().as_u16(), status, "{label} {method}");
            assert_eq!(response.headers()["cache-control"], "no-store");
            let limit = 2 * MAX_CONFIG_BYTES + 64 * 1024;
            let bytes = to_bytes(response.into_body(), limit).await.unwrap();
            let actual: Value = serde_json::from_slice(&bytes).unwrap();
            if let Some(message) = failure {
                assert!(actual == json!({"error":message}), "{label}");
                continue;
            }
            for (key, value) in expected.as_object().unwrap() {
                assert!(actual.get(key) == Some(value), "{label} {method} {key}");
            }
            for key in ["password", "oidcClientSecret", "mitmSudoEncrypted"] {
                assert!(actual.get(key).is_none(), "{label} {method} {key}");
            }
        }
        let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_one(&pool)
            .await
            .unwrap();
        let stored: Value = serde_json::from_str(&raw).unwrap();
        for key in ["comboStrategies", "comboStrategy"] {
            assert!(stored[key] == expected[key], "{label} {key}");
        }
        for key in ["ccFilterNaming", "providerThinking"] {
            if let Some(value) = expected.get(key) {
                assert_eq!(stored.get(key), Some(value), "{label} {key}");
            }
        }
        if saved_config {
            assert!(
                stored["customPromptConfig"] == expected["customPromptConfig"],
                "{label}"
            );
            assert!(stored.get("customPrompt").is_none(), "{label}");
        }
    }
    let schedules = json!({
        "claudeAutoPing":{"schedules":{"sample-a":{"enabled":true,"anchor":"08:00",
            "timezone":"UTC","windowHours":6,"slotsPerDay":2}}},
        "codexAutoPing":{"schedules":{"sample-b":{"enabled":true,"anchor":"12:30",
            "timezone":"UTC","windowHours":4,"slotsPerDay":3}}}
    });
    let invalid_flag = "synthetic-invalid-flag";
    let mut settings = schedules.clone();
    settings["autoPingSelections"] = json!({
        "claudeAutoPing":{"sample-a":"00000000-0000-4000-8000-000000000001"},
        "codexAutoPing":{"sample-b":"00000000-0000-4000-8000-000000000002"}
    });
    for (key, id) in [("claudeAutoPing", "sample-a"), ("codexAutoPing", "sample-b")] {
        settings[key]["schedules"]["legacy"] = schedules[key]["schedules"][id].clone();
        settings["autoPingSelections"][key]["broken"] = json!("00000000-0000-4000-8000-000000000003");
        settings[key]["schedules"]["broken"] = json!({"enabled":invalid_flag});
    }
    let now = chrono::Utc::now().timestamp();
    let expired = cookie_at(now - SESSION_SECONDS - 1);
    let valid = cookie_at(now);
    let machine = std::fs::read_to_string(dir.path().join("machine-id")).unwrap();
    let extra = std::fs::read_to_string(dir.path().join("auth/cli-secret")).unwrap();
    let hash = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{machine}9r-cli-auth{extra}").as_bytes(),
    );
    let cli: String = hash.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect();
    let mut invalid_cli = cli.clone();
    invalid_cli.replace_range(..1, if cli.starts_with('0') { "1" } else { "0" });
    let previous = "2026-01-01T00:00:00.000Z";
    let current = "2026-01-02T00:00:00.000Z";
    sqlx::query(
        "INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
         VALUES('sample-a','claude','oauth','Sample A',1,'{}',?,?)",
    )
    .bind(previous)
    .bind(current)
    .execute(&pool)
    .await
    .unwrap();
    let mut ping = json!({
        "autoPingConnection":{"id":"sample-a","updatedAt":current},
        "claudeAutoPing":schedules["claudeAutoPing"]
    });
    ping["claudeAutoPing"]["connections"] = json!({"sample-a":true});
    ping["claudeAutoPing"]["schedules"]["sample-a"]["anchor"] = json!("09:00");
    let mut invalid = ping.clone();
    invalid["claudeAutoPing"]["schedules"]["sample-a"]["slotsPerDay"] = json!("2");
    let mut stale = ping.clone();
    stale["autoPingConnection"]["updatedAt"] = json!(previous);
    let mut public = None;
    for login in [false, true] {
        settings["requireLogin"] = json!(login);
        router9::db::update_settings(&pool, &settings).await.unwrap();
        let snapshot = || sqlx::query_scalar::<_, String>("SELECT data FROM settings WHERE id=1")
            .fetch_one(&pool);
        let before = snapshot().await.unwrap();
        for (case, cookie, patch, status) in [
            ("expired", &expired, &ping, 401),
            ("invalid-field", &valid, &invalid, 400),
            ("stale-version", &valid, &stale, 409),
        ] {
            let label = format!("AutoPing PATCH requireLogin={login} {case}");
            let request = Request::builder()
                .method("PATCH")
                .uri("/api/settings")
                .header("cookie", cookie)
                .header("content-type", "application/json")
                .body(Body::from(patch.to_string()))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status().as_u16(), status, "{label}");
            assert!(snapshot().await.unwrap() == before, "{label} changed settings");
        }
        for (session_label, cookie, jwt) in [
            ("anonymous", None, false),
            ("expired", Some(expired.as_str()), false),
            ("valid", Some(valid.as_str()), true),
        ] {
            for (cli_label, token, verified) in [
                ("no-cli", None, false),
                ("invalid-cli", Some(invalid_cli.as_str()), false),
                ("valid-cli", Some(cli.as_str()), true),
            ] {
                let label = format!("requireLogin={login} {session_label} {cli_label}");
                let mut request = Request::get("/api/settings")
                    .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 12345))));
                if let Some(cookie) = cookie {
                    request = request.header("cookie", cookie);
                }
                if let Some(token) = token {
                    request = request.header("x-9r-cli-token", token);
                }
                let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
                let denied = login && !jwt && !verified;
                assert_eq!(response.status().as_u16(), if denied { 401 } else { 200 }, "{label}");
                if !denied {
                    assert_eq!(response.headers()["cache-control"], "no-store", "{label}");
                }
                let bytes = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
                let mut actual: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(!actual.to_string().contains(invalid_flag), "{label}");
                if denied {
                    assert_eq!(actual, json!({"error":"Unauthorized"}), "{label}");
                    continue;
                }
                let fields = actual.as_object_mut().unwrap();
                assert_eq!(fields.remove("requireLogin"), Some(json!(login)), "{label}");
                assert!(!fields.contains_key("autoPingSelections"), "{label}");
                for key in ["password", "oidcClientSecret", "mitmSudoEncrypted"] {
                    assert!(!fields.contains_key(key), "{label} {key}");
                }
                for key in ["customPrompt", "customPromptConfig"] {
                    assert_eq!(fields.remove(key).as_ref(), login.then_some(&expected[key]), "{label} {key}");
                }
                for (key, value) in schedules.as_object().unwrap() {
                    assert_eq!(fields.remove(key).as_ref(), (login || jwt).then_some(value), "{label} {key}");
                }
                if let Some(baseline) = &public {
                    assert_eq!(&actual, baseline, "{label}");
                } else {
                    public = Some(actual);
                }
            }
        }
    }
    pool.close().await;
}

mod database {
    use super::*;
    use serde_json::json;

    const PATH: &str = "/api/settings/database";
    const PASSWORD: &str = "synthetic-database-only";

    struct Database {
        app: axum::Router,
        session: String,
        pool: SqlitePool,
        _dir: tempfile::TempDir,
    }

    impl Database {
        async fn open() -> Self {
            assert!(
                std::env::var_os("JWT_SECRET").is_none(),
                "isolate JWT_SECRET"
            );
            let dir = tempfile::tempdir().unwrap();
            let pool = router9::db::open(dir.path()).await.unwrap();
            let hash = bcrypt::hash(PASSWORD, 4).unwrap();
            router9::db::update_settings(&pool, &json!({"password":hash,"requireLogin":true}))
                .await
                .unwrap();
            let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
            let app = router9::api::router(state);
            let response = app.clone().oneshot(Request::post("/api/auth/login")
                .header("content-type", "application/json")
                .body(Body::from(json!({"password": PASSWORD}).to_string())).unwrap()).await.unwrap();
            assert_eq!(response.status(), 200);
            let session = response.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_owned();
            Self {
                app,
                session,
                pool,
                _dir: dir,
            }
        }

        async fn request(&self, payload: Option<Value>, expected: u16) -> Value {
            let export = payload.is_none();
            let request = match payload {
                Some(mut data) => {
                    if data.is_object() {
                        data["password"] = json!(PASSWORD);
                    }
                    Request::post(PATH)
                        .header("cookie", &self.session)
                        .header("content-type", "application/json")
                        .body(Body::from(data.to_string()))
                }
                None => Request::get(PATH)
                    .header("cookie", &self.session)
                    .header("x-9r-password", PASSWORD)
                    .body(Body::empty()),
            };
            let response = self.app.clone().oneshot(request.unwrap()).await.unwrap();
            assert_eq!(response.status().as_u16(), expected);
            let cache = if export && expected == 200 { "private, no-store" } else { "no-store" };
            assert_eq!(response.headers()["cache-control"], cache);
            let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            serde_json::from_slice(&bytes).unwrap()
        }

        async fn export(&self) -> Value {
            self.request(None, 200).await
        }

        async fn import(&self, data: Value) -> Value {
            assert!(self.request(Some(data), 200).await == json!({"success":true}));
            self.export().await
        }

        async fn probes(&self) -> Vec<(String, String)> {
            sqlx::query_as("SELECT scope,value FROM kv WHERE key='probe' ORDER BY scope")
                .fetch_all(&self.pool)
                .await
                .unwrap()
        }
    }

    fn sample() -> Value {
        json!({
            "settings":{"theme":"dark"},
            "providerConnections":[{"id":"c","provider":"example","isActive":false,"extra":7,
                "createdAt":STAMP,"updatedAt":STAMP}],
            "providerNodes":[{"id":"n","name":"Demo","createdAt":STAMP,"updatedAt":STAMP}],
            "proxyPools":[{"id":"p","createdAt":STAMP,"updatedAt":STAMP}],
            "apiKeys":[],
            "combos":[{"id":"b","name":"Demo","models":["example/demo"],
                "createdAt":STAMP,"updatedAt":STAMP}],
            "modelAliases":{"demo":"example/demo"},
            "customModels":[{"providerAlias":"example","id":"demo"}],
            "mitmAlias":{"editor":{"demo":"example/demo"}},
            "pricing":{"example":{"demo":{"input":2}}}
        })
    }

    // Node measured repository values, not HTTP status, authentication or JSON key order.
    #[tokio::test]
    async fn node_shape_defaults_round_trip_and_invalid_inputs() {
        let db = Database::open().await;
        let initial = db.export().await;
        let mut expected = sample();
        let fields = expected.as_object().unwrap();
        assert_eq!(initial.as_object().unwrap().len(), fields.len());
        assert!(fields.keys().all(|key| initial.get(key).is_some()));
        assert_eq!(initial["apiKeys"], json!([]));

        let saved = db.import(sample()).await;
        expected["providerConnections"][0] = json!({"id":"c","provider":"example","isActive":false,
            "extra":7,"createdAt":STAMP,"updatedAt":STAMP,"authType":"oauth",
            "name":null,"email":null,"priority":null});
        expected["providerNodes"][0]["type"] = Value::Null;
        expected["combos"][0]["kind"] = Value::Null;
        expected["proxyPools"][0]["testStatus"] = json!("unknown");
        assert_eq!(saved["settings"]["theme"], "dark");
        let mut comparable = saved.clone();
        comparable["settings"] = json!({"theme":saved["settings"]["theme"]});
        // Node enables the pool by default; Rust's quarantine is checked separately.
        comparable["proxyPools"][0]
            .as_object_mut()
            .unwrap()
            .remove("isActive");
        assert!(comparable == expected);
        assert!(db.import(saved.clone()).await == saved);
        assert!(saved["settings"].get("providerThinking").is_none());

        let mut snapshot = sample();
        let modes = json!({"codex":{"mode":"high"},"opencode-go":{"mode":"future-v2"}});
        snapshot["settings"]["providerThinking"] = modes.clone();
        let configured = db.import(snapshot.clone()).await;
        assert_eq!(configured["settings"]["providerThinking"], modes);
        assert!(db.import(configured.clone()).await == configured);

        // Rust validates the entire map before normalizing auto like the dashboard.
        snapshot["settings"]["providerThinking"]["codex"]["mode"] = json!("auto");
        let mut invalid = snapshot.clone();
        invalid["settings"]["theme"] = json!("light");
        invalid["settings"]["providerThinking"]["opencode-go"]["mode"] = json!(false);
        db.request(Some(invalid), 400).await;
        assert!(db.export().await == configured);

        let normalized = db.import(snapshot).await;
        assert_eq!(
            normalized["settings"]["providerThinking"],
            json!({"opencode-go":{"mode":"future-v2"}})
        );
        assert!(db.import(sample()).await == saved);
        for bad in [Value::Null, json!([]), json!(42)] {
            let error = db.request(Some(bad), 400).await;
            assert!(error == json!({"error":"Invalid database payload"}));
            assert!(db.export().await == saved);
        }
        db.pool.close().await;
    }

    #[tokio::test]
    async fn transaction_rollback_and_scoped_replacement() {
        let db = Database::open().await;
        let saved = db.import(sample()).await;
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('providerModels','probe','1'),('other','probe','1')")
            .execute(&db.pool).await.unwrap();
        let probes = db.probes().await;
        assert_eq!(probes.len(), 2);
        // Node throws inside its transaction; Rust rejects this before opening one.
        let bad = json!({"settings":{"theme":"light"},"combos":[null]});
        db.request(Some(bad), 400).await;
        assert!(db.export().await == saved);
        assert_eq!(db.probes().await, probes);

        // Fail a valid replacement after deletes and writes, not during validation.
        sqlx::query(
            "CREATE TRIGGER reject_pricing BEFORE INSERT ON kv WHEN NEW.scope='pricing'
             BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let mut replacement = sample();
        replacement["settings"]["theme"] = json!("light");
        replacement["providerConnections"] = json!([]);
        replacement["modelAliases"] = json!({});
        let error = db.request(Some(replacement.clone()), 500).await;
        assert!(error == json!({"error":"Failed to import database"}));
        assert!(db.export().await == saved);
        assert_eq!(db.probes().await, probes);
        sqlx::query("DROP TRIGGER reject_pricing")
            .execute(&db.pool)
            .await
            .unwrap();
        let updated = db.import(replacement).await;
        assert_eq!(updated["settings"]["theme"], "light");
        assert_eq!(updated["providerConnections"], json!([]));
        assert_eq!(updated["modelAliases"], json!({}));
        assert_eq!(updated["pricing"], saved["pricing"]);
        assert_eq!(
            db.probes().await,
            [(String::from("other"), String::from("1"))]
        );
        db.pool.close().await;
    }

    #[tokio::test]
    async fn rust_security_quarantines_imports_and_refuses_empty_replacement() {
        let db = Database::open().await;
        let initial = db.export().await;
        let saved = db.import(sample()).await;
        assert_eq!(saved["proxyPools"][0]["isActive"], false);
        let mut unsafe_input = sample();
        unsafe_input["providerConnections"][0]["isActive"] = json!(true);
        unsafe_input["proxyPools"][0]["isActive"] = json!(true);
        unsafe_input["settings"] = json!({"theme":"dark","requireLogin":false,"password":"other"});
        for key in ["ccFilterNaming", "rtkEnabled"] {
            assert!(saved["settings"].get(key).is_none());
        }
        unsafe_input["settings"]["cloudEnabled"] = json!(true);
        unsafe_input["settings"]["tunnelEnabled"] = json!(true);
        unsafe_input["settings"]["tailscaleEnabled"] = json!(true);
        unsafe_input["settings"]["outboundProxyEnabled"] = json!(true);
        let mut saved = saved;
        for enabled in [true, false] {
            unsafe_input["settings"]["ccFilterNaming"] = json!(enabled);
            unsafe_input["settings"]["rtkEnabled"] = json!(!enabled);
            saved["settings"]["ccFilterNaming"] = json!(enabled);
            saved["settings"]["rtkEnabled"] = json!(!enabled);
            assert!(db.import(unsafe_input.clone()).await == saved);
            assert!(db.import(sample()).await == saved);
        }
        for key in ["ccFilterNaming", "rtkEnabled"] {
            for bad in [Value::Null, json!("false"), json!(1)] {
                let mut invalid = sample();
                invalid["settings"]["theme"] = json!("light");
                invalid["settings"][key] = bad;
                db.request(Some(invalid), 400).await;
                assert!(db.export().await == saved);
            }
        }
        assert!(saved["settings"]["password"] == initial["settings"]["password"]);
        assert_eq!(saved["settings"]["requireLogin"], true);
        // Node clears all exported groups on {}; Rust requires a populated snapshot.
        let empty = json!({"settings":{},"providerConnections":[],"providerNodes":[],
            "proxyPools":[],"apiKeys":[],"combos":[],"modelAliases":{},"customModels":[],
            "mitmAlias":{},"pricing":{}});
        for invalid in [json!({}), empty] {
            db.request(Some(invalid), 400).await;
            assert!(db.export().await == saved);
        }
        db.pool.close().await;

        // Isolate each guard so a limit cannot mask an expiry or access regression.
        for (kind, expiry) in [(Some("requests"), None), (None, Some(STAMP)), (None, None)] {
            let db = Database::open().await;
            db.import(sample()).await;
            sqlx::query(
                "INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,
                                     accessAllow,limitType,limitValue,limitReset,expiresAt)
                 VALUES ('probe','synthetic-import-key','probe','offline',1,?,1,?,?,?,?,?)",
            )
            .bind(STAMP)
            .bind(json!(["example/demo"]).to_string())
            .bind(kind)
            .bind(kind.map(|_| 10.0))
            .bind(kind.map(|_| "never"))
            .bind(expiry)
            .execute(&db.pool)
            .await
            .unwrap();
            let mut saved = db.export().await;
            let mut replacement = saved.clone();
            if kind.is_none() && expiry.is_none() {
                let legacy = json!({
                    "Demo":{"fallbackStrategy":"smart","routerModel":null},
                    "Panel":{"fallbackStrategy":"fusion","fusionTuning":{
                        "panelHardTimeoutMs":"500","stragglerGraceMs":"0"
                    }}
                });
                replacement["settings"]["comboStrategies"] = legacy.clone();
                saved["settings"]["comboStrategies"] = json!({
                    "Demo":{"fallbackStrategy":"smart","routerModel":""},
                    "Panel":{"fallbackStrategy":"fusion","fusionTuning":{
                        "panelHardTimeoutMs":500,"stragglerGraceMs":0
                    }}
                });
                assert!(db.import(replacement).await == saved);
                let request = Request::get("/api/settings")
                    .header("cookie", &db.session)
                    .body(Body::empty())
                    .unwrap();
                let response = db.app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status().as_u16(), 200);
                let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
                let settings: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(settings["comboStrategies"], saved["settings"]["comboStrategies"]);

                replacement = saved.clone();
                // Isolate each legacy value so one rejection cannot mask another.
                for field in ["routerModel", "panelHardTimeoutMs", "stragglerGraceMs"] {
                    let mut strategies = saved["settings"]["comboStrategies"].clone();
                    if field == "routerModel" {
                        strategies["Demo"][field] = legacy["Demo"][field].clone();
                    } else {
                        strategies["Panel"]["fusionTuning"][field] =
                            legacy["Panel"]["fusionTuning"][field].clone();
                    }
                    let patch = json!({"comboStrategies":strategies});
                    let request = Request::patch("/api/settings")
                        .header("cookie", &db.session)
                        .header("content-type", "application/json")
                        .body(Body::from(patch.to_string()))
                        .unwrap();
                    let response = db.app.clone().oneshot(request).await.unwrap();
                    assert_eq!(response.status().as_u16(), 400, "{field}");
                    let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
                    assert_eq!(
                        serde_json::from_slice::<Value>(&bytes).unwrap(),
                        json!({"error":"Invalid settings"}),
                        "{field}"
                    );
                    assert!(db.export().await == saved, "{field}");
                }
            }
            let key = &mut replacement["apiKeys"][0];
            for field in ["limitType", "limitValue", "limitReset", "expiresAt"] {
                assert!(key.get(field).is_none());
            }
            if kind.is_none() && expiry.is_none() {
                assert!(db.import(saved.clone()).await == saved);
                assert_eq!(key["access"], json!({"restricted":true,"allow":["example/demo"]}));
                key["access"] = json!({"restricted":false,"allow":[]});
            }
            replacement["settings"]["theme"] = json!("light");
            replacement["providerConnections"] = json!([]);
            // Compare hidden constraints directly, not just the dashboard projection.
            let constraints = "SELECT json_array(limitType,limitValue,limitReset,expiresAt,
                                                 accessRestricted,accessAllow)
                               FROM apiKeys WHERE id='probe'";
            let before: String = sqlx::query_scalar(constraints).fetch_one(&db.pool).await.unwrap();
            let error = db.request(Some(replacement), 400).await;
            assert!(error == json!({"error":"Invalid database payload"}));
            assert!(db.export().await == saved);
            let after: String = sqlx::query_scalar(constraints).fetch_one(&db.pool).await.unwrap();
            assert_eq!(after, before);
            db.pool.close().await;
        }
    }
}

// Node results-yqj5qsax: decoded UTF-8 bytes and cookie callbacks without dynamic Expires.
#[tokio::test]
async fn node_four_routes() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};

    let cases: Vec<Value> = serde_json::from_str(r#"[
        {"method":"OPTIONS","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-origin":"*"},"cookies":[],"path":"/api/v1/messages/count_tokens","result":""},
        {"method":"POST","body":"{","status":400,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-origin":"*","content-type":"application/json"},"cookies":[],"path":"/api/v1/messages/count_tokens","result":"{\"error\":\"Invalid JSON body\"}"},
        {"method":"POST","body":"{}","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-origin":"*","content-type":"application/json"},"cookies":[],"path":"/api/v1/messages/count_tokens","result":"{\"input_tokens\":0}"},
        {"method":"POST","body":"{\"messages\":[{\"content\":\"abc𐐀\"}]}","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-origin":"*","content-type":"application/json"},"cookies":[],"path":"/api/v1/messages/count_tokens","result":"{\"input_tokens\":2}"},
        {"method":"POST","body":"{\"system\": \"abc\", \"tools\": [{\"x\": true}], \"messages\": [{\"content\": [{\"type\": \"text\", \"text\": \"ok\"}, {\"type\": \"tool_use\", \"name\": \"go\", \"input\": {\"a\": 12}}, {\"type\": \"tool_result\", \"content\": [\"yes\"]}, {\"type\": \"thinking\", \"thinking\": \"xyz\"}, {\"x\": false}]}]}","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"POST, OPTIONS","access-control-allow-origin":"*","content-type":"application/json"},"cookies":[],"path":"/api/v1/messages/count_tokens","result":"{\"input_tokens\":7}"},
        {"method":"OPTIONS","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-origin":"*"},"cookies":[],"path":"/api/v1/api/chat","result":""},
        {"method":"POST","body":"{","status":200,"headers":{"access-control-allow-origin":"*","content-type":"application/x-ndjson"},"cookies":[],"path":"/api/v1/api/chat","result":"{\"model\":\"llama3.2\",\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"done\":true}\n"},
        {"method":"POST","body":"{}","status":200,"headers":{"access-control-allow-origin":"*","content-type":"application/x-ndjson"},"cookies":[],"path":"/api/v1/api/chat","result":"{\"model\":\"llama3.2\",\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"done\":true}\n"},
        {"method":"POST","body":"{\"messages\":[],\"stream\":true}","status":200,"headers":{"access-control-allow-origin":"*","content-type":"application/x-ndjson"},"cookies":[],"path":"/api/v1/api/chat","result":"{\"model\":\"llama3.2\",\"message\":{\"role\":\"assistant\",\"content\":\"\"},\"done\":true}\n"},
        {"method":"OPTIONS","status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"GET, OPTIONS","access-control-allow-origin":"*"},"cookies":[],"path":"/api/tags","result":""},
        {"method":"GET","body":null,"status":200,"headers":{"access-control-allow-headers":"*","access-control-allow-methods":"GET, OPTIONS","access-control-allow-origin":"*","content-type":"application/json"},"cookies":[],"path":"/api/tags","result":"{\"models\":[{\"name\":\"llama3.2\",\"modified_at\":\"2025-12-26T00:00:00Z\",\"size\":2000000000,\"digest\":\"abc123def456\",\"details\":{\"format\":\"gguf\",\"family\":\"llama\",\"parameter_size\":\"3B\",\"quantization_level\":\"Q4_K_M\"}},{\"name\":\"qwen2.5\",\"modified_at\":\"2025-12-26T00:00:00Z\",\"size\":4000000000,\"digest\":\"def456abc123\",\"details\":{\"format\":\"gguf\",\"family\":\"qwen\",\"parameter_size\":\"7B\",\"quantization_level\":\"Q4_K_M\"}}]}"},
        {"method":"POST","body":"{","status":500,"headers":{"content-type":"application/json"},"cookies":[],"path":"/api/locale","result":"{\"error\":\"Failed to set locale\"}"},
        {"method":"POST","body":"{}","status":400,"headers":{"content-type":"application/json"},"cookies":[],"path":"/api/locale","result":"{\"error\":\"Invalid locale\"}"},
        {"method":"POST","body":"{\"locale\":\"zh\"}","status":400,"headers":{"content-type":"application/json"},"cookies":[],"path":"/api/locale","result":"{\"error\":\"Invalid locale\"}"},
        {"method":"POST","body":"{\"locale\":\"vi\"}","status":200,"headers":{"content-type":"application/json"},"cookies":["locale=vi; Path=/; Max-Age=31536000"],"path":"/api/locale","result":"{\"success\":true,\"locale\":\"vi\"}"},
        {"method":"POST","body":"{\"locale\":\"zh-TW\"}","status":200,"headers":{"content-type":"application/json"},"cookies":["locale=zh-TW; Path=/; Max-Age=31536000"],"path":"/api/locale","result":"{\"success\":true,\"locale\":\"zh-TW\"}"}
    ]"#).unwrap();
    assert_eq!(cases.len(), 16);
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let settings = serde_json::json!({"requireLogin": true, "requireApiKey": false});
    router9::db::update_settings(&pool, &settings)
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);

    for (index, case) in cases.iter().enumerate() {
        let path = case["path"].as_str().unwrap();
        let method = case["method"].as_str().unwrap();
        let label = format!("{index}: {method} {path}");
        let request = || Request::builder().method(method).uri(path);
        let mut builder = request();
        // Node called handlers directly; dashboard tags require a session even for OPTIONS.
        if path == "/api/tags" {
            let anonymous = request().body(Body::empty()).unwrap();
            let denied = app.clone().oneshot(anonymous).await.unwrap();
            assert_eq!(denied.status().as_u16(), 401, "{label}");
            builder = builder.header("cookie", &session);
        }
        let body = match case["body"].as_str() {
            Some(raw) => {
                builder = builder.header("content-type", "application/json");
                Body::from(raw.to_owned())
            }
            None => Body::empty(),
        };
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 41000));
        let req = builder
            .extension(axum::extract::ConnectInfo(local))
            .body(body)
            .unwrap();
        let response = app.clone().oneshot(req).await.unwrap();
        assert_eq!(case["status"], response.status().as_u16(), "{label}");
        let headers = response.headers();
        for name in [
            "content-type",
            "access-control-allow-origin",
            "access-control-allow-methods",
            "access-control-allow-headers",
        ] {
            let all = headers.get_all(name);
            let mut values = all.iter();
            let actual = values.next().map(|v| v.to_str().unwrap());
            assert_eq!(actual, case["headers"][name].as_str(), "{label} {name}");
            assert!(values.next().is_none(), "{label} duplicate {name}");
        }
        // Cache hardening belongs to Rust middleware, not the Node handler snapshot.
        for cache in headers.get_all("cache-control").iter() {
            assert_eq!(cache, "no-store", "{label}");
        }
        let cookies: Vec<_> = headers
            .get_all("set-cookie")
            .iter()
            .map(|value| {
                value
                    .to_str()
                    .unwrap()
                    .split("; ")
                    .filter(|part| !part.starts_with("Expires="))
                    .collect::<Vec<_>>()
                    .join("; ")
            })
            .collect();
        assert_eq!(serde_json::json!(cookies), case["cookies"], "{label}");
        let expected = case["result"].as_str().unwrap().as_bytes();
        let actual = to_bytes(response.into_body(), 8192).await.unwrap();
        assert_eq!(&actual[..], expected, "{label}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_cli_mutations() {
    check_cli_mutations(stringify!(node_cli_mutations), false).await;
}

#[tokio::test]
async fn pending_hardening_cli_mutations() {
    check_cli_mutations(stringify!(pending_hardening_cli_mutations), true).await;
}

fn checked_parity_root(marker: &str) -> std::path::PathBuf {
    let root = std::env::current_dir().unwrap();
    assert_eq!(std::env::var_os(marker).as_deref(), Some(root.as_os_str()));
    assert!(
        root.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(marker)
    );
    for (key, name) in [
        ("HOME", "home"),
        ("USERPROFILE", "home"),
        ("DATA_DIR", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("TMPDIR", "tmp"),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
    ] {
        let path = root.join(name);
        assert_eq!(std::env::var_os(key).as_deref(), Some(path.as_os_str()));
        assert_eq!(path.canonicalize().unwrap(), path);
        assert!(std::fs::read_dir(path).unwrap().next().is_none());
    }
    root
}

async fn check_cli_mutations(test_name: &str, pending_hardening: bool) {
    use axum::extract::ConnectInfo;
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;
    use std::{fs, net::SocketAddr, process::Command};

    const CHILD: &str = "ROUTER9_CLI_GUARD_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let sandbox = tempfile::Builder::new().prefix(CHILD).tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        for name in ["home", "data", "tmp", "cache"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test_name])
            .current_dir(&root)
            .env_clear()
            .env(CHILD, &root)
            .env("HOME", root.join("home"))
            .env("USERPROFILE", root.join("home"))
            .env("DATA_DIR", root.join("data"))
            .env("XDG_CACHE_HOME", root.join("cache"))
            .env("TMPDIR", root.join("tmp"))
            .env("TEMP", root.join("tmp"))
            .env("TMP", root.join("tmp"))
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }

    let root = checked_parity_root(CHILD);
    let home = root.join("home");
    let data = root.join("data");
    assert_eq!(std::env::var_os("HOME").as_deref(), Some(home.as_os_str()));
    assert_eq!(
        std::env::var_os("DATA_DIR").as_deref(),
        Some(data.as_os_str())
    );
    assert!(std::env::var_os("JWT_SECRET").is_none());
    let pool = router9::db::open(&data).await.unwrap();
    let state = AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let local = SocketAddr::from(([127, 0, 0, 1], 12345));
    let remote = SocketAddr::from(([192, 0, 2, 1], 12345));
    let denied = "Local administrator session required";
    for (login, peer, signed_in, origin, status, error) in [
        (true, local, false, None, 401, "Unauthorized"),
        (false, local, false, None, 403, denied),
        (true, remote, true, None, 403, denied),
        (
            true,
            local,
            true,
            Some("https://other.invalid"),
            403,
            denied,
        ),
    ] {
        // B1: these CLI routes are M, not local-only.
        let proposed = status == 403;
        if proposed != pending_hardening {
            continue;
        }
        router9::db::update_settings(&pool, &json!({"requireLogin":login}))
            .await
            .unwrap();
        for route in ["codex-profiles", "codex-settings", "omp-settings"] {
            for method in ["POST", "DELETE"] {
                let path = format!("/api/cli-tools/{route}");
                let case = format!("{method} {path} login={login} peer={peer} origin={origin:?}");
                let mut req = Request::builder()
                    .method(method)
                    .uri(path.as_str())
                    .extension(ConnectInfo(peer))
                    .header("host", "localhost:20128")
                    .header("content-type", "application/json");
                if signed_in {
                    req = req.header("cookie", &session);
                }
                if let Some(origin) = origin {
                    req = req.header("origin", origin);
                }
                let request = req.body(Body::from("{}")).unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status().as_u16(), status, "{case}");
                let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
                let payload: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(payload, json!({"error":error}), "{case}");
                assert!(fs::read_dir(&home).unwrap().next().is_none(), "{case}");
            }
        }
    }
    if !pending_hardening {
        check_codex_profiles(&app, &session, local, &home).await;
    }
    pool.close().await;
}

async fn check_codex_profiles(
    app: &axum::Router,
    session: &str,
    local: std::net::SocketAddr,
    home: &std::path::Path,
) {
    use axum::extract::ConnectInfo;
    use serde_json::json;
    use std::fs;

    let check = async |method: &str, body: Option<Value>, status: u16, expected: Value| {
        let request = Request::builder()
            .method(method)
            .uri("/api/cli-tools/codex-profiles")
            .extension(ConnectInfo(local))
            .header("host", "localhost:20128")
            .header("origin", "http://localhost:20128")
            .header("cookie", session)
            .header("content-type", "application/json")
            .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "{method}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected);
    };
    let dir = home.join(".codex");
    let path = dir.join("work.config.toml");
    let empty = json!({"profiles": []});
    check("GET", None, 200, empty.clone()).await;
    let profile = |model: &str| json!({"name":"work", "model":model, "command":"codex -p work"});
    let save = async |model: &str| {
        check(
            "POST",
            Some(json!({"name":" Work ", "model":model})),
            200,
            json!({"success":true, "profile":profile(model)}),
        )
        .await;
        check("GET", None, 200, json!({"profiles":[profile(model)]})).await;
    };
    save("gpt-5").await;
    let read = || toml::from_str::<toml::Table>(&fs::read_to_string(&path).unwrap()).unwrap();
    let mut expected = toml::Table::new();
    expected.insert("model".into(), "gpt-5".into());
    expected.insert("model_provider".into(), "9router".into());
    assert_eq!(read(), expected);

    // Rust preserves unrelated TOML fields where Node replaces the whole file.
    let main = dir.join("config.toml");
    let original = "model = 'default'\n";
    fs::write(&main, original).unwrap();
    expected.insert("approval_policy".into(), "on-request".into());
    let mut features = toml::Table::new();
    features.insert("shell_tool".into(), false.into());
    expected.insert("features".into(), features.into());
    fs::write(&path, toml::to_string(&expected).unwrap()).unwrap();
    expected.insert("model".into(), "gpt-5-mini".into());
    for _ in 0..2 {
        save("gpt-5-mini").await;
        assert_eq!(read(), expected);
        assert_eq!(fs::read_to_string(&main).unwrap(), original);
    }
    for (status, payload) in [
        (
            200,
            json!({"success":true, "message":"Profile work deleted"}),
        ),
        (404, json!({"error":"Profile not found"})),
    ] {
        check("DELETE", Some(json!({"name":" Work "})), status, payload).await;
        assert!(!path.try_exists().unwrap());
        check("GET", None, 200, empty.clone()).await;
        assert_eq!(fs::read_to_string(&main).unwrap(), original);
    }
}

async fn isolated_saml_pool(name: &str) -> Option<SqlitePool> {
    use std::{fs, process::Command};

    const CHILD: &str = "ROUTER9_SAML_ACCESS_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let sandbox = tempfile::Builder::new().prefix(CHILD).tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        for name in ["home", "data", "tmp", "cache"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name])
            .current_dir(&root)
            .env_clear()
            .env(CHILD, &root)
            .env("HOME", root.join("home"))
            .env("USERPROFILE", root.join("home"))
            .env("DATA_DIR", root.join("data"))
            .env("XDG_CACHE_HOME", root.join("cache"))
            .env("TMPDIR", root.join("tmp"))
            .env("TEMP", root.join("tmp"))
            .env("TMP", root.join("tmp"))
            .status()
            .unwrap();
        assert!(status.success());
        return None;
    }

    let root = checked_parity_root(CHILD);
    let data = root.join("data");
    assert_eq!(
        std::env::var_os("HOME").unwrap(),
        root.join("home").as_os_str()
    );
    assert_eq!(std::env::var_os("DATA_DIR").unwrap(), data.as_os_str());
    assert!(std::env::var_os("JWT_SECRET").is_none());
    Some(router9::db::open(&data).await.unwrap())
}

#[tokio::test]
async fn oidc_masked_secret_stays_bound_to_identity() {
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("oidc_masked_secret_stays_bound_to_identity").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let state = router9::lib::auth::AuthState::new(pool.clone(), &data).unwrap();
    let app = router9::api::router(state);
    let password = "synthetic-export-password";
    let marker = "synthetic-oidc-secret-marker";
    let issuer = "https://first.invalid";
    let client = "first-client";
    let initial = json!({
        "requireLogin": true,
        "password": bcrypt::hash(password, 4).unwrap(),
        "oidcIssuerUrl": issuer,
        "oidcClientId": client,
        "oidcClientSecret": marker
    });
    router9::db::update_settings(&pool, &initial).await.unwrap();

    let response = app.clone().oneshot(Request::post("/api/auth/login")
        .header("content-type", "application/json")
        .body(Body::from(json!({"password": password}).to_string())).unwrap()).await.unwrap();
    assert_eq!(response.status(), 200);
    let session = response.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_owned();

    for mask in ["********", "••••••••"] {
        for (next, status) in [(issuer, 200), ("https://second.invalid", 400)] {
            let patch = json!({
                "oidcIssuerUrl": next,
                "oidcClientId": client,
                "oidcClientSecret": mask
            });
            for (request, expected, export) in [
                (
                    Request::patch("/api/settings")
                        .header("cookie", &session)
                        .header("content-type", "application/json")
                        .body(Body::from(patch.to_string())),
                    status,
                    false,
                ),
                (
                    Request::get("/api/settings").header("cookie", &session).body(Body::empty()),
                    200,
                    false,
                ),
                (
                    Request::get("/api/settings/database")
                        .header("cookie", &session)
                        .header("x-9r-password", password)
                        .body(Body::empty()),
                    200,
                    true,
                ),
            ] {
                let response = app.clone().oneshot(request.unwrap()).await.unwrap();
                assert_eq!(response.status().as_u16(), expected, "{next} {mask}");
                assert!(response.headers().values().all(|value| {
                    !String::from_utf8_lossy(value.as_bytes()).contains(marker)
                }));
                let bytes = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
                let payload: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(!payload.to_string().contains(marker));
                assert!(payload.get("oidcClientSecret").is_none());
                if export {
                    assert!(payload["settings"].is_object());
                    assert!(payload["settings"].get("oidcClientSecret").is_none());
                } else if expected == 200 {
                    assert_eq!(payload["oidcConfigured"], true);
                    assert_eq!(payload["oidcIssuerUrl"], issuer);
                    assert_eq!(payload["oidcClientId"], client);
                }
            }
            let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
                .fetch_one(&pool)
                .await
                .unwrap();
            let stored: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(stored["oidcIssuerUrl"], issuer);
            assert_eq!(stored["oidcClientId"], client);
            assert!(stored["oidcClientSecret"] == marker);
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn oidc_identity_change_clears_secret() {
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("oidc_identity_change_clears_secret").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let state = router9::lib::auth::AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    let marker = "synthetic-secret-marker";
    let initial = json!({
        "oidcIssuerUrl": "https://first.invalid",
        "oidcClientId": "first-client",
        "oidcClientSecret": marker
    });
    for patch in [
        json!({"oidcIssuerUrl":"https://second.invalid"}),
        json!({"oidcClientId":"second-client","oidcClientSecret":"   "}),
    ] {
        router9::db::update_settings(&pool, &initial).await.unwrap();
        let mut expected = initial.clone();
        for (method, body, configured) in [
            ("GET", Body::empty(), true),
            ("PATCH", Body::from(patch.to_string()), false),
            ("GET", Body::empty(), false),
        ] {
            if method == "PATCH" {
                for key in ["oidcIssuerUrl", "oidcClientId"] {
                    if let Some(value) = patch.get(key) {
                        expected[key] = value.clone();
                    }
                }
                expected["oidcClientSecret"] = json!("");
            }
            let request = Request::builder()
                .method(method)
                .uri("/api/settings")
                .header("cookie", &session)
                .header("content-type", "application/json")
                .body(body)
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status().as_u16(), 200, "{method} {patch}");
            let bytes = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains(marker));
            let actual: Value = serde_json::from_slice(&bytes).unwrap();
            assert!(actual.get("oidcClientSecret").is_none());
            assert_eq!(actual["oidcConfigured"], configured, "{method} {patch}");
            let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
                .fetch_one(&pool)
                .await
                .unwrap();
            let stored: Value = serde_json::from_str(&raw).unwrap();
            for key in ["oidcIssuerUrl", "oidcClientId"] {
                assert_eq!(actual[key], expected[key], "{method} {patch}");
                assert_eq!(stored[key], expected[key], "{method} {patch}");
            }
            assert!(stored["oidcClientSecret"] == expected["oidcClientSecret"]);
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn incomplete_saml_allows_password_only_in_both_mode() {
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("incomplete_saml_allows_password_only_in_both_mode").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let password = "synthetic-saml-login-password";
    let mut settings = json!({
        "requireLogin": true,
        "password": bcrypt::hash(password, 4).unwrap(),
        "ssoType": "saml",
        "samlEntryPoint": "https://idp.invalid/login",
        "samlIssuer": "urn:synthetic:sp",
        "samlCert": ""
    });
    let state = router9::lib::auth::AuthState::new(pool.clone(), &data).unwrap();
    let mut session = String::new();
    let app = router9::api::router(state);
    for (mode, expected) in [("both", 200), ("sso", 403), ("saml", 403), ("oidc", 403)] {
        settings["authMode"] = json!(mode);
        if mode == "both" {
            router9::db::update_settings(&pool, &settings).await.unwrap();
        } else {
            router9::db::update_settings(&pool, &json!({"authMode":mode})).await.unwrap();
        }
        if mode != "both" {
            let saved = router9::db::get_settings(&pool).await.unwrap();
            for (target, cookie, status) in [
                ("password", None, 401),
                ("password", Some("auth_token=invalid"), 401),
                ("both", Some(session.as_str()), 400),
            ] {
                let mut patch = Request::patch("/api/settings")
                    .header("content-type", "application/json");
                if let Some(cookie) = cookie {
                    patch = patch.header("cookie", cookie);
                }
                let request = patch
                    .body(Body::from(json!({"authMode": target}).to_string()))
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status().as_u16(), status, "{mode} -> {target}");
                assert!(!response.headers().contains_key("set-cookie"));
                assert!(router9::db::get_settings(&pool).await.unwrap() == saved);
            }
        }
        let request = Request::get("/api/auth/status").body(Body::empty()).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), 200, "{mode}");
        assert!(!response.headers().contains_key("set-cookie"));
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let view: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(view["authMode"], if mode == "oidc" { "sso" } else { mode });
        assert_eq!(view["samlConfigured"], false, "{mode}");
        let request = Request::post("/api/auth/login")
            .header("content-type", "application/json")
            .body(Body::from(json!({"password": password}).to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), expected, "{mode}");
        if mode == "both" {
            let cookie = response.headers()["set-cookie"].to_str().unwrap();
            assert!(cookie.starts_with(&format!("{}=", router9::lib::auth::SESSION_COOKIE)));
            session = cookie.split(';').next().unwrap().to_owned();
            let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["success"], true);
        } else {
            assert!(!response.headers().contains_key("set-cookie"), "{mode}");
        }
    }
}

#[tokio::test]
async fn saml_certificate_stays_bound_to_distinct_idp() {
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("saml_certificate_stays_bound_to_distinct_idp").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let state = router9::lib::auth::AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = router9::api::router(state);
    let sp = "urn:example:dashboard";
    let idp = "urn:example:first";
    let next = "urn:example:second";
    let cert = "U0FNTC1jZXJ0LWZpeHR1cmU=";
    let replacement = "U0FNTC1jZXJ0LXNlY29uZA==";
    let pem = format!("-----BEGIN CERTIFICATE-----\n{cert}\n-----END CERTIFICATE-----");
    let initial = json!({
        "samlEntryPoint": "https://idp.invalid/login",
        "samlIssuer": sp,
        "samlIdpEntityId": idp,
        "samlCert": cert
    });
    let mut expected = initial.clone();
    for (case, patch, status) in [
        ("initial", initial, 200),
        ("SP matches IdP", json!({"samlIssuer": idp}), 400),
        ("IdP matches SP", json!({"samlIdpEntityId": sp, "samlCert": replacement}), 400),
        ("omitted", json!({"samlIdpEntityId": next}), 400),
        ("masked", json!({"samlIdpEntityId": next, "samlCert": "********"}), 400),
        ("unchanged", json!({"samlIdpEntityId": next, "samlCert": cert}), 400),
        ("rewrapped", json!({"samlIdpEntityId": next, "samlCert": pem}), 400),
        ("rotated", json!({"samlIdpEntityId": next, "samlCert": replacement}), 200),
    ] {
        let request = Request::patch("/api/settings")
            .header("cookie", &session)
            .header("content-type", "application/json")
            .body(Body::from(patch.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "{case}");
        let bytes = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
        let view: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(view.get("samlCert").is_none(), "{case}");
        for marker in [cert, replacement] {
            assert!(!view.to_string().contains(marker), "{case}");
        }
        if status == 200 {
            for (key, value) in patch.as_object().unwrap() {
                expected[key.as_str()] = value.clone();
            }
            assert_eq!(view["samlIdpEntityId"], expected["samlIdpEntityId"], "{case}");
            assert_eq!(view["samlIssuer"], sp, "{case}");
        }
        let raw: String = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
            .fetch_one(&pool)
            .await
            .unwrap();
        let stored: Value = serde_json::from_str(&raw).unwrap();
        for (key, value) in expected.as_object().unwrap() {
            assert!(&stored[key.as_str()] == value, "{case}: {key}");
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn saml_metadata_xml() {
    use router9::lib::auth::AuthState;
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("saml_metadata_xml").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let state = AuthState::new(pool.clone(), &data).unwrap();
    let app = router9::api::router(state);
    let settings = json!({
        "requireLogin": true,
        "samlEntryPoint": "https://idp.invalid/sso",
        "samlCert": "synthetic-cert-marker",
        "oidcClientSecret": "synthetic-secret-marker"
    });
    router9::db::update_settings(&pool, &settings)
        .await
        .unwrap();
    for (issuer, entity) in [
        ("urn:9router:sp", Some("urn:9router:sp")),
        ("urn:test:a&b\"<c>", Some("urn:test:a&amp;b&quot;&lt;c&gt;")),
        ("https://sp.invalid/?token=private-marker", None),
    ] {
        router9::db::update_settings(&pool, &json!({"samlIssuer":issuer}))
            .await
            .unwrap();
        let mut previous = None;
        for host in ["localhost:20128", "untrusted.invalid"] {
            let request = Request::get("/api/auth/saml/metadata")
                .header("host", host)
                .header("x-forwarded-host", "forwarded.invalid")
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let (parts, body) = response.into_parts();
            let bytes = to_bytes(body, 16384).await.unwrap();
            let xml = std::str::from_utf8(&bytes).unwrap();
            for marker in [
                "untrusted.invalid",
                "forwarded.invalid",
                "idp.invalid",
                "synthetic-cert-marker",
                "synthetic-secret-marker",
                "private-marker",
            ] {
                assert!(!xml.contains(marker));
                assert!(
                    parts
                        .headers
                        .values()
                        .all(|v| !String::from_utf8_lossy(v.as_bytes()).contains(marker))
                );
            }
            assert!(!parts.headers.contains_key("set-cookie"));
            assert!(!parts.headers.contains_key("location"));
            assert_eq!(parts.headers["content-type"], "application/xml");
            assert_eq!(parts.headers["cache-control"], "no-cache");
            if let Some(entity) = entity {
                assert_eq!(parts.status.as_u16(), 200);
                assert!(xml.starts_with("<?xml version=\"1.0\""));
                assert!(
                    xml.contains(
                        r#"<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata""#
                    )
                );
                assert!(xml.contains(&format!(r#"entityID="{entity}""#)));
                assert!(xml.contains(r#"<SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol""#));
                assert!(xml.contains(r#"WantAssertionsSigned="true""#));
                assert!(xml.contains("<NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>"));
                assert!(xml.trim_end().ends_with("</EntityDescriptor>"));
                assert!(xml.contains("</SPSSODescriptor>"));
            } else {
                assert_eq!(parts.status.as_u16(), 500);
                assert_eq!(
                    xml,
                    r#"<?xml version="1.0"?><Error>Failed to generate metadata</Error>"#
                );
            }
            if let Some(first) = previous.replace(bytes.clone()) {
                assert!(first == bytes, "Host changed SAML metadata");
            }
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn admin_settings_access_denials() {
    use axum::extract::ConnectInfo;
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;
    use std::net::SocketAddr;

    let Some(pool) = isolated_saml_pool("admin_settings_access_denials").await else {
        return;
    };
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let data = std::env::current_dir().unwrap().join("data");
    let state = AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let local = SocketAddr::from(([127, 0, 0, 1], 12345));
    let reset = "/api/auth/reset-password";
    let mut cases = vec![
        ("GET", "/api/settings", None),
        ("PATCH", "/api/settings", None),
        ("GET", "/api/settings/database", None),
        ("POST", "/api/settings/database", None),
        ("POST", "/api/auth/oidc/test", None),
        ("POST", reset, None),
    ];
    // Only password reset requires a local origin among these routes.
    cases.push(("POST", reset, Some("https://other.invalid")));
    for (method, path, foreign_origin) in cases {
        let case = format!("{method} {path} foreign_origin={foreign_origin:?}");
        let mut req = Request::builder()
            .method(method)
            .uri(path)
            .extension(ConnectInfo(local))
            .header("host", "localhost:20128")
            .header("origin", foreign_origin.unwrap_or("http://localhost:20128"))
            .header("content-type", "application/json");
        if foreign_origin.is_some() {
            req = req.header("cookie", &session);
        }
        let response = app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
        let (status, error) = if path == reset {
            (403, "Local only: CLI token required")
        } else {
            (401, "Unauthorized")
        };
        assert_eq!(response.status().as_u16(), status, "{case}");
        assert!(!response.headers().contains_key("set-cookie"), "{case}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload, json!({"error": error}), "{case}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_saml_test_access() {
    use router9::lib::auth::AuthState;
    use serde_json::json;

    let Some(pool) = isolated_saml_pool("node_saml_test_access").await else {
        return;
    };
    let data = std::env::current_dir().unwrap().join("data");
    let state = AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("auth_token={}", state.issue());
    let app = router9::api::router(state);
    let missing = "Single Sign-On Service URL (samlEntryPoint) is required";
    for (case, login, cookie, status, error) in [
        ("anonymous", true, None, 401, "Unauthorized"),
        (
            "invalid",
            true,
            Some("auth_token=invalid"),
            401,
            "Unauthorized",
        ),
        ("signed in", true, Some(session.as_str()), 400, missing),
        ("login disabled", false, None, 400, missing),
    ] {
        router9::db::update_settings(&pool, &json!({"requireLogin":login}))
            .await
            .unwrap();
        let mut req = Request::post("/api/auth/saml/test")
            .header("host", "localhost:20128")
            .header("content-type", "application/json");
        if let Some(cookie) = cookie {
            req = req.header("cookie", cookie);
        }
        let request = req.body(Body::from("{}")).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "{case}");
        assert!(!response.headers().contains_key("set-cookie"), "{case}");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload, json!({"error":error}), "{case}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_oauth_imports() {
    check_oauth_import_denials(stringify!(node_oauth_imports), false).await;
}

#[tokio::test]
async fn pending_hardening_oauth_imports() {
    check_oauth_import_denials(stringify!(pending_hardening_oauth_imports), true).await;
}

async fn check_oauth_import_denials(test_name: &str, pending_hardening: bool) {
    use axum::extract::ConnectInfo;
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;
    use std::{fs, net::SocketAddr, process::Command};

    const CHILD: &str = "ROUTER9_IMPORT_GUARD_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().canonicalize().unwrap();
        for name in ["home", "data", "tmp", "cache"] {
            fs::create_dir(root.join(name)).unwrap();
        }
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test_name])
            .current_dir(&root)
            .env_clear()
            .env(CHILD, &root)
            .env("HOME", root.join("home"))
            .env("USERPROFILE", root.join("home"))
            .env("DATA_DIR", root.join("data"))
            .env("XDG_CACHE_HOME", root.join("cache"))
            .env("TMPDIR", root.join("tmp"))
            .env("TEMP", root.join("tmp"))
            .env("TMP", root.join("tmp"))
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }

    let root = std::env::current_dir().unwrap();
    assert_eq!(std::env::var_os(CHILD).as_deref(), Some(root.as_os_str()));
    for (key, name) in [
        ("HOME", "home"),
        ("DATA_DIR", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("TMPDIR", "tmp"),
    ] {
        assert_eq!(std::env::var_os(key).unwrap(), root.join(name).as_os_str());
    }
    let data = root.join("data");
    let pool = router9::db::open(&data).await.unwrap();
    let state = AuthState::new(pool.clone(), &data).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let local = SocketAddr::from(([127, 0, 0, 1], 41000));
    let remote = SocketAddr::from(([192, 0, 2, 1], 41000));
    for (method, path) in [
        ("GET", "/api/oauth/kiro/auto-import"),
        ("GET", "/api/oauth/xiaomi-mimo/auto-import"),
        ("POST", "/api/oauth/kiro/import"),
        ("POST", "/api/oauth/kiro/import-cli-proxy"),
        ("POST", "/api/oauth/kiro/api-key"),
        ("POST", "/api/oauth/xiaomi-mimo/api-key"),
    ] {
        let kiro_auto = path == "/api/oauth/kiro/auto-import";
        for (login, peer, signed_in, origin, status) in [
            (true, local, false, None, if kiro_auto { 403 } else { 401 }),
            (false, local, false, None, 401),
            (true, remote, true, None, 403),
            (true, local, true, Some("https://other.invalid"), 403),
        ] {
            // B1: only Kiro auto-import is LX; the other imports are M.
            let proposed = !kiro_auto && (signed_in || !login);
            if proposed != pending_hardening {
                continue;
            }
            router9::db::update_settings(&pool, &json!({"requireLogin":login}))
                .await
                .unwrap();
            let case = format!("{method} {path} login={login} peer={peer} origin={origin:?}");
            let mut req = Request::builder()
                .method(method)
                .uri(path)
                .extension(ConnectInfo(peer))
                .header("host", "localhost:20128");
            if signed_in {
                req = req.header("cookie", &session);
            }
            if let Some(origin) = origin {
                req = req.header("origin", origin);
            }
            let body = if method == "POST" {
                req = req.header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let response = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
            assert_eq!(response.status().as_u16(), status, "{case}");
            assert!(!response.headers().contains_key("set-cookie"), "{case}");
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap();
            let error = if status == 401 {
                "Unauthorized"
            } else if kiro_auto {
                "Local only: CLI token required"
            } else {
                "Local administrator session required"
            };
            assert!(payload == json!({"error":error}), "{case}");
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 0, "{case}");
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn codex_repeat_import_keeps_original_connection_across_routes() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    const SINGLE: &str = "/api/oauth/codex/import-token";
    const BULK: &str = "/api/oauth/codex/bulk-import";
    const ACCESS: &str = "invalid-offline-access-only";
    const REFRESH: &str = "invalid-offline-refresh-only";
    const ID_TOKEN: &str = "invalid-offline-id-only";
    assert!(std::env::var_os("JWT_SECRET").is_none(), "isolate JWT_SECRET");
    for first in [SINGLE, BULK] {
        let dir = tempfile::tempdir().unwrap();
        let pool = router9::db::open(dir.path()).await.unwrap();
        let state = AuthState::new(pool.clone(), dir.path()).unwrap();
        let session = format!("{SESSION_COOKIE}={}", state.issue());
        let app = router9::api::router(state);
        let post = async |path: &str, input: Value| {
            let request = Request::post(path)
                .header("host", "localhost:20128")
                .header("origin", "http://localhost:20128")
                .header("cookie", &session)
                .header("content-type", "application/json")
                .body(Body::from(input.to_string()))
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status().as_u16(), 200, "{path}");
            assert!(response.headers()["cache-control"] == "no-store");
            assert!(response.headers()["content-type"] == "application/json");
            let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            let raw = std::str::from_utf8(&bytes).unwrap();
            assert!(![ACCESS, REFRESH, ID_TOKEN].iter().any(|&s| raw.contains(s)));
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let original = json!({"accessToken": ACCESS, "name": "original"});
        let input = if first == BULK {
            json!({"accounts":[{"accessToken": ACCESS, "name":"original",
                "refreshToken": REFRESH, "idToken": ID_TOKEN, "isActive": false}]})
        } else {
            original.clone()
        };
        let created = post(first, input).await;
        let saved = router9::db::get_provider_connections(&pool, None, None).await.unwrap();
        assert_eq!(saved.len(), 1);
        let row = &saved[0];
        let id = row["id"].as_str().unwrap();
        assert!(uuid::Uuid::parse_str(id).is_ok());
        assert!(row["provider"] == "codex" && row["accessToken"] == ACCESS);
        assert!(row["name"] == "original" && row["testStatus"] == "untested");
        let single = json!({"success":true,"connection":{"id":id,"provider":"codex",
            "name":"original","email":null,"workspace":null,"plan":null}});
        let result = json!({"index":0,"ok":true,"id":id});
        if first == BULK {
            assert!(created == json!({"success":1,"failed":0,"results":[result]}));
            assert!(row["authType"] == "oauth" && row["isActive"] == false);
            assert!(row["refreshToken"] == REFRESH && row["idToken"] == ID_TOKEN);
        } else {
            assert!(created == single);
            assert!(row["authType"] == "access_token" && row["refreshToken"].is_null());
        }
        let changed = json!({"accessToken": ACCESS, "name":"replacement", "isActive":true,
            "refreshToken": ID_TOKEN, "idToken": REFRESH, "allowOverwrite":true});
        for (path, input, expected) in [
            (SINGLE, json!({"accessToken": ACCESS, "name":"replacement"}), single.clone()),
            (BULK, json!({"accounts":[changed, original]}), json!({"success":2,"failed":0,
                "results":[result, {"index":1,"ok":true,"id":id}]})),
            (SINGLE, original, single),
        ] {
            assert!(post(path, input).await == expected, "{first} then {path}");
            let rows = router9::db::get_provider_connections(&pool, None, None).await.unwrap();
            assert!(rows == saved, "{first} then {path}: stored connection changed");
        }
        pool.close().await;
    }
}

#[tokio::test]
async fn codex_import_token_rejects_without_persisting_or_echoing_credentials() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    const MARKER: &str = "synthetic-codex-import-only";
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let required = "Access token is required";
    let cases = [
        (false, json!({"accessToken": MARKER}), 401, "Unauthorized"),
        (true, json!({}), 400, required),
        (true, json!({"accessToken": [MARKER]}), 400, required),
        (true, json!({"accessToken": " \t "}), 400, required),
        (
            true,
            json!({"accessToken": format!("{MARKER}\ninvalid")}),
            400,
            "Invalid credential",
        ),
        (
            true,
            json!({"accessToken": MARKER, "name": 1}),
            400,
            "Invalid request body",
        ),
    ];
    for (index, (signed_in, input, status, error)) in cases.into_iter().enumerate() {
        let mut request = Request::post("/api/oauth/codex/import-token")
            .header("content-type", "application/json");
        if signed_in {
            request = request.header("cookie", session.as_str());
        }
        let request = request.body(Body::from(input.to_string())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "case {index}");
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains(MARKER), "case {index}");
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(MARKER), "case {index}");
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body == json!({"error": error}), "case {index}");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "case {index}");
    }
    pool.close().await;
}

#[tokio::test]
async fn codex_bulk_import_rejects_without_persisting_or_echoing_credentials() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    const MARKER: &str = "synthetic-codex-bulk-only";
    const MAX_ACCOUNTS: usize = 100;
    const ORIGIN: &str = "http://localhost:20128";
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let account = json!({"accessToken": MARKER});
    let oversized: Vec<_> = (0..=MAX_ACCOUNTS)
        .map(|i| json!({"accessToken": format!("{MARKER}-{i}")}))
        .collect();
    let error = |message: &str| json!({"error": message});
    let failures = |messages: &[&str]| {
        let results: Vec<_> = messages.iter().enumerate()
            .map(|(index, message)| json!({"index": index, "ok": false, "error": message}))
            .collect();
        json!({"success": 0, "failed": messages.len(), "results": results})
    };
    let empty = error("No accounts provided");
    let missing = "Missing accessToken";
    let invalid = "Item is not an object";
    let cases = [
        (false, ORIGIN, json!([account]), 401, error("Unauthorized")),
        (true, "http://other.invalid", json!([account]), 403, error("Forbidden")),
        // Frozen Node results-akhmc198, in capture order.
        (true, ORIGIN, json!([]), 400, empty.clone()),
        (true, ORIGIN, json!({"accounts": []}), 400, empty.clone()),
        (true, ORIGIN, json!(null), 400, empty.clone()),
        (true, ORIGIN, json!(false), 400, empty.clone()),
        (true, ORIGIN, json!(1), 400, empty.clone()),
        (true, ORIGIN, json!(""), 400, empty),
        (true, ORIGIN, json!({}), 200, failures(&[missing])),
        (true, ORIGIN, json!({"accounts": 1}), 200, failures(&[missing])),
        (
            true, ORIGIN, json!([null, false, 1, "", [], {}]), 200,
            failures(&[invalid, invalid, invalid, invalid, invalid, missing]),
        ),
        (
            true, ORIGIN,
            json!({"accounts": [
                {"accessToken": ""}, {"accessToken": null}, {"accessToken": false},
                {"accessToken": 1}, {"accessToken": []}, {"accessToken": {}}
            ]}),
            200, failures(&[missing; 6]),
        ),
        (true, ORIGIN, json!({"accounts": oversized}), 400, error("Too many accounts")),
    ];
    for (index, (signed_in, origin, input, status, expected)) in cases.into_iter().enumerate() {
        let mut request = Request::post("/api/oauth/codex/bulk-import")
            .header("host", "localhost:20128")
            .header("origin", origin)
            .header("content-type", "application/json");
        if signed_in {
            request = request.header("cookie", session.as_str());
        }
        let request = request.body(Body::from(input.to_string())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "case {index}");
        assert!(response.headers()["content-type"] == "application/json", "case {index}");
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains(MARKER), "case {index}");
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(MARKER), "case {index}");
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body == expected, "case {index}");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "case {index}");
    }
    pool.close().await;
}

const GROK_ORIGIN: &str = "http://localhost:20128";
const GROK_MARKER: &str = "synthetic-grok-bulk-only";

#[tokio::test]
async fn grok_cli_bulk_import_matches_node_validation_errors() {
    use serde_json::json;

    const MISSING: &str = "Missing access_token / accessToken";
    const INVALID: &str = "Item is not an object";
    let failures = |errors: &[&str]| {
        let results: Vec<_> = errors.iter().enumerate().map(|(index, error)| {
            json!({"index": index, "ok": false, "error": error})
        }).collect();
        json!({"total": errors.len(), "success": 0, "failed": errors.len(), "results": results})
    };
    let mut cases = Vec::new();
    for input in [json!([]), json!({"accounts": []}), json!(null), json!(false), json!(1), json!("")] {
        cases.push((true, GROK_ORIGIN, input, 400, json!({"error": "No accounts provided"})));
    }
    for input in [json!({}), json!({"accounts": 1})] {
        cases.push((true, GROK_ORIGIN, input, 200, failures(&[MISSING])));
    }
    cases.push((
        true, GROK_ORIGIN, json!([null, false, 1, "", [], {}]), 200,
        failures(&[INVALID, INVALID, INVALID, INVALID, INVALID, MISSING]),
    ));
    for field in ["accessToken", "access_token"] {
        let accounts = [json!(""), json!(null), json!(false), json!(1), json!([]), json!({})]
            .map(|value| json!({(field): value}));
        cases.push((true, GROK_ORIGIN, json!({"accounts": accounts}), 200, failures(&[MISSING; 6])));
    }
    check_grok_bulk_errors(cases).await;
}

#[tokio::test]
async fn grok_cli_bulk_import_rejects_without_persisting_or_echoing_credentials() {
    use serde_json::json;

    const MAX_ACCOUNTS: usize = 100;
    // Omit refresh tokens so even a missed guard cannot reach the upstream.
    let account = json!({"access_token": GROK_MARKER});
    let oversized = vec![account.clone(); MAX_ACCOUNTS + 1];
    check_grok_bulk_errors(vec![
        (false, GROK_ORIGIN, json!([account]), 401, json!({"error": "Unauthorized"})),
        (true, "http://other.invalid", json!([account]), 403, json!({"error": "Forbidden"})),
        (true, GROK_ORIGIN, json!({"accounts": oversized}), 400, json!({"error": "Too many accounts"})),
    ]).await;
}

async fn check_grok_bulk_errors(cases: Vec<(bool, &str, Value, u16, Value)>) {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use serde_json::json;

    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    for (index, (signed_in, origin, input, status, expected)) in cases.into_iter().enumerate() {
        let mut request = Request::post("/api/oauth/grok-cli/bulk-import")
            .header("host", "localhost:20128")
            .header("origin", origin)
            .header("content-type", "application/json");
        if signed_in {
            request = request.header("cookie", session.as_str());
        }
        let request = request.body(Body::from(input.to_string())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status().as_u16(), status, "case {index}");
        assert!(response.headers()["content-type"] == "application/json", "case {index}");
        for value in response.headers().values() {
            assert!(!String::from_utf8_lossy(value.as_bytes()).contains(GROK_MARKER), "case {index}");
        }
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(GROK_MARKER), "case {index}");
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body == expected, "case {index}");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM providerConnections")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "case {index}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_oauth_errors() {
    use router9::lib::auth::{AuthState, SESSION_COOKIE};

    // Measured Node errors for six OAuth routes.
    let cases: Vec<Value> = serde_json::from_str(r#"[
        {"method":"POST","path":"/api/oauth/kiro/api-key","input":{"apiKey":"   "},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/api-key","input":{"apiKey":1},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/api-key","input":{},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import","input":{},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Refresh token is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import","input":{"refreshToken":1},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Refresh token is required\"}"},
        {"method":"GET","path":"/api/oauth/kiro/social-authorize","input":"","status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Invalid provider. Use 'google' or 'github'\"}"},
        {"method":"GET","path":"/api/oauth/kiro/social-authorize?provider=Google","input":"?provider=Google","status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Invalid provider. Use 'google' or 'github'\"}"},
        {"method":"POST","path":"/api/oauth/kiro/social-exchange","input":{},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Missing required fields\"}"},
        {"method":"POST","path":"/api/oauth/kiro/social-exchange","input":{"code":"x","codeVerifier":"x","provider":"other"},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Invalid provider\"}"},
        {"method":"POST","path":"/api/oauth/xiaomi-mimo/api-key","input":{"apiKey":"   "},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/xiaomi-mimo/api-key","input":{"apiKey":1},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/xiaomi-mimo/api-key","input":{},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"API key is required\"}"},
        {"method":"POST","path":"/api/oauth/xiaomi-mimo/api-key","input":{"apiKey":"invalid"},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"Invalid key format — expected sk- prefix\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import-cli-proxy","input":{},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"token_endpoint is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import-cli-proxy","input":{"cliProxyAuth":1},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"CLIProxyAPI auth JSON is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import-cli-proxy","input":{"auth":{"token_endpoint":1}},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"token_endpoint is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import-cli-proxy","input":{"token_endpoint":"https://login.microsoftonline.com/"},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"access_token is required\"}"},
        {"method":"POST","path":"/api/oauth/kiro/import-cli-proxy","input":{"tokenEndpoint":"https://login.microsoftonline.com/","accessToken":1},"status":400,"headers":{"content-type":"application/json"},"body":"{\"error\":\"access_token is required\"}"}
    ]"#).unwrap();
    assert_eq!(cases.len(), 18);
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "isolate JWT_SECRET"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    let settings = serde_json::json!({"requireLogin": true, "requireApiKey": false});
    router9::db::update_settings(&pool, &settings)
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let session = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);

    let mut mismatches = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let path = case["path"].as_str().unwrap();
        let method = case["method"].as_str().unwrap();
        let label = format!("{index}: {method} {path}");
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("cookie", &session);
        let body = match method {
            "GET" => Body::empty(),
            "POST" => {
                request = request.header("content-type", "application/json");
                Body::from(case["input"].to_string())
            }
            _ => panic!("unexpected method: {method}"),
        };
        let local = std::net::SocketAddr::from(([127, 0, 0, 1], 41000));
        let req = request
            .extension(axum::extract::ConnectInfo(local))
            .body(body)
            .unwrap();
        let response = app.clone().oneshot(req).await.unwrap();
        let headers = response.headers();
        let content_types = headers.get_all("content-type");
        let mut types = content_types.iter();
        if case["status"] != response.status().as_u16()
            || types.next().map(|v| v.to_str().unwrap()) != case["headers"]["content-type"].as_str()
            || types.next().is_some()
            || headers.contains_key("set-cookie")
        {
            mismatches.push(format!("{label}: status or headers"));
        }
        let actual = to_bytes(response.into_body(), 8192).await.unwrap();
        if &actual[..] != case["body"].as_str().unwrap().as_bytes() {
            mismatches.push(format!("{label}: body"));
        }
    }
    pool.close().await;
    assert!(mismatches.is_empty(), "{mismatches:?}");
}
