//! The local web app and its JSON API. It answers 127.0.0.1 (and localhost) on its port, and the
//! owner's tailnet login when Tailscale serve forwards /canvas to it. The same app is served with
//! or without a /canvas prefix; every URL the page uses is relative.

use crate::git::Cadence;
use crate::store::{Conflict, Known, PageMeta, Recent, Store, Target};
use anyhow::{anyhow, Result};
use axum::body::Body;
use axum::extract::{Path as AxPath, Query, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;
use tokio::sync::{broadcast, oneshot};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower::Layer;

#[derive(RustEmbed)]
#[folder = "web/dist/"]
pub struct Assets;

pub const DEFAULT_PORT: u16 = 8776;
pub const WRITE_HEADER: &str = "x-vcanvas";
pub const LOGIN_HEADER: &str = "tailscale-user-login";

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Event {
    Tree,
    PageChanged { canvas: String, page: String, hash: String, by: String },
    Status,
}

pub struct Job {
    pub kind: String,
    pub input: Value,
    pub tx: Option<oneshot::Sender<Value>>,
}

#[derive(Default, Clone)]
pub struct Tailnet {
    pub host: Option<String>,
    pub owner: Option<String>,
}

pub struct AppState {
    pub store: Store,
    pub recent: Recent,
    pub events: broadcast::Sender<Event>,
    pub jobs: Mutex<HashMap<String, Job>>,
    pub cadence: Mutex<Cadence>,
    pub port: RwLock<u16>,
    pub tailnet: RwLock<Tailnet>,
}

impl AppState {
    pub fn new(root: std::path::PathBuf, state_dir: std::path::PathBuf) -> Arc<Self> {
        let known: Known = Arc::new(Mutex::new(HashMap::new()));
        let (tx, _) = broadcast::channel(256);
        Arc::new(AppState {
            store: Store::new(root).with_known(known),
            recent: Recent::new(state_dir),
            events: tx,
            jobs: Mutex::new(HashMap::new()),
            cadence: Mutex::new(Cadence::from_env()),
            port: RwLock::new(0),
            tailnet: RwLock::new(Tailnet::default()),
        })
    }
    pub fn emit(&self, e: Event) {
        let _ = self.events.send(e);
    }
}

// ---------- errors ----------

pub struct ApiError(anyhow::Error);
impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(e: E) -> Self {
        ApiError(e.into())
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if let Some(c) = self.0.downcast_ref::<Conflict>() {
            return (StatusCode::CONFLICT, Json(json!({"error": c.to_string(), "hash": c.hash}))).into_response();
        }
        (StatusCode::BAD_REQUEST, Json(json!({"error": format!("{:#}", self.0)}))).into_response()
    }
}
type ApiResult<T> = std::result::Result<T, ApiError>;

/// Runs blocking store work off the async threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> ApiResult<T> {
    Ok(tokio::task::spawn_blocking(f).await.map_err(|e| anyhow!("{e}"))??)
}

// ---------- the router ----------

pub fn router(st: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/tree", get(tree))
        .route("/api/page", get(get_page).put(put_page).post(new_page))
        .route("/api/folder", post(new_folder))
        .route("/api/canvas", post(new_canvas))
        .route("/api/rename", post(rename))
        .route("/api/move", post(move_to))
        .route("/api/duplicate", post(duplicate))
        .route("/api/delete", post(delete))
        .route("/api/recent", post(touch_recent))
        .route("/api/events", get(events))
        .route("/api/job/{token}", get(job_get).post(job_put))
        .route("/__vc_slash", get(|| async { Redirect::permanent("canvas/") }))
        .fallback(static_file)
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(st.clone(), guard))
        .with_state(st)
}

/// Strips a /canvas prefix before routing, so the app answers both / and /canvas/.
pub fn strip_prefix<B>(mut req: axum::http::Request<B>) -> axum::http::Request<B> {
    let path = req.uri().path().to_string();
    let new_path = if path == "/canvas" {
        Some("/__vc_slash".to_string())
    } else {
        path.strip_prefix("/canvas/").map(|rest| format!("/{rest}"))
    };
    if let Some(np) = new_path {
        let pq = match req.uri().query() {
            Some(q) => format!("{np}?{q}"),
            None => np,
        };
        if let Ok(u) = pq.parse::<Uri>() {
            *req.uri_mut() = u;
        }
    }
    req
}

pub fn app(st: Arc<AppState>) -> impl tower::Service<
    axum::http::Request<Body>,
    Response = Response,
    Error = std::convert::Infallible,
    Future = impl Send,
> + Clone {
    tower::util::MapRequestLayer::new(strip_prefix::<Body>).layer(router(st))
}

