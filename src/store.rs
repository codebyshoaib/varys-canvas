//! Boards and notes on disk. The root ($VCANVAS_ROOT or ~/varys-canvases) holds folders (plain directories,
//! which may nest) and canvases (a directory with a `canvas.json`). A canvas keeps its title and
//! page order in `canvas.json` and one standard `.excalidraw` file per page. File and directory
//! slugs are fixed at creation; renaming a canvas or page changes its title only. A note is a plain
//! Markdown file, `Folder/Title.md`, with its pictures in `Folder/Title.assets/`. Every write is
//! atomic (temporary file, then rename) and every change holds the root's lock (`.lock`), so the
//! server and agents' CLI calls never interleave.

use anyhow::{anyhow, bail, Context, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

pub const CANVAS_FILE: &str = "canvas.json";
pub const PAGE_EXT: &str = "excalidraw";
pub const NOTE_EXT: &str = "md";
pub const ASSETS_SUFFIX: &str = ".assets";
/// A root holding this file is private: `vcanvas` never lists it, reads it or writes to it.
pub const PRIVATE_MARK: &str = ".private";
pub const OPERATOR: &str = "operator";
pub const AGENT: &str = "agent";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageMeta {
    pub id: String,
    pub title: String,
    pub file: String,
    #[serde(default)]
    pub by: String,
    #[serde(default)]
    pub updated: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CanvasMeta {
    pub title: String,
    #[serde(default)]
    pub pages: Vec<PageMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Node {
    Folder {
        name: String,
        path: String,
        children: Vec<Node>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        private: bool,
    },
    Canvas {
        title: String,
        path: String,
        pages: Vec<PageMeta>,
        updated: String,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        private: bool,
    },
    Note {
        title: String,
        path: String,
        updated: String,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        private: bool,
    },
}

impl Node {
    /// Folders first, then notes and canvases together, by name.
    pub fn sort_key(&self) -> (u8, String) {
        match self {
            Node::Folder { name, .. } => (0, name.to_lowercase()),
            Node::Canvas { title, .. } | Node::Note { title, .. } => (1, title.to_lowercase()),
        }
    }
    pub fn set_private(&mut self, p: bool) {
        match self {
            Node::Folder { private, .. } | Node::Canvas { private, .. } | Node::Note { private, .. } => *private = p,
        }
    }
}

/// What a sidebar action points at: a folder, a canvas, one page of a canvas, or a note.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Folder(String),
    Canvas(String),
    Page(String, String),
    Note(String),
}

impl Target {
    /// The folder, canvas or note path (for a page, its canvas).
    pub fn path(&self) -> &str {
        match self {
            Target::Folder(p) | Target::Canvas(p) | Target::Page(p, _) | Target::Note(p) => p,
        }
    }
}

#[derive(Debug)]
pub struct Conflict {
    pub hash: String,
}
impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.hash.is_empty() {
            return write!(f, "it is no longer on disk");
        }
        write!(f, "it changed on disk (now {})", &self.hash[..12.min(self.hash.len())])
    }
}
impl std::error::Error for Conflict {}

/// Hashes of files this process wrote, by absolute path: the watcher skips its own writes with it.
pub type Known = Arc<Mutex<HashMap<PathBuf, String>>>;

#[derive(Clone)]
pub struct Store {
    pub root: PathBuf,
    pub known: Option<Known>,
    /// The other root (open or private). Top-level names are unique across the two, because the
    /// app shows both as one list.
    pub peer: Option<PathBuf>,
}

pub struct RootLock(fs::File);
impl Drop for RootLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

pub fn hash_bytes(b: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(b);
    h.finalize().iter().map(|x| format!("{x:02x}")).collect()
}

pub fn now_stamp() -> String {
    humantime::format_rfc3339_seconds(SystemTime::now()).to_string()
}

/// A file or directory slug: lowercase ASCII letters and digits joined by "-".
pub fn slugify(s: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            dash = false;
            out.push(c.to_ascii_lowercase());
        } else {
            dash = true;
        }
    }
    out.truncate(60);
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { fallback.to_string() } else { out }
}

/// A folder's name is its directory name: no "/", not hidden, not empty.
pub fn clean_name(s: &str) -> Result<String> {
    let n: String = s.trim().replace(['/', '\\', '\0'], "-");
    let n = n.trim_start_matches('.').trim().to_string();
    if n.is_empty() {
        bail!("a name can't be empty");
    }
    if n.len() > 200 {
        bail!("that name is too long");
    }
    Ok(n)
}

pub fn clean_title(s: &str) -> Result<String> {
    let t = s.trim();
    if t.is_empty() {
        bail!("a title can't be empty");
    }
    Ok(t.to_string())
}

/// Checks a path relative to the root: segments only, nothing hidden, no "..".
pub fn check_rel(rel: &str) -> Result<String> {
    let rel = rel.trim_matches('/');
    if rel.is_empty() {
        return Ok(String::new());
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.') {
            bail!("not a path inside the canvases: {rel}");
        }
    }
    Ok(rel.to_string())
}

/// A note's title is its file name without ".md".
pub fn clean_note_title(s: &str) -> Result<String> {
    let s: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let n = clean_name(&s)?;
    let n = n.strip_suffix(".md").map(|x| x.trim_end().to_string()).unwrap_or(n);
    if n.is_empty() {
        bail!("a title can't be empty");
    }
    Ok(n)
}

