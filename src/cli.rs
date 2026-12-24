//! `vcanvas`: the server and the agents' drawing commands, in one binary.

use crate::space::private_root;
use crate::store::{enc, in_private, Conflict, Node, Store, Target, AGENT, OPERATOR};
use anyhow::{anyhow, bail, Context, Result};
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::io::Read;
use std::path::PathBuf;
use std::time::SystemTime;

#[derive(Parser)]
#[command(name = "vcanvas", version, about = "Varys Canvas: Excalidraw boards and Markdown notes in folders, on this computer only.")]
pub struct Cli {
    /// Where the boards live (default: $VCANVAS_ROOT or ~/varys-canvases).
    #[arg(long, global = true)]
    pub root: Option<PathBuf>,
    #[command(subcommand)]
    pub cmd: Cmd,
}

#[derive(Subcommand)]
pub enum Cmd {
    /// Run the app on 127.0.0.1 (the systemd service runs this).
    Serve {
        #[arg(long, default_value_t = crate::server::DEFAULT_PORT)]
        port: u16,
    },
    /// Make the starting folders and the Varys task-flow board (safe to run again).
    Seed,
    /// Make a canvas: vcanvas new "Folder/Canvas title".
    New {
        path: String,
    },
    /// Add a page drawn from element skeletons: vcanvas page "Folder/Canvas" "Page title" --from f.json
    Page {
        canvas: String,
        title: String,
        /// A JSON file of element skeletons (or - for stdin): an array, {"elements": [...]}, or a full .excalidraw file.
        #[arg(long)]
        from: String,
    },
    /// Replace a page's drawing: vcanvas write "Folder/Canvas/Page" --from f.json
    Write {
        page: String,
        #[arg(long)]
        from: String,
        /// Overwrite even a page the operator edited last.
        #[arg(long)]
        force: bool,
    },
    /// List folders, canvases, pages and notes (private folders are left out).
    Ls {
        path: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Export a page as PNG or SVG: vcanvas export "Folder/Canvas/Page" --png [-o out.png]
    Export {
        page: String,
        #[arg(long, conflicts_with = "svg")]
        png: bool,
        #[arg(long)]
        svg: bool,
        #[arg(short = 'o', long)]
        out: Option<PathBuf>,
        /// Dark background.
        #[arg(long)]
        dark: bool,
    },
    /// Print the link to a folder, canvas, page or note.
    Link {
        path: String,
    },
}

pub fn main() -> Result<i32> {
    let cli = Cli::parse();
    let root = cli.root.clone().unwrap_or_else(Store::default_root);
    if in_private(&root) {
        bail!("that isn't a place vcanvas can use");
    }
    if crate::store::in_source(&root) {
        bail!("{} is inside the program's own source. Keep your files outside it: ~/varys-canvases is the default", root.display());
    }
    // Knowing the private root only keeps new names clear of it; nothing in it is ever read.
    let store = Store::new(&root).with_peer(Some(private_root(&root)));
    let rt = tokio::runtime::Runtime::new()?;
    match cli.cmd {
        Cmd::Serve { port } => rt.block_on(serve(root, port)).map(|_| 0),
        Cmd::Seed => rt.block_on(seed(&store)).map(|_| 0),
        Cmd::New { path } => {
            let rel = new_canvas(&store, &path)?;
            println!("made canvas \"{}\"", store.display_path(&rel));
            println!("{}", local_url(&Target::Canvas(rel)));
            Ok(0)
        }
        Cmd::Page { canvas, title, from } => {
            let doc = rt.block_on(input_doc(&store, &from))?;
            let rel = match store.resolve_canvas(&canvas)? {
                Some(r) => r,
                None => {
                    let r = new_canvas(&store, &canvas)?;
                    println!("made canvas \"{}\"", store.display_path(&r));
                    r
                }
            };
            let pm = store.add_page(&rel, &title, doc.clone(), AGENT)?;
            println!("added page \"{}\" ({})", pm.title, count(&doc));
            println!("{}", local_url(&Target::Page(rel, pm.id)));
            Ok(0)
        }
        Cmd::Write { page, from, force } => {
            let (canvas, id) = store.resolve_page(&page)?;
            let (pm, base) = store.page_version(&canvas, &id)?;
            if pm.by == OPERATOR && !force {
                eprintln!("refused: \"{}\" was last edited by the operator.", pm.title);
                eprintln!("Add a page instead (vcanvas page …), or pass --force if asked to.");
                return Ok(2);
            }
            let doc = rt.block_on(input_doc(&store, &from))?;
            if let Err(e) = store.write_page(&canvas, &id, &doc, Some(&base), AGENT) {
                if e.downcast_ref::<Conflict>().is_none() {
                    return Err(e);
                }
                eprintln!("refused: \"{}\" changed while this drawing was being made. Nothing was written.", pm.title);
                eprintln!("Look at the page again (vcanvas export …), then write again if it still fits.");
                return Ok(2);
            }
            println!("wrote \"{}\" ({})", pm.title, count(&doc));
            println!("{}", local_url(&Target::Page(canvas, id)));
            Ok(0)
        }
        Cmd::Ls { path, json } => {
            ls(&store, path.as_deref().unwrap_or(""), json)?;
            Ok(0)
        }
        Cmd::Export { page, png, svg, out, dark } => {
            if !png && !svg {
                bail!("say --png or --svg");
            }
            let fmt = if svg { "svg" } else { "png" };
            let (canvas, id) = store.resolve_page(&page)?;
            let (doc, _) = store.read_page(&canvas, &id)?;
            let bytes = rt.block_on(crate::headless::export(root.clone(), doc, fmt, dark))?;
            let out = out.unwrap_or_else(|| PathBuf::from(format!("{id}.{fmt}")));
            if in_private(&out) {
                bail!("vcanvas can't write to {}", out.display());
            }
            std::fs::write(&out, &bytes).with_context(|| format!("writing {}", out.display()))?;
            match image_size(&bytes, fmt) {
                Some((w, h)) => println!("wrote {} ({w}×{h})", out.display()),
                None => println!("wrote {}", out.display()),
            }
            Ok(0)
        }
        Cmd::Link { path } => {
            let t = store.resolve_any(&path)?;
            println!("{}", local_url(&t));
            match tailnet_base() {
                Some(b) => println!("{b}{}", fragment(&t)),
                None => eprintln!(
                    "(on the phone: /canvas isn't served on the tailnet yet; the operator runs\n  tailscale serve --bg --https=443 --set-path /canvas http://127.0.0.1:8776)"
                ),
            }
            Ok(0)
        }
    }
}

async fn serve(root: PathBuf, port: u16) -> Result<()> {
    let st = crate::server::AppState::with_private(root.clone(), crate::store::Recent::default_dir());
    *st.varys.write().unwrap() = crate::varys::link_file();
    let (addr, h) = crate::server::start(st, crate::server::ServeOpts { port, watch: true }).await?;
    eprintln!("Varys Canvas on http://{addr}/ (boards and notes in {}, private ones in {})", root.display(), private_root(&root).display());
    h.await?;
    Ok(())
}

fn new_canvas(store: &Store, path: &str) -> Result<String> {
    let path = path.trim_matches('/');
    if let Some(r) = store.resolve_canvas(path)? {
        bail!("there is already a canvas \"{}\"", store.display_path(&r));
    }
    let (folder, title) = path.rsplit_once('/').unwrap_or(("", path));
    store.ensure_root()?;
    let folder_rel = match store.resolve_folder(folder)? {
        Some(f) => f,
        None => store.ensure_folders(&folder.split('/').map(crate::store::clean_folder).collect::<Result<Vec<_>>>()?.join("/"))?,
    };
    store.create_canvas(&folder_rel, title, None, AGENT)
}

fn read_from(from: &str) -> Result<Value> {
    let s = if from == "-" {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s)?;
        s
    } else {
        if in_private(std::path::Path::new(from)) {
            bail!("vcanvas can't read {from}");
        }
        std::fs::read_to_string(from).with_context(|| format!("reading {from}"))?
    };
    serde_json::from_str(&s).context("the input isn't JSON")
}