fn host_only(h: &str) -> &str {
    h.trim_end_matches(":443")
}

/// Host allow-list, the owner's tailnet login for tailnet requests, and a custom header on every
/// write (a cross-site form or fetch can't add one without a CORS answer, which never comes).
async fn guard(State(st): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("").to_lowercase();
    let port = *st.port.read().unwrap();
    let local = [format!("127.0.0.1:{port}"), format!("localhost:{port}"), format!("[::1]:{port}")];
    let login = req.headers().get(LOGIN_HEADER).and_then(|h| h.to_str().ok()).unwrap_or("").to_lowercase();
    // A request that came through a proxy (Tailscale serve adds these) counts as from the tailnet,
    // whatever Host it names: it must carry the owner's login.
    let proxied = req.headers().contains_key(LOGIN_HEADER) || req.headers().contains_key("x-forwarded-for");
    let tn = st.tailnet.read().unwrap().clone();
    let is_owner = matches!(&tn.owner, Some(o) if !o.is_empty() && &login == o);
    let ok = if proxied {
        is_owner && (local.iter().any(|l| l == &host) || tn.host.as_deref() == Some(host_only(&host)))
    } else {
        local.iter().any(|l| l == &host)
    };
    if !ok {
        return (StatusCode::FORBIDDEN, "Varys Canvas answers this computer, and your own tailnet login, only.\n").into_response();
    }
    let m = req.method().clone();
    if m != Method::GET && m != Method::HEAD && req.headers().get(WRITE_HEADER).map(|v| v.as_bytes()) != Some(b"1") {
        return (StatusCode::FORBIDDEN, "missing write header\n").into_response();
    }
    next.run(req).await
}

async fn static_file(uri: Uri) -> Response {
    let mut path = uri.path().trim_start_matches('/').to_string();
    if path.is_empty() {
        path = "index.html".into();
    }
    match Assets::get(&path) {
        Some(f) => {
            let mime = f.metadata.mimetype().to_string();
            let cache = if path == "index.html" { "no-cache" } else { "public, max-age=3600" };
            Response::builder()
                .header(header::CONTENT_TYPE, mime)
                .header(header::CACHE_CONTROL, cache)
                .header("x-content-type-options", "nosniff")
                .body(Body::from(f.data.into_owned()))
                .unwrap()
        }
        None => (StatusCode::NOT_FOUND, "not found\n").into_response(),
    }
}

// ---------- handlers ----------

#[derive(Serialize)]
struct RecentOut {
    canvas: String,
    page: String,
    at: u64,
    title: String,
    page_title: String,
}

async fn tree(State(st): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let (tree, recent, last) = blocking(move || {
        let tree = s.store.tree()?;
        let recent: Vec<RecentOut> = s
            .recent
            .existing(&s.store)
            .into_iter()
            .filter_map(|e| {
                let m = s.store.read_meta(&e.canvas).ok()?;
                let pt = m.pages.iter().find(|p| p.id == e.page).map(|p| p.title.clone()).unwrap_or_default();
                Some(RecentOut { canvas: e.canvas, page: e.page, at: e.at, title: m.title, page_title: pt })
            })
            .take(5)
            .collect();
        Ok((tree, recent, crate::git::last_commit(&s.store.root)))
    })
    .await?;
    let dirty = st.cadence.lock().unwrap().dirty();
    Ok(Json(json!({"tree": tree, "recent": recent, "lastCommit": last, "dirty": dirty})))
}

#[derive(Deserialize)]
struct PageQ {
    canvas: String,
    page: String,
}

async fn get_page(State(st): State<Arc<AppState>>, Query(q): Query<PageQ>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || {
        let (doc, hash) = s.store.read_page(&q.canvas, &q.page)?;
        let meta = s.store.read_meta(&q.canvas)?;
        let pm = meta.pages.iter().find(|p| p.id == q.page).cloned();
        Ok(Json(json!({"doc": doc, "hash": hash, "page": pm, "canvasTitle": meta.title, "path": s.store.display_path(&q.canvas)})))
    })
    .await
}

#[derive(Deserialize)]
struct PutBody {
    doc: Value,
    base: Option<String>,
}

/// The browser's save: the page's elements, its background and grid, and image files.
pub fn doc_from_client(doc: &Value) -> Value {
    let app = doc.get("appState").cloned().unwrap_or(Value::Null);
    crate::store::page_doc(
        doc.get("elements").cloned().unwrap_or(json!([])),
        app.get("viewBackgroundColor").and_then(|v| v.as_str()),
        app.get("gridSize").cloned().unwrap_or(Value::Null),
        doc.get("files").cloned().unwrap_or(json!({})),
    )
}

