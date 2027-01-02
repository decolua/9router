use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, header},
};
use tower::ServiceExt;

#[test]
fn aliases_shadows_hidden_and_public_projection() {
    let mut prefs = Preferences::default();
    prefs
        .aliases
        .insert("opencode-go/deepseek-flash".into(), "fast".into());
    prefs.disabled.insert(
        "opencode-go".into(),
        HashSet::from(["deepseek-flash".into()]),
    );
    prefs.disabled.insert("ocg".into(), HashSet::new());
    prefs.custom = vec![
        json!({"providerAlias":"ocg","id":"deepseek-flash","name":"shadow"}),
        json!({"providerAlias":"demo","id":"image","type":"image"}),
        json!({"providerAlias":"demo","id":"vendor/one","name":"","caps":{"vision":true,"contextWindow":8192,"token":"private"},"endpoint":"private"}),
    ];
    assert!(!catalog(&prefs).iter().any(|m| m["routedModel"] == "ocg/deepseek-flash"));
    prefs.disabled.remove("opencode-go");
    let rows = catalog(&prefs);
    let mut matching = rows
        .iter()
        .filter(|m| m["routedModel"] == "ocg/deepseek-flash");
    let entry = matching.next().unwrap();
    assert!(matching.next().is_none());
    assert_eq!(entry["fullModel"], "opencode-go/deepseek-flash");
    assert_eq!(entry["model"], "deepseek-flash");
    assert_eq!(entry["alias"], "fast");
    assert_eq!(entry["thinking_levels"], json!(["none", "high", "max"]));
    assert_eq!(entry["caps"].as_object().unwrap().len(), 5);
    assert!(rows.iter().all(|m| m["fullModel"] != "demo/image"));
    assert_eq!(
        rows.last().unwrap(),
        &json!({
            "provider":"demo","model":"vendor/one","name":"vendor/one","alias":"vendor/one",
            "fullModel":"demo/vendor/one","routedModel":"demo/vendor/one",
            "caps":{"vision":true,"search":false,"reasoning":false,"contextWindow":8192,"maxOutput":64000}
        })
    );
    prefs.disabled.insert("ocg".into(), HashSet::from(["*".into()]));
    let rows = catalog(&prefs);
    assert!(rows.iter().all(|m| !m["routedModel"].as_str().unwrap().starts_with("ocg/")));
    assert!(rows.iter().any(|m| m["fullModel"] == "demo/vendor/one"));
}

#[tokio::test]
async fn dashboard_guard_and_sqlite_projection() {
    let temp = tempfile::tempdir().unwrap();
    let pool = crate::db::open(temp.path()).await.unwrap();
    crate::db::update_settings(&pool, &json!({"requireLogin":true}))
        .await
        .unwrap();
    let state = crate::lib::auth::AuthState::new(pool.clone(), temp.path()).unwrap();
    let cookie = format!("auth_token={}", state.issue());
    let app = crate::api::router(state);
    let request = |cookie: &str| {
        Request::get("/api/models")
            .header(header::COOKIE, cookie)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        app.clone().oneshot(request("")).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.clone()
            .oneshot(request("auth_token=invalid"))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let live_caps = json!({
        "vision": false, "search": false, "reasoning": true,
        "contextWindow": 98304, "maxOutput": 8192
    });
    let live_levels = json!(["low", "high"]);
    for (scope, key, value) in [
        (
            "providerModels",
            "codebuddy-cn",
            json!({
                "provider": "codebuddy-cn", "syncedAt": chrono::Utc::now().timestamp_millis(),
                "models": [{"id":"glm-5.2", "name":"GLM-5.2"}],
                "metadata": [{
                    "id":"glm-5.2", "name":"GLM-5.2", "aliases":["fixture-glm"],
                    "caps": live_caps,
                    "thinkingLevels": live_levels
                }]
            }),
        ),
        (
            "customModels",
            "cbcn|fixture-glm|llm",
            json!({"providerAlias":"cbcn","id":"fixture-glm"}),
        ),
        ("modelAliases", "cbcn/glm-5.2", json!("daily")),
        (
            "customModels",
            "demo|x|llm",
            json!({"providerAlias":"demo","id":"x","caps":{"vision":true}}),
        ),
        ("modelAliases", "demo/x", json!("fixture")),
        ("disabledModels", "ocg", json!([null, "deepseek-flash"])),
        (
            "customModels",
            "demo|blocked|llm",
            json!({"providerAlias":"demo","id":"blocked"}),
        ),
        ("disabledModels", "demo", json!(["blocked"])),
    ] {
        sqlx::query("INSERT INTO kv(scope,key,value) VALUES(?,?,?)")
            .bind(scope)
            .bind(key)
            .bind(value.to_string())
            .execute(&pool)
            .await
            .unwrap();
    }
    let response = app.clone().oneshot(request(&cookie)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(response.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap();
    let data: Value = serde_json::from_slice(&bytes).unwrap();
    let rows = data["models"].as_array().unwrap();
    for (full, routed, alias) in [
        ("cbcn/glm-5.2", "cbcn/glm-5.2", "daily"),
        ("cbcn/fixture-glm", "cbcn/fixture-glm", "fixture-glm"),
    ] {
        let row = rows.iter().find(|m| m["fullModel"] == full).unwrap();
        assert_eq!(row["routedModel"], routed);
        assert_eq!(row["alias"], alias);
        assert_eq!(row["caps"], live_caps, "{full}");
        assert_eq!(row["thinking_levels"], live_levels, "{full}");
    }
    assert_eq!(rows.last().unwrap()["alias"], "fixture");
    assert!(
        !rows
            .iter()
            .any(|m| m["routedModel"] == "ocg/deepseek-flash")
    );
    assert!(!rows.iter().any(|m| m["fullModel"] == "demo/blocked"));
    sqlx::query("UPDATE kv SET value='private' WHERE scope='modelAliases' OR key IN ('ocg','demo|blocked|llm')")
        .execute(&pool)
        .await
        .unwrap();
    let prefs = preferences(&pool).await.unwrap();
    assert!(prefs.aliases.is_empty());
    assert!(prefs.disabled["ocg"].is_empty());
    assert_eq!(catalog(&prefs).last().unwrap()["alias"], "x");
    sqlx::query("DROP TABLE providerNodes").execute(&pool).await.unwrap();
    let response = app.oneshot(request(&cookie)).await.unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"error":"Failed to fetch models"})
    );
}

