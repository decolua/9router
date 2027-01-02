//! Only upstream success requires an isolated K-03 runner and an approved origin.
//! Local naming exercises the router without dispatching to a provider.
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Request},
    http::{StatusCode, header},
    response::IntoResponse,
};
use router9::{api, db, lib::auth::AuthState};
use serde_json::{Value, json};
use std::{
    env, fs,
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    time::Duration,
};
use tokio::{net::TcpListener, sync::mpsc};
use tower::ServiceExt;

const PATH: &str = "/v1/chat/completions";
const PROVIDER: &str = "openai-compatible-k01";
const CLIENT_KEY: &str = "synthetic-k01-client";
const MODEL: &str = "synthetic-k01";
const SSE: &str = concat!(
    "data: {\"id\":\"chatcmpl-k01\",\"object\":\"chat.completion.chunk\",\"model\":\"synthetic-k01\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"first\"},\"finish_reason\":null}]}\n\n",
    "data: {\"id\":\"chatcmpl-k01\",\"object\":\"chat.completion.chunk\",\"model\":\"synthetic-k01\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\" second\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":3,\"total_tokens\":14}}\n\n",
    "data: [DONE]\n\n"
);

fn isolated_data_dir() -> PathBuf {
    // The runner must deny external traffic and DNS before launching the test binary.
    assert_eq!(env::var("K01_ISOLATED").as_deref(), Ok("loopback-only"));
    let interfaces: Vec<_> = fs::read_dir("/sys/class/net")
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(interfaces.len(), 1);
    assert_eq!(interfaces[0], "lo");
    let root = PathBuf::from(env::var_os("K01_ROOT").unwrap());
    assert!(root.is_absolute() && root.parent().is_some());
    assert_eq!(root.canonicalize().unwrap(), root);
    for (name, leaf) in [
        ("HOME", "home"),
        ("DATA_DIR", "data"),
        ("TMPDIR", "tmp"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "share"),
    ] {
        let path = PathBuf::from(env::var_os(name).unwrap());
        assert_eq!(path.canonicalize().unwrap(), root.join(leaf));
        assert!(fs::read_dir(path).unwrap().next().is_none());
    }
    for name in [
        "JWT_SECRET",
        "INITIAL_PASSWORD",
        "HEADROOM_URL",
        "API_KEY_SECRET",
        "MACHINE_ID_SALT",
    ] {
        assert!(env::var_os(name).is_none());
    }
    root.join("data")
}

async fn serve(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (origin, task)
}

fn input(model: &str, stream: bool) -> Value {
    json!({"model":model, "stream":stream, "messages":[{"role":"user","content":"synthetic request"}]})
}

fn check_sse(body: &str) {
    let frames: Vec<_> = body.strip_suffix("\n\n").unwrap().split("\n\n").collect();
    assert_eq!(frames.len(), 3);
    assert_eq!(frames[2], "data: [DONE]");
    let parse =
        |frame: &str| serde_json::from_str::<Value>(frame.strip_prefix("data: ").unwrap()).unwrap();
    let first = parse(frames[0]);
    let last = parse(frames[1]);
    assert_eq!(first["id"], "chatcmpl-k01");
    assert_eq!(last["id"], first["id"]);
    assert_eq!(first["choices"][0]["delta"]["content"], "first");
    assert!(first["choices"][0]["finish_reason"].is_null());
    assert_eq!(last["choices"][0]["delta"]["content"], " second");
    assert_eq!(last["choices"][0]["finish_reason"], "stop");
    assert_eq!(last["usage"]["completion_tokens"], 3);
}

async fn gateway(profile: &std::path::Path, origin: &str) -> (Router, sqlx::SqlitePool, Value) {
    let pool = db::open(profile).await.unwrap();
    db::update_settings(&pool, &json!({"requireApiKey":true}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('k01',?,1,CURRENT_TIMESTAMP)",
    )
    .bind(CLIENT_KEY)
    .execute(&pool)
    .await
    .unwrap();

    let connection = db::create_provider_connection(&pool, &json!({
        "provider":PROVIDER,"name":"synthetic","authType":"apikey","apiKey":"synthetic-k01-upstream",
        "providerSpecificData":{"apiType":"chat","baseUrl":format!("{origin}/v1")}
    })).await.unwrap();
    let state = AuthState::new(pool.clone(), profile).unwrap();
    (api::router(state), pool, connection)
}

#[tokio::test]
async fn invalid_chat_origin_leaves_no_pending_or_usage() {
    let Some(root) = naming_root("invalid_chat_origin_leaves_no_pending_or_usage") else {
        return;
    };
    let profile = tempfile::tempdir_in(root.join("data")).unwrap();
    // A relative URL fails locally after account selection, before DNS.
    let (_, pool, connection) = gateway(profile.path(), "").await;
    db::update_settings(&pool, &json!({"fallbackStrategy":"round-robin"}))
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), profile.path()).unwrap();
    let cookie = format!("{}={}", router9::lib::auth::SESSION_COOKIE, state.issue());
    let app = api::router(state);
    let id = connection["id"].as_str().unwrap();
    for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
        let response = post(&app, stream, mime).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        to_bytes(response.into_body(), 65536).await.unwrap();
        assert!(naming_rotation(&pool, id).await[0].is_string());
        // Only unfiltered stats include the live request counters.
        let request = axum::http::Request::get("/api/usage/stats?period=all")
            .header(header::COOKIE, cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
        let stats: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(stats["pending"], json!({"byAccount":{},"byModel":{}}));
        assert_eq!(stats["activeRequests"], json!([]));
        assert_eq!(stats["totalRequests"], 0);
        assert_eq!(naming_counts(&pool).await, (1, 0));
    }
    drop(app);
    pool.close().await;
    profile.close().unwrap();
}

async fn post(app: &Router, stream: bool, mime: &str) -> axum::response::Response {
    let request = axum::http::Request::post(PATH)
        .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
        .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, mime)
        .body(Body::from(
            input(&format!("{PROVIDER}/{MODEL}"), stream).to_string(),
        ))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(request))
        .await
        .unwrap()
        .unwrap()
}