async fn put_page(State(st): State<Arc<AppState>>, Query(q): Query<PageQ>, Json(b): Json<PutBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let out = blocking(move || {
        let doc = doc_from_client(&b.doc);
        let h = s.store.write_page(&q.canvas, &q.page, &doc, b.base.as_deref(), crate::store::OPERATOR)?;
        Ok(h)
    })
    .await;
    match out {
        Ok(h) => Ok(Json(json!({"hash": h}))),
        Err(e) => Err(e),
    }
}

#[derive(Deserialize)]
struct NewPage {
    canvas: String,
    title: String,
    doc: Option<Value>,
}

async fn new_page(State(st): State<Arc<AppState>>, Json(b): Json<NewPage>) -> ApiResult<Json<PageMeta>> {
    let s = st.clone();
    let pm = blocking(move || {
        let doc = b.doc.as_ref().map(doc_from_client).unwrap_or_else(crate::store::empty_doc);
        s.store.add_page(&b.canvas, &b.title, doc, crate::store::OPERATOR)
    })
    .await?;
    st.emit(Event::Tree);
    Ok(Json(pm))
}

#[derive(Deserialize)]
struct NewFolder {
    #[serde(default)]
    parent: String,
    name: String,
}

async fn new_folder(State(st): State<Arc<AppState>>, Json(b): Json<NewFolder>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let p = blocking(move || s.store.create_folder(&b.parent, &b.name)).await?;
    st.emit(Event::Tree);
    Ok(Json(json!({"path": p})))
}

#[derive(Deserialize)]
struct NewCanvas {
    #[serde(default)]
    folder: String,
    title: String,
}

async fn new_canvas(State(st): State<Arc<AppState>>, Json(b): Json<NewCanvas>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let (p, page) = blocking(move || {
        let p = s.store.create_canvas(&b.folder, &b.title, Some("Page 1"), crate::store::OPERATOR)?;
        let page = s.store.read_meta(&p)?.pages.first().map(|x| x.id.clone()).unwrap_or_default();
        Ok((p, page))
    })
    .await?;
    st.emit(Event::Tree);
    Ok(Json(json!({"path": p, "page": page})))
}

#[derive(Deserialize)]
pub struct TargetIn {
    kind: String,
    path: String,
    page: Option<String>,
}

impl TargetIn {
    fn target(&self) -> Result<Target> {
        let path = crate::store::check_rel(&self.path)?;
        Ok(match self.kind.as_str() {
            "folder" => Target::Folder(path),
            "canvas" => Target::Canvas(path),
            "page" => Target::Page(path, self.page.clone().ok_or_else(|| anyhow!("which page?"))?),
            k => return Err(anyhow!("unknown kind {k}")),
        })
    }
}

fn target_json(t: &Target) -> Value {
    match t {
        Target::Folder(p) => json!({"kind": "folder", "path": p}),
        Target::Canvas(p) => json!({"kind": "canvas", "path": p}),
        Target::Page(p, id) => json!({"kind": "page", "path": p, "page": id}),
    }
}

#[derive(Deserialize)]
struct RenameBody {
    #[serde(flatten)]
    t: TargetIn,
    title: String,
}

async fn rename(State(st): State<Arc<AppState>>, Json(b): Json<RenameBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let t = blocking(move || s.store.rename(&b.t.target()?, &b.title)).await?;
    st.emit(Event::Tree);
    Ok(Json(target_json(&t)))
}

#[derive(Deserialize)]
struct MoveBody {
    #[serde(flatten)]
    t: TargetIn,
    dest: String,
}

async fn move_to(State(st): State<Arc<AppState>>, Json(b): Json<MoveBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let t = blocking(move || s.store.move_to(&b.t.target()?, &b.dest)).await?;
    st.emit(Event::Tree);
    Ok(Json(target_json(&t)))
}

async fn duplicate(State(st): State<Arc<AppState>>, Json(b): Json<TargetIn>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let t = blocking(move || s.store.duplicate(&b.target()?)).await?;
    st.emit(Event::Tree);
    Ok(Json(target_json(&t)))
}

async fn delete(State(st): State<Arc<AppState>>, Json(b): Json<TargetIn>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || s.store.delete(&b.target()?)).await?;
    st.emit(Event::Tree);
    st.emit(Event::Status);
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct RecentBody {
    canvas: String,
    page: String,
}

async fn touch_recent(State(st): State<Arc<AppState>>, Json(b): Json<RecentBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || s.recent.touch(&crate::store::check_rel(&b.canvas)?, &b.page)).await?;
    Ok(Json(json!({"ok": true})))
}

