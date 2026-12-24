//! The local web app and its JSON API. It answers 127.0.0.1 (and localhost) on its port, and the
//! owner's tailnet login when Tailscale serve forwards /canvas to it. The same app is served with
//! or without a /canvas prefix; every URL the page uses is relative.

use crate::git::Cadence;
use crate::space::Space;
use crate::store::{Conflict, Known, PageMeta, Recent, Store, Target};
use anyhow::{anyhow, Result};
use axum::body::{Body, Bytes};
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
    /// A browser saved a page: pictures of it in open notes are drawn again. `client` says which
    /// browser, so another one with the same page open can take the new version.
    PageSaved { canvas: String, page: String, hash: String, client: String },
    /// Someone else wrote a note's file.
    NoteChanged { path: String, hash: String },
    /// A browser saved a note; `client` says which, so the others can take it.
    NoteSaved { path: String, hash: String, client: String },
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
    /// Both roots; `store` is the open one.
    pub space: Space,
    pub store: Store,
    pub recent: Recent,
    pub events: broadcast::Sender<Event>,
    pub jobs: Mutex<HashMap<String, Job>>,
    pub cadence: Mutex<Cadence>,
    pub port: RwLock<u16>,
    pub tailnet: RwLock<Tailnet>,
    /// Varys's link file (varys.rs); None until `serve` sets it, so a throwaway server never asks.
    pub varys: RwLock<Option<std::path::PathBuf>>,
    /// One at a time finds or makes a goal's note.
    pub goal_notes: Mutex<()>,
}

impl AppState {
    /// The open root only.
    pub fn new(root: std::path::PathBuf, state_dir: std::path::PathBuf) -> Arc<Self> {
        Self::over(Space::open_only(root, Known::default()), state_dir)
    }
    /// The open root and the private one beside it: what the app itself runs with.
    pub fn with_private(root: std::path::PathBuf, state_dir: std::path::PathBuf) -> Arc<Self> {
        Self::over(Space::with_private(root, Known::default()), state_dir)
    }
    fn over(space: Space, state_dir: std::path::PathBuf) -> Arc<Self> {
        let (tx, _) = broadcast::channel(256);
        Arc::new(AppState {
            store: space.open.clone(),
            space,
            recent: Recent::new(state_dir),
            events: tx,
            jobs: Mutex::new(HashMap::new()),
            cadence: Mutex::new(Cadence::from_env()),
            port: RwLock::new(0),
            tailnet: RwLock::new(Tailnet::default()),
            varys: RwLock::new(None),
            goal_notes: Mutex::new(()),
        })
    }
    /// The recent list of the root `s`: the private one keeps its own.
    fn recent_of(&self, s: &Store) -> Recent {
        if s.root == self.store.root { Recent { file: self.recent.file.clone() } } else { Recent::new(s.root.join(".state")) }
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
        if let Some(o) = self.0.downcast_ref::<crate::varys::OpenUnder>() {
            return (StatusCode::CONFLICT, Json(json!({"error": o.to_string(), "open": o.0}))).into_response();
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
        .route("/api/note", get(get_note).put(put_note).post(new_note))
        .route("/api/asset", get(get_asset).post(put_asset))
        .route("/api/search", get(search))
        .route("/api/private", post(set_private))
        .route("/api/goals", get(goals))
        .route("/api/goal", get(get_goal))
        .route("/api/goal/step", post(goal_step))
        .route("/api/goal/note", post(goal_note))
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
    let mut res = guarded(req, next).await;
    let h = res.headers_mut();
    h.entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(CSP));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    // Browsers look up the hosts of links on a page ahead of a click; that would leave the computer.
    h.insert(header::X_DNS_PREFETCH_CONTROL, HeaderValue::from_static("off"));
    res
}

/// Nothing on a page may load from, or send to, any other host.
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; \
    worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

async fn guarded(req: Request, next: Next) -> Response {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    at: u64,
    title: String,
    page_title: String,
}

async fn tree(State(st): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let (tree, recent, last) = blocking(move || {
        let tree = s.space.tree()?;
        let mut recent: Vec<RecentOut> = vec![];
        for store in s.space.stores() {
            recent.extend(s.recent_of(store).existing(store).into_iter().filter_map(|e| {
                if let Some(n) = e.note {
                    let title = crate::store::note_title(&n);
                    return Some(RecentOut { canvas: String::new(), page: String::new(), note: Some(n), at: e.at, title, page_title: String::new() });
                }
                let m = store.read_meta(&e.canvas).ok()?;
                let pt = m.pages.iter().find(|p| p.id == e.page).map(|p| p.title.clone()).unwrap_or_default();
                Some(RecentOut { canvas: e.canvas, page: e.page, note: None, at: e.at, title: m.title, page_title: pt })
            }));
        }
        recent.sort_by_key(|r| std::cmp::Reverse(r.at));
        recent.truncate(5);
        let last = s.space.stores().iter().filter_map(|x| crate::git::last_commit(&x.root)).max();
        Ok((tree, recent, last))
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
        let store = s.space.of(&q.canvas);
        let (doc, hash) = store.read_page(&q.canvas, &q.page)?;
        let meta = store.read_meta(&q.canvas)?;
        let pm = meta.pages.iter().find(|p| p.id == q.page).cloned();
        Ok(Json(json!({"doc": doc, "hash": hash, "page": pm, "canvasTitle": meta.title, "path": store.display_path(&q.canvas)})))
    })
    .await
}

#[derive(Deserialize)]
struct PutBody {
    doc: Value,
    /// The version the edit started from: a save that doesn't name one is refused.
    base: String,
    #[serde(default)]
    client: String,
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
    let client = b.client.clone();
    let (h, q) = blocking(move || {
        let doc = doc_from_client(&b.doc);
        let h = s.space.of(&q.canvas).write_page(&q.canvas, &q.page, &doc, Some(&b.base), crate::store::OPERATOR)?;
        Ok((h, q))
    })
    .await?;
    st.emit(Event::PageSaved { canvas: q.canvas, page: q.page, hash: h.clone(), client });
    Ok(Json(json!({"hash": h})))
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
        s.space.of(&b.canvas).add_page(&b.canvas, &b.title, doc, crate::store::OPERATOR)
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
    let p = blocking(move || s.space.for_new(&b.parent).create_folder(&b.parent, &b.name)).await?;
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
        let store = s.space.for_new(&b.folder);
        let p = store.create_canvas(&b.folder, &b.title, Some("Page 1"), crate::store::OPERATOR)?;
        let page = store.read_meta(&p)?.pages.first().map(|x| x.id.clone()).unwrap_or_default();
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
            "note" => Target::Note(path),
            k => return Err(anyhow!("unknown kind {k}")),
        })
    }
}

