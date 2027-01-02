use axum::{body::{Body, to_bytes}, extract::ConnectInfo, http::Request};
use router9::{api, db, lib::auth::AuthState};
use serde::Deserialize;
use serde_json::Value;
use std::net::SocketAddr;
use tower::ServiceExt;

#[derive(Deserialize)]
struct Case {
    id: String,
    method: String,
    path: String,
    body: Option<String>,
    status: u16,
    methods: Option<String>,
    response: Option<Value>,
}

#[derive(Deserialize)]
struct StreamCase {
    id: String,
    raw: String,
    model: String,
    response: Value,
}

#[tokio::test]
#[ignore = "Requires external isolation and one PARITY_CASE per process"]
async fn node_route_contract() {
    assert_eq!(std::env::var("PARITY_ISOLATED").as_deref(), Ok("1"));
    assert!(std::env::var_os("JWT_SECRET").is_none());
    let id = std::env::var("PARITY_CASE").unwrap();
    let node = std::env::var_os("PARITY_NODE_OUTPUT").map(|raw| {
        let measurements: Value = serde_json::from_str(raw.to_str().unwrap()).unwrap();
        measurements.get(id.as_str()).expect("missing Node observation").clone()
    });
    let streams: Vec<StreamCase> = serde_json::from_str(include_str!("sse.json")).unwrap();
    if let Some(case) = streams.into_iter().find(|c| c.id == id) {
        let mut collector = router9::open_sse::transformer::ChatCollector::default();
        for byte in case.raw.as_bytes().chunks(1) {
            collector.push(byte);
        }
        let expected = (!case.response.is_null()).then_some(case.response);
        let actual = collector.finish(&case.model);
        assert_eq!(actual, expected, "{id}");
        if let Some(observed) = node {
            assert_eq!(actual.unwrap_or(Value::Null), observed, "Node: {id}");
        }
        return;
    }
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    let case = cases.into_iter().find(|c| c.id == id).expect("unknown case");
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    if id == "chat-missing-model" {
        db::update_settings(&pool, &serde_json::json!({"requireApiKey": false})).await.unwrap();
    }
    let app = api::router(AuthState::new(pool.clone(), dir.path()).unwrap());
    let mut req = Request::builder()
        .method(case.method.as_str())
        .uri(case.path.as_str())
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 41000))));
    if case.body.is_some() {
        req = req.header("content-type", "application/json");
    }
    let res = app.oneshot(req.body(Body::from(case.body.unwrap_or_default())).unwrap()).await.unwrap();
    assert_eq!(res.status().as_u16(), case.status, "{id}");
    let status = res.status().as_u16();
    let mut headers = Vec::new();
    for (name, expected) in [
        ("content-type", case.response.as_ref().map(|_| "application/json")),
        ("access-control-allow-origin", Some("*")),
        ("access-control-allow-methods", case.methods.as_deref()),
        ("access-control-allow-headers", case.methods.as_ref().map(|_| "*")),
        ("set-cookie", None),
    ] {
        let values: Vec<_> = res.headers().get_all(name).iter().map(|v| v.to_str().unwrap()).collect();
        headers.push(values.first().map(|value| value.to_string()));
        assert_eq!(values, expected.into_iter().collect::<Vec<_>>(), "{id}: {name}");
    }
    let expected = case.response.map(|v| serde_json::to_vec(&v).unwrap()).unwrap_or_default();
    let bytes = to_bytes(res.into_body(), expected.len()).await.unwrap();
    assert_eq!(&bytes[..], expected.as_slice(), "{id}");
    if let Some(observed) = node {
        let actual = serde_json::json!({"status": status, "headers": headers, "bytes": bytes.as_ref()});
        assert_eq!(actual, observed, "Node: {id}");
    }
    pool.close().await;
}
