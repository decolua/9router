use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Request, StatusCode, header},
};
use router9::open_sse::{
    executors::{NetworkPolicy, TransportError, execute},
    transformer::{ChatCollector, ChatStream},
    translator::{
        RequestFormat, translate_collected_responses, translate_request, translate_response,
        translate_response_between,
    },
};
use router9::{api, db, lib::auth::AuthState};
use serde_json::{Value, json};
use std::net::SocketAddr;
use tower::ServiceExt;

const ROUTES: [&str; 2] = ["/v1/chat/completions", "/api/v1/chat/completions"];
const LOCAL: [u8; 4] = [127, 0, 0, 1];
const REMOTE: [u8; 4] = [192, 0, 2, 10];
const KEY: &str = "synthetic-chat-contract";
const INVALID_JSON: &str = r#"{"error":{"message":"Invalid JSON body","type":"invalid_request_error","code":"bad_request"}}"#;
const MISSING_KEY: &str = r#"{"error":{"message":"Missing API key","type":"authentication_error","code":"invalid_api_key"}}"#;
const INVALID_KEY: &str = r#"{"error":{"message":"Invalid API key","type":"authentication_error","code":"invalid_api_key"}}"#;
const MISSING_MODEL: &str =
    r#"{"error":{"message":"Missing model","type":"invalid_request_error","code":"bad_request"}}"#;
const EXPIRED: &str = r#"{"type":"error","error":{"type":"authentication_error","code":"key_expired","message":"API key \"synthetic-usd\" expired at 2000-01-01T00:00:00.000Z."}}"#;
const DENIED: &str = r#"{"error":"API key required for remote API access"}"#;

async fn check(
    app: &Router,
    peer: [u8; 4],
    headers: &[(&str, &str)],
    body: &'static str,
    status: StatusCode,
    expected: &str,
) {
    for path in ROUTES {
        let mut request = Request::post(path)
            .extension(ConnectInfo(SocketAddr::from((peer, 41000))))
            .header(header::CONTENT_TYPE, "application/json");
        for &(name, value) in headers {
            request = request.header(name, value);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        let context = format!("{path} from {peer:?}, expected {expected}");
        assert_eq!(response.status(), status, "{context}");
        if peer == LOCAL && headers.is_empty() && matches!(expected, INVALID_JSON | MISSING_MODEL) {
            for name in [
                header::ACCESS_CONTROL_ALLOW_METHODS,
                header::ACCESS_CONTROL_ALLOW_HEADERS,
            ] {
                assert!(!response.headers().contains_key(&name), "{context}: {name}");
            }
        }
        let headers = response.headers();
        assert_eq!(
            headers[header::CONTENT_TYPE],
            "application/json",
            "{context}"
        );
        assert_eq!(
            headers.get(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            (expected != DENIED).then_some(&http::HeaderValue::from_static("*")),
            "{context}"
        );
        assert!(!headers.contains_key(header::SET_COOKIE), "{context}");
        if status == StatusCode::TOO_MANY_REQUESTS || expected == EXPIRED {
            assert_eq!(headers["x-should-retry"], "false", "{context}");
            assert!(!headers.contains_key(header::RETRY_AFTER), "{context}");
        }
        let bytes = to_bytes(response.into_body(), expected.len())
            .await
            .unwrap();
        assert_eq!(&bytes[..], expected.as_bytes(), "{context}");
    }
}

#[tokio::test]
async fn chat_rejections_follow_node_order_on_both_routes() {
    use StatusCode as S;

    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "Run with JWT_SECRET unset"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &serde_json::json!({"requireApiKey": true}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('chat-test',?,1,CURRENT_TIMESTAMP)",
    )
    .bind(KEY)
    .execute(&pool)
    .await
    .unwrap();
    let app = api::router(AuthState::new(pool.clone(), dir.path()).unwrap());
    let bearer = format!("Bearer {KEY}");
    let valid = [("authorization", bearer.as_str())];
    let invalid = [("authorization", "Bearer synthetic-invalid")];

    check(&app, LOCAL, &[], "{", S::BAD_REQUEST, INVALID_JSON).await;
    check(&app, LOCAL, &[], "{}", S::UNAUTHORIZED, MISSING_KEY).await;
    check(&app, LOCAL, &invalid, "{}", S::UNAUTHORIZED, INVALID_KEY).await;
    check(&app, LOCAL, &valid, "{}", S::BAD_REQUEST, MISSING_MODEL).await;

    check(&app, REMOTE, &[], "{", S::UNAUTHORIZED, DENIED).await;
    check(&app, REMOTE, &invalid, "{", S::UNAUTHORIZED, DENIED).await;
    check(&app, REMOTE, &valid, "{", S::BAD_REQUEST, INVALID_JSON).await;
    check(&app, REMOTE, &valid, "{}", S::BAD_REQUEST, MISSING_MODEL).await;
    check(
        &app,
        REMOTE,
        &[("x-api-key", KEY)],
        "{}",
        S::BAD_REQUEST,
        MISSING_MODEL,
    )
    .await;
    check(
        &app,
        REMOTE,
        &[("x-goog-api-key", KEY)],
        "{}",
        S::UNAUTHORIZED,
        MISSING_KEY,
    )
    .await;

    let malformed = r#"{"model":"/synthetic","stream":true}"#;
    check(&app, LOCAL, &invalid, malformed, S::UNAUTHORIZED, INVALID_KEY).await;
    check(
        &app,
        REMOTE,
        &valid,
        malformed,
        S::BAD_REQUEST,
        r#"{"error":{"message":"Invalid model format","type":"invalid_request_error","code":"bad_request"}}"#,
    )
    .await;

    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('modelAliases','shortcut',?)")
        .bind(json!("codex/gpt-6.3-astra").to_string())
        .execute(&pool)
        .await
        .unwrap();
    for (name, models) in [
        ("inner", json!(["shortcut"])),
        ("outer", json!(["inner", "openai/gpt-5.4"])),
    ] {
        sqlx::query(
            "INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) \
             VALUES(?,?,'llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        )
        .bind(name)
        .bind(name)
        .bind(models.to_string())
        .execute(&pool)
        .await
        .unwrap();
    }
    // The final error identifies the last fallback; Node ranks the alias before resolving it.
    check(
        &app,
        LOCAL,
        &valid,
        r#"{"model":"outer"}"#,
        S::NOT_FOUND,
        r#"{"error":{"message":"No active credentials for provider: openai"}}"#,
    )
    .await;
    for body in [
        r#"{"model":"outer","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}]}]}"#,
        r#"{"model":"outer","contents":null,"request":{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"AA=="}}]}]}}"#,
    ] {
        check(
            &app,
            LOCAL,
            &valid,
            body,
            S::NOT_FOUND,
            r#"{"error":{"message":"No active credentials for provider: codex"}}"#,
        )
        .await;
    }

    let allow = r#"["openai/allowed","outer"]"#;
    sqlx::query("UPDATE apiKeys SET accessRestricted=1, accessAllow=? WHERE key=?")
        .bind(allow)
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
    // The combo grants its fallback only through the combo, not by direct request.
    check(
        &app,
        REMOTE,
        &valid,
        r#"{"model":"outer"}"#,
        S::NOT_FOUND,
        r#"{"error":{"message":"No active credentials for provider: openai"}}"#,
    )
    .await;
    check(
        &app,
        REMOTE,
        &valid,
        r#"{"model":"openai/gpt-5.4"}"#,
        S::FORBIDDEN,
        r#"{"error":{"message":"This API key is not allowed to use model \"openai/gpt-5.4\"","type":"permission_error","code":"insufficient_quota"}}"#,
    )
    .await;
    check(
        &app,
        REMOTE,
        &valid,
        r#"{"model":"openai/blocked[1M]","stream":true}"#,
        S::FORBIDDEN,
        r#"{"error":{"message":"This API key is not allowed to use model \"openai/blocked\"","type":"permission_error","code":"insufficient_quota"}}"#,
    )
    .await;
    check(
        &app,
        REMOTE,
        &valid,
        r#"{"model":"openai/allowed"}"#,
        S::NOT_FOUND,
        r#"{"error":{"message":"No active credentials for provider: openai","type":"invalid_request_error","code":"model_not_found"}}"#,
    )
    .await;

    db::update_settings(&pool, &serde_json::json!({"requireApiKey": false}))
        .await
        .unwrap();
    check(&app, LOCAL, &[], "{}", S::BAD_REQUEST, MISSING_MODEL).await;
    check(&app, REMOTE, &[], "{", S::UNAUTHORIZED, DENIED).await;
    let state: (i64, i64, i64, String) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM usageHistory), (SELECT COUNT(*) FROM requestDetails),
                isActive, accessAllow FROM apiKeys WHERE key=? AND accessRestricted=1",
    )
    .bind(KEY)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (0, 0, 1, allow.to_owned()));
    pool.close().await;
}

