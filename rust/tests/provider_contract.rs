use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, header},
};
use router9::{api, db, lib::auth::AuthState};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tower::ServiceExt;

const PROVIDERS: &str = "/api/providers";

async fn setup(dir: &tempfile::TempDir) -> (Router, SqlitePool, String) {
    let pool = db::open(dir.path()).await.unwrap();
    db::update_settings(&pool, &json!({"requireLogin": true}))
        .await
        .unwrap();
    let state = AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("auth_token={}", state.issue());
    (api::router(state), pool, cookie)
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    cookie: Option<&str>,
    payload: Option<&Value>,
    expected: u16,
) -> Value {
    let mut builder = Request::builder().method(method).uri(path);
    if payload.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    let body = payload.map_or_else(Body::empty, |v| Body::from(v.to_string()));
    let response = app
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), expected, "{path}");
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(!value.to_string().contains("PRIVATE_"), "leak on {path}");
    value
}

fn fixture() -> Value {
    json!({
        "provider": "openai", "name": "Contract", "apiKey": "PRIVATE_original",
        "providerSpecificData": {
            "region": "east", "sessionToken": "PRIVATE_session",
            "customModels": [{"id": "demo", "apiKey": "PRIVATE_model"}],
            "profile": {"refreshToken": "PRIVATE_nested"}
        }
    })
}

async fn rows(pool: &SqlitePool) -> Vec<Value> {
    db::get_provider_connections(pool, None, None)
        .await
        .unwrap()
}

#[tokio::test]
async fn session_required_and_only_public_fields_returned() {
    let dir = tempfile::tempdir().unwrap();
    let (app, pool, cookie) = setup(&dir).await;
    let auth = Some(cookie.as_str());
    let input = fixture();
    request(&app, Method::POST, PROVIDERS, None, Some(&input), 401).await;
    assert!(rows(&pool).await.is_empty());
    let created = request(&app, Method::POST, PROVIDERS, auth, Some(&input), 201).await;
    let id = created["connection"]["id"].as_str().unwrap();
    assert!(!id.is_empty());
    let saved = rows(&pool).await;
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0]["id"], id);
    assert_eq!(saved[0]["apiKey"], input["apiKey"]);
    for (key, value) in input["providerSpecificData"].as_object().unwrap() {
        assert_eq!(&saved[0]["providerSpecificData"][key.as_str()], value);
    }

    let detail = format!("{PROVIDERS}/{id}");
    for path in [PROVIDERS, detail.as_str(), "/api/providers/missing"] {
        request(&app, Method::GET, path, None, None, 401).await;
    }
    request(&app, Method::GET, "/api/providers/missing", auth, None, 404).await;
    let list = request(&app, Method::GET, PROVIDERS, auth, None, 200).await;
    let read = request(&app, Method::GET, &detail, auth, None, 200).await;
    assert_eq!(list["connections"].as_array().unwrap().len(), 1);
    for row in [
        &created["connection"],
        &list["connections"][0],
        &read["connection"],
    ] {
        assert_eq!(row["id"], id);
        assert_eq!(row["provider"], "openai");
        assert_eq!(row["authType"], "apikey");
        assert_eq!(row["name"], "Contract");
        assert!(row.get("apiKey").is_none());
        let data = &row["providerSpecificData"];
        assert_eq!(data["region"], "east");
        assert!(data.get("sessionToken").is_none());
        assert!(data.get("profile").is_none());
        assert_eq!(data["customModels"][0]["id"], "demo");
        assert!(data["customModels"][0].get("apiKey").is_none());
    }
    assert_eq!(rows(&pool).await, saved);
    pool.close().await;
}

#[tokio::test]
async fn failed_replacements_preserve_the_original_connection() {
    let dir = tempfile::tempdir().unwrap();
    let (app, pool, cookie) = setup(&dir).await;
    let auth = Some(cookie.as_str());
    let mut input = fixture();
    let created = request(&app, Method::POST, PROVIDERS, auth, Some(&input), 201).await;
    let before = rows(&pool).await;
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["apiKey"], input["apiKey"]);
    input["apiKey"] = json!("PRIVATE_replacement");
    input["providerSpecificData"] = json!({"region": "west"});
    let conflict = request(&app, Method::POST, PROVIDERS, auth, Some(&input), 409).await;
    assert_eq!(conflict["code"], "PROVIDER_NAME_CONFLICT");
    assert_eq!(conflict["existingId"], created["connection"]["id"]);
    assert_eq!(rows(&pool).await, before);

    input["allowOverwrite"] = json!(true);
    input["connectionProxyEnabled"] = json!(true);
    request(&app, Method::POST, PROVIDERS, auth, Some(&input), 400).await;
    assert_eq!(rows(&pool).await, before);

    // Force an error after the write, inside the temporary database only.
    sqlx::query(
        "CREATE TRIGGER reject_update AFTER UPDATE ON providerConnections
         BEGIN SELECT RAISE(FAIL, 'PRIVATE_database'); END",
    )
    .execute(&pool)
    .await
    .unwrap();
    input["connectionProxyEnabled"] = json!(false);
    request(&app, Method::POST, PROVIDERS, auth, Some(&input), 500).await;
    assert_eq!(rows(&pool).await, before);
    pool.close().await;
}