/// The input as a page document: skeletons are converted in headless Chrome; a full
/// .excalidraw document is taken as it is.
pub async fn input_doc(store: &Store, from: &str) -> Result<Value> {
    let v = read_from(from)?;
    if v.get("type").and_then(|t| t.as_str()) == Some("excalidraw") {
        let app = v.get("appState").cloned().unwrap_or(Value::Null);
        return Ok(crate::store::page_doc(
            v.get("elements").cloned().unwrap_or(json!([])),
            app.get("viewBackgroundColor").and_then(|x| x.as_str()),
            app.get("gridSize").cloned().unwrap_or(Value::Null),
            v.get("files").cloned().unwrap_or(json!({})),
        ));
    }
    let skeletons = if v.is_array() {
        v
    } else if let Some(e) = v.get("elements").filter(|e| e.is_array()) {
        e.clone()
    } else {
        bail!("give an array of element skeletons, {{\"elements\": [...]}}, or a .excalidraw file");
    };
    for (i, e) in skeletons.as_array().unwrap().iter().enumerate() {
        if e.get("type").and_then(|t| t.as_str()).is_none() {
            bail!("element {i} has no \"type\"");
        }
    }
    let elements = crate::headless::convert(store.root.clone(), skeletons).await?;
    Ok(crate::store::page_doc(elements, None, Value::Null, json!({})))
}