#[tokio::test]
async fn persisted_token_budget_rejects_both_modes_without_charging_again() {
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "Run with JWT_SECRET unset"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireApiKey": true}))
        .await
        .unwrap();
    sqlx::query("INSERT INTO apiKeys(id,name,key,isActive,createdAt,accessRestricted,limitType,limitValue,limitReset)
                 VALUES ('budget','synthetic-budget',?,1,CURRENT_TIMESTAMP,0,'tokens',7,'never')")
        .bind(KEY).execute(&pool).await.unwrap();
    db::save_request_usage(
        &pool,
        &json!({
            "provider":"openai", "model":"synthetic", "connectionId":"synthetic-account",
            "endpoint":ROUTES[0], "apiKey":KEY, "cost":0, "status":"success",
            "tokens":{"prompt_tokens":4,"completion_tokens":3,"total_tokens":7},
            "promptTokens":4,"completionTokens":3
        }),
    )
    .await
    .unwrap();
    pool.close().await;
    let pool = db::open(dir.path()).await.unwrap();
    let app = api::router(AuthState::new(pool.clone(), dir.path()).unwrap());
    let headers = [("x-api-key", KEY)];
    for body in [
        r#"{"model":"openai/synthetic","stream":false}"#,
        r#"{"model":"openai/synthetic","stream":true}"#,
    ] {
        check(
            &app,
            REMOTE,
            &headers,
            body,
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"type":"error","error":{"type":"rate_limit_error","code":"quota_exceeded","message":"API key \"synthetic-budget\" reached its total limit of 7 tokens (7 tokens used). Raise the limit in the dashboard to continue."}}"#,
        )
        .await;
    }
    sqlx::query("UPDATE apiKeys SET limitValue=8 WHERE key=?")
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
    check(&app, REMOTE, &headers, r#"{"model":"openai/synthetic"}"#, StatusCode::NOT_FOUND,
          r#"{"error":{"message":"No active credentials for provider: openai","type":"invalid_request_error","code":"model_not_found"}}"#).await;
    sqlx::query("UPDATE apiKeys SET isActive=0 WHERE key=?")
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
    check(
        &app,
        REMOTE,
        &headers,
        "{",
        StatusCode::UNAUTHORIZED,
        DENIED,
    )
    .await;
    check(
        &app,
        LOCAL,
        &headers,
        "{}",
        StatusCode::UNAUTHORIZED,
        INVALID_KEY,
    )
    .await;
    let totals: (i64, i64, i64) =
        sqlx::query_as("SELECT COUNT(*),SUM(promptTokens),SUM(completionTokens) FROM usageHistory")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(totals, (1, 4, 3));
    pool.close().await;
}

async fn usd_fixture(limit: f64) -> (tempfile::TempDir, sqlx::SqlitePool, Router) {
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "Run with JWT_SECRET unset"
    );
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireApiKey": true}))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO apiKeys(id,name,key,isActive,createdAt,accessRestricted,limitType,limitValue,limitReset)
         VALUES ('usd','synthetic-usd',?,1,CURRENT_TIMESTAMP,0,'usd',?,'never')",
    )
    .bind(KEY)
    .bind(limit)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO usageHistory(timestamp,apiKey,cost) VALUES
         (CURRENT_TIMESTAMP,?,0.25),(CURRENT_TIMESTAMP,?,1.00),(CURRENT_TIMESTAMP,'other',5.00)",
    )
    .bind(KEY)
    .bind(KEY)
    .execute(&pool)
    .await
    .unwrap();
    let app = api::router(AuthState::new(pool.clone(), dir.path()).unwrap());
    (dir, pool, app)
}