fn target_json(t: &Target) -> Value {
    match t {
        Target::Folder(p) => json!({"kind": "folder", "path": p}),
        Target::Canvas(p) => json!({"kind": "canvas", "path": p}),
        Target::Page(p, id) => json!({"kind": "page", "path": p, "page": id}),
        Target::Note(p) => json!({"kind": "note", "path": p}),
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
    let t = blocking(move || {
        let t = b.t.target()?;
        s.space.of(t.path()).rename(&t, &b.title)
    })
    .await?;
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
    let t = blocking(move || {
        let t = b.t.target()?;
        let from = s.space.of(t.path());
        let landed = s.space.move_to(&t, &b.dest)?;
        s.recent_of(from).forget(&t)?;
        Ok(landed)
    })
    .await?;
    st.emit(Event::Tree);
    Ok(Json(target_json(&t)))
}

async fn duplicate(State(st): State<Arc<AppState>>, Json(b): Json<TargetIn>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let t = blocking(move || {
        let t = b.target()?;
        s.space.of(t.path()).duplicate(&t)
    })
    .await?;
    st.emit(Event::Tree);
    Ok(Json(target_json(&t)))
}

async fn delete(State(st): State<Arc<AppState>>, Json(b): Json<TargetIn>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || {
        let t = b.target()?;
        s.space.of(t.path()).delete(&t)
    })
    .await?;
    st.emit(Event::Tree);
    st.emit(Event::Status);
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct RecentBody {
    #[serde(default)]
    canvas: String,
    #[serde(default)]
    page: String,
    note: Option<String>,
}

async fn touch_recent(State(st): State<Arc<AppState>>, Json(b): Json<RecentBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || {
        let path = crate::store::check_rel(b.note.as_ref().unwrap_or(&b.canvas))?;
        let store = s.space.of(&path);
        // Under the lock, and only for what is still there: a late call must not write the name of
        // something that has just become private into the open list.
        let _l = store.lock()?;
        match &b.note {
            Some(_) if store.is_note(&path) => s.recent_of(store).touch_note(&path),
            None if store.is_canvas(&path) => s.recent_of(store).touch(&path, &b.page),
            _ => Ok(()),
        }
    })
    .await?;
    Ok(Json(json!({"ok": true})))
}

// ---------- notes ----------

#[derive(Deserialize)]
struct NoteQ {
    path: String,
}

async fn get_note(State(st): State<Arc<AppState>>, Query(q): Query<NoteQ>) -> ApiResult<Json<Value>> {
    blocking(move || {
        let (text, hash) = st.space.of(&q.path).read_note(&q.path)?;
        Ok(Json(json!({"text": text, "hash": hash, "title": crate::store::note_title(&q.path), "private": st.space.is_private(&q.path)})))
    })
    .await
}

#[derive(Deserialize)]
struct PutNote {
    text: String,
    base: String,
    #[serde(default)]
    client: String,
}