async fn events(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    let rx = st.events.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|e| match e {
        Ok(ev) => Some(Ok::<_, std::convert::Infallible>(SseEvent::default().data(serde_json::to_string(&ev).unwrap()))),
        Err(_) => Some(Ok(SseEvent::default().data("{\"type\":\"tree\"}"))),
    });
    let mut r = Sse::new(stream).keep_alive(KeepAlive::default()).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    r
}

async fn job_get(State(st): State<Arc<AppState>>, AxPath(token): AxPath<String>) -> ApiResult<Json<Value>> {
    let jobs = st.jobs.lock().unwrap();
    let j = jobs.get(&token).ok_or_else(|| anyhow!("no such job"))?;
    Ok(Json(json!({"kind": j.kind, "input": j.input})))
}

async fn job_put(State(st): State<Arc<AppState>>, AxPath(token): AxPath<String>, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    let tx = {
        let mut jobs = st.jobs.lock().unwrap();
        jobs.get_mut(&token).and_then(|j| j.tx.take())
    };
    match tx {
        Some(tx) => {
            let _ = tx.send(v);
            Ok(Json(json!({"ok": true})))
        }
        None => Err(anyhow!("no such job").into()),
    }
}

// ---------- running ----------

pub struct ServeOpts {
    pub port: u16,
    pub watch: bool,
}

/// This computer's tailnet name and the owner's login, from `tailscale status`
/// ($VCANVAS_TAILNET_HOST and $VCANVAS_OWNER_LOGIN override).
pub fn discover_tailnet() -> Tailnet {
    let env_host = std::env::var("VCANVAS_TAILNET_HOST").ok().filter(|s| !s.is_empty());
    let env_owner = std::env::var("VCANVAS_OWNER_LOGIN").ok().filter(|s| !s.is_empty());
    let mut t = Tailnet { host: env_host.map(|s| s.to_lowercase()), owner: env_owner.map(|s| s.to_lowercase()) };
    if t.host.is_some() && t.owner.is_some() {
        return t;
    }
    if let Some(v) = tailscale_json(&["status", "--json"]) {
        let me = &v["Self"];
        if t.host.is_none() {
            t.host = me["DNSName"].as_str().map(|s| s.trim_end_matches('.').to_lowercase()).filter(|s| !s.is_empty());
        }
        if t.owner.is_none() {
            let uid = me["UserID"].to_string();
            t.owner = v["User"][&uid]["LoginName"].as_str().map(|s| s.to_lowercase()).filter(|s| !s.is_empty());
        }
    }
    t
}

pub fn tailscale_json(args: &[&str]) -> Option<Value> {
    let out = std::process::Command::new("tailscale").args(args).stderr(std::process::Stdio::null()).output().ok()?;
    serde_json::from_slice(&out.stdout).ok()
}

/// Binds 127.0.0.1:<port> (0 for any) and serves. With `watch`, also runs the file watcher and the
/// git committer.
pub async fn start(st: Arc<AppState>, opts: ServeOpts) -> Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", opts.port)).await?;
    let addr = listener.local_addr()?;
    *st.port.write().unwrap() = addr.port();
    if opts.watch {
        st.store.ensure_root()?;
        crate::watch::spawn(st.clone())?;
        spawn_committer(st.clone());
        let s = st.clone();
        tokio::spawn(async move {
            loop {
                let t = tokio::task::spawn_blocking(discover_tailnet).await.unwrap_or_default();
                *s.tailnet.write().unwrap() = t;
                tokio::time::sleep(std::time::Duration::from_secs(600)).await;
            }
        });
    }
    let svc = app(st.clone());
    let h = tokio::spawn(async move {
        let _ = axum::serve(listener, axum::ServiceExt::<axum::http::Request<Body>>::into_make_service(svc)).await;
    });
    Ok((addr, h))
}

fn spawn_committer(st: Arc<AppState>) {
    tokio::spawn(async move {
        let mut iv = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            iv.tick().await;
            let due = st.cadence.lock().unwrap().due(Instant::now());
            if !due {
                continue;
            }
            st.cadence.lock().unwrap().committed();
            let s = st.clone();
            let r = tokio::task::spawn_blocking(move || {
                let _l = s.store.lock()?;
                crate::git::commit_all(&s.store.root)
            })
            .await;
            match r {
                Ok(Ok(_)) => st.emit(Event::Status),
                Ok(Err(e)) => eprintln!("vcanvas: commit failed: {e:#}"),
                Err(e) => eprintln!("vcanvas: commit failed: {e}"),
            }
        }
    });
}