#[tokio::test]
async fn persisted_zero_limit_does_not_block_spent_key() {
    let (_dir, pool, app) = usd_fixture(0.0).await;
    check(
        &app,
        REMOTE,
        &[("x-api-key", KEY)],
        r#"{"model":"openai/synthetic"}"#,
        StatusCode::NOT_FOUND,
        r#"{"error":{"message":"No active credentials for provider: openai","type":"invalid_request_error","code":"model_not_found"}}"#,
    )
    .await;
    pool.close().await;
}

#[tokio::test]
async fn usd_budget_blocks_at_and_above_limit_without_charging_again() {
    let (_dir, pool, app) = usd_fixture(1.25).await;
    for (limit, expected) in [
        (
            1.25,
            r#"{"type":"error","error":{"type":"rate_limit_error","code":"quota_exceeded","message":"API key \"synthetic-usd\" reached its total limit of $1.25 ($1.25 used). Raise the limit in the dashboard to continue."}}"#,
        ),
        (
            1.00,
            r#"{"type":"error","error":{"type":"rate_limit_error","code":"quota_exceeded","message":"API key \"synthetic-usd\" reached its total limit of $1.00 ($1.25 used). Raise the limit in the dashboard to continue."}}"#,
        ),
    ] {
        sqlx::query("UPDATE apiKeys SET limitValue=? WHERE key=?")
            .bind(limit)
            .bind(KEY)
            .execute(&pool)
            .await
            .unwrap();
        for body in [
            r#"{"model":"openai/synthetic","stream":false}"#,
            r#"{"model":"openai/synthetic","stream":true}"#,
        ] {
            check(
                &app,
                REMOTE,
                &[("x-api-key", KEY)],
                body,
                StatusCode::TOO_MANY_REQUESTS,
                expected,
            )
            .await;
        }
    }
    let totals: (i64, f64) =
        sqlx::query_as("SELECT COUNT(*),SUM(cost) FROM usageHistory WHERE apiKey=?")
            .bind(KEY)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(totals, (2, 1.25));
    pool.close().await;
}

#[tokio::test]
async fn expiry_precedes_exhausted_usd_budget_at_each_auth_gate() {
    let (_dir, pool, app) = usd_fixture(1.25).await;
    sqlx::query("UPDATE apiKeys SET expiresAt='2000-01-01T00:00:00.000Z' WHERE key=?")
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
    let headers = [("x-api-key", KEY)];
    let body = r#"{"model":"openai/synthetic","stream":true}"#;
    check(
        &app,
        REMOTE,
        &headers,
        body,
        StatusCode::UNAUTHORIZED,
        DENIED,
    )
    .await;
    check(
        &app,
        LOCAL,
        &headers,
        body,
        StatusCode::UNAUTHORIZED,
        INVALID_KEY,
    )
    .await;
    db::update_settings(&pool, &json!({"requireApiKey": false}))
        .await
        .unwrap();
    check(
        &app,
        LOCAL,
        &headers,
        body,
        StatusCode::UNAUTHORIZED,
        EXPIRED,
    )
    .await;
    pool.close().await;
}