fn count(doc: &Value) -> String {
    let els = doc["elements"].as_array().cloned().unwrap_or_default();
    let live: Vec<&Value> = els.iter().filter(|e| !e["isDeleted"].as_bool().unwrap_or(false)).collect();
    let arrows = live.iter().filter(|e| e["type"] == "arrow").count();
    let shapes = live.iter().filter(|e| matches!(e["type"].as_str(), Some("rectangle" | "ellipse" | "diamond"))).count();
    let text = live.iter().filter(|e| e["type"] == "text" && e["containerId"].is_null()).count();
    let plural = |n: usize, w: &str| format!("{n} {w}{}", if n == 1 { "" } else { "s" });
    format!("{}, {}, {}", plural(shapes, "shape"), plural(arrows, "arrow"), plural(text, "text"))
}

// ---------- links ----------

pub fn fragment(t: &Target) -> String {
    let (path, page) = match t {
        Target::Folder(p) | Target::Canvas(p) | Target::Note(p) => (p.clone(), None),
        Target::Page(p, id) => (p.clone(), Some(id.clone())),
    };
    let mut segs: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(enc).collect();
    if let Some(id) = page {
        segs.push(enc(&id));
    }
    format!("#/{}", segs.join("/"))
}

pub fn local_url(t: &Target) -> String {
    let port = std::env::var("VCANVAS_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(crate::server::DEFAULT_PORT);
    format!("http://127.0.0.1:{port}/{}", fragment(t))
}

/// https://<this pc>/canvas/ when Tailscale serve forwards /canvas to the app.
fn tailnet_base() -> Option<String> {
    let v = crate::server::tailscale_json(&["serve", "status", "--json"])?;
    for (hostport, web) in v["Web"].as_object()? {
        let handlers = web["Handlers"].as_object()?;
        for (mount, h) in handlers {
            let proxy = h["Proxy"].as_str().unwrap_or("");
            if mount.trim_end_matches('/') == "/canvas" && proxy.contains(":8776") {
                let host = hostport.trim_end_matches(":443");
                return Some(format!("https://{host}/canvas/"));
            }
        }
    }
    None
}

// ---------- ls ----------

fn ago(stamp: &str) -> String {
    let Ok(t) = humantime::parse_rfc3339_weak(stamp) else { return String::new() };
    let secs = SystemTime::now().duration_since(t).map(|d| d.as_secs()).unwrap_or(0);
    match secs {
        0..=59 => "just now".into(),
        60..=3599 => format!("{} min ago", secs / 60),
        3600..=86399 => format!("{} h ago", secs / 3600),
        86400..=172799 => "yesterday".into(),
        _ => format!("{} days ago", secs / 86400),
    }
}

fn ls(store: &Store, path: &str, as_json: bool) -> Result<()> {
    let t = store.resolve_any(path).map_err(|_| anyhow!("nothing called \"{path}\""))?;
    match t {
        Target::Canvas(rel) | Target::Page(rel, _) => {
            let m = store.read_meta(&rel)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&json!({"type": "canvas", "path": rel, "title": m.title, "pages": m.pages}))?);
                return Ok(());
            }
            println!("{}", store.display_path(&rel));
            let w = m.pages.iter().map(|p| p.title.chars().count()).max().unwrap_or(0);
            for p in &m.pages {
                println!("  {:w$}   {:8}   edited {}", p.title, p.by, ago(&p.updated), w = w);
            }
        }
        Target::Note(rel) => {
            let title = crate::store::note_title(&rel);
            let updated = store.note_updated(&rel);
            if as_json {
                println!("{}", serde_json::to_string_pretty(&json!({"type": "note", "path": rel, "title": title, "updated": updated}))?);
            } else {
                println!("{rel}   note   edited {}", ago(&updated));
            }
        }
        Target::Folder(rel) => {
            let mut nodes = store.tree()?;
            let mut prefix = String::new();
            for seg in rel.split('/').filter(|s| !s.is_empty()) {
                let next = if prefix.is_empty() { seg.to_string() } else { format!("{prefix}/{seg}") };
                nodes = nodes
                    .into_iter()
                    .find_map(|n| match n {
                        Node::Folder { path, children, .. } if path == next => Some(children),
                        _ => None,
                    })
                    .unwrap_or_default();
                prefix = next;
            }
            if as_json {
                println!("{}", serde_json::to_string_pretty(&nodes)?);
                return Ok(());
            }
            if !rel.is_empty() {
                println!("{rel}/");
            }
            print_nodes(&nodes, if rel.is_empty() { 0 } else { 1 });
        }
    }
    Ok(())
}

