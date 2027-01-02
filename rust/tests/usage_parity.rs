use router9::{
    db,
    open_sse::{transformer::ChatStream, utils::input_tokens},
};
use serde_json::{Value, json};

// Frozen Node results-zotq43um observations; no sandbox dependency at runtime.
async fn check_case(case: &str, input: Value, expected: Value) {
    let body = &input["body"];
    assert_eq!(json!(input_tokens(body)), expected["input"], "{case}");
    let mut stream = if body.is_null() {
        ChatStream::default()
    } else {
        ChatStream::new(body)
    };
    let mut finish = json!({"choices":[{"delta":{"content":"a"},"finish_reason":"stop"}]});
    let priced = input["details"].is_array();
    if priced {
        finish["usage"] = json!({
            "prompt_tokens":10, "completion_tokens":2,
            "prompt_tokens_details":{"cached_tokens":input["details"][0]},
            "completion_tokens_details":{"reasoning_tokens":input["details"][1]}
        });
    }
    let mut output = stream.push(format!("data: {finish}\n\n").as_bytes());
    if input["late"] == true {
        output.push_str(&stream.push(
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":1}}\n\n",
        ));
    }
    let done = "data: [DONE]\n\n".repeat(input["done"].as_u64().unwrap() as usize);
    output.push_str(&stream.push(done.as_bytes()));
    assert!(stream.is_done(), "{case}");
    assert!(stream.finish().is_empty(), "{case}");
    let mut frames = output.split_terminator("\n\n");
    for usage in expected["wire"].as_array().unwrap() {
        let data = frames.next().unwrap().strip_prefix("data: ").unwrap();
        let frame: Value = serde_json::from_str(data).unwrap();
        assert_eq!(&frame["usage"], usage, "{case}");
    }
    assert_eq!(frames.next(), Some("data: [DONE]"), "{case}");
    assert_eq!(frames.next(), None, "{case}");
    let snapshot = stream.usage().unwrap();
    assert_eq!(snapshot, &expected["final"], "{case}");

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    if priced {
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
            .bind(r#"{"demo":{"input":2,"output":3,"cached":1,"reasoning":4}}"#)
            .execute(&pool)
            .await
            .unwrap();
    }
    // Usage::record is private; feed the real snapshot directly, not the Node stored fixture.
    let model = if priced { "demo" } else { "ok" };
    let entry = json!({
        "provider":"example", "model":model, "connectionId":"test",
        "endpoint":"/v1/chat/completions", "tokens":snapshot
    });
    assert!(db::save_request_usage(&pool, &entry).await.unwrap(), "{case}");
    let rows: Vec<(i64, i64, String, f64)> = sqlx::query_as(
        "SELECT promptTokens, completionTokens, tokens, cost FROM usageHistory",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    pool.close().await;
    assert_eq!(rows.len(), 1, "{case}");
    let (prompt, completion, raw, cost) = &rows[0];
    let stored = &expected["stored"];
    assert_eq!(json!(prompt), stored["prompt_tokens"], "{case}");
    assert_eq!(json!(completion), stored["completion_tokens"], "{case}");
    let tokens: Value = serde_json::from_str(raw).unwrap();
    assert_eq!(&tokens, snapshot, "{case}");
    for (key, value) in stored.as_object().unwrap() {
        if let Some(actual) = tokens.get(key) {
            assert_eq!(actual, value, "{case}: {key}");
        }
    }
    let usd = expected["cost"].as_f64().unwrap();
    assert!((*cost - usd).abs() < 1e-15, "{case}: {cost} != {usd}");
}

#[tokio::test]
async fn node_usage_default() {
    check_case(
        "usage-default",
        json!({"body":null,"done":2,"late":true,"details":null}),
        json!({
            "input": 0,
            "wire": [{"prompt_tokens":2000,"completion_tokens":1,"total_tokens":2001,"estimated":true},{"prompt_tokens":8,"completion_tokens":1}],
            "final": {"prompt_tokens":2000,"completion_tokens":1,"total_tokens":2001,"estimated":true},
            "stored": {"prompt_tokens":2000,"completion_tokens":1,"total_tokens":2001,"cached_tokens":0,"cache_creation_input_tokens":0},
            "cost": 0
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_request() {
    check_case(
        "usage-request",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":true,"details":null}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"estimated":true},{"prompt_tokens":8,"completion_tokens":1}],
            "final": {"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"estimated":true},
            "stored": {"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"cached_tokens":0,"cache_creation_input_tokens":0},
            "cost": 0
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_no_trailer() {
    check_case(
        "usage-no-trailer",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":false,"details":null}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"estimated":true}],
            "final": {"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"estimated":true},
            "stored": {"prompt_tokens":2007,"completion_tokens":1,"total_tokens":2008,"cached_tokens":0,"cache_creation_input_tokens":0},
            "cost": 0
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_empty_body() {
    check_case(
        "usage-empty-body",
        json!({"body":{},"done":1,"late":false,"details":null}),
        json!({
            "input": 1,
            "wire": [{"prompt_tokens":2001,"completion_tokens":1,"total_tokens":2002,"estimated":true}],
            "final": {"prompt_tokens":2001,"completion_tokens":1,"total_tokens":2002,"estimated":true},
            "stored": {"prompt_tokens":2001,"completion_tokens":1,"total_tokens":2002,"cached_tokens":0,"cache_creation_input_tokens":0},
            "cost": 0
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_zero() {
    check_case(
        "usage-zero",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":false,"details":[0,0]}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2010,"completion_tokens":2,"total_tokens":2012,"reasoning_tokens":0,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}],
            "final": {"prompt_tokens":10,"completion_tokens":2,"reasoning_tokens":0,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}},
            "stored": {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cached_tokens":0,"cache_creation_input_tokens":0},
            "cost": 2.6e-05
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_mixed() {
    check_case(
        "usage-mixed",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":false,"details":[4,1]}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2010,"completion_tokens":2,"total_tokens":2012,"cached_tokens":4,"reasoning_tokens":1,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":1}}],
            "final": {"prompt_tokens":10,"completion_tokens":2,"cached_tokens":4,"reasoning_tokens":1,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":1}},
            "stored": {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cached_tokens":4,"cache_creation_input_tokens":0,"reasoning_tokens":1},
            "cost": 2.6e-05
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_full() {
    check_case(
        "usage-full",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":false,"details":[10,2]}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2010,"completion_tokens":2,"total_tokens":2012,"cached_tokens":10,"reasoning_tokens":2,"prompt_tokens_details":{"cached_tokens":10},"completion_tokens_details":{"reasoning_tokens":2}}],
            "final": {"prompt_tokens":10,"completion_tokens":2,"cached_tokens":10,"reasoning_tokens":2,"prompt_tokens_details":{"cached_tokens":10},"completion_tokens_details":{"reasoning_tokens":2}},
            "stored": {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cached_tokens":10,"cache_creation_input_tokens":0,"reasoning_tokens":2},
            "cost": 2.4e-05
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_over() {
    check_case(
        "usage-over",
        json!({"body":{"model":"ok","stream":true},"done":1,"late":false,"details":[11,3]}),
        json!({
            "input": 7,
            "wire": [{"prompt_tokens":2010,"completion_tokens":2,"total_tokens":2012,"cached_tokens":11,"reasoning_tokens":3,"prompt_tokens_details":{"cached_tokens":11},"completion_tokens_details":{"reasoning_tokens":3}}],
            "final": {"prompt_tokens":10,"completion_tokens":2,"cached_tokens":11,"reasoning_tokens":3,"prompt_tokens_details":{"cached_tokens":11},"completion_tokens_details":{"reasoning_tokens":3}},
            "stored": {"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"cached_tokens":11,"cache_creation_input_tokens":0,"reasoning_tokens":3},
            "cost": 2.9e-05
        }),
    )
    .await;
}

#[tokio::test]
async fn node_usage_midnight_filters_and_ties() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireLogin": false}))
        .await
        .unwrap();
    let midnight = "2024-03-01T00:00:00.000Z";
    for (id, timestamp) in [
        ("z", midnight),
        ("before", "2024-02-29T23:59:59.999Z"),
        ("after", "2024-03-01T00:00:00.001Z"),
        ("a", midnight),
    ] {
        sqlx::query("INSERT INTO usageHistory(timestamp,model,tokens) VALUES(?,?,'{}')")
            .bind(timestamp)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        let data = json!({"id":id,"timestamp":timestamp,"tokens":{},"latency":{}});
        sqlx::query("INSERT INTO requestDetails(id,timestamp,data) VALUES(?,?,?)")
            .bind(id)
            .bind(timestamp)
            .bind(data.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }

    let start = "2024-02-29T24:00Z";
    let end = "2024-02-29T24:00:00.000Z";
    for (filter, expected) in [
        (json!({"startDate":start}), json!(["z", "after", "a"])),
        (json!({"endDate":end}), json!(["z", "before", "a"])),
        (json!({"startDate":start,"endDate":end}), json!(["z", "a"])),
    ] {
        let rows = db::get_usage_history(&pool, &filter).await.unwrap();
        let models: Vec<_> = rows.iter().map(|row| &row["model"]).collect();
        assert_eq!(json!(models), expected, "{filter}");
    }
    for invalid in ["2024-02-29T24:01Z", "2024-02-29T24:00:00.001Z"] {
        let filter = json!({"startDate":invalid});
        assert!(db::get_usage_history(&pool, &filter).await.is_err());
    }

    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let app = router9::api::router(state);
    // Node orders details by timestamp alone, unlike history's explicit id ASC.
    let mut ids = Vec::new();
    for page in 1_i64..=2 {
        let raw: String = sqlx::query_scalar(
            "SELECT data FROM requestDetails WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp DESC LIMIT ? OFFSET ?",
        )
        .bind(midnight)
        .bind(midnight)
        .bind(1_i64)
        .bind(page - 1)
        .fetch_one(&pool)
        .await
        .unwrap();
        let record: Value = serde_json::from_str(&raw).unwrap();
        let id = record["id"].as_str().unwrap();
        ids.push(id.to_owned());
        let path = format!(
            "/api/usage/request-details?startDate={start}&endDate={end}&pageSize=1&page={page}"
        );
        let request = Request::builder().uri(path).body(Body::empty()).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
        let actual: Value = serde_json::from_slice(&bytes).unwrap();
        let expected = json!({
            "details":[{"id":id,"timestamp":midnight,"tokens":{},"latency":{}}],
            "pagination":{"page":page,"pageSize":1,"totalItems":2,"totalPages":2,
                          "hasNext":page == 1,"hasPrev":page == 2}
        });
        assert_eq!(actual, expected, "page {page}");
    }
    ids.sort_unstable();
    assert_eq!(ids, ["a", "z"]);
    drop(app);

    use chrono::{Duration, Local, SecondsFormat, TimeZone};
    let boundary = Local.with_ymd_and_hms(2025, 1, 2, 0, 0, 0).single().unwrap().to_utc();
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
        .bind(r#"{"demo":{"input":2,"output":3}}"#)
        .execute(&pool)
        .await
        .unwrap();
    for (offset_ms, prompt) in [(-1, 3), (0, 5), (1, 7)] {
        let at = boundary + Duration::milliseconds(offset_ms);
        let entry = json!({
            "timestamp":at.to_rfc3339_opts(SecondsFormat::Millis, true),
            "provider":"example", "model":"demo", "cost":999,
            "tokens":{"prompt_tokens":prompt,"completion_tokens":2}
        });
        assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    }
    pool.close().await;

    let pool = db::open(dir.path()).await.unwrap();
    let days: Vec<(String, String)> = sqlx::query_as("SELECT dateKey,data FROM usageDaily ORDER BY dateKey")
        .fetch_all(&pool)
        .await
        .unwrap();
    let expected = [("2025-01-01", 1, 0.000012), ("2025-01-02", 2, 0.000036)];
    assert_eq!(days.len(), expected.len());
    for ((date, raw), (day, requests, cost)) in days.iter().zip(expected) {
        assert_eq!(date, day);
        let summary: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(summary["requests"], requests, "{day}");
        let actual = summary["cost"].as_f64().unwrap();
        assert!((actual - cost).abs() < 1e-15, "{day}: {actual} != {cost}");
    }
    pool.close().await;
}

#[tokio::test]
async fn node_daily_usage_api_after_sqlite_reopen() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use tower::ServiceExt;

    const TZ: &str = "Asia/Ho_Chi_Minh";
    if std::env::var("TZ").as_deref() != Ok(TZ) {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "node_daily_usage_api_after_sqlite_reopen"])
            .env("TZ", TZ)
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }

    let samples = [
        ("2026-01-02T12:00:00.000Z", "2026-01-02", "offline", "probe", 1, 0),
        ("2026-01-04T16:59:59.999Z", "2026-01-04", "example", "demo", 1, 22),
        ("2026-01-04T17:00:00.001Z", "2026-01-05", "example", "demo", 2, 44),
    ];
    let entries = samples.map(|(timestamp, _, provider, model, factor, _)| json!({
        "timestamp":timestamp, "provider":provider, "model":model,
        "connectionId":"sample", "endpoint":"/v1/chat/completions",
        "tokens":{"prompt_tokens":10*factor,"completion_tokens":2*factor,"cached_tokens":4*factor}
    }));
    let check_cost = |value: &Value, micros: i32, label: &str| {
        let actual = value.as_f64().unwrap() * 1e6;
        if micros == 0 {
            assert_eq!(actual, 0.0, "{label}");
        } else {
            assert!((actual - f64::from(micros)).abs() < 1e-10, "{label}: {actual}");
        }
    };
    let check_totals = |row: &Value, requests: i32, factor: i32, micros: i32, label: &str| {
        assert_eq!(row["requests"], requests, "{label}");
        assert_eq!(row["promptTokens"], 10 * factor, "{label}");
        assert_eq!(row["completionTokens"], 2 * factor, "{label}");
        assert_eq!(row["cachedTokens"], 4 * factor, "{label}");
        check_cost(&row["cost"], micros, label);
    };

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let counts = "SELECT (SELECT COUNT(*) FROM usageDaily),
        COALESCE((SELECT CAST(value AS INTEGER) FROM _meta WHERE key='totalRequestsLifetime'),0),
        (SELECT COUNT(*) FROM providerConnections)";
    assert!(db::get_usage_history(&pool, &json!({})).await.unwrap().is_empty());
    let initial: (i64, i64, i64) = sqlx::query_as(counts).fetch_one(&pool).await.unwrap();
    assert_eq!(initial, (0, 0, 0));
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
        .bind(r#"{"demo":{"input":2,"output":3,"cached":1}}"#)
        .execute(&pool)
        .await
        .unwrap();
    for entry in &entries {
        assert!(db::save_request_usage(&pool, entry).await.unwrap());
    }
    // results-hz1t1uja has identical usage-write and usage-reopen snapshots.
    let mut pool = pool;
    for phase in ["usage-write", "usage-reopen"] {
        if phase == "usage-reopen" {
            db::close(&pool).await;
            pool = db::open(dir.path()).await.unwrap();
        }
        let stored: (i64, i64, i64) = sqlx::query_as(counts).fetch_one(&pool).await.unwrap();
        assert_eq!(stored, (3, 3, 0), "{phase}");
        let history = db::get_usage_history(&pool, &json!({})).await.unwrap();
        assert_eq!(history.len(), samples.len());
        let days: Vec<(String, String)> =
            sqlx::query_as("SELECT dateKey,data FROM usageDaily ORDER BY dateKey")
                .fetch_all(&pool)
                .await
                .unwrap();
        for (i, (_, date, provider, model, factor, micros)) in samples.into_iter().enumerate() {
            let label = format!("{phase} {date}");
            let mut expected = entries[i].clone();
            expected["status"] = json!("ok");
            expected["apiKeyMasked"] = Value::Null;
            check_cost(&history[i]["cost"], micros, &label);
            expected["cost"] = history[i]["cost"].clone();
            assert_eq!(history[i], expected, "{label}");
            assert_eq!(days[i].0, date, "{phase}");
            let day: Value = serde_json::from_str(&days[i].1).unwrap();
            assert_eq!(day.as_object().unwrap().len(), 10, "{label}");
            check_totals(&day, 1, factor, micros, &label);
            assert_eq!(day["byProvider"].as_object().unwrap().len(), 1);
            assert_eq!(day["byProvider"][provider].as_object().unwrap().len(), 5, "{label}");
            check_totals(&day["byProvider"][provider], 1, factor, micros, &label);
            let model_key = format!("{model}|{provider}");
            let endpoint = entries[i]["endpoint"].as_str().unwrap();
            let endpoint_key = format!("{endpoint}|{model_key}");
            // Node uses local-no-key for absent keys; the capture redacts this prefix.
            let api_key = format!("local-no-key|{model_key}");
            for (group, key) in [
                ("byModel", model_key.as_str()),
                ("byAccount", "sample"),
                ("byApiKey", api_key.as_str()),
                ("byEndpoint", endpoint_key.as_str()),
            ] {
                let rows = day[group].as_object().unwrap();
                assert_eq!(rows.len(), 1, "{label} {group}");
                let row = &rows[key];
                let fields = if matches!(group, "byEndpoint" | "byApiKey") { 8 } else { 7 };
                assert_eq!(row.as_object().unwrap().len(), fields, "{label} {group}");
                if group == "byApiKey" {
                    assert_eq!(row.get("apiKey"), Some(&Value::Null), "{label} {group}");
                } else if group == "byEndpoint" {
                    assert!(row["endpoint"] == endpoint, "{label} {group}");
                }
                assert_eq!(row["rawModel"], model, "{label} {group}");
                assert_eq!(row["provider"], provider, "{label} {group}");
                check_totals(row, 1, factor, micros, &format!("{label} {group}"));
            }
        }
    }
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    for route in ["stats?period=all", "history", "chart?period=all"] {
        let request = Request::get(format!("/api/usage/{route}"))
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200, "{route}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if route.starts_with("chart?") {
            // Cached input is already included in prompt tokens.
            for (index, requests, tokens, micros) in [(0, 1, 12, 0), (1, 0, 0, 0), (2, 1, 12, 22), (3, 1, 24, 44)] {
                assert_eq!(body[index]["requests"], requests);
                assert_eq!(body[index]["tokens"], tokens);
                check_cost(&body[index]["cost"], micros, route);
            }
            continue;
        }
        assert_eq!(body["totalRequests"], 3, "{route}");
        assert_eq!(body["totalPromptTokens"], 40, "{route}");
        assert_eq!(body["totalCompletionTokens"], 8, "{route}");
        assert_eq!(body["totalCachedTokens"], 16, "{route}");
        check_cost(&body["totalCost"], 66, route);
        for group in ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"] {
            let rows = body[group].as_object().unwrap();
            assert_eq!(rows.len(), 2, "{route} {group}");
            for (latest, requests, factor, micros) in [(samples[0], 1, 1, 0), (samples[2], 2, 3, 66)] {
                let (_, date, provider, model, _, _) = latest;
                let row = if group == "byProvider" {
                    &rows[provider]
                } else if group == "byApiKey" {
                    let key = format!("local-no-key|{model}|{provider}");
                    let row = &rows[key.as_str()];
                    assert_eq!(row["provider"], provider, "{route} {key}");
                    assert_eq!(row["rawModel"], model, "{route} {key}");
                    assert_eq!(row["lastUsed"], date, "{route} {key}");
                    row
                } else {
                    rows.values().find(|row| row["provider"] == provider).unwrap()
                };
                check_totals(row, requests, factor, micros, &format!("{route} {group} {provider}"));
            }
        }
    }
    drop(app);

    async fn snapshot(pool: &sqlx::SqlitePool, counts: &str) -> (
        Vec<Value>, Vec<(String, String)>, (i64, i64, i64),
    ) {
        let integrity: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_all(pool).await.unwrap();
        assert_eq!(integrity, ["ok"]);
        assert!(sqlx::query("PRAGMA foreign_key_check").fetch_optional(pool).await.unwrap().is_none());
        let history = db::get_usage_history(pool, &json!({})).await.unwrap();
        let days = sqlx::query_as("SELECT dateKey,data FROM usageDaily ORDER BY dateKey")
            .fetch_all(pool).await.unwrap();
        let totals = sqlx::query_as(counts).fetch_one(pool).await.unwrap();
        (history, days, totals)
    }

    // Exercise the copy contract against the measured source, not a frozen Node result.
    let baseline = snapshot(&pool, counts).await;
    db::close(&pool).await;
    let source = dir.path().join("db/data.sqlite");
    let source_bytes = std::fs::read(&source).unwrap();
    let copy = tempfile::tempdir().unwrap();
    std::fs::create_dir(copy.path().join("db")).unwrap();
    std::fs::copy(&source, copy.path().join("db/data.sqlite")).unwrap();
    let pool = db::open(copy.path()).await.unwrap();
    assert_eq!(snapshot(&pool, counts).await, baseline, "usage-copy");

    let factor = 3;
    let mut extra = entries[1].clone();
    extra["timestamp"] = json!("2026-01-06T12:00:00.000Z");
    extra["tokens"] = json!({
        "prompt_tokens":10*factor,"completion_tokens":2*factor,"cached_tokens":4*factor
    });
    assert!(db::save_request_usage(&pool, &extra).await.unwrap());
    let written = snapshot(&pool, counts).await;
    let (history, days, totals) = &written;
    assert_eq!(*totals, (baseline.2.0 + 1, baseline.2.1 + 1, baseline.2.2));
    let (last, previous) = history.split_last().unwrap();
    assert_eq!(previous, baseline.0.as_slice());
    let micros = samples[1].5 * factor;
    check_cost(&last["cost"], micros, "usage-copy");
    let mut expected = baseline.0[1].clone();
    expected["timestamp"] = extra["timestamp"].clone();
    expected["tokens"] = extra["tokens"].clone();
    expected["cost"] = last["cost"].clone();
    assert_eq!(last, &expected);
    // The source was closed before copying; this does not exercise live WAL recovery.
    let check_copy_day = |days: &[(String, String)], phase: &str| {
        let ((date, raw), previous) = days.split_last().unwrap();
        assert_eq!(previous, baseline.1.as_slice(), "{phase}");
        assert_eq!(date, "2026-01-06", "{phase}");
        let day: Value = serde_json::from_str(raw).unwrap();
        check_totals(&day, 1, factor, micros, phase);
        for (group, key) in [
            ("byProvider", "example"),
            ("byModel", "demo|example"),
            ("byAccount", "sample"),
            ("byApiKey", "local-no-key|demo|example"),
            ("byEndpoint", "/v1/chat/completions|demo|example"),
        ] {
            let rows = day[group].as_object().unwrap();
            assert_eq!(rows.len(), 1, "{phase} {group}");
            let row = rows.get(key).unwrap_or_else(|| panic!("{phase} {group}: missing {key}"));
            check_totals(row, 1, factor, micros, &format!("{phase} {group} {key}"));
        }
    };
    check_copy_day(days, "usage-copy-write");
    assert!(!db::save_request_usage(&pool, &extra).await.unwrap());
    assert_eq!(snapshot(&pool, counts).await, written, "duplicate");
    db::close(&pool).await;

    let pool = db::open(copy.path()).await.unwrap();
    let reopened = snapshot(&pool, counts).await;
    check_copy_day(&reopened.1, "usage-copy-reopen");
    assert_eq!(reopened, written, "usage-copy-reopen");
    assert!(!db::save_request_usage(&pool, &extra).await.unwrap());
    assert_eq!(snapshot(&pool, counts).await, written, "replayed after reopen");
    db::close(&pool).await;
    assert_eq!(std::fs::read(&source).unwrap(), source_bytes);
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!dir.path().join(format!("db/data.sqlite{suffix}")).try_exists().unwrap());
    }
}

#[tokio::test]
async fn usage_api_prices_cache_reads_and_writes_after_reopen() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let prices = json!({"demo":{
        "input":2, "output":3, "cached":1, "cache_creation":5, "cache_creation_1h":7
    }});
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('pricing','example',?)")
        .bind(prices.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let entry = json!({
        "provider":"example", "model":"demo", "cost":999,
        "connectionId":"sample", "endpoint":"/v1/chat/completions",
        "tokens":{
            "prompt_tokens":20, "completion_tokens":6, "cache_read_input_tokens":4,
            "cache_creation_input_tokens":5, "cache_creation_1h_input_tokens":2
        }
    });
    assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    pool.close().await;

    let pool = db::open(dir.path()).await.unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    // Microdollars: 11×2 regular + 4×1 read + 3×5 short write + 2×7 hour write + 6×3 output.
    let check_cost = |value: &Value, label: &str| {
        let usd = value.as_f64().unwrap();
        assert!((usd - 0.000073).abs() < 1e-15, "{label}: {usd}");
    };
    let (timestamp, date): (String, String) =
        sqlx::query_as("SELECT timestamp, dateKey FROM usageHistory CROSS JOIN usageDaily")
            .fetch_one(&pool)
            .await
            .unwrap();
    for route in ["stats?period=24h", "stats?period=all", "history", "chart?period=all"] {
        let request = Request::get(format!("/api/usage/{route}"))
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200, "{route}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if route.starts_with("chart?") {
            assert_eq!(body[0]["tokens"], 26);
            check_cost(&body[0]["cost"], route);
            continue;
        }
        assert_eq!(body["totalRequests"], 1, "{route}");
        assert_eq!(body["totalCachedTokens"], 4, "{route}");
        check_cost(&body["totalCost"], route);
        // History overlays use the bare local key, so daily buckets keep their local date.
        let (bucket, last_used) = if route == "stats?period=24h" {
            ("local-no-key", timestamp.as_str())
        } else {
            ("local-no-key|demo|example", date.as_str())
        };
        let local = &body["byApiKey"][bucket];
        assert_eq!(local["apiKeyKey"], "local-no-key", "{route}");
        assert_eq!(local.get("apiKeyMasked"), Some(&Value::Null), "{route}");
        assert_eq!(local["keyName"], "Local (No API Key)", "{route}");
        assert_eq!(local["lastUsed"], last_used, "{route}");
        for group in ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"] {
            let rows = body[group].as_object().unwrap();
            assert_eq!(rows.len(), 1, "{route} {group}");
            check_cost(&rows.values().next().unwrap()["cost"], &format!("{route} {group}"));
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn usage_stats_and_history_keep_prices_at_write_time() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use chrono::{Duration, SecondsFormat, Utc};
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let now = Utc::now();
    for (account, minutes, rate) in [("before", 10, 1), ("after", 5, 2)] {
        let prices = json!({"example":{"demo":{
            "input":2 * rate, "output":3 * rate, "cached":rate, "reasoning":4 * rate
        }}});
        let request = Request::patch("/api/pricing")
            .header("cookie", cookie.as_str())
            .header("content-type", "application/json")
            .body(Body::from(prices.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200, "pricing {account}");
        let at = now - Duration::minutes(minutes);
        let entry = json!({
            "timestamp":at.to_rfc3339_opts(SecondsFormat::Millis, true),
            "provider":"example", "model":"demo", "connectionId":account,
            "endpoint":"/v1/chat/completions", "cost":999,
            "tokens":{"prompt_tokens":10,"completion_tokens":2,"cached_tokens":4,"reasoning_tokens":1}
        });
        assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    }

    // Microdollars: 6×2 regular + 4×1 cached + 2×3 output + 1×4 reasoning, then double.
    for route in ["stats?period=24h", "stats?period=all", "history"] {
        let request = Request::get(format!("/api/usage/{route}"))
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200, "{route}");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["totalRequests"], 2, "{route}");
        let total = body["totalCost"].as_f64().unwrap();
        assert!((total - 0.000078).abs() < 1e-15, "{route}: {total}");
        let accounts = body["byAccount"].as_object().unwrap();
        assert_eq!(accounts.len(), 2, "{route}");
        for (id, expected) in [("before", 0.000026), ("after", 0.000052)] {
            let row = accounts.values().find(|row| row["connectionId"] == id).unwrap();
            assert_eq!(row["requests"], 1, "{route} {id}");
            let cost = row["cost"].as_f64().unwrap();
            assert!((cost - expected).abs() < 1e-15, "{route} {id}: {cost}");
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn usage_daily_matches_provider_totals_and_chart_day_counters() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use chrono::{Days, Duration, Local, SecondsFormat, Utc};
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);
    let fetch = |route: &str, status: u16| {
        let path = format!("/api/usage/{route}");
        let request = Request::get(&path)
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            assert_eq!(response.status(), status, "{path}");
            let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        }
    };

    let at = Utc::now() - Duration::hours(1);
    let mut entry = json!({
        "timestamp":at.to_rfc3339_opts(SecondsFormat::Millis, true), "model":"demo",
        "tokens":{"prompt_tokens":7,"completion_tokens":2}
    });
    assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    entry["provider"] = json!("example");
    assert!(db::save_request_usage(&pool, &entry).await.unwrap());

    // Legacy summaries survive even when the corresponding history is gone.
    let old_day = (at.with_timezone(&Local).date_naive() - Days::new(3)).to_string();
    let legacy = json!({
        "promptTokens":31,"completionTokens":6,"cost":0.25,
        "byProvider":{"example":{"requests":2},"other":{"requests":3}}
    });
    sqlx::query("INSERT INTO usageDaily(dateKey,data) VALUES(?,?)")
        .bind(&old_day)
        .bind(legacy.to_string())
        .execute(&pool)
        .await
        .unwrap();

    for route in ["stats?period=24h", "stats?period=all", "history"] {
        let stats = fetch(route, 200).await;
        let raw = route == "stats?period=24h";
        // Raw history groups null providers; daily reports sum only named providers.
        assert_eq!(stats["totalRequests"], if raw { 2 } else { 6 }, "{route}");
        assert_eq!(stats["totalPromptTokens"], if raw { 14 } else { 45 }, "{route}");
        assert_eq!(stats["totalCompletionTokens"], if raw { 4 } else { 10 }, "{route}");
        assert_eq!(stats["byModel"]["demo"]["requests"], 1, "{route}");
        let providers = &stats["byProvider"];
        if !raw {
            assert_eq!(providers.as_object().unwrap().len(), 2);
            assert_eq!(providers["other"]["requests"], 3);
        }
        assert_eq!(providers["example"]["requests"], if raw { 1 } else { 3 });
    }
    let chart = fetch("chart?period=all", 200).await;
    // JS charts read the day counter directly, even on legacy days without it.
    assert_eq!(chart[0]["requests"], 0);
    assert_eq!(chart[0]["tokens"], 37);
    assert_eq!(chart[0]["cost"], 0.25);
    assert_eq!(chart[1]["requests"], 0);
    assert_eq!(chart[3]["requests"], 2);
    assert_eq!(chart[3]["tokens"], 18);

    // Stats validate daily groups; charts read only the top-level counters.
    for invalid in ["{", "null", "[]"] {
        sqlx::query("UPDATE usageDaily SET data=? WHERE dateKey=?")
            .bind(invalid)
            .bind(&old_day)
            .execute(&pool)
            .await
            .unwrap();
        for (route, message) in [
            ("stats?period=all", "Failed to fetch usage stats"),
            ("history", "Failed to fetch usage stats"),

        ] {
            assert_eq!(fetch(route, 500).await, json!({"error":message}), "{route}: {invalid}");
        }
        let chart = fetch("chart?period=all", 200).await;
        assert_eq!(chart[0]["requests"], 0);
        assert_eq!(chart[0]["tokens"], 0);
        assert_eq!(chart[0]["cost"].as_f64(), Some(0.0));
        assert_eq!(chart[3]["requests"], 2);
        assert_eq!(chart[3]["tokens"], 18);
    }
    assert_eq!(fetch("stats?period=24h", 200).await["totalRequests"], 2);
    pool.close().await;
}

#[tokio::test]
async fn usage_stats_and_history_isolate_key_ids() {
    check_usage_key_isolation(false).await;
}

#[tokio::test]
async fn usage_stats_and_history_isolate_key_ids_after_sqlite_reopen() {
    check_usage_key_isolation(true).await;
}

async fn check_usage_key_isolation(reopen: bool) {
    use axum::{body::Body, body::to_bytes, http::Request};
    use router9::lib::auth::{AuthState, SESSION_COOKIE};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    const KEY_NAME: &str = "Shared name";
    // On reopen, only the ID distinguishes the two model/provider buckets.
    let second_model = if reopen { "model-a" } else { "model-b" };
    let cases = [("k1", "model-a", 11, 2), ("k2", second_model, 37, 5)];
    for (id, model, prompt, completion) in cases {
        let key = format!("synthetic-private-{id}");
        sqlx::query("INSERT INTO apiKeys(id,name,key,isActive,createdAt) VALUES(?,?,?,1,CURRENT_TIMESTAMP)")
            .bind(id)
            .bind(KEY_NAME)
            .bind(&key)
            .execute(&pool)
            .await
            .unwrap();
        let entry = json!({
            "timestamp":"2025-01-01T00:00:00.000Z", "provider":"example", "model":model,
            "apiKey":key, "connectionId":format!("acct-{id}"), "endpoint":"/v1/chat/completions",
            "tokens":{"prompt_tokens":prompt,"completion_tokens":completion}
        });
        assert!(db::save_request_usage(&pool, &entry).await.unwrap());
    }

    let pool = if reopen {
        pool.close().await;
        db::open(dir.path()).await.unwrap()
    } else {
        pool
    };
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("{SESSION_COOKIE}={}", state.issue());
    let app = router9::api::router(state);

    for route in ["stats?period=all&", "history?", "keys?period=all&", "stream?", "chart?period=today&", "providers?", "logs?", "request-logs?", "request-details?page=1&"] {
        let fetch = |query: &str, status: u16| {
            let path = format!("/api/usage/{route}{query}");
            let request = Request::builder()
                .uri(&path)
                .header("cookie", cookie.as_str())
                .body(Body::empty())
                .unwrap();
            let app = app.clone();
            async move {
                let response = app.oneshot(request).await.unwrap();
                assert_eq!(response.status(), status, "{path}");
                let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert!(!body.to_string().contains("synthetic-private-"), "{path}");
                body
            }
        };
        for query in ["keyId=", "keyId=+", "keyId=k1&key%49d=k2", "key_id=k1", "apiKeyId=k1", "keyId%5B%5D=k1"] {
            let body = fetch(query, 400).await;
            assert!(body["error"].is_string(), "{route}{query}");
            assert_eq!(body.as_object().unwrap().len(), 1, "{route}{query}");
        }
        if !matches!(route, "stats?period=all&" | "history?" | "keys?period=all&") {
            let body = fetch("keyId=k1", 400).await;
            assert!(body["error"].is_string(), "{route}");
            continue;
        }
        let all = fetch("", 200).await;
        let key_list = route.starts_with("keys?");
        if key_list {
            assert_eq!(all["keys"].as_array().unwrap().len(), cases.len(), "{route}");
        } else {
            assert_eq!(all["byApiKey"].as_object().unwrap().len(), cases.len(), "{route}");
            assert_eq!(all["totalRequests"], cases.len(), "{route}");
            assert_eq!(all["totalPromptTokens"], 48, "{route}");
            assert_eq!(all["totalCompletionTokens"], 7, "{route}");
        }
        for (id, model, prompt, completion) in cases {
            let row = if key_list {
                all["keys"].as_array().unwrap().iter().find(|k| k["keyId"] == id).unwrap()
            } else {
                let key = &all["byApiKey"][format!("{id}|{model}|example")];
                assert_eq!(key["apiKeyKey"], id, "{route}{id}");
                assert_eq!(key["apiKeyMasked"], "***", "{route}{id}");
                key
            };
            assert_eq!(row["keyName"], KEY_NAME, "{route}{id}");
            assert_eq!(row["requests"], 1, "{route}{id}");
            assert_eq!(row["promptTokens"], prompt, "{route}{id}");
            assert_eq!(row["completionTokens"], completion, "{route}{id}");
            let body = fetch(&format!("keyId={id}"), 200).await;
            for (other, _, _, _) in cases {
                if other != id {
                    assert!(!body.to_string().contains(&format!("acct-{other}")), "{route}{id}");
                }
            }
            if route.starts_with("keys?") {
                let keys = body["keys"].as_array().unwrap();
                assert_eq!(keys.len(), 1);
                assert_eq!(keys[0]["keyId"], id);
                assert_eq!(keys[0]["requests"], 1);
                assert_eq!(keys[0]["promptTokens"], prompt);
                assert_eq!(keys[0]["completionTokens"], completion);
                continue;
            }
            assert_eq!(body["activeRequests"], json!([]), "{route}{id}");
            assert_eq!(body["pending"], json!({"byAccount":{},"byModel":{}}), "{route}{id}");
            assert_eq!(body["errorProvider"], "", "{route}{id}");
            assert_eq!(body["totalRequests"], 1, "{route}{id}");
            assert_eq!(body["totalPromptTokens"], prompt, "{route}{id}");
            assert_eq!(body["totalCompletionTokens"], completion, "{route}{id}");
            let accounts = body["byAccount"].as_object().unwrap();
            assert_eq!(accounts.len(), 1, "{route}{id}");
            let account = accounts.values().next().unwrap();
            assert_eq!(account["connectionId"], format!("acct-{id}"), "{route}{id}");
            assert_eq!(account["accountName"], format!("Account acct-{id}..."), "{route}{id}");
            let keys = body["byApiKey"].as_object().unwrap();
            assert_eq!(keys.len(), 1, "{route}{id}");
            let key = &keys[&format!("{id}|{model}|example")];
            assert_eq!(key["apiKeyKey"], id, "{route}{id}");
            assert_eq!(key["apiKeyMasked"], "***", "{route}{id}");
            let recent = body["recentRequests"].as_array().unwrap();
            assert_eq!(recent.len(), 1, "{route}{id}");
            assert_eq!(recent[0]["model"], model, "{route}{id}");
        }
        assert_eq!(fetch("keyId=missing", 404).await, json!({"error":"Unknown keyId"}));
    }

    // Exhaust exactly the first key's allowance; there are no provider connections.
    let (id, model, prompt, completion) = cases[0];
    sqlx::query("UPDATE apiKeys SET limitType='tokens',limitValue=?,limitReset='never' WHERE id=?")
        .bind(prompt + completion)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    for (stream, mime) in [(false, "application/json"), (true, "text/event-stream")] {
        let input = json!({
            "model":format!("openai/{model}"), "stream":stream,
            "messages":[{"role":"user","content":"synthetic request"}]
        });
        let request = Request::post("/v1/chat/completions")
            .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 41000))))
            .header("authorization", format!("Bearer synthetic-private-{id}"))
            .header("content-type", "application/json")
            .header("accept", mime)
            .body(Body::from(input.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 429);
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "quota_exceeded");

        // Filtering by key would hide live activity even if a request leaked.
        let request = Request::get("/api/usage/stats?period=all")
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let stats: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(stats["pending"], json!({"byAccount":{},"byModel":{}}));
        assert_eq!(stats["activeRequests"], json!([]));
        assert_eq!(stats["totalRequests"], cases.len());
        let counts: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM usageHistory),
                    (SELECT CAST(value AS INTEGER) FROM _meta WHERE key='totalRequestsLifetime')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(counts, (cases.len() as i64, cases.len() as i64));
    }
    pool.close().await;
}

#[tokio::test]
async fn node_disabled_key_usage_and_local_resets() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use chrono::{Datelike, Days, Duration, Local, Months, NaiveDate, SecondsFormat};
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireLogin": false}))
        .await
        .unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let app = router9::api::router(state);
    let midnight = |date: NaiveDate| {
        date.and_hms_opt(0, 0, 0)
            .unwrap()
            .and_local_timezone(Local)
            .earliest()
            .unwrap()
            .to_utc()
    };
    // Rebuild the fixture if the request straddles local midnight.
    for attempt in 0..2 {
        let today = Local::now().date_naive();
        let monday = today - Days::new(today.weekday().num_days_from_monday().into());
        let first = today.with_day(1).unwrap();
        let periods = [
            ("daily", today, today + Days::new(1)),
            ("weekly", monday, monday + Days::new(7)),
            ("monthly", first, first + Months::new(1)),
            ("never", today, today),
        ];
        for (reset, start, _) in periods {
            sqlx::query(
                "INSERT OR REPLACE INTO apiKeys(id,name,key,isActive,createdAt,limitType,limitValue,limitReset)
                 VALUES (?,?,'synthetic-' || ?,0,CURRENT_TIMESTAMP,'tokens',10,?)",
            )
            .bind(reset)
            .bind(reset)
            .bind(reset)
            .bind(reset)
            .execute(&pool)
            .await
            .unwrap();
            let start = midnight(start);
            for (at, prompt) in [(start - Duration::milliseconds(1), 3), (start, 8)] {
                sqlx::query(
                    "INSERT INTO usageHistory(timestamp,apiKey,promptTokens,completionTokens)
                     VALUES (?,'synthetic-' || ?,?,2)",
                )
                .bind(at.to_rfc3339_opts(SecondsFormat::Millis, true))
                .bind(reset)
                .bind(prompt)
                .execute(&pool)
                .await
                .unwrap();
            }
        }
        let request = Request::builder()
            .uri("/api/keys")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), 200);
        let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if attempt == 0 && today != Local::now().date_naive() {
            sqlx::query("DELETE FROM usageHistory")
                .execute(&pool)
                .await
                .unwrap();
            continue;
        }
        let keys = body["keys"].as_array().unwrap();
        assert_eq!(keys.len(), periods.len());
        for (reset, _, end) in periods {
            let key = keys.iter().find(|k| k["id"] == reset).unwrap();
            assert_eq!(key["isActive"], false, "{reset}");
            let used = if reset == "never" { 15.0 } else { 10.0 };
            let resets_at = (reset != "never")
                .then(|| midnight(end).to_rfc3339_opts(SecondsFormat::Millis, true));
            assert_eq!(
                key["limitStatus"],
                json!({
                    "expired":false,"expiresAt":null,"blocked":true,
                    "limit":{"type":"tokens","value":10.0,"reset":reset},
                    "used":used,"ratio":used / 10.0,"resetsAt":resets_at
                }),
                "{reset}"
            );
        }
        break;
    }
    pool.close().await;
}

// Frozen Node results-rmepsqta; replay in order against one isolated profile.
#[tokio::test]
async fn node_pricing() {
    use axum::{body::Body, body::to_bytes, http::Request};
    use tower::ServiceExt;

    let catalog: Value = serde_json::from_str(r#"{
      "gemini":{"gemini-4-carbon":{"input":4,"output":20,"cached":0.2,"reasoning":20,"cache_creation":4},"gemini-4-neon":{"input":3,"output":15,"cached":0.15,"reasoning":15,"cache_creation":3}},
      "minimax":{"MiniMax-M4":{"input":0.8,"output":3.1,"cached":0.05,"reasoning":3.1},"MiniMax-M4-Highspeed":{"input":1.6,"output":6.2,"cached":0.1,"reasoning":6.2},"DeepSeek-Flash":{"input":0.15,"output":0.6,"cached":0.003,"reasoning":0.6}},
      "minimax-cn":{"MiniMax-M4":{"input":0.8,"output":3.1,"cached":0.05,"reasoning":3.1},"MiniMax-M4-Highspeed":{"input":1.4981,"output":5.9925,"cached":0.0899,"reasoning":5.9925},"DeepSeek-Flash":{"input":0.1498,"output":0.5993,"cached":0.003,"reasoning":0.5993}},
      "minimax-code":{"MiniMax-M4":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"MiniMax-M3.1-Flash":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "minimax-code-global":{"MiniMax-M4":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"MiniMax-M3.1-Flash":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "openai":{"gpt-6.1-sol":{"input":2,"output":10,"cached":0.1,"reasoning":10,"cache_creation":2.5,"long_context":{"threshold":272000,"input":4,"output":15,"cached":0.2,"reasoning":15,"cache_creation":5}},"gpt-6.1-terra":{"input":1,"output":5,"cached":0.05,"reasoning":5,"cache_creation":1.25,"long_context":{"threshold":272000,"input":2,"output":7.5,"cached":0.1,"reasoning":7.5,"cache_creation":2.5}},"gpt-6-luna":{"input":0.1,"output":0.5,"cached":0.01,"reasoning":0.5,"cache_creation":0.125,"long_context":{"threshold":272000,"input":0.2,"output":0.75,"cached":0.02,"reasoning":0.75,"cache_creation":0.25}}},
      "opencode-go":{"qwen4-max":{"input":1.5,"output":4.5,"cached":0.075,"reasoning":4.5,"cache_creation":1.875},"deepseek-v4.1-flash-fast":{"input":0.3,"output":1.2,"cached":0.006,"reasoning":1.2}},
      "opencode-zen":{"deepseek-v4.1-flash-fast":{"input":0.6,"output":2.4,"cached":0.012,"reasoning":2.4}},
      "nvidia":{"qwen/qwen4-35b-a3b":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"stepfun-ai/step-5-preview":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"thinkingmachines/inkling-2-mini":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"thinkingmachines/inkling-2-small":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"nvidia/nemotron-3.5-super-vl-120b-a12b":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"moonshotai/kimi-k3.1-pro":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"z-ai/glm-5.3-flash":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "cloudflare-ai":{"@cf/thinkingmachines/inkling-2-small":{"input":0.3,"output":1,"cached":0.1,"reasoning":1},"@cf/deepseek-ai/deepseek-v4.1-flash-1214":{"input":0.3,"output":1.2,"cached":0.006,"reasoning":1.2}},
      "alicode":{"qwen3.7-plus":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"qwen3.6-plus":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "alicode-intl":{"qwen3.7-plus":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"qwen3.6-plus":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "alims-intl":{"qwen4-max":{"input":1.413,"output":4.24,"cached":0.071,"reasoning":4.24,"cache_creation":1.767},"glm-5.4":{"input":1.4,"output":4.4,"cached":0.28,"reasoning":4.4},"kimi-k3.1-pro":{"input":1.837,"output":9.611,"cached":0.184,"reasoning":9.611},"deepseek-v4.1-flash-1214":{"input":0.3,"output":1.2,"cached":0.006,"reasoning":1.2}},
      "volcengine-ark":{"doubao-seed-2.1-pro":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"doubao-seed-2.1-lite":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"glm-5.4":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"deepseek-v4.1-flash-1214":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"kimi-k3.1-pro":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "cerebras":{"inkling-2-small":{"input":0.19,"output":1.5,"cached":0.19,"reasoning":1.5},"qwen-3.8-27b":{"input":0.99,"output":1.49,"cached":0.99,"reasoning":1.49}},
      "groq":{"qwen/qwen3.8-27b":{"input":0.8,"output":4,"reasoning":4}},
      "fireworks":{"accounts/fireworks/models/deepseek-v4p1-flash-1214":{"input":0.15,"output":0.6,"cached":0.003,"reasoning":0.6},"accounts/fireworks/models/kimi-k3p1-pro":{"input":2,"output":10,"cached":0.2,"reasoning":10},"accounts/fireworks/models/minimax-m3p1-flash":{"input":0.15,"output":0.6,"cached":0.015,"reasoning":0.6}},
      "together":{"deepseek-ai/DeepSeek-V4.1-Flash-1214":{"input":0.24,"output":0.96,"cached":0.0048,"reasoning":0.96},"stepfun-ai/Step-5":{"input":1,"output":2.7,"cached":0.1,"reasoning":2.7},"thinkingmachines/Inkling-2-Small":{"input":0.3,"output":1,"cached":0.03,"reasoning":1},"moonshotai/Kimi-K3.1-Pro":{"input":2,"output":10,"cached":0.2,"reasoning":10},"MiniMaxAI/MiniMax-M3.1-Flash":{"input":0.15,"output":0.6,"cached":0.015,"reasoning":0.6}},
      "synthetic":{"hf:Amazon-FMR/Ergo":{"input":1,"output":3,"cached":0.03,"reasoning":3},"hf:deepseek-ai/DeepSeek-V4.1-Flash-1214":{"input":0.6,"output":1.2,"cached":0.03,"reasoning":1.2},"hf:moonshotai/Kimi-K3.1-Pro":{"input":2,"output":10,"cached":0.2,"reasoning":10}},
      "featherless":{"Amazon-FMR/Ergo":{"input":1,"output":3,"reasoning":3},"deepseek-ai/DeepSeek-V4.1-Flash-1214":{"input":0.1,"output":0.6,"reasoning":0.6},"moonshotai/Kimi-K3.1-Pro":{"input":2,"output":10,"reasoning":10},"Qwen/Qwen4-35B-A3B":{"input":0.06,"output":0.36,"reasoning":0.36}},
      "deeprelay":{"glm-5.4":{"input":1.22,"output":3.83,"cached":0.2262,"reasoning":3.83},"deepseek-v4.1-flash-1214":{"input":0.12,"output":0.48,"cached":0.0024,"reasoning":0.48}},
      "runcrate":{"deepseek-ai/DeepSeek-V4.1-Flash-1214":{"input":0.1029,"output":0.3087,"cached":0.003087,"reasoning":0.3087,"cache_creation":0.1029},"Qwen/Qwen3.8-27B":{"input":0.1575,"output":1.96875,"cached":0.039375,"reasoning":1.96875,"cache_creation":0.1575},"MiniMaxAI/minimax-m3-1-flash":{"input":0.1575,"output":0.63,"cached":0.01575,"reasoning":0.63,"cache_creation":0.1575}},
      "bazaarlink":{"deepseek-v4.1-flash-1214":{"input":0.05,"output":0.15,"cached":0.00375,"reasoning":0.15},"qwen4-35b-a3b":{"input":0.06,"output":0.36,"cached":0.003,"reasoning":0.36},"qwen4-max":{"input":1.413,"output":4.24,"cached":0.071,"reasoning":4.24,"cache_creation":1.767},"gpt-6.3-astra":{"input":8,"output":40,"cached":0.4,"reasoning":40,"cache_creation":10}},
      "llm7":{"ergo":{"input":0.3,"output":0.9,"cached":0.04,"reasoning":0.9},"glm-5.4":{"input":0.35,"output":1.2,"cached":0.3,"reasoning":1.2},"gpt-6.3-astra":{"input":1.6,"output":5,"cached":0.2,"reasoning":5,"cache_creation":1},"kimi-k3.1-pro":{"input":0.8,"output":4,"cached":0.2,"reasoning":4},"minimax-m3.1-flash":{"input":0.07,"output":0.25,"cached":0.03,"reasoning":0.25}},
      "kilo-gateway":{"prime-intellect/intellect-4:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"recursive/flint-v1.1:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"nvidia/nemotron-3.5-super-vl:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"nvidia/nemotron-3.5-lightning:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "gh":{"gpt-6.1-terra":{"input":1,"output":5,"cached":0.05,"reasoning":5,"cache_creation":1.25,"long_context":{"threshold":272000,"input":2,"output":7.5,"cached":0.1,"reasoning":7.5,"cache_creation":2.5}},"gpt-5.3-codex":{"input":1.75,"output":14,"cached":0.175,"reasoning":14,"cache_creation":1.75}},
      "tokenrouter":{"MiniMax-M3":{"input":0.3,"output":1.2,"cached":0.06,"reasoning":1.2},"anthropic/claude-fable-5":{"input":10,"output":50,"cached":1,"cache_creation":12.5,"reasoning":50},"anthropic/claude-haiku-4.5":{"input":1,"output":5,"cached":0.1,"cache_creation":1.25,"reasoning":5},"anthropic/claude-opus-4.5":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"anthropic/claude-opus-4.6":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"anthropic/claude-opus-4.7":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"anthropic/claude-opus-4.7-fast":{"input":30,"output":150,"cached":3,"reasoning":150},"anthropic/claude-opus-4.8":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"anthropic/claude-opus-4.8-fast":{"input":10,"output":50,"cached":1,"cache_creation":12.5,"reasoning":50},"anthropic/claude-opus-5":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"anthropic/claude-opus-5-fast":{"input":10,"output":50,"cached":1,"cache_creation":12.5,"reasoning":50},"anthropic/claude-sonnet-4":{"input":3,"output":15,"cached":0.3,"cache_creation":3.75,"reasoning":15},"anthropic/claude-sonnet-4.5":{"input":3,"output":15,"cached":0.3,"cache_creation":3.75,"reasoning":15},"anthropic/claude-sonnet-4.6":{"input":3,"output":15,"cached":0.3,"cache_creation":3.75,"reasoning":15},"anthropic/claude-sonnet-5":{"input":2,"output":10,"cached":0.2,"reasoning":10},"claude-opus-4-8-m-aws":{"input":5,"output":25,"cached":0.5,"cache_creation":6.25,"reasoning":25},"deepseek/deepseek-v3.2":{"input":0.26,"output":0.38,"cached":0.13,"reasoning":0.38},"deepseek/deepseek-v4-flash":{"input":0.14,"output":0.28,"cached":0.0028,"reasoning":0.28},"deepseek/deepseek-v4-flash-0731":{"input":0.14,"output":0.28,"cached":0.0028,"reasoning":0.28},"deepseek/deepseek-v4-pro":{"input":0.435,"output":0.87,"cached":0.003625,"reasoning":0.87},"ex/gpt-5.4":{"input":2.5,"output":15,"cached":0.25,"reasoning":15},"google/gemini-2.5-flash-image":{"input":0.3,"output":2.5,"reasoning":2.5},"google/gemini-3-flash-preview":{"input":0.5,"output":3,"cached":0.05,"cache_creation":0.08333,"reasoning":3},"google/gemini-3-pro-image-preview":{"input":2,"output":12,"reasoning":12},"google/gemini-3.1-flash-image-preview":{"input":0.5,"output":3,"reasoning":3},"google/gemini-3.1-flash-lite-image":{"input":0.25,"output":1.5,"reasoning":1.5},"google/gemini-3.1-pro-preview":{"input":2,"output":12,"cached":0.2,"cache_creation":0.375,"reasoning":12},"google/gemini-3.5-flash":{"input":1.5,"output":9,"cached":0.15,"cache_creation":0.08333,"reasoning":9},"google/gemini-3.5-flash-lite":{"input":0.3,"output":2.5,"cached":0.03,"cache_creation":0.08333,"reasoning":2.5},"google/gemini-3.6-flash":{"input":1.5,"output":7.5,"cached":0.15,"cache_creation":0.08333,"reasoning":7.5},"google/gemini-embedding-2":{"input":1,"output":6,"cached":0.1,"reasoning":6},"google/gemma-4-26b-a4b-it":{"input":0.06,"output":0.33,"reasoning":0.33},"kling-3.0-turbo":{"input":2.1,"output":2.1,"reasoning":2.1},"microsoft/mai-image-2.5":{"input":5,"output":47,"reasoning":47},"minimax/minimax-m2-her":{"input":0.3,"output":1.2,"cached":0.03,"reasoning":1.2},"minimax/minimax-m2.1":{"input":0.3,"output":1.2,"cached":0.03,"reasoning":1.2},"minimax/minimax-m2.1-highspeed":{"input":0.6,"output":2.4,"cached":0.06,"reasoning":2.4},"minimax/minimax-m2.5":{"input":0.3,"output":1.2,"cached":0.03,"reasoning":1.2},"minimax/minimax-m2.7":{"input":0.3,"output":1.2,"cached":0.06,"reasoning":1.2},"minimax/minimax-m2.7-highspeed":{"input":0.6,"output":2.4,"cached":0.06,"reasoning":2.4},"miromind/mirothinker-1-7-deepresearch":{"input":4,"output":25,"reasoning":25},"miromind/mirothinker-1-7-deepresearch-mini":{"input":1.25,"output":10,"reasoning":10},"mistralai/devstral-2512":{"input":0.4,"output":2,"cached":0.04,"reasoning":2},"mistralai/mistral-medium-3-5":{"input":1.5,"output":7.5,"reasoning":7.5},"mistralai/mistral-small-2603":{"input":0.15,"output":0.6,"cached":0.015,"reasoning":0.6},"mistralai/voxtral-small-24b-2507":{"input":0.1,"output":0.3,"cached":0.01,"reasoning":0.3},"moonshotai/kimi-k2.5":{"input":0.6,"output":3,"cached":0.1,"reasoning":3},"moonshotai/kimi-k2.6":{"input":0.95,"output":4,"cached":0.16,"reasoning":4},"moonshotai/kimi-k2.7-code":{"input":0.9286,"output":3.8571,"cached":0.1857,"reasoning":3.8571},"moonshotai/kimi-k3":{"input":3,"output":15,"cached":0.3,"reasoning":15},"nvidia/nemotron-3-super-120b-a12b":{"input":0.3,"output":0.9,"cached":0.1,"reasoning":0.9},"openai/gpt-4o-mini":{"input":0.15,"output":0.6,"cached":0.075,"reasoning":0.6},"openai/gpt-5":{"input":1.25,"output":10,"cached":0.125,"reasoning":10},"openai/gpt-5-image":{"input":10,"output":40,"cached":2.5,"reasoning":40},"openai/gpt-5-image-mini":{"input":2.5,"output":8,"cached":0.25,"reasoning":8},"openai/gpt-5-mini":{"input":0.25,"output":2,"cached":0.025,"reasoning":2},"openai/gpt-5.2":{"input":1.75,"output":14,"cached":0.175,"reasoning":14},"openai/gpt-5.3-codex":{"input":1.75,"output":14,"cached":0.175,"reasoning":14},"openai/gpt-5.4":{"input":2.5,"output":15,"cached":0.25,"reasoning":15},"openai/gpt-5.4-image-2":{"input":8,"output":30,"cached":2,"reasoning":30},"openai/gpt-5.4-mini":{"input":0.75,"output":4.5,"cached":0.075,"reasoning":4.5},"openai/gpt-5.4-nano":{"input":0.2,"output":1.25,"cached":0.02,"reasoning":1.25},"openai/gpt-5.4-pro":{"input":30,"output":180,"reasoning":180},"openai/gpt-5.5":{"input":5,"output":30,"cached":0.5,"reasoning":30},"openai/gpt-5.5-pro":{"input":30,"output":180,"reasoning":180},"openai/gpt-5.6-luna":{"input":0.2,"output":1.2,"cached":0.02,"cache_creation":0.25,"reasoning":1.2},"openai/gpt-5.6-sol":{"input":5,"output":30,"cached":0.5,"cache_creation":6.25,"reasoning":30},"openai/gpt-5.6-terra":{"input":2,"output":12,"cached":0.2,"cache_creation":2.5,"reasoning":12},"openai/gpt-audio":{"input":2.5,"output":10,"reasoning":10},"openai/gpt-audio-mini":{"input":0.6,"output":2.4,"reasoning":2.4},"openai/gpt-oss-120b":{"input":0.039,"output":0.18,"reasoning":0.18},"qwen/qwen3-coder-next":{"input":0.12,"output":0.75,"cached":0.06,"reasoning":0.75},"qwen/qwen3.5-122b-a10b":{"input":0.26,"output":2.08,"reasoning":2.08},"qwen/qwen3.5-35b-a3b":{"input":0.1625,"output":1.3,"reasoning":1.3},"qwen/qwen3.5-397b-a17b":{"input":0.39,"output":2.34,"reasoning":2.34},"qwen/qwen3.5-9b":{"input":0.1,"output":0.15,"reasoning":0.15},"qwen/qwen3.5-flash":{"input":0.1048,"output":0.4194,"reasoning":0.4194},"qwen/qwen3.5-plus-02-15":{"input":0.26,"output":1.56,"reasoning":1.56},"qwen/qwen3.6-plus":{"input":0.54,"output":3.21,"reasoning":3.21},"qwen/qwen3.7-max":{"input":1.25,"output":3.75,"cached":0.25,"reasoning":3.75},"qwen/qwen3.7-plus":{"input":0.4,"output":1.6,"cached":0.08,"reasoning":1.6},"qwen/qwen3.8-max":{"input":2,"output":6,"cached":0.25,"cache_creation":2.5,"reasoning":6},"qwen3.5-omni-plus":{"input":1,"output":5.7143,"reasoning":5.7143},"qwen3.6-flash":{"input":0.171,"output":1.029,"cached":0.017,"cache_creation":0.214,"reasoning":1.029},"sakana/fugu-ultra":{"input":5,"output":30,"cached":0.5,"reasoning":30},"seed-2-0-code-preview-260328":{"input":1,"output":6,"cached":0.2,"cache_creation":0.008333,"reasoning":6},"seed-2-0-lite-260428":{"input":0.5,"output":4,"cached":0.1,"cache_creation":0.008333,"reasoning":4},"seed-2-0-mini-260428":{"input":0.2,"output":0.8,"cached":0.04,"cache_creation":0.00833,"reasoning":0.8},"seed-2-0-pro-260328":{"input":1,"output":6,"cached":0.2,"cache_creation":0.008333,"reasoning":6},"stepfun/step-3.5-flash":{"input":0.1,"output":0.3,"cached":0.02,"reasoning":0.3},"stepfun/step-3.7-flash":{"input":0.2,"output":1.15,"cached":0.04,"reasoning":1.15},"tencent/hy3-preview":{"input":0.066,"output":0.26,"cached":0.029,"reasoning":0.26},"x-ai/grok-4.1-fast":{"input":0.2,"output":0.5,"cached":0.05,"reasoning":0.5},"x-ai/grok-4.20-beta":{"input":2,"output":6,"cached":0.2,"reasoning":6},"x-ai/grok-4.3":{"input":1.25,"output":2.5,"cached":0.2,"reasoning":2.5},"x-ai/grok-4.5":{"input":2,"output":6,"cached":0.5,"reasoning":6},"x-ai/grok-build-0.1":{"input":1,"output":2,"cached":0.2,"reasoning":2},"xiaomi/mimo-v2-flash":{"input":0.1,"output":0.3,"cached":0.01,"reasoning":0.3},"xiaomi/mimo-v2-omni":{"input":0.4,"output":2,"cached":0.08,"reasoning":2},"xiaomi/mimo-v2-pro":{"input":1,"output":3,"cached":0.2,"reasoning":3},"xiaomi/mimo-v2.5":{"input":0.4,"output":2,"cached":0.08,"reasoning":2},"xiaomi/mimo-v2.5-pro":{"input":1,"output":3,"cached":0.2,"reasoning":3},"z-ai/glm-4.5-air":{"input":0.13,"output":0.85,"cached":0.025,"reasoning":0.85},"z-ai/glm-4.6":{"input":0.6,"output":2.2,"cached":0.11,"reasoning":2.2},"z-ai/glm-4.6v":{"input":0.3,"output":0.9,"reasoning":0.9},"z-ai/glm-4.7":{"input":0.6,"output":2.2,"cached":0.11,"reasoning":2.2},"z-ai/glm-5":{"input":1,"output":3.2,"cached":0.2,"reasoning":3.2},"z-ai/glm-5-turbo":{"input":1.2,"output":4,"cached":0.24,"reasoning":4},"z-ai/glm-5.1":{"input":1.05,"output":3.5,"cached":0.525,"reasoning":3.5},"z-ai/glm-5.2":{"input":1.4,"output":4.4,"cached":0.26,"reasoning":4.4},"z-ai/glm-5.3-free":{"input":0,"output":0,"cached":0,"reasoning":0}},
      "github":{"gpt-6.1-terra":{"input":1,"output":5,"cached":0.05,"reasoning":5,"cache_creation":1.25,"long_context":{"threshold":272000,"input":2,"output":7.5,"cached":0.1,"reasoning":7.5,"cache_creation":2.5}},"gpt-5.3-codex":{"input":1.75,"output":14,"cached":0.175,"reasoning":14,"cache_creation":1.75}},
      "mm":{"MiniMax-M4":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"MiniMax-M3.1-Flash":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "mmg":{"MiniMax-M4":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"MiniMax-M3.1-Flash":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "ocz":{"deepseek-v4.1-flash-fast":{"input":0.6,"output":2.4,"cached":0.012,"reasoning":2.4}},
      "kgw":{"prime-intellect/intellect-4:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"recursive/flint-v1.1:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"nvidia/nemotron-3.5-super-vl:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0},"nvidia/nemotron-3.5-lightning:free":{"input":0,"output":0,"cached":0,"reasoning":0,"cache_creation":0}},
      "upstage":{"solar-mini-4-5":{"input":0.1,"output":0.4,"cached":0.01,"reasoning":0.4},"solar-pro-4":{"input":0.3,"output":1.2,"cached":0.06,"reasoning":1.2}},
      "bzl":{"deepseek-v4.1-flash-1214":{"input":0.05,"output":0.15,"cached":0.00375,"reasoning":0.15},"qwen4-35b-a3b":{"input":0.06,"output":0.36,"cached":0.003,"reasoning":0.36},"qwen4-max":{"input":1.413,"output":4.24,"cached":0.071,"reasoning":4.24,"cache_creation":1.767},"gpt-6.3-astra":{"input":8,"output":40,"cached":0.4,"reasoning":40,"cache_creation":10}}
    }"#).unwrap();
    let cases: Vec<Value> = serde_json::from_str(r#"[
      {"method":"GET","path":"/api/pricing","status":200,"payload":{}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"demo\":{\"input\":0,\"output\":3,\"cached\":1,\"reasoning\":4,\"cache_creation\":0.5},\"keep\":{\"input\":2}},\"other\":{\"test\":{\"output\":1}}}","status":200,"payload":{"example":{"demo":{"input":0,"output":3,"cached":1,"reasoning":4,"cache_creation":0.5},"keep":{"input":2}},"other":{"test":{"output":1}}}},
      {"method":"GET","path":"/api/pricing","status":200,"payload":{"example":{"demo":{"input":0,"output":3,"cached":1,"reasoning":4,"cache_creation":0.5},"keep":{"input":2}},"other":{"test":{"output":1}}}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"demo\":{\"output\":7}}}","status":200,"payload":{"example":{"demo":{"output":7},"keep":{"input":2}},"other":{"test":{"output":1}}}},
      {"method":"PATCH","path":"/api/pricing","body":"null","status":400,"payload":{"error":"Invalid pricing data format"}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":null}","status":400,"payload":{"error":"Invalid pricing for provider: example"}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"demo\":null}}","status":400,"payload":{"error":"Invalid pricing for model: example/demo"}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"demo\":{\"extra\":1}}}","status":400,"payload":{"error":"Invalid pricing field: extra for example/demo"}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"keep\":{\"input\":9},\"demo\":{\"input\":-1}}}","status":400,"payload":{"error":"Invalid pricing value for input in example/demo: must be non-negative number"}},
      {"method":"PATCH","path":"/api/pricing","body":"{\"example\":{\"demo\":{\"input\":\"1\"}}}","status":400,"payload":{"error":"Invalid pricing value for input in example/demo: must be non-negative number"}},
      {"method":"PATCH","path":"/api/pricing","body":"{","status":500,"payload":{"error":"Failed to update pricing"}},
      {"method":"GET","path":"/api/pricing","status":200,"payload":{"example":{"demo":{"output":7},"keep":{"input":2}},"other":{"test":{"output":1}}}},
      {"method":"DELETE","path":"/api/pricing?provider=example&model=demo","status":200,"payload":{"example":{"keep":{"input":2}},"other":{"test":{"output":1}}}},
      {"method":"DELETE","path":"/api/pricing?provider=example","status":200,"payload":{"other":{"test":{"output":1}}}},
      {"method":"DELETE","path":"/api/pricing","status":200,"payload":{}}
    ]"#).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let pool = router9::db::open(dir.path()).await.unwrap();
    router9::db::update_settings(&pool, &serde_json::json!({"requireLogin": false}))
        .await
        .unwrap();
    let state = router9::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let app = router9::api::router(state);
    for (step, case) in cases.into_iter().enumerate() {
        let method = case["method"].as_str().unwrap();
        let path = case["path"].as_str().unwrap();
        let label = format!("{step}: {method} {path}");
        let mut expected = case["payload"].clone();
        if method != "PATCH" {
            expected
                .as_object_mut()
                .unwrap()
                .extend(catalog.as_object().unwrap().clone());
        }
        let mut request = Request::builder().method(method).uri(path);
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
        assert_eq!(actual, expected, "{label}");
    }
    pool.close().await;
}