#[tokio::test]
async fn legacy_compatible_provider_requires_base_url_for_both_api_types() {
    assert!(
        std::env::var_os("JWT_SECRET").is_none(),
        "Run with JWT_SECRET unset"
    );
    let unavailable = r#"{"error":{"message":"Upstream unavailable","type":"server_error","code":"service_unavailable"}}"#;
    for specific in [
        json!({}),
        json!({"apiType":"responses"}),
        json!({"apiType":"chat"}),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let pool = db::open(dir.path()).await.unwrap();
        db::update_settings(&pool, &json!({"requireApiKey": true}))
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES('chat-test',?,1,CURRENT_TIMESTAMP)",
        )
        .bind(KEY)
        .execute(&pool)
        .await
        .unwrap();
        // No baseUrl: both API types reach destination validation without opening a socket.
        db::create_provider_connection(
            &pool,
            &json!({
                "provider":"openai-compatible-responses-synthetic",
                "authType":"apikey", "name":"synthetic",
                "providerSpecificData":specific
            }),
        )
        .await
        .unwrap();
        let app = api::router(AuthState::new(pool.clone(), dir.path()).unwrap());
        for body in [
            r#"{"model":"openai-compatible-responses-synthetic/synthetic","stream":false}"#,
            r#"{"model":"openai-compatible-responses-synthetic/synthetic","stream":true}"#,
        ] {
            check(&app, LOCAL, &[], body, StatusCode::UNAUTHORIZED, MISSING_KEY).await;
            check(
                &app,
                LOCAL,
                &[("x-api-key", KEY)],
                body,
                StatusCode::SERVICE_UNAVAILABLE,
                unavailable,
            )
            .await;
        }
        // Neither account has a destination, even if lock selection regresses.
        db::create_provider_connection(
            &pool,
            &json!({
                "provider":"openai-compatible-responses-synthetic",
                "authType":"apikey", "name":"synthetic-second",
                "providerSpecificData":specific
            }),
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO combos(id,name,kind,models,createdAt,updatedAt) \
             VALUES('locked','locked','llm',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
        )
        .bind(json!(["openai-compatible-responses-synthetic/first", "openai-compatible-responses-synthetic/last"]).to_string())
        .execute(&pool)
        .await
        .unwrap();
        let now = chrono::Utc::now();
        let until = |seconds| (now + chrono::Duration::seconds(seconds)).to_rfc3339();
        for (name, first, last) in [("synthetic", 90, 120), ("synthetic-second", 30, 55)] {
            let updated = sqlx::query(
                "UPDATE providerConnections SET data=json_set(data,'$.modelLock_first',?,'$.modelLock_last',?) \
                 WHERE name=? AND isActive=1",
            )
            .bind(until(first))
            .bind(until(last))
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
            assert_eq!(updated.rows_affected(), 1);
        }
        for path in ROUTES {
            for target in ["openai-compatible-responses-synthetic/last", "locked"] {
                let request = Request::post(path)
                    .extension(ConnectInfo(SocketAddr::from((LOCAL, 41000))))
                    .header(header::CONTENT_TYPE, "application/json")
                    .header("x-api-key", KEY)
                    .body(Body::from(json!({"model":target}).to_string()))
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE, "{target}");
                // Allow one second for timestamp precision at a tick boundary.
                let elapsed = (chrono::Utc::now() - now).num_seconds();
                // Node uses the earliest active lock across all models on locked accounts.
                let range = (30 - elapsed - 1)..=30;
                if target == "locked" {
                    // Node reads retryAfter from JSON only, not the member's header.
                    assert!(!response.headers().contains_key(header::RETRY_AFTER));
                } else {
                    let retry = response.headers()[header::RETRY_AFTER].to_str().unwrap();
                    assert!(range.contains(&retry.parse::<i64>().unwrap()), "{retry}");
                }
                let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                let message = body["error"]["message"].as_str().unwrap();
                let seconds = message
                    .strip_prefix("[openai-compatible-responses-synthetic/last] Unavailable (reset after ")
                    .and_then(|s| s.strip_suffix("s)"))
                    .and_then(|s| s.parse::<i64>().ok());
                assert!(seconds.is_some_and(|s| range.contains(&s)), "{target}: {message}");
                assert_eq!(body, json!({"error":{"message":message}}));
            }
        }
        let usage: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usageHistory")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(usage, 0);
        pool.close().await;
    }
}

#[tokio::test]
async fn executor_requires_a_connection_destination_in_both_modes() {
    let policy = NetworkPolicy::default();
    for stream in [false, true] {
        let body = translate_request(
            json!({"model":"alias","messages":[{"role":"user","content":"test"}]}),
            "synthetic",
            stream,
        );
        assert_eq!(body["model"], "synthetic");
        for credentials in [
            json!({}),
            json!({"providerSpecificData":{"baseUrl":"not a URL"}}),
        ] {
            let result = execute(
                "openai-compatible-synthetic",
                "synthetic",
                body.clone(),
                stream,
                &credentials,
                &policy,
            )
            .await;
            assert!(matches!(result, Err(TransportError::InvalidDestination)));
        }
    }
}

