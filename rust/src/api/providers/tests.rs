use super::*;

#[test]
fn nested_secrets_and_raw_errors_do_not_reach_the_response() {
    let mut row = json!({"apiKey":"SECRET", "refreshToken":"SECRET", "idToken":"SECRET", "accessToken":"SECRET", "lastError":"Bearer SECRET", "modelLock_x":"2030-01-01", "providerSpecificData":{
        "region":"eu", "sessionToken":"SECRET", "opendesignControlKey":"SECRET", "dpopJwk":{"d":"SECRET"}, "connectionProxyUrl":"https://u:SECRET@example.invalid", "enabledModels":["a"], "customModels":[{"id":"a", "name":{"token":"SECRET"}, "auth":"SECRET"}], "prefix":{"cookie":"SECRET"}
    }});
    public_connection(&mut row, &HashMap::new());
    assert!(!row.to_string().contains("SECRET"));
    assert_eq!(row["modelLock_x"], "2030-01-01");
    assert_eq!(
        row["providerSpecificData"],
        json!({"region":"eu","enabledModels":["a"],"customModels":[{"id":"a"}]})
    );
}

#[tokio::test]
async fn list_preserves_types_order_names_and_only_active_catalogs() {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::open(dir.path()).await.unwrap();
    assert_eq!(read(&pool, false).await.unwrap(), json!({"connections":[]}));
    sqlx::query(r#"INSERT INTO providerConnections(id,provider,authType,isActive,priority,data,createdAt,updatedAt) VALUES
        ('a','openai','oauth',1,2,'{"testStatus":"expired"}','',''),
        ('b','openai-compatible-demo','apikey',0,1,'{"providerSpecificData":{"nodeName":"embedded"}}','',''),
        ('c','qoder','cookie',0,3,'{}','','')"#).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt) VALUES('openai-compatible-demo','openai','node','{}','','')").execute(&pool).await.unwrap();
    sqlx::query(r#"INSERT INTO kv(scope,key,value) VALUES ('providerModels','openai','{"provider":"openai","models":[{"id":"a","apiKey":"SECRET"}]}'), ('providerModels','qoder','{"provider":"qoder","models":[{"id":"b"}]}')"#).execute(&pool).await.unwrap();
    let body = read(&pool, true).await.unwrap();
    let rows = &body["connections"];
    assert_eq!(rows[0]["name"], "node");
    assert_eq!(rows[0]["isActive"], false);
    assert_eq!(rows[1]["priority"], 2);
    assert_eq!(rows[1]["testStatus"], "expired");
    assert_eq!(rows[2]["authType"], "cookie");
    assert_eq!(body["liveModels"]["openai"][0], json!({"id":"a"}));
    assert!(body["liveModels"].get("qoder").is_none());
    pool.close().await;
}

#[tokio::test]
async fn guarded_create_and_detail_preserve_credentials_only_in_storage() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::open(dir.path()).await.unwrap();
    crate::db::update_settings(&pool, &json!({"requireLogin":true}))
        .await
        .unwrap();
    let state = crate::lib::auth::AuthState::new(pool.clone(), dir.path()).unwrap();
    let cookie = format!("auth_token={}", state.issue());
    let app = crate::api::router(state);
    let post = |auth: &str| {
        Request::post("/api/providers").header("cookie",auth).header("content-type","application/json").body(Body::from(json!({"provider":" OpenAI ","apiKey":"SECRET","authType":"oauth","isActive":false,"providerSpecificData":{"sessionToken":"SECRET","proxyPoolId":"unverified"}}).to_string())).unwrap()
    };
    let get = |id: &str, auth: &str| {
        Request::get(format!("/api/providers/{id}"))
            .header("cookie", auth)
            .body(Body::empty())
            .unwrap()
    };
    async fn body(res: Response, expected: StatusCode) -> Value {
        assert_eq!(res.status(), expected);
        let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!value.to_string().contains("SECRET"));
        value
    }
    assert_eq!(
        app.clone().oneshot(post("")).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.clone()
            .oneshot(get("missing", ""))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    body(
        app.clone().oneshot(get("missing", &cookie)).await.unwrap(),
        StatusCode::NOT_FOUND,
    )
    .await;
    let created = body(
        app.clone().oneshot(post(&cookie)).await.unwrap(),
        StatusCode::CREATED,
    )
    .await;
    let id = created["connection"]["id"].as_str().unwrap();
    let saved = crate::db::get_provider_connection_by_id(&pool, id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved["apiKey"], "SECRET");
    assert_eq!(saved["provider"], "openai");
    assert_eq!(saved["authType"], "apikey");
    assert_eq!(saved["isActive"], true);
    assert!(saved["providerSpecificData"].get("proxyPoolId").is_none());
    let detail = body(
        app.clone().oneshot(get(id, &cookie)).await.unwrap(),
        StatusCode::OK,
    )
    .await;
    for (field, value) in created["connection"].as_object().unwrap() {
        assert_eq!(&detail["connection"][field.as_str()], value);
    }
    let conflict = body(
        app.clone().oneshot(post(&cookie)).await.unwrap(),
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(conflict["existingId"], id);
    let mutate = |method: &str, auth: &str| {
        Request::builder().method(method).uri(format!("/api/providers/{id}"))
        .header("cookie",auth).header("content-type","application/json")
        .body(Body::from(json!({"apiKey":"new-SECRET","provider":"other","authType":"oauth","accessToken":"SECRET","lastError":"SECRET","isActive":false,"providerSpecificData":{"region":"east","proxyPoolId":"missing"}}).to_string())).unwrap()
    };
    for method in ["PUT", "DELETE"] {
        assert_eq!(
            app.clone()
                .oneshot(mutate(method, ""))
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let updated = body(
        app.clone().oneshot(mutate("PUT", &cookie)).await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(updated["connection"]["isActive"], false);
    let stored = db::get_provider_connection_by_id(&pool, id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored["provider"], "openai");
    assert_eq!(stored["authType"], "apikey");
    assert_eq!(stored["apiKey"], "new-SECRET");
    assert!(stored["accessToken"].is_null());
    assert_eq!(stored["providerSpecificData"]["sessionToken"], "SECRET");
    assert_eq!(stored["providerSpecificData"]["region"], "east");
    assert!(stored["providerSpecificData"]["proxyPoolId"].is_null());
    let deleted = body(
        app.clone()
            .oneshot(mutate("DELETE", &cookie))
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        deleted,
        json!({"message":"Connection deleted successfully"})
    );
    for method in ["PUT", "DELETE"] {
        body(
            app.clone().oneshot(mutate(method, &cookie)).await.unwrap(),
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    let private = "https://fixture.privatelink.openai.azure.com";
    let azure = db::create_provider_connection(
        &pool,
        &json!({
            "provider":"azure", "authType":"apikey", "name":"original", "apiKey":"SECRET",
            "providerSpecificData":{"azureEndpoint":private,"deployment":"fixture"}
        }),
    )
    .await
    .unwrap();
    let azure_id = azure["id"].as_str().unwrap();
    let put = |patch: Value| {
        Request::put(format!("/api/providers/{azure_id}"))
            .header("cookie", cookie.as_str())
            .header("content-type", "application/json")
            .body(Body::from(patch.to_string()))
            .unwrap()
    };
    for patch in [
        json!({"name":"renamed"}),
        json!({"name":"legacy","providerSpecificData":{"azureEndpoint":""}}),
        json!({"name":"blank","providerSpecificData":{"azureEndpoint":"  "}}),
        json!({"name":"kept","providerSpecificData":{"azureEndpoint":null}}),
    ] {
        let result = body(
            app.clone().oneshot(put(patch.clone())).await.unwrap(),
            StatusCode::OK,
        )
        .await;
        assert_eq!(result["connection"]["name"], patch["name"]);
        assert!(!result.to_string().contains("privatelink"));
        let saved = db::get_provider_connection_by_id(&pool, azure_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved["name"], patch["name"]);
        assert_eq!(saved["providerSpecificData"]["azureEndpoint"], private);
    }
    for endpoint in [
        "http://fixture.openai.azure.com",
        "https://fixture.openai.azure.com/path",
        "https://fixture.openai.azure.com/?key=SECRET",
    ] {
        let request = put(json!({"providerSpecificData":{"azureEndpoint":endpoint}}));
        body(app.clone().oneshot(request).await.unwrap(), StatusCode::BAD_REQUEST).await;
    }
    let public = "https://fixture.openai.azure.com";
    for expected in [private, public] {
        if expected == public {
            let request = put(json!({"providerSpecificData":{"azureEndpoint":public}}));
            let result = body(app.clone().oneshot(request).await.unwrap(), StatusCode::OK).await;
            assert_eq!(result["connection"]["providerSpecificData"]["azureEndpoint"], public);
        }
        let saved = db::get_provider_connection_by_id(&pool, azure_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved["providerSpecificData"]["azureEndpoint"], expected);
        let detail = body(
            app.clone().oneshot(get(azure_id, &cookie)).await.unwrap(),
            StatusCode::OK,
        )
        .await;
        let list = Request::get("/api/providers")
            .header("cookie", cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let listed = body(app.clone().oneshot(list).await.unwrap(), StatusCode::OK).await;
        assert!(!detail.to_string().contains("privatelink"));
        assert!(!listed.to_string().contains("privatelink"));
        for row in [&detail["connection"], &listed["connections"][0]] {
            assert_eq!(row["id"], azure_id);
            let data = &row["providerSpecificData"];
            assert_eq!(data["deployment"], "fixture");
            assert_eq!(data.get("azureEndpoint"), (expected == public).then_some(&json!(public)));
        }
    }
    pool.close().await;
}

#[tokio::test]
async fn validate_before_writing_and_use_saved_node_only() {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::open(dir.path()).await.unwrap();
    let refreshes = Some(Extension(Refreshes::default()));
    let post = |body: Value| create(State(pool.clone()), refreshes.clone(), body.to_string().into());
    for invalid in [
        json!({"provider":"codex","apiKey":"fixture"}),
        json!({"provider":"openai"}),
        json!({"provider":"openai","apiKey":"fixture","connectionProxyEnabled":true}),
        json!({"provider":"openai","apiKey":"fixture","proxyPoolId":"missing"}),
    ] {
        assert_eq!(post(invalid).await.status(), StatusCode::BAD_REQUEST);
    }
    let request = json!({"provider":"openai-compatible-demo","apiKey":"fixture","displayName":"Demo","providerSpecificData":{"baseUrl":"https://ignored.invalid"}});
    assert_eq!(post(request.clone()).await.status(), StatusCode::NOT_FOUND);
    assert!(
        crate::db::get_provider_connections(&pool, None, None)
            .await
            .unwrap()
            .is_empty()
    );
    sqlx::query(r#"INSERT INTO providerNodes(id,type,name,data,createdAt,updatedAt) VALUES('openai-compatible-demo','openai','node','{"baseUrl":"https://saved.invalid","apiType":"chat"}','','')"#).execute(&pool).await.unwrap();
    assert_eq!(post(request).await.status(), StatusCode::CREATED);
    let saved = crate::db::get_provider_connections(&pool, None, None)
        .await
        .unwrap();
    assert_eq!(
        saved[0]["providerSpecificData"]["baseUrl"],
        "https://saved.invalid"
    );
    assert_eq!(saved[0]["providerSpecificData"]["apiType"], "chat");
    pool.close().await;
}

#[tokio::test]
async fn update_checks_proxy_and_distinguishes_keep_from_clear() {
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let row = db::create_provider_connection(&pool,&json!({"provider":"bedrock","authType":"apikey","name":"fixture","apiKey":"old","providerSpecificData":{"sessionToken":"private","region":"east"}})).await.unwrap();
    let id = row["id"].as_str().unwrap();
    let refreshes = Some(Extension(Refreshes::default()));
    let put = |body: Value| {
        update(
            State(pool.clone()),
            Path(id.to_owned()),
            refreshes.clone(),
            body.to_string().into(),
        )
    };
    let read = || db::get_provider_connection_by_id(&pool, id);
    let before = read().await.unwrap();
    for invalid in [
        json!({"isActive":1}),
        json!({"priority":[]}),
        json!({"providerSpecificData":false}),
        json!({"connectionProxyEnabled":true}),
        json!({"proxyPoolId":"missing"}),
    ] {
        assert_eq!(put(invalid).await.status(), StatusCode::BAD_REQUEST);
    }
    assert_eq!(read().await.unwrap(), before);
    sqlx::query("INSERT INTO proxyPools(id,data,createdAt,updatedAt) VALUES('pool','{}','','')")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(put(json!({"apiKey":"","providerSpecificData":{"sessionToken":""},"connectionProxyEnabled":true,"connectionProxyUrl":" https://proxy.invalid ","proxyPoolId":" pool "})).await.status(),StatusCode::OK);
    let saved = read().await.unwrap().unwrap();
    assert_eq!(saved["apiKey"], "old");
    assert_eq!(saved["providerSpecificData"]["sessionToken"], "private");
    assert_eq!(saved["providerSpecificData"]["proxyPoolId"], "pool");
    assert_eq!(
        put(json!({"providerSpecificData":{"sessionToken":null},"proxyPoolId":"__none__"}))
            .await
            .status(),
        StatusCode::OK
    );
    let saved = read().await.unwrap().unwrap();
    let data = &saved["providerSpecificData"];
    assert!(data["sessionToken"].is_null() && data["proxyPoolId"].is_null());
    assert_eq!(data["connectionProxyUrl"], "https://proxy.invalid");
    assert_eq!(data["region"], "east");
    assert!(data.get("enabledModels").is_none());
    for (patch, expected) in [
        (json!({"accessKeyId":"fixture-old-id"}), "fixture-old-id"),
        (json!({"region":"west"}), "fixture-old-id"),
        (json!({"accessKeyId":null}), "fixture-old-id"),
        (json!({"accessKeyId":""}), "fixture-old-id"),
        (json!({"accessKeyId":"  "}), "fixture-old-id"),
        (json!({"accessKeyId":" fixture-new-id "}), "fixture-new-id"),
    ] {
        let mut body = json!({"providerSpecificData": patch});
        if patch["accessKeyId"].as_str().is_some_and(|v| !v.trim().is_empty()) {
            let before = read().await.unwrap();
            assert_eq!(put(body.clone()).await.status(), StatusCode::BAD_REQUEST);
            assert_eq!(read().await.unwrap(), before);
            body["apiKey"] = json!(format!("secret-{expected}"));
        }
        let response = put(body).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["connection"]["id"], id);
        let payload = result.to_string();
        for hidden in ["accessKeyId", "fixture-old-id", "fixture-new-id"] {
            assert!(!payload.contains(hidden));
        }
        let saved = read().await.unwrap().unwrap();
        assert_eq!(saved["providerSpecificData"]["accessKeyId"], expected);
    }
    for provider in ["bedrock", "bedrock-xai"] {
        for (case, patch, expected_status) in [
            ("secret", json!({"apiKey":"fixture-new-secret"}), "unknown"),
            (
                "id",
                json!({"apiKey":"fixture-new-secret","providerSpecificData":{"accessKeyId":"fixture-new-id"}}),
                "unknown",
            ),
            (
                "token",
                json!({"providerSpecificData":{"sessionToken":"fixture-new-token"}}),
                "unknown",
            ),
            (
                "clear-token",
                json!({"providerSpecificData":{"sessionToken":null}}),
                "unknown",
            ),
            (
                "profile",
                json!({"providerSpecificData":{"profile":"fixture-new-profile"}}),
                "unknown",
            ),
            ("name", json!({"name":"renamed"}), "active"),
        ] {
            let specific = if case == "profile" {
                json!({"profile":"fixture-old-profile"})
            } else {
                json!({"accessKeyId":"fixture-old-id","sessionToken":"fixture-old-token"})
            };
            let mut fixture = json!({
                "provider":provider, "authType":"apikey", "name":case,
                "testStatus":"active", "providerSpecificData":specific
            });
            if case != "profile" {
                fixture["apiKey"] = json!("fixture-old-secret");
            }
            let seed = db::create_provider_connection(&pool, &fixture).await.unwrap();
            assert_eq!(seed["testStatus"], "active", "{provider}/{case}");
            let id = seed["id"].as_str().unwrap();
            let response = update(
                State(pool.clone()),
                Path(id.to_owned()),
                None,
                patch.to_string().into(),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{provider}/{case}");
            let saved = db::get_provider_connection_by_id(&pool, id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(saved["testStatus"], expected_status, "{provider}/{case}");
            for (key, value) in patch.as_object().unwrap() {
                if key == "providerSpecificData" {
                    for (field, expected) in value.as_object().unwrap() {
                        assert_eq!(&saved[key][field], expected, "{provider}/{case}");
                    }
                } else {
                    assert_eq!(&saved[key], value, "{provider}/{case}");
                }
            }
        }
        let seed = db::create_provider_connection(
            &pool,
            &json!({
                "provider": provider, "authType": "apikey", "name": "overwrite",
                "apiKey": "old", "providerSpecificData": {
                    "accessKeyId": "fixture-old-id", "connectionProxyEnabled": true,
                    "connectionProxyUrl": "https://proxy.invalid", "connectionNoProxy": "local.invalid",
                    "proxyPoolId": "pool"
                }
            }),
        )
        .await
        .unwrap();
        let connection_id = seed["id"].as_str().unwrap();
        let load = || db::get_provider_connection_by_id(&pool, connection_id);
        let post = |specific: Value| {
            let mut body = json!({
                "provider": provider, "name": "overwrite", "allowOverwrite": true,
                "apiKey": if specific["accessKeyId"] == " fixture-new-id " { "fixture-key-rotated" } else { "fixture-key" },
                "providerSpecificData": specific
            });
            if specific.is_null() {
                body.as_object_mut().unwrap().remove("providerSpecificData");
            }
            create(State(pool.clone()), None, body.to_string().into())
        };
        let before = load().await.unwrap();
        for invalid in [json!(false), json!(42), json!([]), json!({})] {
            let response = post(json!({"accessKeyId": invalid})).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("fixture-"));
            assert_eq!(load().await.unwrap(), before);
        }
        for (specific, expected) in [
            (Value::Null, "fixture-old-id"),
            (json!({"region":"west"}), "fixture-old-id"),
            (json!({"accessKeyId":null}), "fixture-old-id"),
            (json!({"accessKeyId":""}), "fixture-old-id"),
            (json!({"accessKeyId":"  "}), "fixture-old-id"),
            (json!({"accessKeyId":" fixture-new-id "}), "fixture-new-id"),
        ] {
            let response = post(specific).await;
            assert_eq!(response.status(), StatusCode::CREATED);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(result["connection"]["id"], connection_id);
            let payload = result.to_string();
            for hidden in ["accessKeyId", "fixture-old-id", "fixture-new-id", "fixture-key"] {
                assert!(!payload.contains(hidden));
            }
            let saved = load().await.unwrap().unwrap();
            assert_eq!(saved["apiKey"], if expected == "fixture-new-id" { "fixture-key-rotated" } else { "fixture-key" });
            let data = &saved["providerSpecificData"];
            assert_eq!(data["accessKeyId"], expected);
            assert_eq!(data["connectionProxyEnabled"], true, "{provider}");
            assert_eq!(data["connectionProxyUrl"], "https://proxy.invalid", "{provider}");
            assert_eq!(data["connectionNoProxy"], "local.invalid", "{provider}");
            assert_eq!(data["proxyPoolId"], "pool", "{provider}");
        }
        let put_aws = |patch: Value| {
            update(
                State(pool.clone()),
                Path(connection_id.to_owned()),
                None,
                patch.to_string().into(),
            )
        };
        let before = load().await.unwrap();
        for specific in [
            json!({"accessKeyId":"ASIA-fixture-id"}),
            json!({"accessKeyId":"ASIA-fixture-id","sessionToken":"fixture-token","expiration":"not-a-date"}),
        ] {
            let response = put_aws(json!({
                "name":"unexpected-rename", "apiKey":"fixture-replacement",
                "providerSpecificData":specific
            }))
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{provider}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("fixture-"));
            assert_eq!(load().await.unwrap(), before, "{provider}");
        }
        let profile = json!({
            "provider":provider, "name":"overwrite", "allowOverwrite":true,
            "providerSpecificData":{"profile":"fixture-profile"}
        });
        for clear in [false, true] {
            let (response, status) = if clear {
                let before = load().await.unwrap().unwrap();
                for incomplete in [
                    json!({"providerSpecificData":{"profile":null}}),
                    json!({"apiKey":"fixture-static-secret","providerSpecificData":{"profile":null}}),
                    json!({"providerSpecificData":{"profile":null,"accessKeyId":"fixture-static-id"}}),
                ] {
                    let response = put_aws(incomplete).await;
                    assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{provider}");
                    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
                    assert!(!String::from_utf8_lossy(&bytes).contains("fixture-"));
                    assert_eq!(load().await.unwrap().unwrap(), before, "{provider}");
                }
                let patch = json!({
                    "apiKey":"fixture-static-secret",
                    "providerSpecificData":{"profile":null,"accessKeyId":"fixture-static-id"}
                });
                (put_aws(patch).await, StatusCode::OK)
            } else {
                let response = create(State(pool.clone()), None, profile.to_string().into()).await;
                (response, StatusCode::CREATED)
            };
            assert_eq!(response.status(), status, "{provider}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(result["connection"]["id"], connection_id);
            let payload = result.to_string();
            for hidden in ["accessKeyId", "fixture-new-id", "fixture-key", "fixture-static-id", "fixture-static-secret"] {
                assert!(!payload.contains(hidden), "{provider}/{hidden}");
            }
            let saved = load().await.unwrap().unwrap();
            let data = &saved["providerSpecificData"];
            if clear {
                assert!(data["profile"].is_null());
                assert_eq!(saved["apiKey"], "fixture-static-secret");
                assert_eq!(data["accessKeyId"], "fixture-static-id");
            } else {
                assert_eq!(data["profile"], "fixture-profile");
                assert!(saved["apiKey"].as_str().unwrap_or_default().is_empty());
                assert!(data["accessKeyId"].is_null());
            }
            assert_eq!(data["connectionProxyEnabled"], true, "{provider}");
            assert_eq!(data["connectionProxyUrl"], "https://proxy.invalid", "{provider}");
            assert_eq!(data["connectionNoProxy"], "local.invalid", "{provider}");
            assert_eq!(data["proxyPoolId"], "pool", "{provider}");
        }
        for (name, previous) in [
            ("overwrite-profile", json!({"profile":"fixture-old-profile"})),
            (
                "overwrite-temporary",
                json!({"accessKeyId":"ASIA-fixture-temp-id","sessionToken":"fixture-temp-token"}),
            ),
        ] {
            let mut fixture = json!({
                "provider":provider, "authType":"apikey", "name":name,
                "testStatus":"active", "providerSpecificData":previous
            });
            if previous.get("sessionToken").is_some() {
                fixture["apiKey"] = json!("fixture-temp-secret");
            }
            let seed = db::create_provider_connection(&pool, &fixture).await.unwrap();
            assert_eq!(seed["testStatus"], "active", "{provider}/{name}");
            let id = seed["id"].as_str().unwrap();
            if name == "overwrite-temporary" {
                let load = || db::get_provider_connection_by_id(&pool, id);
                let before = load().await.unwrap().unwrap();
                assert_eq!(before["providerSpecificData"], previous);
                for method in ["PUT", "POST"] {
                    let mut body = json!({
                        "apiKey":"fixture-replacement", "providerSpecificData":{"sessionToken":null}
                    });
                    let response = if method == "PUT" {
                        update(State(pool.clone()), Path(id.to_owned()), None, body.to_string().into()).await
                    } else {
                        body["provider"] = json!(provider);
                        body["name"] = json!(name);
                        body["allowOverwrite"] = json!(true);
                        create(State(pool.clone()), None, body.to_string().into()).await
                    };
                    assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{provider}/{method}");
                    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
                    assert!(!String::from_utf8_lossy(&bytes).contains("fixture-"));
                    assert_eq!(load().await.unwrap().unwrap(), before, "{provider}/{method}");
                }
            }
            let body = json!({
                "provider":provider, "name":name, "allowOverwrite":true,
                "apiKey":"fixture-static-secret", "providerSpecificData":{"accessKeyId":"fixture-static-id"}
            });
            let response = create(State(pool.clone()), None, body.to_string().into()).await;
            assert_eq!(response.status(), StatusCode::CREATED, "{provider}/{name}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            let payload = result.to_string();
            assert!(!payload.contains("fixture-"), "{provider}/{name}");
            assert!(!payload.contains("accessKeyId"), "{provider}/{name}");
            assert_eq!(result["connection"]["id"], id);
            assert_eq!(result["connection"]["testStatus"], "unknown");
            let saved = db::get_provider_connection_by_id(&pool, id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(saved["testStatus"], "unknown", "{provider}/{name}");
            assert_eq!(saved["apiKey"], "fixture-static-secret");
            let data = &saved["providerSpecificData"];
            assert_eq!(data["accessKeyId"], "fixture-static-id");
            for field in ["profile", "sessionToken"] {
                assert!(data.get(field).is_none(), "{provider}/{name}/{field}");
            }
        }
    }
    let models = json!(["model", "model[1m]"]);
    for (patch, expected) in [
        (json!({"enabledModels": models}), models),
        (json!({"region": "west"}), json!(["model", "model[1m]"])),
        (json!({"enabledModels": []}), json!([])),
        (json!({"region": "east"}), json!([])),
    ] {
        assert_eq!(
            put(json!({"providerSpecificData": patch})).await.status(),
            StatusCode::OK
        );
        let saved = read().await.unwrap().unwrap();
        assert_eq!(saved["providerSpecificData"]["enabledModels"], expected);
    }
    let oauth = db::create_provider_connection(
        &pool,
        &json!({"provider":"codex","authType":"oauth","name":"oauth","accessToken":"private"}),
    )
    .await
    .unwrap();
    let oauth_id = oauth["id"].as_str().unwrap();
    assert_eq!(
        update(
            State(pool.clone()),
            Path(oauth_id.to_owned()),
            refreshes.clone(),
            json!({"apiKey":"ignored","accessToken":"ignored"})
                .to_string()
                .into()
        )
        .await
        .status(),
        StatusCode::OK
    );
    let saved = db::get_provider_connection_by_id(&pool, oauth_id)
        .await
        .unwrap()
        .unwrap();
    assert!(saved["apiKey"].is_null());
    assert_eq!(saved["accessToken"], "private");
    pool.close().await;
}