/// Percent-encodes one path segment for a URL or a Markdown link.
pub fn enc(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

/// Is this path in a private root (a directory above it, or itself, carries the mark)?
pub fn in_private(p: &Path) -> bool {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    // The real place of the nearest part that exists, so a symlink doesn't hide it.
    let mut real = abs.clone();
    while !real.exists() && real.pop() {}
    let real = fs::canonicalize(&real).unwrap_or(real);
    abs.ancestors().chain(real.ancestors()).any(|a| a.join(PRIVATE_MARK).is_file())
}

pub(crate) fn note_title(rel: &str) -> String {
    base_name(rel).strip_suffix(".md").map(String::from).unwrap_or_else(|| base_name(rel))
}

/// "Folder/Title.md" → "Folder/Title.assets".
pub fn assets_of(rel: &str) -> String {
    format!("{}{ASSETS_SUFFIX}", rel.strip_suffix(".md").unwrap_or(rel))
}

/// The note's links to its own pictures, after its file (and so its .assets folder) got a new name.
fn relink(text: &str, from: &str, to: &str) -> String {
    let old = base_name(&assets_of(from));
    let new = enc(&base_name(&assets_of(to)));
    if enc(&old) == new {
        return text.to_string();
    }
    let mut out = text.to_string();
    for o in [enc(&old), old] {
        for open in ["(", "(<", "(./", "\"", "\"./"] {
            out = out.replace(&format!("{open}{o}/"), &format!("{open}{new}/"));
        }
    }
    out
}

pub(crate) fn join_rel(a: &str, b: &str) -> String {
    if a.is_empty() { b.to_string() } else { format!("{a}/{b}") }
}

/// True inside a copy of this program's source: a public repository is no place for anyone's files.
pub fn in_source(root: &Path) -> bool {
    let p = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    // Through links too, from the part of the path that is there.
    let real = p.ancestors().find_map(|a| fs::canonicalize(a).ok());
    p.ancestors().chain(real.iter().flat_map(|r| r.ancestors())).any(|a| {
        fs::read_to_string(a.join("Cargo.toml")).is_ok_and(|t| t.lines().any(|l| l.trim() == "name = \"vcanvas\""))
    })
}

pub(crate) fn parent_rel(rel: &str) -> String {
    rel.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default()
}

pub(crate) fn base_name(rel: &str) -> String {
    rel.rsplit_once('/').map(|(_, b)| b.to_string()).unwrap_or_else(|| rel.to_string())
}

/// A standard .excalidraw document.
pub fn page_doc(elements: Value, view_bg: Option<&str>, grid: Value, files: Value) -> Value {
    json!({
        "type": "excalidraw",
        "version": 2,
        "source": "vcanvas",
        "elements": if elements.is_array() { elements } else { json!([]) },
        "appState": { "viewBackgroundColor": view_bg.unwrap_or("#ffffff"), "gridSize": grid },
        "files": if files.is_object() { files } else { json!({}) },
    })
}

pub fn empty_doc() -> Value {
    page_doc(json!([]), None, Value::Null, json!({}))
}

impl Store {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Store { root: root.into(), known: None, peer: None }
    }

    /// $VCANVAS_ROOT, or ~/varys-canvases.
    pub fn default_root() -> PathBuf {
        if let Ok(r) = std::env::var("VCANVAS_ROOT") {
            if !r.is_empty() {
                return PathBuf::from(r);
            }
        }
        home().join("varys-canvases")
    }

    pub fn with_known(mut self, known: Known) -> Self {
        self.known = Some(known);
        self
    }

    pub fn with_peer(mut self, peer: Option<PathBuf>) -> Self {
        self.peer = peer;
        self
    }

    /// Is there something at `rel` already? A top-level name in the other root counts too.
    pub fn taken(&self, rel: &str) -> bool {
        self.abs(rel).exists() || self.peer_has(rel)
    }

    /// Does the other root hold the top-level name `rel` starts with (any case)?
    pub fn peer_has(&self, rel: &str) -> bool {
        let Some(peer) = &self.peer else { return false };
        if rel.contains('/') || rel.is_empty() {
            return false;
        }
        let l = rel.to_lowercase();
        fs::read_dir(peer).into_iter().flatten().flatten().any(|e| e.file_name().to_string_lossy().to_lowercase() == l)
    }

    /// Names in a directory that belong to the boards and notes: nothing hidden, no symlinks, no
    /// private root. Sorted.
    fn names_in(&self, rel: &str) -> Vec<(String, bool)> {
        let mut v: Vec<(String, bool)> = fs::read_dir(self.abs(rel))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                let t = e.file_type().ok()?;
                if name.starts_with('.') || t.is_symlink() || (t.is_dir() && e.path().join(PRIVATE_MARK).is_file()) {
                    return None;
                }
                Some((name, t.is_dir()))
            })
            .collect();
        v.sort_by_key(|(n, _)| (n.to_lowercase(), n.clone()));
        v
    }

    pub fn abs(&self, rel: &str) -> PathBuf {
        if rel.is_empty() { self.root.clone() } else { self.root.join(rel) }
    }

    /// Makes the root, its .gitignore and its git repository if they aren't there yet.
    pub fn ensure_root(&self) -> Result<()> {
        fs::create_dir_all(&self.root).with_context(|| format!("making {}", self.root.display()))?;
        let gi = self.root.join(".gitignore");
        if !gi.exists() {
            fs::write(&gi, ".lock\n*.vctmp\n")?;
        }
        crate::git::ensure_repo(&self.root)?;
        Ok(())
    }

    pub fn lock(&self) -> Result<RootLock> {
        fs::create_dir_all(&self.root)?;
        let f = fs::OpenOptions::new().create(true).truncate(false).write(true).open(self.root.join(".lock"))?;
        f.lock_exclusive()?;
        Ok(RootLock(f))
    }

    /// Temporary file in the same directory, then rename: a reader never sees half a file.
    pub fn atomic_write(&self, path: &Path, bytes: &[u8]) -> Result<String> {
        let dir = path.parent().ok_or_else(|| anyhow!("no parent"))?;
        fs::create_dir_all(dir)?;
        let name = path.file_name().unwrap().to_string_lossy();
        let tmp = dir.join(format!(".{name}.{}.vctmp", std::process::id()));
        fs::write(&tmp, bytes)?;
        let h = hash_bytes(bytes);
        if let Some(k) = &self.known {
            k.lock().unwrap().insert(path.to_path_buf(), h.clone());
        }
        fs::rename(&tmp, path)?;
        Ok(h)
    }

    // ---------- reading ----------

    pub fn is_canvas(&self, rel: &str) -> bool {
        self.abs(rel).join(CANVAS_FILE).is_file()
    }

    pub fn read_meta(&self, canvas: &str) -> Result<CanvasMeta> {
        let canvas = check_rel(canvas)?;
        let p = self.abs(&canvas).join(CANVAS_FILE);
        let s = fs::read_to_string(&p).with_context(|| format!("no canvas at {canvas}"))?;
        serde_json::from_str(&s).with_context(|| format!("reading {}", p.display()))
    }

    fn write_meta(&self, canvas: &str, meta: &CanvasMeta) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(meta)?;
        self.atomic_write(&self.abs(canvas).join(CANVAS_FILE), &bytes)?;
        Ok(())
    }

    pub fn tree(&self) -> Result<Vec<Node>> {
        if !self.root.exists() {
            return Ok(vec![]);
        }
        self.tree_at("")
    }

    fn tree_at(&self, rel: &str) -> Result<Vec<Node>> {
        let mut out = vec![];
        for (name, is_dir) in self.names_in(rel) {
            let path = join_rel(rel, &name);
            if !is_dir {
                if let Some(title) = name.strip_suffix(".md") {
                    let updated = self.mtime(&path);
                    out.push(Node::Note { title: title.to_string(), path, updated, private: false });
                }
            } else if self.is_canvas(&path) {
                let Ok(m) = self.read_meta(&path) else { continue };
                let updated = m.pages.iter().map(|p| p.updated.clone()).max().unwrap_or_default();
                out.push(Node::Canvas { title: m.title, path, pages: m.pages, updated, private: false });
            } else if !name.ends_with(ASSETS_SUFFIX) {
                let children = self.tree_at(&path)?;
                out.push(Node::Folder { name, path, children, private: false });
            }
        }
        out.sort_by_key(|n| n.sort_key());
        Ok(out)
    }

    /// When the note's file last changed.
    pub fn note_updated(&self, rel: &str) -> String {
        self.mtime(rel)
    }

    fn mtime(&self, rel: &str) -> String {
        fs::metadata(self.abs(rel))
            .and_then(|m| m.modified())
            .map(|t| humantime::format_rfc3339_seconds(t).to_string())
            .unwrap_or_default()
    }

    // ---------- notes ----------

    pub fn is_note(&self, rel: &str) -> bool {
        check_rel(rel).is_ok_and(|r| r.ends_with(".md") && self.abs(&r).is_file() && !self.is_canvas(&parent_rel(&r)))
    }

    fn check_note(&self, rel: &str) -> Result<String> {
        let rel = check_rel(rel)?;
        if !self.is_note(&rel) {
            bail!("no note at {rel}");
        }
        Ok(rel)
    }

    /// The note's text and the hash of its file. Reading never changes the file.
    pub fn read_note(&self, rel: &str) -> Result<(String, String)> {
        let rel = self.check_note(rel)?;
        let bytes = fs::read(self.abs(&rel))?;
        let h = hash_bytes(&bytes);
        let text = String::from_utf8(bytes).map_err(|_| anyhow!("{rel} isn't UTF-8 text, so it can't be edited here"))?;
        Ok((text, h))
    }

    /// Replaces a note's text. Refuses (Conflict) when the file is no longer the version the writer
    /// started from; a file that is gone has the hash "".
    pub fn write_note(&self, rel: &str, text: &str, base: &str) -> Result<String> {
        let rel = check_rel(rel)?;
        if !rel.ends_with(".md") {
            bail!("no note at {rel}");
        }
        let _l = self.lock()?;
        let cur = fs::read(self.abs(&rel)).map(|b| hash_bytes(&b)).unwrap_or_default();
        if cur != base {
            return Err(Conflict { hash: cur }.into());
        }
        if !self.is_folder(&parent_rel(&rel)) {
            bail!("the note's folder is gone");
        }
        self.atomic_write(&self.abs(&rel), text.as_bytes())
    }

    pub fn is_folder(&self, rel: &str) -> bool {
        rel.is_empty() || (self.abs(rel).is_dir() && !self.is_canvas(rel) && !rel.ends_with(ASSETS_SUFFIX))
    }

    pub fn create_note(&self, folder: &str, title: &str, text: &str) -> Result<String> {
        let folder = check_rel(folder)?;
        let title = clean_note_title(title)?;
        let _l = self.lock()?;
        if !self.is_folder(&folder) {
            bail!("no folder at {folder}");
        }
        let rel = self.unique_note(&folder, &title);
        self.atomic_write(&self.abs(&rel), text.as_bytes())?;
        Ok(rel)
    }

    pub(crate) fn unique_note(&self, folder: &str, title: &str) -> String {
        let mut n = 1;
        loop {
            let name = if n == 1 { format!("{title}.md") } else { format!("{title} {n}.md") };
            let rel = join_rel(folder, &name);
            if !self.taken(&rel) && !self.taken(&assets_of(&rel)) {
                return rel;
            }
            n += 1;
        }
    }

    /// Moves (or, with `keep`, copies) a note and its pictures, here or into another root, and
    /// mends its links to them. The caller holds the locks.
    pub(crate) fn relocate_note(&self, rel: &str, to: &Store, dest: &str, keep: bool) -> Result<()> {
        let bytes = fs::read(self.abs(rel))?;
        let text = std::str::from_utf8(&bytes).ok().map(|t| relink(t, rel, dest));
        let (a, b) = (self.abs(&assets_of(rel)), to.abs(&assets_of(dest)));
        if a.is_dir() {
            if keep { copy_dir(&a, &b)? } else { move_path(&a, &b)? }
        }
        match text {
            Some(t) if t.as_bytes() != bytes => {
                to.atomic_write(&to.abs(dest), t.as_bytes())?;
                if !keep {
                    fs::remove_file(self.abs(rel))?;
                }
            }
            _ if keep => {
                to.atomic_write(&to.abs(dest), &bytes)?;
            }
            _ => {
                // What the app saved stays known as the app's under its new name.
                if let Some(k) = &self.known {
                    let mut k = k.lock().unwrap();
                    if let Some(h) = k.remove(&self.abs(rel)) {
                        k.insert(to.abs(dest), h);
                    }
                }
                move_path(&self.abs(rel), &to.abs(dest))?
            }
        }
        Ok(())
    }

    /// The note's files, for git: the note, and its pictures if it has any.
    pub(crate) fn note_files(&self, rel: &str) -> Vec<String> {
        let mut v = vec![rel.to_string()];
        if self.abs(&assets_of(rel)).is_dir() {
            v.push(assets_of(rel));
        }
        v
    }

    /// Saves a picture beside the note; returns the link to write in it.
    pub fn add_asset(&self, note: &str, name: &str, bytes: &[u8]) -> Result<String> {
        // Under the lock: the note may have been on its way to the other root.
        let _l = self.lock()?;
        let note = self.check_note(note)?;
        let Some((ext, _)) = image_kind(bytes) else { bail!("that isn't a PNG, JPEG, GIF, WebP or AVIF picture") };
        let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
        let file = format!("{}-{}.{ext}", slugify(stem, "picture"), &hash_bytes(bytes)[..8]);
        let dir = assets_of(&note);
        self.atomic_write(&self.abs(&dir).join(&file), bytes)?;
        Ok(format!("{}/{file}", enc(&base_name(&dir))))
    }

    /// A picture a note links to: a path relative to the note's folder, inside this root only.
    pub fn read_asset(&self, note: &str, src: &str) -> Result<(Vec<u8>, &'static str)> {
        let mut segs: Vec<String> = parent_rel(&check_rel(note)?).split('/').filter(|s| !s.is_empty()).map(String::from).collect();
        for seg in src.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    segs.pop().ok_or_else(|| anyhow!("no picture there"))?;
                }
                s => segs.push(s.to_string()),
            }
        }
        let p = self.abs(&check_rel(&segs.join("/"))?);
        let real = fs::canonicalize(&p).map_err(|_| anyhow!("no picture there"))?;
        if !real.starts_with(fs::canonicalize(&self.root)?) || !real.is_file() {
            bail!("no picture there");
        }
        let bytes = fs::read(real)?;
        if let Some((_, mime)) = image_kind(&bytes) {
            return Ok((bytes, mime));
        }
        if p.extension().is_some_and(|e| e.eq_ignore_ascii_case("svg")) {
            return Ok((bytes, "image/svg+xml"));
        }
        bail!("no picture there")
    }

    pub fn page_meta(&self, canvas: &str, page: &str) -> Result<PageMeta> {
        let m = self.read_meta(canvas)?;
        m.pages.into_iter().find(|p| p.id == page).ok_or_else(|| anyhow!("no page \"{page}\" in {canvas}"))
    }

    pub fn page_path(&self, canvas: &str, page: &str) -> Result<PathBuf> {
        let pm = self.page_meta(canvas, page)?;
        Ok(self.abs(canvas).join(pm.file))
    }

    /// Who last changed the page and the hash of its file, read together: what a writer names as
    /// the version it started from.
    pub fn page_version(&self, canvas: &str, page: &str) -> Result<(PageMeta, String)> {
        let _l = self.lock()?;
        let pm = self.page_meta(canvas, page)?;
        let h = hash_bytes(&fs::read(self.abs(canvas).join(&pm.file))?);
        Ok((pm, h))
    }

    /// The page's document and the hash of its file.
    pub fn read_page(&self, canvas: &str, page: &str) -> Result<(Value, String)> {
        let p = self.page_path(canvas, page)?;
        let bytes = fs::read(&p).with_context(|| format!("reading {}", p.display()))?;
        let doc: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| empty_doc());
        Ok((doc, hash_bytes(&bytes)))
    }

    // ---------- creating ----------

    pub fn create_folder(&self, parent: &str, name: &str) -> Result<String> {
        let parent = check_rel(parent)?;
        let name = clean_folder(name)?;
        let _l = self.lock()?;
        if !parent.is_empty() && (self.is_canvas(&parent) || !self.abs(&parent).is_dir()) {
            bail!("no folder at {parent}");
        }
        let rel = self.unique_dir(&parent, &name, " ")?;
        fs::create_dir_all(self.abs(&rel))?;
        Ok(rel)
    }

    /// Makes every missing folder along `rel` (a folder path); returns it.
    pub fn ensure_folders(&self, rel: &str) -> Result<String> {
        let rel = check_rel(rel)?;
        let mut cur = String::new();
        for seg in rel.split('/').filter(|s| !s.is_empty()) {
            let next = join_rel(&cur, seg);
            if self.is_canvas(&next) {
                bail!("{next} is a canvas, not a folder");
            }
            if self.peer_has(&next) || self.abs(&next).join(PRIVATE_MARK).is_file() {
                bail!("vcanvas can't use the folder name \"{seg}\"");
            }
            fs::create_dir_all(self.abs(&next))?;
            cur = next;
        }
        Ok(cur)
    }

    pub(crate) fn unique_dir(&self, parent: &str, base: &str, sep: &str) -> Result<String> {
        let mut n = 1;
        loop {
            let name = if n == 1 { base.to_string() } else { format!("{base}{sep}{n}") };
            let rel = join_rel(parent, &name);
            if !self.taken(&rel) {
                return Ok(rel);
            }
            n += 1;
        }
    }

    /// A new canvas in `folder`, with one empty page named `first_page` if given.
    pub fn create_canvas(&self, folder: &str, title: &str, first_page: Option<&str>, by: &str) -> Result<String> {
        let folder = check_rel(folder)?;
        let title = clean_title(title)?;
        let _l = self.lock()?;
        if !folder.is_empty() && (self.is_canvas(&folder) || !self.abs(&folder).is_dir()) {
            bail!("no folder at {folder}");
        }
        let rel = self.unique_dir(&folder, &slugify(&title, "canvas"), "-")?;
        fs::create_dir_all(self.abs(&rel))?;
        let mut meta = CanvasMeta { title, pages: vec![] };
        if let Some(pt) = first_page {
            let pm = self.new_page_in(&rel, &mut meta, pt, empty_doc(), by)?;
            let _ = pm;
        }
        self.write_meta(&rel, &meta)?;
        Ok(rel)
    }

    fn new_page_in(&self, canvas: &str, meta: &mut CanvasMeta, title: &str, doc: Value, by: &str) -> Result<PageMeta> {
        self.new_page_with_id(canvas, meta, title, None, doc, by)
    }

    /// `id`: the slug to keep if it's free (a page moving between canvases keeps its file name).
    fn new_page_with_id(&self, canvas: &str, meta: &mut CanvasMeta, title: &str, id: Option<&str>, doc: Value, by: &str) -> Result<PageMeta> {
        let title = clean_title(title)?;
        let base = id.map(String::from).unwrap_or_else(|| slugify(&title, "page"));
        let mut id = base.clone();
        let mut n = 2;
        while meta.pages.iter().any(|p| p.id == id) || self.abs(canvas).join(format!("{id}.{PAGE_EXT}")).exists() {
            id = format!("{base}-{n}");
            n += 1;
        }
        let pm = PageMeta { file: format!("{id}.{PAGE_EXT}"), id, title, by: by.to_string(), updated: now_stamp() };
        self.atomic_write(&self.abs(canvas).join(&pm.file), &serde_json::to_vec_pretty(&doc)?)?;
        meta.pages.push(pm.clone());
        Ok(pm)
    }

    /// Adds a page holding `doc` (a full .excalidraw document) at the end of the canvas.
    pub fn add_page(&self, canvas: &str, title: &str, doc: Value, by: &str) -> Result<PageMeta> {
        let canvas = check_rel(canvas)?;
        let _l = self.lock()?;
        let mut meta = self.read_meta(&canvas)?;
        let pm = self.new_page_in(&canvas, &mut meta, title, doc, by)?;
        self.write_meta(&canvas, &meta)?;
        Ok(pm)
    }

    /// Replaces a page's document. With `base`, refuses (Conflict) when the file on disk is no
    /// longer the version the writer started from.
    pub fn write_page(&self, canvas: &str, page: &str, doc: &Value, base: Option<&str>, by: &str) -> Result<String> {
        let canvas = check_rel(canvas)?;
        let _l = self.lock()?;
        let mut meta = self.read_meta(&canvas)?;
        let idx = meta.pages.iter().position(|p| p.id == page).ok_or_else(|| anyhow!("no page \"{page}\" in {canvas}"))?;
        let path = self.abs(&canvas).join(&meta.pages[idx].file);
        if let Some(base) = base {
            let cur = fs::read(&path).map(|b| hash_bytes(&b)).unwrap_or_default();
            if cur != base {
                return Err(Conflict { hash: cur }.into());
            }
        }
        let h = self.atomic_write(&path, &serde_json::to_vec_pretty(doc)?)?;
        meta.pages[idx].by = by.to_string();
        meta.pages[idx].updated = now_stamp();
        self.write_meta(&canvas, &meta)?;
        Ok(h)
    }

    // ---------- changing ----------

    /// Folders change their directory name; canvases and pages change their title only.
    pub fn rename(&self, t: &Target, title: &str) -> Result<Target> {
        let _l = self.lock()?;
        match t {
            Target::Folder(rel) => {
                let rel = check_rel(rel)?;
                if rel.is_empty() || self.is_canvas(&rel) || !self.abs(&rel).is_dir() {
                    bail!("no folder at {rel}");
                }
                let name = clean_folder(title)?;
                let dest = join_rel(&parent_rel(&rel), &name);
                if dest == rel {
                    return Ok(t.clone());
                }
                if self.taken(&dest) {
                    bail!("there is already a \"{name}\" there");
                }
                fs::rename(self.abs(&rel), self.abs(&dest))?;
                Ok(Target::Folder(dest))
            }
            Target::Canvas(rel) => {
                let mut m = self.read_meta(rel)?;
                m.title = clean_title(title)?;
                self.write_meta(rel, &m)?;
                Ok(t.clone())
            }
            Target::Page(rel, id) => {
                let mut m = self.read_meta(rel)?;
                let p = m.pages.iter_mut().find(|p| &p.id == id).ok_or_else(|| anyhow!("no page {id}"))?;
                p.title = clean_title(title)?;
                self.write_meta(rel, &m)?;
                Ok(t.clone())
            }
            Target::Note(rel) => {
                let rel = self.check_note(rel)?;
                let name = clean_note_title(title)?;
                let dest = join_rel(&parent_rel(&rel), &format!("{name}.md"));
                if dest == rel {
                    return Ok(t.clone());
                }
                if self.taken(&dest) || self.taken(&assets_of(&dest)) {
                    bail!("there is already a \"{name}\" there");
                }
                self.relocate_note(&rel, self, &dest, false)?;
                Ok(Target::Note(dest))
            }
        }
    }

    /// Folders, canvases and notes move into a folder (`dest`, "" for the top); a page moves into
    /// another canvas (`dest` is that canvas).
    pub fn move_to(&self, t: &Target, dest: &str) -> Result<Target> {
        let dest = check_rel(dest)?;
        let _l = self.lock()?;
        match t {
            Target::Folder(rel) | Target::Canvas(rel) => {
                let rel = check_rel(rel)?;
                if rel.is_empty() {
                    bail!("can't move the top folder");
                }
                if !dest.is_empty() && (self.is_canvas(&dest) || !self.abs(&dest).is_dir()) {
                    bail!("no folder at {dest}");
                }
                if dest == rel || dest.starts_with(&format!("{rel}/")) {
                    bail!("can't move a folder into itself");
                }
                if parent_rel(&rel) == dest {
                    return Ok(t.clone());
                }
                let sep = if matches!(t, Target::Folder(_)) { " " } else { "-" };
                let to = self.unique_dir(&dest, &base_name(&rel), sep)?;
                fs::rename(self.abs(&rel), self.abs(&to))?;
                Ok(if matches!(t, Target::Folder(_)) { Target::Folder(to) } else { Target::Canvas(to) })
            }
            Target::Page(rel, id) => {
                if !self.is_canvas(&dest) {
                    bail!("pages move into a canvas; {dest} isn't one");
                }
                if &dest == rel {
                    return Ok(t.clone());
                }
                let mut from = self.read_meta(rel)?;
                let idx = from.pages.iter().position(|p| &p.id == id).ok_or_else(|| anyhow!("no page {id}"))?;
                let pm = from.pages[idx].clone();
                let bytes = fs::read(self.abs(rel).join(&pm.file))?;
                let doc: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| empty_doc());
                let mut to = self.read_meta(&dest)?;
                let np = self.new_page_with_id(&dest, &mut to, &pm.title, Some(&pm.id), doc, &pm.by)?;
                if let Some(last) = to.pages.last_mut() {
                    last.updated = pm.updated.clone();
                }
                self.write_meta(&dest, &to)?;
                from.pages.remove(idx);
                fs::remove_file(self.abs(rel).join(&pm.file))?;
                self.write_meta(rel, &from)?;
                Ok(Target::Page(dest, np.id))
            }
            Target::Note(rel) => {
                let rel = self.check_note(rel)?;
                if !self.is_folder(&dest) {
                    bail!("no folder at {dest}");
                }
                if parent_rel(&rel) == dest {
                    return Ok(t.clone());
                }
                let to = self.unique_note(&dest, &note_title(&rel));
                self.relocate_note(&rel, self, &to, false)?;
                Ok(Target::Note(to))
            }
        }
    }

    pub fn duplicate(&self, t: &Target) -> Result<Target> {
        let _l = self.lock()?;
        match t {
            Target::Folder(rel) | Target::Canvas(rel) => {
                let rel = check_rel(rel)?;
                if rel.is_empty() || !self.abs(&rel).is_dir() {
                    bail!("nothing at {rel}");
                }
                let is_canvas = self.is_canvas(&rel);
                let to = if is_canvas {
                    self.unique_dir(&parent_rel(&rel), &format!("{}-copy", base_name(&rel)), "-")?
                } else {
                    self.unique_dir(&parent_rel(&rel), &format!("{} copy", base_name(&rel)), " ")?
                };
                copy_dir(&self.abs(&rel), &self.abs(&to))?;
                if !is_canvas {
                    crate::varys::release_folder(self, &to)?;
                }
                if is_canvas {
                    let mut m = self.read_meta(&to)?;
                    m.title = format!("{} copy", m.title);
                    self.write_meta(&to, &m)?;
                    Ok(Target::Canvas(to))
                } else {
                    Ok(Target::Folder(to))
                }
            }
            Target::Page(rel, id) => {
                let mut m = self.read_meta(rel)?;
                let pm = m.pages.iter().find(|p| &p.id == id).cloned().ok_or_else(|| anyhow!("no page {id}"))?;
                let bytes = fs::read(self.abs(rel).join(&pm.file))?;
                let doc: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| empty_doc());
                let np = self.new_page_in(rel, &mut m, &format!("{} copy", pm.title), doc, &pm.by)?;
                // Put the copy right after the page it copies.
                let last = m.pages.pop().unwrap();
                let at = m.pages.iter().position(|p| &p.id == id).map(|i| i + 1).unwrap_or(m.pages.len());
                m.pages.insert(at, last);
                self.write_meta(rel, &m)?;
                Ok(Target::Page(rel.clone(), np.id))
            }
            Target::Note(rel) => {
                let rel = self.check_note(rel)?;
                let to = self.unique_note(&parent_rel(&rel), &format!("{} copy", note_title(&rel)));
                self.relocate_note(&rel, self, &to, true)?;
                crate::varys::release(self, &to)?;
                Ok(Target::Note(to))
            }
        }
    }

    /// Deletes through git: what is deleted is committed first, then removed with `git rm` and
    /// committed again, so it can always be brought back from the history.
    pub fn delete(&self, t: &Target) -> Result<()> {
        self.ensure_root()?;
        let _l = self.lock()?;
        let (paths, label): (Vec<String>, String) = match t {
            Target::Folder(rel) | Target::Canvas(rel) => {
                let rel = check_rel(rel)?;
                if rel.is_empty() || !self.abs(&rel).is_dir() {
                    bail!("nothing at {rel}");
                }
                (vec![rel.clone()], rel.clone())
            }
            Target::Page(rel, id) => {
                let m = self.read_meta(rel)?;
                let pm = m.pages.iter().find(|p| &p.id == id).ok_or_else(|| anyhow!("no page {id}"))?;
                (vec![format!("{rel}/{}", pm.file), format!("{rel}/{CANVAS_FILE}")], format!("{} › {}", m.title, pm.title))
            }
            Target::Note(rel) => {
                let rel = self.check_note(rel)?;
                (self.note_files(&rel), rel)
            }
        };
        crate::git::keep(&self.root, &paths, &format!("Keep {label} before deleting it"))?;
        match t {
            Target::Folder(rel) | Target::Canvas(rel) => {
                crate::git::rm(&self.root, rel)?;
                if self.abs(rel).exists() {
                    fs::remove_dir_all(self.abs(rel))?;
                }
            }
            Target::Page(rel, id) => {
                let mut m = self.read_meta(rel)?;
                let idx = m.pages.iter().position(|p| &p.id == id).unwrap();
                let pm = m.pages.remove(idx);
                crate::git::rm(&self.root, &format!("{rel}/{}", pm.file))?;
                let f = self.abs(rel).join(&pm.file);
                if f.exists() {
                    fs::remove_file(f)?;
                }
                self.write_meta(rel, &m)?;
            }
            Target::Note(_) => {
                for p in &paths {
                    crate::git::rm(&self.root, p)?;
                    let f = self.abs(p);
                    if f.is_dir() {
                        fs::remove_dir_all(f)?;
                    } else if f.exists() {
                        fs::remove_file(f)?;
                    }
                }
            }
        }
        crate::git::commit_paths(&self.root, &paths, &format!("Deleted {label}"))?;
        Ok(())
    }

    // ---------- finding things by name (the CLI) ----------

    /// Finds a canvas by a "Folder/Sub/Canvas" path, where each part may be the folder's name,
    /// and the last the canvas's title or directory name (case doesn't matter).
    pub fn resolve_canvas(&self, spec: &str) -> Result<Option<String>> {
        let segs: Vec<&str> = spec.trim_matches('/').split('/').filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            return Ok(None);
        }
        let mut cur = String::new();
        for (i, seg) in segs.iter().enumerate() {
            let last = i == segs.len() - 1;
            let names: Vec<String> = self.names_in(&cur).into_iter().filter(|(_, d)| *d).map(|(n, _)| n).collect();
            let mut found = None;
            // Exact names first, then ignoring case.
            for exact in [true, false] {
                let same = |x: &str| if exact { x == *seg } else { x.to_lowercase() == seg.to_lowercase() };
                found = names.iter().map(|n| (n, join_rel(&cur, n))).find_map(|(n, rel)| {
                    let ok = match (last, self.is_canvas(&rel)) {
                        (true, true) => same(n) || same(&self.read_meta(&rel).map(|m| m.title).unwrap_or_default()),
                        (false, false) => same(n),
                        _ => false,
                    };
                    ok.then_some(rel)
                });
                if found.is_some() {
                    break;
                }
            }
            match found {
                Some(r) => cur = r,
                None => return Ok(None),
            }
        }
        Ok(Some(cur))
    }

    /// Finds a folder by its path of names (any case).
    pub fn resolve_folder(&self, spec: &str) -> Result<Option<String>> {
        let mut cur = String::new();
        for seg in spec.trim_matches('/').split('/').filter(|s| !s.is_empty()) {
            let l = seg.to_lowercase();
            let names: Vec<String> =
                self.names_in(&cur).into_iter().filter(|(n, d)| *d && self.is_folder(&join_rel(&cur, n))).map(|(n, _)| n).collect();
            let hit = names.iter().find(|n| n.as_str() == seg).or_else(|| names.iter().find(|n| n.to_lowercase() == l));
            match hit {
                Some(n) => cur = join_rel(&cur, n),
                None => return Ok(None),
            }
        }
        Ok(Some(cur))
    }

    /// "Folder/Canvas/Page": the canvas and the page's id (the page by title or id, any case).
    pub fn resolve_page(&self, spec: &str) -> Result<(String, String)> {
        let spec = spec.trim_matches('/');
        let (cspec, pspec) = spec.rsplit_once('/').ok_or_else(|| anyhow!("give the page as \"Folder/Canvas/Page\""))?;
        let canvas = self.resolve_canvas(cspec)?.ok_or_else(|| anyhow!("no canvas \"{cspec}\""))?;
        let m = self.read_meta(&canvas)?;
        let l = pspec.to_lowercase();
        let p = m
            .pages
            .iter()
            .find(|p| p.title == pspec || p.id == pspec)
            .or_else(|| m.pages.iter().find(|p| p.title.to_lowercase() == l || p.id == l))
            .ok_or_else(|| {
                let names: Vec<_> = m.pages.iter().map(|p| format!("\"{}\"", p.title)).collect();
                anyhow!("no page \"{pspec}\" in \"{}\" (pages: {})", m.title, names.join(", "))
            })?;
        Ok((canvas, p.id.clone()))
    }

    /// "Folder/Title" (with or without ".md"), any case.
    pub fn resolve_note(&self, spec: &str) -> Result<Option<String>> {
        let spec = spec.trim_matches('/');
        let (fspec, title) = spec.rsplit_once('/').unwrap_or(("", spec));
        let Some(folder) = self.resolve_folder(fspec)? else { return Ok(None) };
        let want = title.strip_suffix(".md").unwrap_or(title);
        let names: Vec<String> = self.names_in(&folder).into_iter().filter(|(_, d)| !d).map(|(n, _)| n).collect();
        let stem = |n: &String| n.strip_suffix(".md").map(String::from);
        let hit = names
            .iter()
            .find(|n| stem(n).as_deref() == Some(want))
            .or_else(|| names.iter().find(|n| stem(n).is_some_and(|s| s.to_lowercase() == want.to_lowercase())));
        Ok(hit.map(|n| join_rel(&folder, n)))
    }

    /// "Folder/Canvas/Page", "Folder/Canvas", "Folder/Note" or "Folder".
    pub fn resolve_any(&self, spec: &str) -> Result<Target> {
        if spec.trim_matches('/').is_empty() {
            return Ok(Target::Folder(String::new()));
        }
        if let Some(c) = self.resolve_canvas(spec)? {
            return Ok(Target::Canvas(c));
        }
        if let Some(f) = self.resolve_folder(spec)? {
            return Ok(Target::Folder(f));
        }
        if let Some(n) = self.resolve_note(spec)? {
            return Ok(Target::Note(n));
        }
        let (c, p) = self.resolve_page(spec)?;
        Ok(Target::Page(c, p))
    }

    /// The breadcrumb names of a canvas: folder names then the canvas title.
    pub fn display_path(&self, canvas: &str) -> String {
        let mut parts: Vec<String> = parent_rel(canvas).split('/').filter(|s| !s.is_empty()).map(String::from).collect();
        parts.push(self.read_meta(canvas).map(|m| m.title).unwrap_or_else(|_| base_name(canvas)));
        parts.join("/")
    }
}