// Both snapshots in results-tmdhy57x/node.json are identical; Node redacts the no-key label.
#[tokio::test]
async fn node_usage_write_and_reopen() {
    let Some(root) = isolated_root("node_usage_write_and_reopen", &["usage-write", "usage-reopen"]) else {
        return;
    };
    let phase = env::var("K01_PHASE").unwrap();
    let pool = db::open(&root.join("data")).await.unwrap();
    let entry = json!({
        "timestamp":"2026-01-02T12:00:00.000Z", "provider":"offline", "model":"probe",
        "connectionId":"sample", "endpoint":PATH, "status":"ok",
        "tokens":{"prompt_tokens":10,"completion_tokens":2,"cached_tokens":4}
    });
    if phase == "usage-write" {
        assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    } else {
        assert_eq!(phase, "usage-reopen");
    }
    let mut expected = entry;
    expected["apiKeyMasked"] = Value::Null;
    expected["cost"] = json!(0.0);
    let history = db::get_usage_history(&pool, &json!({})).await.unwrap();
    assert_eq!(history, vec![expected], "{phase}");
    let rows: Vec<(i64, i64)> = sqlx::query_as("SELECT promptTokens,completionTokens FROM usageHistory")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(rows, [(10, 2)], "{phase}");
    let days: Vec<(String, String)> = sqlx::query_as("SELECT dateKey,data FROM usageDaily")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(days.len(), 1, "{phase}");
    assert_eq!(days[0].0, "2026-01-02", "{phase}");
    let day: Value = serde_json::from_str(&days[0].1).unwrap();
    let counts = json!({
        "requests":1,"promptTokens":10,"completionTokens":2,"cachedTokens":4,"cost":0.0
    });
    let mut model = counts.clone();
    model["rawModel"] = json!("probe");
    model["provider"] = json!("offline");
    let mut key = model.clone();
    key["apiKey"] = Value::Null;
    let mut endpoint = model.clone();
    endpoint["endpoint"] = json!(PATH);
    let mut summary = counts.clone();
    summary["byProvider"] = json!({"offline":counts});
    summary["byModel"] = json!({"probe|offline":model});
    summary["byAccount"] = json!({"sample":model});
    summary["byApiKey"] = json!({"local-no-key|probe|offline":key});
    summary["byEndpoint"] = json!({"/v1/chat/completions|probe|offline":endpoint});
    assert_eq!(day, summary, "{phase}");
    let lifetime: String = sqlx::query_scalar("SELECT value FROM _meta WHERE key='totalRequestsLifetime'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(lifetime, "1", "{phase}");
    pool.close().await;
}

fn naming_root(test: &str) -> Option<PathBuf> {
    isolated_root(test, &["single"])
}

fn isolated_root(test: &str, phases: &[&str]) -> Option<PathBuf> {
    const CHILD: &str = "K01_NAMING_CHILD";
    if env::var_os(CHILD).is_none() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let mut child = std::process::Command::new(env::current_exe().unwrap());
        child
            .args(["--exact", test])
            .current_dir(&root)
            .env_clear()
            .env(CHILD, &root);
        for (name, leaf) in [
            ("HOME", "home"),
            ("DATA_DIR", "data"),
            ("TMPDIR", "tmp"),
            ("XDG_CACHE_HOME", "cache"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_DATA_HOME", "share"),
        ] {
            let path = root.join(leaf);
            fs::create_dir(&path).unwrap();
            child.env(name, path);
        }
        for &phase in phases {
            if phase != "single" {
                child.env("K01_PHASE", phase).env("TZ", "UTC");
            }
            assert!(child.status().unwrap().success(), "{test}: {phase}");
        }
        return None;
    }
    let root = PathBuf::from(env::var_os(CHILD).unwrap());
    assert_eq!(env::current_dir().unwrap(), root);
    assert_eq!(env::var_os("HOME").unwrap(), root.join("home"));
    assert_eq!(env::var_os("DATA_DIR").unwrap(), root.join("data"));
    assert_eq!(env::temp_dir(), root.join("tmp"));
    assert_eq!(env::var_os("XDG_CACHE_HOME").unwrap(), root.join("cache"));
    Some(root)
}

#[tokio::test]
async fn local_naming_json_and_sse_without_dispatch() {
    let Some(root) = naming_root("local_naming_json_and_sse_without_dispatch") else {
        return;
    };
    let profile = tempfile::tempdir_in(root.join("data")).unwrap();
    // Even a missed bypass cannot dispatch: HTTP is rejected before DNS.
    let (app, pool, connection) = gateway(profile.path(), "http://127.0.0.1:0").await;
    db::update_settings(
        &pool,
        &json!({"ccFilterNaming":true,"fallbackStrategy":"round-robin"}),
    )
    .await
    .unwrap();
    let id = connection["id"].as_str().unwrap();
    assert_eq!(naming_counts(&pool).await, (1, 0));
    check_local_naming(&app, &pool, Some(id)).await;
    drop(app);
    assert!(db::delete_provider_connection(&pool, id).await.unwrap());
    assert_eq!(naming_counts(&pool).await, (0, 0));
    let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
    check_local_naming(&app, &pool, None).await;
    drop(app);
    pool.close().await;
    profile.close().unwrap();
}

#[tokio::test]
async fn provider_limit_inherits_round_robin_without_upstream() {
    let Some(root) = naming_root("provider_limit_inherits_round_robin_without_upstream") else {
        return;
    };
    // A relative base URL cannot reach DNS or an upstream after account selection.
    for (strategies, limit) in [
        (json!({(PROVIDER): {"stickyRoundRobinLimit":2}}), 2),
        (json!({}), 4),
    ] {
        let profile = tempfile::tempdir_in(root.join("data")).unwrap();
        let (app, pool, first) = gateway(profile.path(), "").await;
        db::update_settings(
            &pool,
            &json!({
                "fallbackStrategy":"round-robin", "stickyRoundRobinLimit":4,
                "providerStrategies":strategies
            }),
        )
        .await
        .unwrap();
        let second = db::create_provider_connection(
            &pool,
            &json!({
                "provider":PROVIDER, "name":"second", "authType":"apikey",
                "apiKey":"synthetic-second", "providerSpecificData":first["providerSpecificData"]
            }),
        )
        .await
        .unwrap();
        let first = first["id"].as_str().unwrap();
        let second = second["id"].as_str().unwrap();
        assert_ne!(first, second);
        assert_eq!(naming_rotation(&pool, first).await, json!([null, null]));
        assert_eq!(naming_rotation(&pool, second).await, json!([null, null]));
        for count in 1..=limit {
            let response = post(&app, false, "application/json").await;
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            let current = naming_rotation(&pool, first).await;
            assert!(current[0].is_string());
            assert_eq!(current[1], count, "limit={limit}");
            assert_eq!(naming_rotation(&pool, second).await, json!([null, null]));
            if count == 1 && strategies.get(PROVIDER).is_some() {
                // Both strategies start with one use of the first account and none of the second.
                db::update_settings(&pool, &json!({"fallbackStrategy":"fill-first"}))
                    .await
                    .unwrap();
                for _ in 0..2 {
                    let response = post(&app, false, "application/json").await;
                    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
                    assert_eq!(naming_rotation(&pool, first).await, current);
                    assert_eq!(naming_rotation(&pool, second).await, json!([null, null]));
                    assert_eq!(naming_counts(&pool).await, (2, 0));
                }
                db::update_settings(&pool, &json!({"fallbackStrategy":"round-robin"}))
                    .await
                    .unwrap();
            }
        }
        let previous = naming_rotation(&pool, first).await;
        let response = post(&app, false, "application/json").await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(naming_rotation(&pool, first).await, previous);
        let rotated = naming_rotation(&pool, second).await;
        assert!(rotated[0].is_string());
        assert_eq!(rotated[1], 1, "limit={limit}");
        drop(app);
        pool.close().await;
        profile.close().unwrap();
    }
}

#[tokio::test]
async fn nested_fallback_and_fusion_without_accounts() {
    let Some(root) = naming_root("nested_fallback_and_fusion_without_accounts") else {
        return;
    };
    async fn combo_profile(root: &std::path::Path) -> (tempfile::TempDir, sqlx::SqlitePool) {
        let profile = tempfile::tempdir_in(root.join("data")).unwrap();
        let pool = db::open(profile.path()).await.unwrap();
        db::update_settings(
            &pool,
            &json!({
                "requireApiKey":true, "comboStrategy":"fallback",
                "comboStrategies":{"panel":{"fallbackStrategy":"fusion"}}
            }),
        )
        .await
        .unwrap();
        sqlx::query("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('combo',?,1,CURRENT_TIMESTAMP)")
            .bind(CLIENT_KEY)
            .execute(&pool)
            .await
            .unwrap();
        for (name, members) in [
            ("inner", ["mistral/offline", "openai/offline"]),
            ("panel", ["inner", "openai/panel"]),
            ("panel-first", ["panel", "inner"]),
            ("panel-last", ["inner", "panel"]),
        ] {
            sqlx::query(
                "INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) \
                 VALUES(?,?,'llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
            )
            .bind(name)
            .bind(name)
            .bind(json!(members).to_string())
            .execute(&pool)
            .await
            .unwrap();
        }
        (profile, pool)
    }

    let (profile, pool) = combo_profile(&root).await;
    assert_eq!(naming_counts(&pool).await, (0, 0));
    let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
    let missing = "No active credentials for provider: openai";
    let failed = "All fusion panel models failed";
    // Node keeps the first failed status but reports the last failed member's message.
    for (model, status, message) in [
        ("panel", StatusCode::SERVICE_UNAVAILABLE, failed),
        ("panel-last", StatusCode::NOT_FOUND, failed),
        ("panel-first", StatusCode::SERVICE_UNAVAILABLE, missing),
        ("inner", StatusCode::NOT_FOUND, missing),
    ] {
        for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
            let mut body = input(model, stream);
            let mut message = message;
            let mut status = status;
            if model == "panel" || (model == "panel-last" && !stream) {
                // Load legacy values directly; restore the default judge for nested requests.
                let judge = if stream { json!(" panel ") } else { Value::Null };
                db::update_settings(&pool, &json!({
                    "comboStrategies":{"panel":{"fallbackStrategy":"fusion","judgeModel":judge}}
                }))
                .await
                .unwrap();
                if stream {
                    status = StatusCode::BAD_REQUEST;
                    message = "Circular fusion judge";
                }
            }
            if model == "panel-first" && stream {
                // The nested panel fails with 503; the next branch's 400 survives the final 404.
                for (name, members) in [
                    ("panel-last", json!(["panel-first"])),
                    ("panel-first", json!(["panel", "panel-last", "openai/offline"])),
                ] {
                    sqlx::query("UPDATE combos SET models=? WHERE name=?")
                        .bind(members.to_string())
                        .bind(name)
                        .execute(&pool)
                        .await
                        .unwrap();
                }
                status = StatusCode::BAD_REQUEST;
                message = "No reachable combo members";
            }
            if model == "inner" && stream {
                // Only Hydrogen supports both inputs; the two partial matches must fail last.
                sqlx::query("UPDATE combos SET models=? WHERE name='inner'")
                    .bind(json!([
                        "antigravity/gemini-4-carbon-high",
                        "antigravity/claude-sonnet-4-6",
                        "gemini/gemini-4-hydrogen"
                    ]).to_string())
                    .execute(&pool)
                    .await
                    .unwrap();
                body["messages"][0]["content"] = json!([
                    {"type":"input_audio","input_audio":{"format":"wav","data":"AA=="}},
                    {"type":"file","file":{"file_data":"data:application/pdf;base64,JVBERi0="}}
                ]);
                message = "No active credentials for provider: antigravity";
            }
            let request = axum::http::Request::post(PATH)
                .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
                .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ACCEPT, mime)
                .body(Body::from(body.to_string()))
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), status, "{model} {mime}");
                assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
                let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
                let mut expected = json!({"error":{"message":message}});
                if status == StatusCode::BAD_REQUEST {
                    expected["error"]["type"] = json!("invalid_request_error");
                    expected["error"]["code"] = json!("bad_request");
                }
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected, "{model} {mime}");
            })
            .await
            .unwrap();
            assert_eq!(naming_counts(&pool).await, (0, 0));
        }
    }
    drop(app);
    pool.close().await;
    profile.close().unwrap();

    let target = format!("azure/{MODEL}");
    // A single-member Fusion panel exposes the leaf error instead of aggregating failures.
    {
        let (profile, pool) = combo_profile(&root).await;
        db::update_settings(
            &pool,
            &json!({"fallbackStrategy":"round-robin","outboundProxyEnabled":true}),
        )
        .await
        .unwrap();
        sqlx::query("UPDATE combos SET models=? WHERE name='panel'")
            .bind(json!([target]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE apiKeys SET accessRestricted=1, accessAllow=? WHERE id='combo'")
            .bind(json!(["panel", target]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        let row = db::create_provider_connection(
            &pool,
            &json!({
                "provider":"azure", "authType":"apikey", "name":"synthetic-filtered",
                "providerSpecificData":{
                    "deploymentMode":"pool", "enabledModels":["other"], "connectionProxyEnabled":true
                }
            }),
        )
        .await
        .unwrap();
        let id = row["id"].as_str().unwrap();
        let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
        let request = axum::http::Request::post(PATH)
            .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
            .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(input("panel", false).to_string()))
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), app.oneshot(request))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(!response.headers().contains_key(header::RETRY_AFTER));
        let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error":{"message":"No active credentials for provider: azure"}})
        );
        assert_eq!(naming_rotation(&pool, id).await, json!([null, null]));
        assert_eq!(naming_counts(&pool).await, (1, 0));
        pool.close().await;
        profile.close().unwrap();
    }
    for locked in [true, false] {
        let (profile, pool) = combo_profile(&root).await;
        db::update_settings(&pool, &json!({"fallbackStrategy":"round-robin","outboundProxyEnabled":true}))
            .await
            .unwrap();
        sqlx::query("UPDATE apiKeys SET accessRestricted=1, accessAllow=? WHERE id='combo'")
            .bind(json!([target]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        let mut ids = Vec::new();
        for (priority, mut data) in [
            (1, json!({"deploymentMode":"pool","enabledModels":[format!(" {MODEL} ")]})),
            (2, json!({"deployment":MODEL})),
            (3, json!({"deployment":"other"})),
        ] {
            if locked && priority == 2 {
                continue;
            }
            data["connectionProxyEnabled"] = json!(true);
            let row = db::create_provider_connection(&pool, &json!({
                "provider":"azure", "authType":"apikey", "priority":priority,
                "name":format!("synthetic-{locked}-{priority}"), "providerSpecificData":data
            })).await.unwrap();
            ids.push(row["id"].as_str().unwrap().to_owned());
        }
        if locked {
            sqlx::query("UPDATE providerConnections SET data=json_set(data,'$.modelLock___all',?) WHERE id=?")
                .bind("2099-01-01T00:00:00.000Z")
                .bind(&ids[0])
                .execute(&pool)
                .await
                .unwrap();
        } else {
            // Reject each pick before dispatch; the exact match restores the already excluded pool.
            sqlx::query(
                "CREATE TRIGGER rotate_azure AFTER UPDATE OF data ON providerConnections
                 WHEN NEW.provider='azure' AND json_extract(NEW.data,'$.lastUsedAt') IS NOT NULL
                 BEGIN
                    UPDATE providerConnections SET isActive=0 WHERE id=NEW.id;
                    UPDATE providerConnections SET isActive=1 WHERE NEW.priority=2
                      AND provider='azure' AND priority=1 AND json_extract(data,'$.lastUsedAt') IS NOT NULL;
                 END",
            ).execute(&pool).await.unwrap();
        }
        let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
        let request = axum::http::Request::post(PATH)
            .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
            .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(input(&target, false).to_string()))
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), app.oneshot(request))
            .await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers().contains_key(header::RETRY_AFTER), locked);
        let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let message = body["error"]["message"].as_str().unwrap();
        if locked {
            assert!(message.starts_with(&format!("[{target}] Unavailable")));
        } else {
            assert_eq!(message, "All accounts unavailable");
        }
        for (index, id) in ids.iter().enumerate() {
            let rotation = naming_rotation(&pool, id).await;
            if locked || index == 2 {
                assert_eq!(rotation, json!([null, null]), "{id}");
            } else {
                assert!(rotation[0].is_string());
                assert_eq!(rotation[1], 1);
            }
        }
        assert_eq!(naming_counts(&pool).await, (ids.len() as i64, 0));
        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM providerConnections WHERE isActive=1 AND id IN (?,?)",
        )
        .bind(&ids[0])
        .bind(ids.last().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(active, 2);
        pool.close().await;
        profile.close().unwrap();
    }

    const LONG: &str = "synthetic-k01[1m]";
    let direct = format!("codex/{LONG}");
    for model in [direct.as_str(), "long", "outer"] {
        let (profile, pool) = combo_profile(&root).await;
        sqlx::query("INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) \
                     VALUES('long','long','llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
            .bind(json!(["inner", direct]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        db::update_settings(&pool, &json!({"fallbackStrategy":"round-robin","outboundProxyEnabled":true}))
            .await
            .unwrap();
        // Change eligibility between rotation and reload; deactivate the replacement before dispatch.
        sqlx::query(
            "CREATE TRIGGER rotate_codex AFTER UPDATE OF data ON providerConnections
             WHEN NEW.provider='codex' AND json_extract(OLD.data,'$.lastUsedAt') IS NULL
                  AND json_extract(NEW.data,'$.lastUsedAt') IS NOT NULL
             BEGIN
                UPDATE providerConnections SET
                  data=json_set(NEW.data,'$.providerSpecificData.enabledModels',json_array('other')),
                  isActive=CASE WHEN NEW.priority=2 THEN 1 ELSE 0 END
                WHERE id=NEW.id;
             END",
        )
        .execute(&pool)
        .await
        .unwrap();
        if model == "outer" {
            sqlx::query("UPDATE combos SET models=? WHERE name='inner'")
                .bind(json!(["mistral/offline", direct]).to_string())
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) \
                 VALUES('outer','outer','llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
            )
            .bind(json!(["openai/offline", "inner"]).to_string())
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("UPDATE apiKeys SET accessRestricted=1, accessAllow=? WHERE id='combo'")
                .bind(json!([model]).to_string())
                .execute(&pool)
                .await
                .unwrap();
        }
        let mut ids = Vec::new();
        for (priority, enabled) in [(1, MODEL), (2, LONG), (3, MODEL), (4, LONG)] {
            let row = db::create_provider_connection(
                &pool,
                &json!({
                    "provider":"codex", "authType":"access_token", "priority":priority,
                    "name":format!("synthetic-{priority}"),
                    "providerSpecificData":{"enabledModels":[enabled],"connectionProxyEnabled":true}
                }),
            )
            .await
            .unwrap();
            ids.push(row["id"].as_str().unwrap().to_owned());
        }
        let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
        let request = |target: &str| {
            axum::http::Request::post(PATH)
                .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
                .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(input(target, false).to_string()))
                .unwrap()
        };
        if model == "outer" {
            // The outer grant must not authorize either nested target directly.
            for denied in ["inner", direct.as_str()] {
                let response = tokio::time::timeout(
                    Duration::from_secs(5),
                    app.clone().oneshot(request(denied)),
                )
                .await
                .unwrap()
                .unwrap();
                assert_eq!(response.status(), StatusCode::FORBIDDEN, "{denied}");
                let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(body["error"]["type"], "permission_error", "{denied}");
                assert_eq!(naming_counts(&pool).await, (4, 0));
                for id in &ids {
                    assert_eq!(naming_rotation(&pool, id).await, json!([null, null]), "{denied} {id}");
                }
            }
        }
        let send = || tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(request(model)));
        let response = send().await.unwrap().unwrap();
        let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["message"], "All accounts unavailable", "{model}");
        assert_eq!(naming_counts(&pool).await, (4, 0));
        let mut rotations = Vec::new();
        for (id, selected) in ids.iter().zip([false, true, false, true]) {
            let rotation = naming_rotation(&pool, id).await;
            if selected {
                assert!(rotation[0].is_string(), "{model} {id}");
                assert_eq!(rotation[1], 1, "{model} {id}");
            } else {
                assert_eq!(rotation, json!([null, null]), "{model} {id}");
            }
            rotations.push(rotation);
        }
        // A fresh request has no exclusions; all remaining active accounts fail the model filter.
        for locked in [false, true] {
            if locked {
                let updated = sqlx::query(
                    "UPDATE providerConnections SET data=json_set(data,'$.modelLock___all',?) \
                     WHERE id=? AND isActive=1",
                )
                .bind("2099-01-01T00:00:00.000Z")
                .bind(&ids[0])
                .execute(&pool)
                .await
                .unwrap();
                assert_eq!(updated.rows_affected(), 1);
            }
            let response = send().await.unwrap().unwrap();
            // Both combos start with a missing provider, so only a direct request changes status.
            let status = if locked && model == direct.as_str() {
                assert!(response.headers().contains_key(header::RETRY_AFTER));
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::NOT_FOUND
            };
            assert_eq!(response.status(), status, "{model} locked={locked}");
            let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            let message = body["error"]["message"].as_str().unwrap();
            if locked {
                assert!(message.starts_with("[codex/") && message.contains("] Unavailable"), "{model}: {message}");
            } else {
                assert_eq!(message, "No active credentials for provider: codex", "{model}");
            }
            assert_eq!(naming_counts(&pool).await, (4, 0));
            for (id, before) in ids.iter().zip(&rotations) {
                assert_eq!(&naming_rotation(&pool, id).await, before, "{model} {id}");
            }
        }
        drop(app);
        pool.close().await;
        profile.close().unwrap();
    }
}