#[test]
fn custom_caps_follow_name_patterns_before_explicit_fields() {
    let prefs = Preferences {
        custom: vec![
            json!({"providerAlias":"demo","id":"vendor/GPT_5.4_mini_exp","caps":{"vision":false,"maxOutput":512,"search":"no"}}),
            json!({"providerAlias":"demo","id":"vendor/glm-5-4-beta"}),
        ],
        ..Default::default()
    };
    let rows = catalog(&prefs);
    assert_eq!(
        rows[rows.len() - 2]["caps"],
        json!({"vision":false,"search":true,"reasoning":true,"contextWindow":400000,"maxOutput":512})
    );
    assert_eq!(rows.last().unwrap()["caps"]["vision"], true);
    assert_eq!(caps::infer("demo", "my-4.6v:free")["vision"], true);
    assert_eq!(caps::infer("demo", "my-vision-embed")["vision"], false);
    assert_eq!(caps::infer("demo", "my-gpt-4v")["vision"], false);
    assert_eq!(
        caps::infer("codex", "vendor/gpt-6-astra[1m]")["contextWindow"],
        872000
    );
    assert_eq!(caps::infer("demo", "vendor/sonar-custom")["search"], true);
}

#[tokio::test]
async fn saved_catalog_requires_session_active_account_and_fresh_provider_data() {
    let temp = tempfile::tempdir().unwrap();
    let pool = crate::db::open(temp.path()).await.unwrap();
    crate::db::update_settings(&pool, &json!({"requireLogin":true}))
        .await
        .unwrap();
    let state = crate::lib::auth::AuthState::new(pool.clone(), temp.path()).unwrap();
    let cookie = format!("auth_token={}", state.issue());
    let app = crate::api::router(state);
    let request = |cookie: &str| {
        app.clone().oneshot(
            Request::get("/api/providers/demo/models")
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
    };
    assert_eq!(
        request("").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(&cookie).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    sqlx::query("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES('demo','qoder','oauth',0,'{}','','')").execute(&pool).await.unwrap();
    assert_eq!(
        request(&cookie).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    sqlx::query("UPDATE providerConnections SET isActive=1")
        .execute(&pool)
        .await
        .unwrap();
    let empty = request(&cookie).await.unwrap();
    assert_eq!(empty.status(), StatusCode::OK);
    let bytes = to_bytes(empty.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["warning"],
        "No available account for model sync."
    );
    let again = request(&cookie).await.unwrap();
    let bytes = to_bytes(again.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["warning"],
        "Previous sync failed. Use Refresh to retry."
    );
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(header::COOKIE, cookie.parse().unwrap());
    let account = crate::db::get_provider_connection_by_id(&pool, "demo")
        .await
        .unwrap()
        .unwrap();
    let scope = saved::refresh_scope(&account, &headers);
    let stamp = chrono::Utc::now().timestamp_millis();
    for (key, time) in [("other", stamp), ("qoder", 1), ("qoder", stamp)] {
        let entry = json!({"provider":key,"refreshScope":scope,"syncedAt":time,"metadata":["private"],"models":[{"id":"one","name":"One","token":"private","isVL":false},{"id":"two","hidden":true},{"id":"three"}]});
        sqlx::query("INSERT OR REPLACE INTO kv(scope,key,value) VALUES('providerModels','qoder',?),('disabledModels','qoder',?)").bind(entry.to_string()).bind(json!(["three"]).to_string()).execute(&pool).await.unwrap();
        let response = request(&cookie).await.unwrap();
        if time == 1 && key == "qoder" {
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let stale: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(stale["syncedAt"], 1);
            assert_eq!(stale["models"].as_array().unwrap().len(), 1);
            assert!(stale.get("warning").is_none());
            continue;
        }
        if key != "qoder" {
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap()["models"],
                json!([])
            );
            continue;
        }
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"provider":"qoder","connectionId":"demo","syncedAt":stamp,"models":[{"id":"qoder/one","name":"One","isVL":false}]})
        );
    }
    let refresh = || {
        app.clone().oneshot(
            Request::post("/api/providers/demo/models")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
    };
    let res = refresh().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
    let entry: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(entry["syncedAt"], stamp);
    assert_eq!(
        entry["warning"],
        "Could not sync models. Showing the last saved list."
    );
    sqlx::query("UPDATE providerConnections SET provider='openai-compatible-demo'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(refresh().await.unwrap().status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn no_usable_account_never_attempts_network() {
    let temp = tempfile::tempdir().unwrap();
    let pool = crate::db::open(temp.path()).await.unwrap();
    sqlx::query("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES('demo','openai','apikey',1,'{}','','')").execute(&pool).await.unwrap();
    let res = connection(
        State(pool),
        axum::extract::Path("demo".to_owned()),
        axum::http::Method::GET,
        axum::Extension(Refreshes::default()),
        axum::http::HeaderMap::new(),
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
    let data: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(data["models"], json!([]));
    assert_eq!(data["warning"], "No available account for model sync.");
    assert!(data.get("syncedAt").is_none());
}