async fn put_note(State(st): State<Arc<AppState>>, Query(q): Query<NoteQ>, Json(b): Json<PutNote>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    let path = q.path.clone();
    let hash = blocking(move || {
        // A note that is gone and is written again goes where a new one would: at the top level that
        // is the private root, and nothing on the disk says any more which one it was in.
        let gone = b.base.is_empty() && s.space.stores().iter().all(|x| !x.is_note(&path));
        let store = if gone { s.space.for_new(&crate::store::parent_rel(&path)) } else { s.space.of(&path) };
        store.write_note(&path, &b.text, &b.base)
    })
    .await?;
    st.emit(Event::NoteSaved { path: q.path, hash: hash.clone(), client: b.client });
    Ok(Json(json!({"hash": hash})))
}

#[derive(Deserialize)]
struct NewNote {
    #[serde(default)]
    folder: String,
    title: String,
    #[serde(default)]
    text: String,
}

async fn new_note(State(st): State<Arc<AppState>>, Json(b): Json<NewNote>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    // One kept beside another ("mine", "theirs") starts as its copy: the goal stays with the first.
    let p = blocking(move || s.space.for_new(&b.folder).create_note(&b.folder, &b.title, &crate::varys::without_goal(&b.text))).await?;
    st.emit(Event::Tree);
    Ok(Json(json!({"path": p})))
}

#[derive(Deserialize)]
struct AssetQ {
    note: String,
    /// GET: the picture's path, relative to the note's folder.
    #[serde(default)]
    src: String,
    /// POST: the file's own name.
    #[serde(default)]
    name: String,
}

async fn get_asset(State(st): State<Arc<AppState>>, Query(q): Query<AssetQ>) -> Response {
    match blocking(move || st.space.of(&q.note).read_asset(&q.note, &q.src)).await {
        Ok((bytes, mime)) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "no-cache")
            .header("x-content-type-options", "nosniff")
            // An SVG opened by itself is a page: give it no rights at all.
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
            .body(Body::from(bytes))
            .unwrap(),
        Err(_) => (StatusCode::NOT_FOUND, "no picture there\n").into_response(),
    }
}

async fn put_asset(State(st): State<Arc<AppState>>, Query(q): Query<AssetQ>, body: Bytes) -> ApiResult<Json<Value>> {
    let src = blocking(move || st.space.of(&q.note).add_asset(&q.note, &q.name, &body)).await?;
    Ok(Json(json!({"src": src})))
}

#[derive(Deserialize)]
struct SearchQ {
    q: String,
}

async fn search(State(st): State<Arc<AppState>>, Query(q): Query<SearchQ>) -> ApiResult<Json<crate::search::Results>> {
    blocking(move || Ok(Json(crate::search::search(&st.space, &q.q)))).await
}

#[derive(Deserialize)]
struct PrivateBody {
    path: String,
    private: bool,
}

/// The folder switch, "Varys can read this folder".
async fn set_private(State(st): State<Arc<AppState>>, Json(b): Json<PrivateBody>) -> ApiResult<Json<Value>> {
    let s = st.clone();
    blocking(move || {
        s.space.set_private(&b.path, b.private)?;
        // The folder's names leave the list of the root it left.
        let left = if b.private { Some(&s.space.open) } else { s.space.private.as_ref() };
        if let Some(left) = left {
            s.recent_of(left).forget(&Target::Folder(crate::store::check_rel(&b.path)?))?;
        }
        Ok(())
    })
    .await?;
    st.emit(Event::Tree);
    st.emit(Event::Status);
    Ok(Json(json!({"ok": true})))
}

// ---------- goals (varys.rs) ----------

/// Varys asks this before it offers to open a goal's note.
async fn goals(State(st): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(json!({"goals": crate::varys::can_open(&st)})))).await
}

#[derive(Deserialize)]
struct GoalQ {
    goal: String,
}

async fn get_goal(State(st): State<Arc<AppState>>, Query(q): Query<GoalQ>) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(crate::varys::read(&st, &q.goal)))).await
}

async fn goal_step(State(st): State<Arc<AppState>>, Json(b): Json<Value>) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(crate::varys::step(&st, b["goal"].as_str().unwrap_or_default(), &b)?))).await
}

async fn goal_note(State(st): State<Arc<AppState>>, Json(q): Json<GoalQ>) -> ApiResult<Json<Value>> {
    blocking(move || Ok(Json(json!({"path": crate::varys::open_note(&st, &q.goal)?})))).await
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
        st.space.ensure_roots()?;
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
                // Each root by itself: trouble in one must not stop the other's history.
                for store in s.space.stores() {
                    let r = store.lock().and_then(|_l| crate::git::commit_all_as(&store.root, store.known.as_ref()));
                    if let Err(e) = r {
                        eprintln!("vcanvas: commit failed in {}: {e:#}", store.root.display());
                        s.cadence.lock().unwrap().changed(Instant::now()); // try again after a quiet minute
                    }
                }
            })
            .await;
            match r {
                Ok(()) => st.emit(Event::Status),
                Err(e) => eprintln!("vcanvas: commit failed: {e}"),
            }
        }
    });
}