async fn naming_rotation(pool: &sqlx::SqlitePool, id: &str) -> Value {
    let data: String = sqlx::query_scalar("SELECT data FROM providerConnections WHERE id=?")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    let data: Value = serde_json::from_str(&data).unwrap();
    json!([data["lastUsedAt"], data["consecutiveUseCount"]])
}

async fn check_local_naming(app: &Router, pool: &sqlx::SqlitePool, account: Option<&str>) {
    let rotation = match account {
        Some(id) => naming_rotation(pool, id).await,
        None => Value::Null,
    };
    let requested_model = format!("{PROVIDER}/{MODEL}");
    let usage = json!({"prompt_tokens":1,"completion_tokens":1,"total_tokens":2});
    for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
        let body = json!({
            "model":requested_model, "stream":stream,
            "messages":[
                {"role":"system","content":"Return isNewTopic and title"},
                {"role":"user","content":"  Một  hai\tba bốn"},
                {"role":"user","content":"Not the title"}
            ]
        });
        let request = axum::http::Request::post(PATH)
            .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
            .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
            .header(header::USER_AGENT, "claude-cli/1.0")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, mime)
            .body(Body::from(body.to_string()))
            .unwrap();
        let bytes = tokio::time::timeout(Duration::from_secs(5), async {
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[header::CONTENT_TYPE], mime);
            to_bytes(response.into_body(), 65536).await.unwrap()
        })
        .await
        .unwrap();
        let result: Value = if stream {
            let text = std::str::from_utf8(&bytes).unwrap();
            let mut frames = text
                .strip_suffix("\n\ndata: [DONE]\n\n")
                .unwrap()
                .split("\n\n");
            let mut next = || {
                let payload = frames.next().unwrap().strip_prefix("data: ").unwrap();
                serde_json::from_str::<Value>(payload).unwrap()
            };
            let first = next();
            let last = next();
            assert_eq!(next(), Value::Null);
            assert!(first.get("usage").is_none());
            assert_eq!(last["usage"], usage);
            assert!(frames.next().is_none());
            for chunk in [&first, &last] {
                assert_eq!(chunk["object"], "chat.completion.chunk");
                assert_eq!(chunk["model"], requested_model);
                assert_eq!(chunk["choices"][0]["index"], 0);
            }
            assert_eq!(last["id"], first["id"]);
            assert_eq!(last["created"], first["created"]);
            assert_eq!(first["choices"][0].get("finish_reason"), Some(&Value::Null));
            assert_eq!(last["choices"][0]["finish_reason"], "stop");
            assert_eq!(last["choices"][0]["delta"], json!({}));
            first
        } else {
            let value: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(value["object"], "chat.completion");
            assert_eq!(value["usage"], usage);
            assert_eq!(value["choices"][0]["finish_reason"], "stop");
            value
        };
        assert!(result["id"].as_str().unwrap().starts_with("chatcmpl-"));
        assert!(result["created"].as_u64().unwrap() > 0);
        assert_eq!(result["model"], requested_model);
        let message = &result["choices"][0][if stream { "delta" } else { "message" }];
        assert_eq!(message["role"], "assistant");
        let content: Value = serde_json::from_str(message["content"].as_str().unwrap()).unwrap();
        assert_eq!(content, json!({"isNewTopic":true,"title":"Một hai ba"}));
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(rows, 0);
        if let Some(id) = account {
            assert_eq!(naming_rotation(pool, id).await, rotation);
        } else {
            assert_eq!(naming_counts(pool).await, (0, 0));
        }
    }
}