async fn create_pair(app: &Router, cookie: &str) -> (String, String) {
    let mut input = fixture();
    let first = request(
        app,
        Method::POST,
        PROVIDERS,
        Some(cookie),
        Some(&input),
        201,
    )
    .await;
    input["name"] = json!("Neighbor");
    input["apiKey"] = json!("PRIVATE_neighbor");
    let second = request(
        app,
        Method::POST,
        PROVIDERS,
        Some(cookie),
        Some(&input),
        201,
    )
    .await;
    let first = first["connection"]["id"].as_str().unwrap();
    let second = second["connection"]["id"].as_str().unwrap();
    assert_ne!(first, second);
    (first.to_owned(), second.to_owned())
}

async fn stored(pool: &SqlitePool, id: &str) -> Value {
    db::get_provider_connection_by_id(pool, id)
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn partial_update_and_disable_preserve_secrets_and_identity() {
    let dir = tempfile::tempdir().unwrap();
    let (app, pool, cookie) = setup(&dir).await;
    let auth = Some(cookie.as_str());
    let (id, other) = create_pair(&app, &cookie).await;
    let path = format!("{PROVIDERS}/{id}");
    let before = rows(&pool).await;
    let neighbor = stored(&pool, &other).await;
    let mut expected = stored(&pool, &id).await;
    assert_eq!(expected["isActive"], true);
    let disable = json!({"isActive": false});
    request(&app, Method::PUT, &path, None, Some(&disable), 401).await;
    request(
        &app,
        Method::PUT,
        "/api/providers/missing",
        auth,
        Some(&disable),
        404,
    )
    .await;
    for invalid in [
        json!({"isActive":"false", "apiKey":"PRIVATE_invalid"}),
        json!({"connectionProxyEnabled":true, "apiKey":"PRIVATE_invalid"}),
    ] {
        request(&app, Method::PUT, &path, auth, Some(&invalid), 400).await;
    }
    assert_eq!(rows(&pool).await, before);
    let edit = json!({
        "id":other, "provider":"wrong", "authType":"oauth", "accessToken":"PRIVATE_injected",
        "name":"Renamed", "apiKey":"", "providerSpecificData":{"region":"west"}
    });
    expected["providerSpecificData"]["region"] = json!("west");
    for (patch, active) in [(&edit, true), (&disable, false)] {
        let response = request(&app, Method::PUT, &path, auth, Some(patch), 200).await;
        let public = &response["connection"];
        assert_eq!(public["id"], id);
        assert_eq!(public["name"], "Renamed");
        assert_eq!(public["isActive"], active);
        assert_eq!(public["providerSpecificData"]["region"], "west");
        assert!(public.get("apiKey").is_none());
        let saved = stored(&pool, &id).await;
        for field in [
            "id",
            "provider",
            "authType",
            "accessToken",
            "apiKey",
            "providerSpecificData",
        ] {
            assert_eq!(saved[field], expected[field], "{field}");
        }
        assert_eq!(saved["isActive"], active);
        assert_eq!(saved["name"], "Renamed");
        assert_eq!(stored(&pool, &other).await, neighbor);
    }
    pool.close().await;
}

#[tokio::test]
async fn delete_requires_session_and_removes_only_the_path_target() {
    let dir = tempfile::tempdir().unwrap();
    let (app, pool, cookie) = setup(&dir).await;
    let auth = Some(cookie.as_str());
    let (other, id) = create_pair(&app, &cookie).await;
    let mut input = fixture();
    input["name"] = json!("Last");
    input["apiKey"] = json!("PRIVATE_last");
    input["priority"] = json!(3);
    let created = request(&app, Method::POST, PROVIDERS, auth, Some(&input), 201).await;
    let last_id = created["connection"]["id"].as_str().unwrap();
    let mut last = stored(&pool, last_id).await;
    assert_eq!(last["priority"], 3);
    let path = format!("{PROVIDERS}/{id}");
    let before = rows(&pool).await;
    let neighbor = stored(&pool, &other).await;
    request(&app, Method::DELETE, &path, None, None, 401).await;
    request(
        &app,
        Method::DELETE,
        "/api/providers/missing",
        auth,
        None,
        404,
    )
    .await;
    assert_eq!(rows(&pool).await, before);
    let wrong_target = json!({"id":other});
    let deleted = request(&app, Method::DELETE, &path, auth, Some(&wrong_target), 200).await;
    assert_eq!(deleted["message"], "Connection deleted successfully");
    request(&app, Method::GET, &path, auth, None, 404).await;
    request(&app, Method::DELETE, &path, auth, None, 404).await;
    let remaining = rows(&pool).await;
    assert_eq!(remaining.len(), 2);
    assert_eq!(remaining[0]["priority"], 1);
    last["priority"] = json!(2);
    assert_eq!(remaining[1], last);
    for field in [
        "id",
        "provider",
        "name",
        "apiKey",
        "providerSpecificData",
        "isActive",
    ] {
        assert_eq!(remaining[0][field], neighbor[field], "{field}");
    }
    pool.close().await;
}
