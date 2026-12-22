//! The watcher and the API: an outside write becomes an event, the server's own write doesn't, a
//! stale save gets 409, and the guards hold.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::time::Duration;
use tower::ServiceExt;
use vcanvas::server::{self, AppState, Event, ServeOpts, Tailnet};
use vcanvas::store::{page_doc, OPERATOR};

fn doc_with(n: usize) -> Value {
    let els: Vec<_> = (0..n).map(|i| json!({"id": format!("e{i}"), "type": "rectangle", "x": i * 10, "y": 0, "width": 5, "height": 5, "version": 1})).collect();
    page_doc(json!(els), None, Value::Null, json!({}))
}

fn setup() -> (tempfile::TempDir, std::sync::Arc<AppState>, String) {
    let d = tempfile::tempdir().unwrap();
    let st = AppState::new(d.path().join("root"), d.path().join("state"));
    st.store.ensure_root().unwrap();
    let c = st.store.create_canvas("", "Board", Some("Main"), OPERATOR).unwrap();
    (d, st, c)
}

async fn next_page_change(rx: &mut tokio::sync::broadcast::Receiver<Event>, within: Duration) -> Option<Event> {
    let end = tokio::time::Instant::now() + within;
    loop {
        match tokio::time::timeout_at(end, rx.recv()).await {
            Ok(Ok(e @ Event::PageChanged { .. })) => return Some(e),
            Ok(Ok(_)) => continue,
            _ => return None,
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn outside_write_is_an_event_own_write_is_not() {
    let (_d, st, c) = setup();
    let mut rx = st.events.subscribe();
    server::start(st.clone(), ServeOpts { port: 0, watch: true }).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    // The server's own write (as a browser save does): skipped.
    let s = st.clone();
    let c2 = c.clone();
    tokio::task::spawn_blocking(move || s.store.write_page(&c2, "main", &doc_with(2), None, OPERATOR).unwrap()).await.unwrap();
    assert!(next_page_change(&mut rx, Duration::from_millis(1500)).await.is_none(), "own write gave an event");

    // Someone else writes the file (an agent's vcanvas, an editor): an event, with the new hash.
    let path = st.store.abs(&c).join("main.excalidraw");
    let bytes = serde_json::to_vec_pretty(&doc_with(5)).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    match next_page_change(&mut rx, Duration::from_secs(5)).await {
        Some(Event::PageChanged { canvas, page, hash, .. }) => {
            assert_eq!(canvas, c);
            assert_eq!(page, "main");
            assert_eq!(hash, vcanvas::store::hash_bytes(&bytes));
        }
        other => panic!("no page-changed event: {other:?}"),
    }
    // Any change marks the history dirty for the committer.
    assert!(st.cadence.lock().unwrap().dirty());

    // Another process using its own Store (as the CLI does) is also "outside".
    let other = vcanvas::store::Store::new(st.store.root.clone());
    let c3 = c.clone();
    tokio::task::spawn_blocking(move || other.write_page(&c3, "main", &doc_with(1), None, "agent").unwrap()).await.unwrap();
    assert!(next_page_change(&mut rx, Duration::from_secs(5)).await.is_some());
}

async fn call(st: &std::sync::Arc<AppState>, req: Request<Body>) -> (StatusCode, Value) {
    let res = server::app(st.clone()).oneshot(req).await.unwrap();
    let status = res.status();
    let body = res.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::String(String::from_utf8_lossy(&body).to_string())))
}

fn req(method: &str, uri: &str, host: &str, write: bool, body: Option<Value>) -> Request<Body> {
    let mut b = Request::builder().method(method).uri(uri).header("host", host);
    if write {
        b = b.header("x-vcanvas", "1");
    }
    if body.is_some() {
        b = b.header("content-type", "application/json");
    }
    b.body(body.map(|v| Body::from(v.to_string())).unwrap_or_default()).unwrap()
}

#[tokio::test]
async fn stale_put_gets_409_and_guards_hold() {
    let (_d, st, c) = setup();
    let local = "127.0.0.1:0"; // the port isn't bound in this test: 0
    let url = format!("/api/page?canvas={c}&page=main");

    let (s, v) = call(&st, req("GET", &url, local, false, None)).await;
    assert_eq!(s, StatusCode::OK);
    let h0 = v["hash"].as_str().unwrap().to_string();

    let body = json!({"doc": {"elements": doc_with(2)["elements"], "appState": {"viewBackgroundColor": "#ffffff"}}, "base": h0});
    let (s, v) = call(&st, req("PUT", &url, local, true, Some(body.clone()))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let h1 = v["hash"].as_str().unwrap().to_string();
    // Same base again: the file moved on, so 409 with the current hash.
    let (s, v) = call(&st, req("PUT", &url, local, true, Some(body))).await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["hash"], h1.as_str());

    // The /canvas prefix serves the same app.
    let (s, v) = call(&st, req("GET", "/canvas/api/tree", local, false, None)).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["tree"][0]["title"], "Board");

    // Writes need the custom header.
    let (s, _) = call(&st, req("POST", "/api/folder", local, false, Some(json!({"name": "X"})))).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    // Unknown hosts are refused (DNS rebinding).
    let (s, _) = call(&st, req("GET", "/api/tree", "evil.example:80", false, None)).await;
    assert_eq!(s, StatusCode::FORBIDDEN);

    // The tailnet name: only with the owner's login, which Tailscale serve sets.
    *st.tailnet.write().unwrap() = Tailnet { host: Some("box.tail1.ts.net".into()), owner: Some("owner@example.com".into()) };
    let mut r = req("GET", "/canvas/api/tree", "box.tail1.ts.net", false, None);
    let (s, _) = call(&st, r).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "no login");
    r = req("GET", "/canvas/api/tree", "box.tail1.ts.net", false, None);
    r.headers_mut().insert("tailscale-user-login", "someone@else.com".parse().unwrap());
    let (s, _) = call(&st, r).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "another login");
    r = req("GET", "/canvas/api/tree", "box.tail1.ts.net", false, None);
    r.headers_mut().insert("tailscale-user-login", "Owner@Example.com".parse().unwrap());
    let (s, _) = call(&st, r).await;
    assert_eq!(s, StatusCode::OK, "the owner");
    // A proxied request naming a local Host still needs the owner's login.
    r = req("GET", "/api/tree", local, false, None);
    r.headers_mut().insert("x-forwarded-for", "100.64.0.9".parse().unwrap());
    let (s, _) = call(&st, r).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "proxied, no login");
    r = req("GET", "/api/tree", local, false, None);
    r.headers_mut().insert("tailscale-user-login", "someone@else.com".parse().unwrap());
    let (s, _) = call(&st, r).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "proxied, another login");
}