#[tokio::test]
async fn node_naming_json_and_sse_parity() {
    if let Some(root) = naming_root("node_naming_json_and_sse_parity") {
        compare_node_naming(&root.join("data")).await;
    }
}

// results-i5ab68_8/node.json, SHA256 c9b83880c4dcb6fd02e631efe2419d57975efc329f5b1eb2d85eac669cd617f8
const NODE_NAMING: &str = r###"{
  "naming-json": {
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"id\":\"chatcmpl-1798015466404\",\"object\":\"chat.completion\",\"created\":1798015466,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Một hai ba\\\"}\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}"
  },
  "naming-sse": {
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "content-type": "text/event-stream"
    },
    "body": "data: {\"id\":\"chatcmpl-1798015466733\",\"object\":\"chat.completion.chunk\",\"created\":1798015466,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Một hai ba\\\"}\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1798015466733\",\"object\":\"chat.completion.chunk\",\"created\":1798015466,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\ndata: null\n\ndata: [DONE]\n\n"
  }
}
"###;

// results-xkpqdnhe/node.json, SHA256 57eaa942fbc94b40c17d6c6c7d210c4ddb8977567f94e50055a92b34d9eb1382
const NODE_NAMING_MATRIX: &str = r###"{
  "naming-json": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"id\":\"chatcmpl-1798015591856\",\"object\":\"chat.completion\",\"created\":1798015591,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Một hai ba\\\"}\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}"
  },
  "naming-sse": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "content-type": "text/event-stream"
    },
    "body": "data: {\"id\":\"chatcmpl-1798015592187\",\"object\":\"chat.completion.chunk\",\"created\":1798015592,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Một hai ba\\\"}\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1798015592187\",\"object\":\"chat.completion.chunk\",\"created\":1798015592,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\ndata: null\n\ndata: [DONE]\n\n"
  },
  "naming-unicode-json": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "﻿é 海岸﻿𐐀 cuối"
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"id\":\"chatcmpl-1798015592527\",\"object\":\"chat.completion\",\"created\":1798015592,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"é 海岸 𐐀\\\"}\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}"
  },
  "naming-unicode-sse": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "﻿é 海岸﻿𐐀 cuối"
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "content-type": "text/event-stream"
    },
    "body": "data: {\"id\":\"chatcmpl-1798015592859\",\"object\":\"chat.completion.chunk\",\"created\":1798015592,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"é 海岸 𐐀\\\"}\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1798015592859\",\"object\":\"chat.completion.chunk\",\"created\":1798015592,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\ndata: null\n\ndata: [DONE]\n\n"
  },
  "naming-blocks-json": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": [
            {
              "type": "text",
              "text": "Đầu"
            },
            {
              "type": "image_url",
              "url": ""
            },
            {
              "type": "text",
              "text": "hai\tba bốn"
            }
          ]
        },
        {
          "role": "user",
          "content": "Tin sau"
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"id\":\"chatcmpl-1798015593173\",\"object\":\"chat.completion\",\"created\":1798015593,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Đầu hai ba\\\"}\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}"
  },
  "naming-blocks-sse": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": [
            {
              "type": "text",
              "text": "Đầu"
            },
            {
              "type": "image_url",
              "url": ""
            },
            {
              "type": "text",
              "text": "hai\tba bốn"
            }
          ]
        },
        {
          "role": "user",
          "content": "Tin sau"
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "content-type": "text/event-stream"
    },
    "body": "data: {\"id\":\"chatcmpl-1798015593513\",\"object\":\"chat.completion.chunk\",\"created\":1798015593,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"Đầu hai ba\\\"}\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1798015593513\",\"object\":\"chat.completion.chunk\",\"created\":1798015593,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\ndata: null\n\ndata: [DONE]\n\n"
  },
  "naming-blank-json": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "\t\r\n　﻿  "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"id\":\"chatcmpl-1798015593858\",\"object\":\"chat.completion\",\"created\":1798015593,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"\\\"}\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}"
  },
  "naming-blank-sse": {
    "ccFilterNaming": true,
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "\t\r\n　﻿  "
        }
      ]
    },
    "status": 200,
    "headers": {
      "access-control-allow-origin": "*",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "content-type": "text/event-stream"
    },
    "body": "data: {\"id\":\"chatcmpl-1798015594201\",\"object\":\"chat.completion.chunk\",\"created\":1798015594,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"{\\\"isNewTopic\\\":true,\\\"title\\\":\\\"\\\"}\"},\"finish_reason\":null}]}\n\ndata: {\"id\":\"chatcmpl-1798015594201\",\"object\":\"chat.completion.chunk\",\"created\":1798015594,\"model\":\"openai/naming-offline\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\ndata: null\n\ndata: [DONE]\n\n"
  },
  "naming-off-json": {
    "ccFilterNaming": false,
    "request": {
      "model": "openai/naming-offline",
      "stream": false,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 404,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"error\":{\"message\":\"No active credentials for provider: openai\",\"type\":\"invalid_request_error\",\"code\":\"model_not_found\"}}"
  },
  "naming-off-sse": {
    "ccFilterNaming": false,
    "request": {
      "model": "openai/naming-offline",
      "stream": true,
      "messages": [
        {
          "role": "system",
          "content": "Return isNewTopic and title"
        },
        {
          "role": "user",
          "content": "  Một  hai\nba bốn "
        }
      ]
    },
    "status": 404,
    "headers": {
      "access-control-allow-origin": "*",
      "content-type": "application/json"
    },
    "body": "{\"error\":{\"message\":\"No active credentials for provider: openai\",\"type\":\"invalid_request_error\",\"code\":\"model_not_found\"}}"
  }
}
"###;