pub fn home() -> PathBuf {
    std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("/tmp"))
}

/// A folder's name: ".assets" at the end is kept for notes' pictures.
pub fn clean_folder(s: &str) -> Result<String> {
    let n = clean_name(s)?;
    if n.ends_with(ASSETS_SUFFIX) || n.ends_with(".md") {
        bail!("a folder name can't end in \"{ASSETS_SUFFIX}\" or \".md\"");
    }
    Ok(n)
}

/// A picture's extension and type, from its first bytes.
fn image_kind(b: &[u8]) -> Option<(&'static str, &'static str)> {
    Some(match b {
        [0x89, b'P', b'N', b'G', ..] => ("png", "image/png"),
        [0xFF, 0xD8, 0xFF, ..] => ("jpg", "image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => ("gif", "image/gif"),
        _ if b.len() > 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" => ("webp", "image/webp"),
        _ if b.len() > 12 && &b[4..8] == b"ftyp" && (&b[8..12] == b"avif" || &b[8..12] == b"avis") => ("avif", "image/avif"),
        _ => return None,
    })
}

/// Renames, or copies and deletes when the two places are on different disks.
pub(crate) fn move_path(from: &Path, to: &Path) -> Result<()> {
    if let Some(d) = to.parent() {
        fs::create_dir_all(d)?;
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
            if from.is_dir() {
                copy_dir(from, to)?;
                fs::remove_dir_all(from)?;
            } else {
                fs::copy(from, to)?;
                fs::remove_file(from)?;
            }
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}

fn copy_dir(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)? {
        let e = e?;
        let p = e.path();
        let name = e.file_name();
        if name.to_string_lossy().ends_with(".vctmp") {
            continue;
        }
        if p.is_dir() {
            copy_dir(&p, &to.join(&name))?;
        } else {
            fs::copy(&p, to.join(&name))?;
        }
    }
    Ok(())
}

// ---------- Recent ----------

/// A page (`canvas` and `page`) or a note (`note`) opened lately.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct RecentEntry {
    #[serde(default)]
    pub canvas: String,
    #[serde(default)]
    pub page: String,
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl RecentEntry {
    fn path(&self) -> &str {
        self.note.as_deref().unwrap_or(&self.canvas)
    }
}

/// The recently opened pages and notes, kept in ~/.local/state/varys-canvas/recent.json
/// ($VCANVAS_STATE). Those of private folders are kept in the private root instead.
pub struct Recent {
    pub file: PathBuf,
}

impl Recent {
    pub fn default_dir() -> PathBuf {
        if let Ok(d) = std::env::var("VCANVAS_STATE") {
            if !d.is_empty() {
                return PathBuf::from(d);
            }
        }
        home().join(".local/state/varys-canvas")
    }
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Recent { file: dir.into().join("recent.json") }
    }
    pub fn list(&self) -> Vec<RecentEntry> {
        fs::read(&self.file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    fn write(&self, l: &[RecentEntry]) -> Result<()> {
        if let Some(d) = self.file.parent() {
            fs::create_dir_all(d)?;
        }
        let tmp = self.file.with_extension("json.vctmp");
        fs::write(&tmp, serde_json::to_vec_pretty(l)?)?;
        fs::rename(tmp, &self.file)?;
        Ok(())
    }
    fn push(&self, e: RecentEntry) -> Result<()> {
        let mut l: Vec<RecentEntry> = self.list().into_iter().filter(|x| x.path() != e.path()).collect();
        l.insert(0, e);
        l.truncate(12);
        self.write(&l)
    }
    pub fn touch(&self, canvas: &str, page: &str) -> Result<()> {
        self.push(RecentEntry { canvas: canvas.into(), page: page.into(), at: now_ms(), note: None })
    }
    pub fn touch_note(&self, note: &str) -> Result<()> {
        self.push(RecentEntry { at: now_ms(), note: Some(note.into()), ..Default::default() })
    }
    /// Forgets what left this root: a folder and everything in it, a canvas, a page or a note.
    pub fn forget(&self, t: &Target) -> Result<()> {
        let l = self.list();
        let gone = |e: &RecentEntry| match t {
            Target::Page(canvas, id) => &e.canvas == canvas && &e.page == id,
            _ => e.path() == t.path() || e.path().starts_with(&format!("{}/", t.path())),
        };
        let kept: Vec<RecentEntry> = l.iter().filter(|e| !gone(e)).cloned().collect();
        if kept.len() != l.len() {
            self.write(&kept)?;
        }
        Ok(())
    }
    /// Entries whose canvas or note still exists.
    pub fn existing(&self, store: &Store) -> Vec<RecentEntry> {
        self.list()
            .into_iter()
            .filter(|e| match &e.note {
                Some(n) => store.is_note(n),
                None => check_rel(&e.canvas).is_ok() && store.is_canvas(&e.canvas),
            })
            .collect()
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}