#[test]
fn split_sse_and_json_preserve_text_finish_and_raw_usage() {
    let usage = json!({"prompt_tokens":4,"completion_tokens":3,"total_tokens":7});
    let direct = translate_response(
        json!({"model":"synthetic","choices":[{"index":0,"message":{"role":"assistant","content":"mưa"},"finish_reason":"stop"}],"usage":usage}),
    );
    let raw = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"m\"}}]}\r\n\r\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ưa\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":3,\"total_tokens\":7}}\n\n",
        "data: [DONE]\n\n"
    );
    let mut collector = ChatCollector::default();
    let mut stream = ChatStream::new(&json!({"stream":true}));
    let mut output = String::new();
    for byte in raw.as_bytes().chunks(1) {
        collector.push(byte);
        output.push_str(&stream.push(byte));
    }
    assert!(stream.is_done());
    assert!(!collector.is_done(), "buffered SSE reads through EOF");
    assert!(stream.finish().is_empty());
    assert_eq!(stream.usage(), Some(&usage));
    let collected = collector.finish("synthetic").unwrap();
    assert_eq!(collected["usage"], usage);
    let buffered = translate_response(collected);
    assert_eq!(direct["choices"][0]["message"]["content"], "mưa");
    assert_eq!(direct["choices"][0]["finish_reason"], "stop");
    for field in [
        "/choices/0/message/content",
        "/choices/0/finish_reason",
        "/usage",
    ] {
        assert_eq!(buffered.pointer(field), direct.pointer(field), "{field}");
    }
    let mut frames = output.split_terminator("\n\n");
    for text in ["m", "ưa"] {
        let frame: Value =
            serde_json::from_str(frames.next().unwrap().strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(frame["choices"][0]["delta"]["content"], text);
        if text == "ưa" {
            assert_eq!(frame["choices"][0]["finish_reason"], "stop");
        }
    }
    assert_eq!(frames.next(), Some("data: [DONE]"));
    assert_eq!(frames.next(), None);

    let requested = "requested-model";
    let upstream = "upstream-model";
    let assert_response_id = |id: &str| {
        assert_ne!(id, "resp_clients");
        let (millis, suffix) = id.strip_prefix("resp_").unwrap().split_once('_').unwrap();
        assert_eq!(millis.len(), 13);
        assert!(millis.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(suffix.len(), 6);
        assert!(suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    };
    let assert_gemini = |buffered: &Value, answer: &str| {
        assert_eq!(buffered["model"], upstream);
        let gemini = translate_collected_responses(RequestFormat::Gemini, buffered, requested);
        let id = gemini["response"]["responseId"].as_str().unwrap();
        assert_response_id(id);
        assert_eq!(
            gemini,
            json!({"response": {
                "candidates": [{
                    "content": {"role":"model","parts":[{"text":answer}]},
                    "finishReason":"STOP","index":0
                }],
                "usageMetadata": {
                    "promptTokenCount":4,"candidatesTokenCount":3,"totalTokenCount":7
                },
                "modelVersion":requested,"responseId":id
            }})
        );
    };
    for status in ["completed", "failed"] {
        let mut stream = ChatStream::between(
            RequestFormat::Responses,
            RequestFormat::Responses,
            &json!({"stream":true}),
        );
        for pending in ["in_progress", "incomplete", "cancelled"] {
            let frame = json!({"response":{"status":pending}});
            stream.push(format!("data: {frame}\n\n").as_bytes());
            assert!(!stream.is_done(), "{pending}");
        }
        let response = json!({"status":status});
        let frame = json!({"response":response});
        let mut output = String::new();
        for byte in format!("data: {frame}\n\n").as_bytes().chunks(1) {
            output.push_str(&stream.push(byte));
        }
        assert!(stream.is_done(), "{status}");
        let kind = format!("response.{status}");
        let (event, data) = output.trim_end().split_once("\ndata: ").unwrap();
        assert_eq!(event, format!("event: {kind}"));
        let payload: Value = serde_json::from_str(data).unwrap();
        assert_eq!(payload["type"], kind);
        assert_eq!(payload["response"], response);
        assert!(stream.push(b"data: [DONE]\n\n").is_empty());
        assert!(stream.finish().is_empty());

        let mut terminal = frame;
        if status == "completed" {
            terminal["response"]["model"] = json!(upstream);
            terminal["response"]["usage"] =
                json!({"input_tokens":4,"output_tokens":3,"total_tokens":7});
        }
        let delta = json!({"type":"response.output_text.delta","delta":"mưa"});
        for ending in ["data: [DONE]\n\n", ""] {
            let mut raw = format!("data: {delta}\n\n");
            if status == "completed" {
                let done = json!({"type":"response.output_item.done","output_index":0,"item":{
                    "type":"message","role":"assistant","content":[{"type":"output_text","text":"mưa"}]
                }});
                raw.push_str(&format!("event: response.output_item.done\ndata: {done}\n\n"));
            }
            raw.push_str(&format!("data: {terminal}\n\n{ending}"));
            let mut chat = ChatStream::between(
                RequestFormat::OpenAi,
                RequestFormat::Responses,
                &json!({"stream":true}),
            );
            let mut collector = ChatCollector::for_target(RequestFormat::Responses);
            let mut output = String::new();
            for byte in raw.as_bytes().chunks(1) {
                output.push_str(&chat.push(byte));
                collector.push(byte);
            }
            output.push_str(&chat.finish());
            assert!(chat.is_done());
            let buffered = collector.finish(requested).unwrap();
            let chunks: Vec<Value> = output
                .split_terminator("\n\n")
                .filter(|frame| *frame != "data: [DONE]")
                .map(|frame| serde_json::from_str(frame.strip_prefix("data: ").unwrap()).unwrap())
                .collect();
            let text: String = chunks
                .iter()
                .filter_map(|chunk| chunk["choices"][0]["delta"]["content"].as_str())
                .collect();
            assert_eq!(text, "mưa");
            if status == "failed" {
                // A bare status has no error event to translate; buffered responses still fail.
                assert_eq!(chunks.last().unwrap()["choices"][0]["finish_reason"], "stop");
                assert!(chunks.iter().all(|c| c["error"].is_null()));
                assert!(chat.usage().is_none());
                assert!(buffered["error"].is_object());
                assert!(buffered["output"].is_null());
                assert_ne!(buffered["status"], "completed");
            } else {
                assert_eq!(chunks.last().unwrap()["choices"][0]["finish_reason"], "stop");
                let translated = chat.usage().unwrap();
                for key in ["prompt_tokens", "completion_tokens", "total_tokens"] {
                    assert_eq!(translated[key], usage[key]);
                }
                assert_eq!(buffered["status"], status);
                assert_eq!(buffered["output"][0]["content"][0]["text"], "mưa");
                assert_eq!(buffered["usage"], terminal["response"]["usage"]);

                assert_gemini(&buffered, "mưa");
            }
        }
    }

    let delta = json!({"type":"response.output_text.delta","output_index":0,"delta":"mưa"});
    let completed = json!({"type":"response.completed","response":{
        "status":"completed","usage":{"input_tokens":4,"output_tokens":3,"total_tokens":7},
        "output":[
            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"mưa lớn"}]},
            {"type":"function_call","id":"fc_end","call_id":"call_end","name":"weather","arguments":"{}"}
        ]
    }});
    let mut first = completed["response"]["output"][0].clone();
    first["id"] = json!("msg_a");
    let tool = &completed["response"]["output"][1];
    for (first_output, expected) in [
        (json!({"type":"function_call_output","output":"unmatched"}), json!({"weather":"mưa"})),
        (
            json!({"type":"function_call_output","call_id":tool["call_id"],"output":""}),
            json!({"result":""}),
        ),
    ] {
        let gemini = router9::open_sse::translator::translate_request_between(
            RequestFormat::Responses,
            RequestFormat::Gemini,
            json!({"input":[
                tool,
                first_output,
                {"type":"function_call_output","call_id":tool["call_id"],"output":r#"{"weather":"mưa"}"#}
            ]}),
            requested,
            false,
            Default::default(),
        );
        assert_eq!(
            gemini["contents"],
            json!([
                {"role":"user","parts":[{"text":"..."}]},
                {"role":"model","parts":[{"functionCall":{"id":"call_end","name":"weather","args":{}}}]},
                {"role":"user","parts":[{"functionResponse":{
                    "id":"call_end","name":"weather","response":{"result":expected}
                }}]}
            ]),
            "first_output: {first_output}"
        );
    }
    let other = json!({
        "type":"function_call","id":"fc_b","call_id":"call_b","name":"forecast",
        "arguments":r#"{"day":2}"#
    });
    let mut changed = (*tool).clone();
    changed["arguments"] = json!(r#"{"day":3}"#);
    let mut same_call = other.clone();
    same_call["call_id"] = tool["call_id"].clone();
    let mut same_item = other.clone();
    same_item["id"] = tool["id"].clone();
    let messages = json!([
        first,
        {"type":"reasoning","id":"rs_a","summary":[{"type":"summary_text","text":"A"}]},
        {"type":"message","role":"assistant","id":"msg_b",
         "content":[{"type":"output_text","text":"nắng"}]}
    ]);
    let mut items = messages.as_array().unwrap().clone();
    items.extend([(*tool).clone(), other.clone()]);
    let mut terminal = completed.clone();
    terminal["response"]["id"] = json!("resp_clients");
    terminal["response"]["created_at"] = json!(1700000000);
    terminal["response"]["model"] = json!(upstream);
    let mut cancelled = terminal.clone();
    cancelled["response"]["status"] = json!("cancelled");
    cancelled["response"]["output"] = json!([]);
    assert!(ChatCollector::for_target(RequestFormat::Responses).finish(requested).is_none());
    for (kind, status, expected_usage) in [
        (
            "response.cancelled",
            "in_progress",
            json!({"input_tokens":0,"output_tokens":0,"total_tokens":0}),
        ),
        ("response.completed", "cancelled", completed["response"]["usage"].clone()),
    ] {
        cancelled["type"] = json!(kind);
        let mut collector = ChatCollector::for_target(RequestFormat::Responses);
        collector.push(format!("event: {kind}\ndata: {cancelled}\n\n").as_bytes());
        let buffered = collector.finish(requested).unwrap();
        assert!(buffered.get("error").is_none(), "{kind}");
        assert_eq!(buffered["status"], status, "{kind}");
        assert_eq!(buffered["output"], json!([]), "{kind}");
        if kind == "response.cancelled" {
            assert_response_id(buffered["id"].as_str().unwrap());
            assert!(buffered.get("model").is_none());
        }
        assert_eq!(buffered["usage"], expected_usage, "{kind}");
    }
    terminal["response"]["output"] = json!(items);
    for with_items in [false, true] {
        let mut collector = ChatCollector::for_target(RequestFormat::Responses);
        if with_items {
            for (index, item) in items.iter().enumerate() {
                let event = json!({"type":"response.output_item.done","output_index":index,"item":item});
                collector.push(format!("event: response.output_item.done\ndata: {event}\n\n").as_bytes());
            }
        }
        collector.push(format!("event: response.completed\ndata: {terminal}\n\n").as_bytes());
        let buffered = collector.finish(requested).unwrap();
        let answer = if with_items { "nắng" } else { "" };
        assert_gemini(&buffered, answer);

        let chat = translate_collected_responses(RequestFormat::OpenAi, &buffered, requested);
        assert_response_id(chat["id"].as_str().unwrap());
        let created = chat["created"].as_u64().unwrap();
        assert_ne!(created, 1700000000);
        assert_eq!(created.to_string().len(), 10);
        let mut message = json!({"role":"assistant","content":answer});
        let mut content = vec![json!({"type":"text","text":answer})];
        if with_items {
            message["tool_calls"] = json!([
                {"id":"call_end","type":"function","function":{"name":"weather","arguments":"{}"}},
                {"id":"call_b","type":"function","function":{"name":"forecast","arguments":r#"{"day":2}"#}}
            ]);
            content.push(json!({"type":"tool_use","id":"call_end","name":"weather","input":{}}));
            content.push(json!({"type":"tool_use","id":"call_b","name":"forecast","input":{"day":2}}));
        }
        assert_eq!(
            chat,
            json!({
                "id":chat["id"],"object":"chat.completion","created":created,"model":requested,
                "choices":[{"index":0,"message":message,
                    "finish_reason":if with_items { "tool_calls" } else { "stop" }}],
                "usage":{"prompt_tokens":4,"completion_tokens":3,"total_tokens":7}
            })
        );
        let claude = translate_collected_responses(RequestFormat::Claude, &buffered, requested);
        assert_response_id(claude["id"].as_str().unwrap());
        assert_eq!(
            claude,
            json!({
                "id":claude["id"],"type":"message","role":"assistant","model":requested,
                "content":content,"stop_reason":if with_items { "tool_use" } else { "end_turn" },
                "stop_sequence":null,"usage":{"input_tokens":4,"output_tokens":3}
            })
        );
    }
    for (label, done, final_output, expected) in [
        (
            "tool-missing-in-completed",
            vec![(1, tool)],
            json!([first]),
            json!([{"type":"message","content":[],"role":"assistant"}, tool]),
        ),
        ("completed-only", vec![], json!([first, tool]), json!([])),
        (
            "messages-reasoning",
            messages.as_array().unwrap().iter().enumerate().collect(),
            messages.clone(),
            messages.clone(),
        ),
        (
            "parallel",
            vec![(1, &other), (0, tool)],
            json!([tool, other]),
            json!([tool, other]),
        ),
        (
            "repeat-id",
            vec![(0, tool), (1, &other), (0, &changed)],
            json!([changed, other]),
            json!([changed, other]),
        ),
        (
            "repeat-call-id",
            vec![(0, tool), (1, &same_call)],
            json!([]),
            json!([tool, same_call]),
        ),
        (
            "repeat-item-id",
            vec![(0, tool), (1, &same_item)],
            json!([]),
            json!([tool, same_item]),
        ),
    ] {
        let mut collector = ChatCollector::for_target(RequestFormat::Responses);
        let mut chat = ChatStream::between(
            RequestFormat::OpenAi,
            RequestFormat::Responses,
            &json!({"stream":true}),
        );
        let mut output = String::new();
        for (index, item) in done {
            let event = json!({"type":"response.output_item.done","output_index":index,"item":item});
            let frame = format!("event: response.output_item.done\ndata: {event}\n\n");
            collector.push(frame.as_bytes());
            output.push_str(&chat.push(frame.as_bytes()));
        }
        let mut terminal = completed.clone();
        terminal["response"]["output"] = final_output;
        terminal["response"]["model"] = json!(upstream);
        let direct = &terminal["response"];
        assert_eq!(
            translate_response_between(RequestFormat::Gemini, RequestFormat::Responses, direct.clone()),
            *direct,
            "{label}"
        );
        let frame = format!("event: response.completed\ndata: {terminal}\n\n");
        collector.push(frame.as_bytes());
        output.push_str(&chat.push(frame.as_bytes()));
        output.push_str(&chat.finish());
        assert!(chat.is_done(), "{label}");
        let mut frames = output.split_terminator("\n\n").map(|frame| {
            serde_json::from_str::<Value>(frame.strip_prefix("data: ").unwrap()).unwrap()
        });
        // Without added, only the first arriving call emits arguments, with no ID or name.
        let arguments = match label {
            "completed-only" | "messages-reasoning" => None,
            "parallel" => Some(r#"{"day":2}"#),
            _ => Some("{}"),
        };
        if let Some(arguments) = arguments {
            let chunk = frames.next().unwrap();
            assert_eq!(
                chunk["choices"],
                json!([{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":arguments}}]},"finish_reason":null}]),
                "{label}"
            );
            assert!(chunk.get("usage").is_none(), "{label}");
        }
        let stop = frames.next().unwrap();
        assert_eq!(stop["choices"], json!([{"index":0,"delta":{},"finish_reason":"stop"}]), "{label}");
        assert_eq!(
            stop["usage"],
            json!({"prompt_tokens":2004,"completion_tokens":3,"total_tokens":2007}),
            "{label}"
        );
        assert_eq!(frames.next(), None, "{label}");
        let buffered = collector.finish(requested).unwrap();
        assert_eq!(buffered["status"], "completed", "{label}");
        assert_eq!(buffered["output"], expected, "{label}");
        assert_eq!(buffered["usage"], completed["response"]["usage"], "{label}");
        match label {
            "completed-only" => assert_gemini(&buffered, ""),
            "messages-reasoning" => assert_gemini(&buffered, "nắng"),
            _ => {}
        }
    }
    for terminal in [None, Some(&completed)] {
        for ending in ["", "data: [DONE]\n\n"] {
            let mut raw = format!("event: response.output_text.delta\ndata: {delta}\n\n");
            if let Some(event) = terminal {
                raw.push_str(&format!("event: response.completed\ndata: {event}\n\n"));
            }
            raw.push_str(ending);
            let mut collector = ChatCollector::for_target(RequestFormat::Responses);
            collector.push(raw.as_bytes());
            let buffered = collector.finish("synthetic").unwrap();
            // Only output_item.done contributes items to the Node JSON collector.
            assert_eq!(buffered["output"], json!([]));
            if terminal.is_some() {
                assert_eq!(buffered["status"], "completed");
                assert_eq!(buffered["usage"], completed["response"]["usage"]);
            } else {
                assert_eq!(buffered["status"], "in_progress");
            }

            let stream_frames = |source| {
                let mut stream = ChatStream::between(
                    source,
                    RequestFormat::Responses,
                    &json!({"stream":true}),
                );
                let mut output = stream.push(raw.as_bytes());
                output.push_str(&stream.finish());
                assert!(stream.is_done());
                assert!(stream.finish().is_empty());
                output
            };
            let native = stream_frames(RequestFormat::Responses);
            let mut frames = native.split_terminator("\n\n");
            let first = frames.next().unwrap().strip_prefix("event: response.output_text.delta\ndata: ").unwrap();
            assert_eq!(serde_json::from_str::<Value>(first).unwrap()["delta"], "mưa");
            let (kind, data) = frames.next().unwrap().split_once("\ndata: ").unwrap();
            let payload: Value = serde_json::from_str(data).unwrap();
            if let Some(event) = terminal {
                assert_eq!(kind, "event: response.completed");
                assert_eq!(payload["response"]["output"], event["response"]["output"]);
            } else {
                assert_eq!(kind, "event: response.failed");
                assert_eq!(payload["type"], "response.failed");
                assert_eq!(payload["response"]["status"], "failed");
                assert_eq!(payload["response"]["error"]["code"], "stream_disconnected");
            }
            assert_eq!(frames.next(), Some("data: [DONE]"));
            assert_eq!(frames.next(), None);

            let chat = stream_frames(RequestFormat::OpenAi);
            // Node's Responses-to-Chat SSE transform ends at stop, even with upstream [DONE].
            let chunks: Vec<Value> = chat
                .split_terminator("\n\n")
                .map(|frame| {
                    assert_ne!(frame, "data: [DONE]");
                    serde_json::from_str(frame.strip_prefix("data: ").unwrap()).unwrap()
                })
                .collect();
            assert_eq!(chunks.len(), 2);
            assert!(chunks[0].get("usage").is_none());
            if terminal.is_some() {
                assert_eq!(
                    chunks[1]["usage"],
                    json!({"prompt_tokens":2004,"completion_tokens":3,"total_tokens":2007})
                );
            } else {
                assert!(chunks[1].get("usage").is_none());
            }
            let first = &chunks[0]["choices"][0];
            let last = &chunks[1]["choices"][0];
            assert_eq!(first["delta"]["content"], "mưa");
            assert!(first["finish_reason"].is_null());
            assert!(first["delta"]["tool_calls"].is_null());
            assert_eq!(last["delta"], json!({}));
            assert_eq!(last["finish_reason"], "stop");
        }
    }

    for kind in ["response.done", "response.incomplete"] {
        for with_usage in [true, false] {
            let mut terminal = completed.clone();
            terminal["type"] = json!(kind);
            let response = &mut terminal["response"];
            if kind == "response.incomplete" {
                response["status"] = json!("incomplete");
                response["incomplete_details"] = json!({"reason":"max_output_tokens"});
            }
            if !with_usage {
                response.as_object_mut().unwrap().remove("usage");
            }
            for with_delta in [true, false] {
                let mut raw = String::new();
                if with_delta {
                    raw.push_str(&format!("event: response.output_text.delta\ndata: {delta}\n\n"));
                }
                raw.push_str(&format!("event: {kind}\ndata: {terminal}\n\n"));
                let mut chat = ChatStream::between(
                    RequestFormat::OpenAi,
                    RequestFormat::Responses,
                    &json!({"stream":true}),
                );
                let mut output = chat.push(raw.as_bytes());
                output.push_str(&chat.finish());
                assert!(chat.is_done());
                assert!(chat.finish().is_empty());
                let mut frames = output.split_terminator("\n\n").map(|frame| {
                    serde_json::from_str::<Value>(frame.strip_prefix("data: ").unwrap()).unwrap()
                });
                if with_delta {
                    let first = frames.next().unwrap();
                    assert_eq!(
                        first["choices"],
                        json!([{"index":0,"delta":{"content":"mưa"},"finish_reason":null}])
                    );
                    assert!(first.get("usage").is_none());
                }
                let stop = frames.next().unwrap();
                assert_eq!(stop["choices"], json!([{"index":0,"delta":{},"finish_reason":"stop"}]));
                if kind == "response.done" && with_usage {
                    assert_eq!(
                        stop["usage"],
                        json!({"prompt_tokens":2004,"completion_tokens":3,"total_tokens":2007})
                    );
                } else {
                    assert!(stop.get("usage").is_none());
                }
                assert_eq!(frames.next(), None, "{kind} delta={with_delta} usage={with_usage}");
            }
        }
    }
}