fn naming_frames(body: &str, stream: bool) -> Vec<Value> {
    if !stream {
        return vec![serde_json::from_str(body).unwrap()];
    }
    body.strip_suffix("\n\ndata: [DONE]\n\n")
        .unwrap()
        .split("\n\n")
        .map(|frame| serde_json::from_str(frame.strip_prefix("data: ").unwrap()).unwrap())
        .collect()
}

async fn naming_counts(pool: &sqlx::SqlitePool) -> (i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM providerConnections), (SELECT COUNT(*) FROM usageHistory)",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn compare_node_naming(data: &std::path::Path) {
    let original: Value = serde_json::from_str(NODE_NAMING).unwrap();
    let capture: Value = serde_json::from_str(NODE_NAMING_MATRIX).unwrap();
    let cases = capture.as_object().unwrap();
    assert_eq!(cases.len(), 10);
    let mut actual = Vec::new();
    let mut expected = Vec::new();
    let previous = ["naming-json", "naming-sse"]
        .into_iter()
        .map(|name| (format!("original-{name}"), &original[name], true));
    let matrix = cases.iter().map(|(name, case)| {
        let enabled = case["ccFilterNaming"].as_bool().unwrap();
        (name.clone(), case, enabled)
    });
    // Reuse Node envelopes for equivalent first-system and first-user selections.
    let mut variants = Vec::new();
    for mode in ["json", "sse"] {
        for (label, baseline, messages) in [
            (
                "no-user",
                "blank-",
                json!([{"role":"system","content":"Return isNewTopic and title"}]),
            ),
            (
                "empty-first-user",
                "blank-",
                json!([
                    {"role":"system","content":"Return isNewTopic and title"},
                    {"role":"user","content":""},
                    {"role":"user","content":"Do not use this"}
                ]),
            ),
            (
                "later-system",
                "off-",
                json!([
                    {"role":"system","content":"Ordinary chat"},
                    {"role":"system","content":"Return isNewTopic and title"},
                    {"role":"user","content":"No local title"}
                ]),
            ),
            (
                "user-marker-only",
                "off-",
                json!([
                    {"role":"system","content":"Return isnewtopic and title"},
                    {"role":"user","content":"Return isNewTopic and title"}
                ]),
            ),
        ] {
            let mut case = capture[format!("naming-{baseline}{mode}")].clone();
            case["ccFilterNaming"] = json!(true);
            case["request"]["messages"] = messages;
            variants.push((format!("naming-{label}-{mode}"), case));
        }
    }
    let system = json!("Return isNewTopic and title");
    let user = json!({"role":"user","content":"  Một  hai\nba bốn "});
    for (name, instruction, content, title) in [
        ("naming-claude-sse", system.clone(), user.clone(), "Một hai ba"),
        (
            "naming-claude-blocks-sse",
            json!([{"type":"text","text":"Return"},{"type":"text","text":"isNewTopic and title"}]),
            json!({"role":"user","content":[
                {"type":"text","text":"Đầu"},{"type":"text","text":"hai\tba bốn"}
            ]}),
            "Đầu hai ba",
        ),
    ] {
        let mut case = capture["naming-blank-sse"].clone();
        case["request"]["system"] = instruction;
        case["request"]["messages"] = json!([content]);
        case["events"] = json!([
            {"type":"message_start","message":{
                "type":"message","role":"assistant","model":"openai/naming-offline","content":[],
                "stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}
            }},
            {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},
            {"type":"content_block_delta","index":0,"delta":{
                "type":"text_delta","text":format!(r#"{{"isNewTopic":true,"title":"{title}"}}"#)
            }},
            {"type":"content_block_stop","index":0},
            {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":1,"output_tokens":1}},
            {"type":"message_stop"}
        ]);
        variants.push((name.to_owned(), case));
    }
    let mut shadowed = capture["naming-off-sse"].clone();
    shadowed["ccFilterNaming"] = json!(true);
    shadowed["request"]["system"] = system;
    shadowed["request"]["messages"] = json!([{"role":"system","content":"Ordinary chat"}, user]);
    variants.push(("naming-claude-shadowed-sse".to_owned(), shadowed));
    let derived = variants.iter().map(|(name, case)| (name.clone(), case, true));
    for (name, case, enabled) in previous.chain(matrix).chain(derived) {
        let stream = case["request"]["stream"].as_bool().unwrap();
        let profile = tempfile::tempdir_in(data).unwrap();
        let pool = db::open(profile.path()).await.unwrap();
        assert_eq!(naming_counts(&pool).await, (0, 0));
        db::update_settings(
            &pool,
            &json!({"requireApiKey":false,"ccFilterNaming":enabled}),
        )
        .await
        .unwrap();
        let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
        let request = axum::http::Request::post("/api/v1/chat/completions")
            .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
            .header(header::USER_AGENT, "claude-cli/offline")
            .header(header::CONTENT_TYPE, "application/json")
            .header(
                header::ACCEPT,
                if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                },
            )
            .body(Body::from(case["request"].to_string()))
            .unwrap();
        let (parts, bytes) = tokio::time::timeout(Duration::from_secs(5), async {
            let (parts, body) = app.oneshot(request).await.unwrap().into_parts();
            (parts, to_bytes(body, 65536).await.unwrap())
        })
        .await
        .unwrap();
        assert_eq!(naming_counts(&pool).await, (0, 0));
        pool.close().await;
        profile.close().unwrap();

        let mut headers = json!({});
        for key in case["headers"].as_object().unwrap().keys() {
            if let Some(value) = parts.headers.get(key.as_str()) {
                headers[key.as_str()] = json!(value.to_str().unwrap());
            }
        }
        assert!(!parts.headers.contains_key(header::SET_COOKIE), "{name}");
        if let Some(events) = case["events"].as_array() {
            assert_eq!(parts.status, StatusCode::OK, "{name}");
            assert_eq!(headers, case["headers"], "{name}");
            let body = std::str::from_utf8(&bytes).unwrap();
            let frames = body.strip_suffix("\n\ndata: [DONE]\n\n").unwrap();
            let mut frames = frames.split("\n\n");
            for event in events {
                let (label, payload) = frames.next().unwrap().split_once("\ndata: ").unwrap();
                assert_eq!(label.strip_prefix("event: "), event["type"].as_str(), "{name}");
                let mut value: Value = serde_json::from_str(payload).unwrap();
                if event["type"] == "message_start" {
                    let id = value["message"].as_object_mut().unwrap().remove("id").unwrap();
                    let id = id.as_str().unwrap();
                    assert_eq!(id.len(), 13, "{name}");
                    assert!(id.bytes().all(|b| b.is_ascii_digit()), "{name}");
                }
                assert_eq!(&value, event, "{name}");
            }
            assert_eq!(frames.next(), None, "{name}");
            continue;
        }
        let node_sse = case["headers"]["content-type"] == "text/event-stream";
        let node = naming_frames(case["body"].as_str().unwrap(), node_sse);
        let mut frames = if parts.status == StatusCode::OK {
            naming_frames(std::str::from_utf8(&bytes).unwrap(), stream)
        } else if parts.status == StatusCode::NOT_FOUND {
            naming_frames(std::str::from_utf8(&bytes).unwrap(), false)
        } else {
            vec![json!(String::from_utf8_lossy(&bytes))]
        };
        // Map only the clock pair; keep usage and the null SSE frame in the comparison.
        if parts.status == StatusCode::OK && case["status"] == 200 {
            let id = frames[0]["id"].as_str().unwrap().to_owned();
            let ms: u64 = id.strip_prefix("chatcmpl-").unwrap().parse().unwrap();
            assert!(ms > 0);
            for frame in frames.iter_mut().filter(|v| !v.is_null()) {
                assert_eq!(frame["id"], id);
                assert_eq!(frame["created"], ms / 1000);
                frame["id"] = node[0]["id"].clone();
                frame["created"] = node[0]["created"].clone();
            }
        }
        actual.push(json!([name, parts.status.as_u16(), headers, frames]));
        expected.push(json!([name, case["status"], case["headers"], node]));
    }
    assert_eq!(actual, expected, "Node naming JSON and SSE parity");
}