fn print_nodes(nodes: &[Node], depth: usize) {
    let w = nodes
        .iter()
        .filter_map(|n| match n {
            Node::Canvas { title, .. } | Node::Note { title, .. } => Some(title.chars().count()),
            Node::Folder { .. } => None,
        })
        .max()
        .unwrap_or(0);
    for n in nodes {
        let pad = "  ".repeat(depth);
        match n {
            Node::Folder { name, children, .. } => {
                println!("{pad}{name}/");
                print_nodes(children, depth + 1);
            }
            Node::Canvas { title, pages, updated, .. } => {
                let np = format!("{} page{}", pages.len(), if pages.len() == 1 { "" } else { "s" });
                println!("{pad}{title:w$}   {np:8}   edited {}", ago(updated), w = w);
            }
            Node::Note { title, updated, .. } => {
                println!("{pad}{title:w$}   {:8}   edited {}", "note", ago(updated), w = w);
            }
        }
    }
}

// ---------- seed ----------

const SEED_FOLDERS: [&str; 3] = ["Projects", "Ideas", "Varys"];
const SEED_BOARD: &str = include_str!("../seed/varys-task-flow.json");

pub async fn seed(store: &Store) -> Result<()> {
    store.ensure_root()?;
    for f in SEED_FOLDERS {
        if store.resolve_folder(f)?.is_none() && !store.taken(f) {
            store.create_folder("", f)?;
            println!("made folder {f}");
        }
    }
    if store.resolve_folder("Varys")?.is_some() && store.resolve_canvas("Varys/Varys task flow")?.is_none() {
        let board: Value = serde_json::from_str(SEED_BOARD)?;
        let elements = crate::headless::convert(store.root.clone(), board["elements"].clone()).await?;
        let rel = store.create_canvas("Varys", "Varys task flow", None, OPERATOR)?;
        store.add_page(&rel, "Task flow", crate::store::page_doc(elements, None, Value::Null, json!({})), OPERATOR)?;
        println!("made Varys/Varys task flow with page \"Task flow\"");
    }
    {
        let _l = store.lock()?;
        if crate::git::commit_all(&store.root)? {
            println!("committed to the local history");
        }
    }
    println!("{}", local_url(&Target::Folder(String::new())));
    Ok(())
}

fn image_size(b: &[u8], fmt: &str) -> Option<(u32, u32)> {
    if fmt == "png" && b.len() > 24 && &b[1..4] == b"PNG" {
        let w = u32::from_be_bytes(b[16..20].try_into().ok()?);
        let h = u32::from_be_bytes(b[20..24].try_into().ok()?);
        return Some((w, h));
    }
    if fmt == "svg" {
        let s = std::str::from_utf8(&b[..b.len().min(2000)]).ok()?;
        let num = |k: &str| -> Option<u32> {
            let i = s.find(&format!(" {k}=\""))? + k.len() + 3;
            s[i..].split('"').next()?.parse::<f64>().ok().map(|f| f.round() as u32)
        };
        return Some((num("width")?, num("height")?));
    }
    None
}