#[tokio::test]
async fn restricted_key_rejects_ollama_and_commandcode_before_dispatch() {
    let Some(root) = naming_root("restricted_key_rejects_ollama_and_commandcode_before_dispatch")
    else {
        return;
    };
    let profile = tempfile::tempdir_in(root.join("data")).unwrap();
    let pool = db::open(profile.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireApiKey":true}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow)
         VALUES('restricted',?,1,CURRENT_TIMESTAMP,1,?)",
    )
    .bind(CLIENT_KEY)
    .bind(r#"["ollama/glm-5.4","commandcode/deepseek/deepseek-v4-flash"]"#)
    .execute(&pool)
    .await
    .unwrap();
    let app = api::router(AuthState::new(pool.clone(), profile.path()).unwrap());
    assert_eq!(naming_counts(&pool).await, (0, 0));
    const PUBLIC_MODEL: &str = "oc/mimo-v2.6-flash-free";
    let formats = [(false, "application/json"), (true, "text/event-stream")];
    let send = |model: &str, stream: bool, mime: &str| {
        let request = axum::http::Request::post(PATH)
            .extension(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 41000))))
            .header(header::AUTHORIZATION, format!("Bearer {CLIENT_KEY}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, mime)
            .body(Body::from(input(model, stream).to_string()))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(request))
    };
    for model in [
        "ollama/gpt-oss:120b",
        "commandcode/deepseek/deepseek-v4-pro",
        PUBLIC_MODEL,
    ] {
        for (stream, mime) in formats {
            let response = send(model, stream, mime).await.unwrap().unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{model} {mime}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
            assert_eq!(response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"error":{
                    "message":format!(r#"This API key is not allowed to use model "{model}""#),
                    "type":"permission_error","code":"insufficient_quota"
                }})
            );
            assert_eq!(naming_counts(&pool).await, (0, 0));
        }
    }
    // Exhaust the restricted key without granting access to the public model.
    sqlx::query("UPDATE apiKeys SET limitType='tokens',limitValue=1,limitReset='never' WHERE id='restricted'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO usageHistory(timestamp,apiKey,promptTokens,completionTokens)
         VALUES(CURRENT_TIMESTAMP,?,1,0)",
    )
    .bind(CLIENT_KEY)
    .execute(&pool)
    .await
    .unwrap();
    for (stream, mime) in formats {
        let response = send(PUBLIC_MODEL, stream, mime).await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS, "{mime}");
        assert_eq!(response.headers()["x-should-retry"], "false");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "quota_exceeded");
        assert_eq!(naming_counts(&pool).await, (0, 1));
    }
    drop(app);
    pool.close().await;
    profile.close().unwrap();
}

#[tokio::test]
async fn revoked_key_rejects_json_and_stream_before_dispatch() {
    assert!(env::var_os("JWT_SECRET").is_none());
    let profile = tempfile::tempdir().unwrap();
    let (app, pool, _) = gateway(profile.path(), "http://127.0.0.1:0").await;
    let revoked = sqlx::query("UPDATE apiKeys SET isActive = 0 WHERE key = ?")
        .bind(CLIENT_KEY)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(revoked.rows_affected(), 1);

    for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
        let response = post(&app, stream, mime).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({
                "error":{"message":"Invalid API key","type":"authentication_error","code":"invalid_api_key"}
            })
        );
    }
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    drop(app);
    pool.close().await;
    profile.close().unwrap();
}

#[tokio::test]
async fn invalid_loopback_chat_returns_json_error_without_usage() {
    assert!(env::var_os("JWT_SECRET").is_none());
    let profile = tempfile::tempdir().unwrap();
    // HTTP is rejected before DNS; port zero also prevents a routable destination.
    let (app, pool, _) = gateway(profile.path(), "http://127.0.0.1:0").await;
    for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
        let response = post(&app, stream, mime).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({
                "error":{"message":"Upstream unavailable","type":"server_error","code":"service_unavailable"}
            })
        );
    }
    let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    drop(app);
    pool.close().await;
    profile.close().unwrap();
}

#[tokio::test]
#[ignore = "K-03 isolated Linux runner only; blocked on operator-authorized loopback in chat"]
async fn local_chat_json_then_sse() {
    let data = isolated_data_dir();
    let profile = tempfile::tempdir_in(data).unwrap();
    let (tx, mut calls) = mpsc::unbounded_channel();
    let upstream = Router::new().fallback(move |request: Request| {
        let tx = tx.clone();
        async move {
            let (parts, body) = request.into_parts();
            let bytes = axum::body::to_bytes(body, 65536).await.unwrap();
            let value: Value = serde_json::from_slice(&bytes).unwrap();
            let stream = value["stream"] == true;
            let valid = parts.method == axum::http::Method::POST && parts.uri == PATH
                && parts.headers.get(header::AUTHORIZATION).is_some_and(|h| h == "Bearer synthetic-k01-upstream")
                && !parts.headers.contains_key("x-api-key") && value == input(MODEL, stream);
            tx.send((valid, stream)).unwrap();
            if !valid {
                return StatusCode::BAD_REQUEST.into_response();
            }
            if stream {
                return ([(header::CONTENT_TYPE, "text/event-stream")], SSE).into_response();
            }
            Json(json!({"id":"chatcmpl-k01-json","object":"chat.completion","model":MODEL,
                "choices":[{"index":0,"message":{"role":"assistant","content":"offline"},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}})).into_response()
        }
    });
    let (origin, upstream_task) = serve(upstream).await;
    let (app, pool, connection) = gateway(profile.path(), &origin).await;
    let mut expected = Vec::new();
    for (stream, mime, counts) in [
        (false, "application/json", (7_i64, 2_i64)),
        (true, "text/event-stream", (11, 3)),
    ] {
        let response = post(&app, stream, mime).await;
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "chat must reach the approved offline origin"
        );
        assert_eq!(
            response.headers()[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .split(';')
                .next(),
            Some(mime)
        );
        let body = tokio::time::timeout(
            Duration::from_secs(5),
            to_bytes(response.into_body(), 65536),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(calls.try_recv().unwrap(), (true, stream));
        assert!(calls.is_empty());
        if stream {
            check_sse(std::str::from_utf8(&body).unwrap());
        } else {
            let result: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(result["choices"][0]["message"]["content"], "offline");
            assert_eq!(result["choices"][0]["finish_reason"], "stop");
            assert_eq!(result["usage"]["completion_tokens"], 2);
        }
        expected.push(counts);
        let rows: Vec<(String,String,String,String,i64,i64)> = sqlx::query_as(
            "SELECT provider,model,connectionId,endpoint,promptTokens,completionTokens FROM usageHistory ORDER BY id"
        ).fetch_all(&pool).await.unwrap();
        assert_eq!(rows.len(), expected.len());
        for ((provider, model, id, endpoint, prompt, completion), tokens) in
            rows.into_iter().zip(&expected)
        {
            assert_eq!(provider, PROVIDER);
            assert_eq!(model, MODEL);
            assert_eq!(id, connection["id"].as_str().unwrap());
            assert_eq!(endpoint, PATH);
            assert_eq!((prompt, completion), *tokens);
        }
    }
    drop(app);
    upstream_task.abort();
    assert!(upstream_task.await.unwrap_err().is_cancelled());
    assert!(calls.is_empty());
    pool.close().await;
    profile.close().unwrap();
}
