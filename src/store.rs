//! Boards on disk. The root ($VCANVAS_ROOT or ~/varys-canvases) holds folders (plain directories,
//! which may nest) and canvases (a directory with a `canvas.json`). A canvas keeps its title and
//! page order in `canvas.json` and one standard `.excalidraw` file per page. File and directory
//! slugs are fixed at creation; renaming a canvas or page changes its title only. Every write is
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
    Folder { name: String, path: String, children: Vec<Node> },
    Canvas { title: String, path: String, pages: Vec<PageMeta>, updated: String },
}

/// What a sidebar action points at: a folder, a canvas, or one page of a canvas.
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    Folder(String),
    Canvas(String),
    Page(String, String),
}

#[derive(Debug)]
pub struct Conflict {
    pub hash: String,
}
impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the page changed on disk (now {})", &self.hash[..12.min(self.hash.len())])
    }
}
impl std::error::Error for Conflict {}

/// Hashes of files this process wrote, by absolute path: the watcher skips its own writes with it.
pub type Known = Arc<Mutex<HashMap<PathBuf, String>>>;

#[derive(Clone)]
pub struct Store {
    pub root: PathBuf,
    pub known: Option<Known>,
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

fn join_rel(a: &str, b: &str) -> String {
    if a.is_empty() { b.to_string() } else { format!("{a}/{b}") }
}

fn parent_rel(rel: &str) -> String {
    rel.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default()
}

fn base_name(rel: &str) -> String {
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
        Store { root: root.into(), known: None }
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
        let mut folders = vec![];
        let mut canvases = vec![];
        let mut entries: Vec<_> = fs::read_dir(self.abs(rel))?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let path = join_rel(rel, &name);
            if self.is_canvas(&path) {
                match self.read_meta(&path) {
                    Ok(m) => {
                        let updated = m.pages.iter().map(|p| p.updated.clone()).max().unwrap_or_default();
                        canvases.push(Node::Canvas { title: m.title, path, pages: m.pages, updated });
                    }
                    Err(_) => continue,
                }
            } else {
                let children = self.tree_at(&path)?;
                folders.push(Node::Folder { name, path, children });
            }
        }
        canvases.sort_by_key(|n| match n {
            Node::Canvas { title, .. } => title.to_lowercase(),
            _ => String::new(),
        });
        folders.extend(canvases);
        Ok(folders)
    }

    pub fn page_meta(&self, canvas: &str, page: &str) -> Result<PageMeta> {
        let m = self.read_meta(canvas)?;
        m.pages.into_iter().find(|p| p.id == page).ok_or_else(|| anyhow!("no page \"{page}\" in {canvas}"))
    }

    pub fn page_path(&self, canvas: &str, page: &str) -> Result<PathBuf> {
        let pm = self.page_meta(canvas, page)?;
        Ok(self.abs(canvas).join(pm.file))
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
        let name = clean_name(name)?;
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
            fs::create_dir_all(self.abs(&next))?;
            cur = next;
        }
        Ok(cur)
    }

    fn unique_dir(&self, parent: &str, base: &str, sep: &str) -> Result<String> {
        let mut n = 1;
        loop {
            let name = if n == 1 { base.to_string() } else { format!("{base}{sep}{n}") };
            let rel = join_rel(parent, &name);
            if !self.abs(&rel).exists() {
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
                let name = clean_name(title)?;
                let dest = join_rel(&parent_rel(&rel), &name);
                if dest == rel {
                    return Ok(t.clone());
                }
                if self.abs(&dest).exists() {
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
        }
    }

    /// Folders and canvases move into a folder (`dest`, "" for the top); a page moves into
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
        };
        crate::git::commit_paths(&self.root, &paths, &format!("Keep {label} before deleting it"))?;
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
            let dir = self.abs(&cur);
            if !dir.is_dir() {
                return Ok(None);
            }
            let mut found = None;
            let mut entries: Vec<_> = fs::read_dir(&dir)?.filter_map(|e| e.ok()).collect();
            entries.sort_by_key(|e| e.file_name());
            for e in &entries {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || !e.path().is_dir() {
                    continue;
                }
                let rel = join_rel(&cur, &name);
                if last && self.is_canvas(&rel) {
                    let title = self.read_meta(&rel).map(|m| m.title).unwrap_or_default();
                    if title == *seg || name == *seg {
                        found = Some(rel);
                        break;
                    }
                } else if !last && !self.is_canvas(&rel) && name == *seg {
                    found = Some(rel);
                    break;
                }
            }
            if found.is_none() {
                // Second try, ignoring case.
                let lseg = seg.to_lowercase();
                for e in &entries {
                    let name = e.file_name().to_string_lossy().to_string();
                    if name.starts_with('.') || !e.path().is_dir() {
                        continue;
                    }
                    let rel = join_rel(&cur, &name);
                    let ok = if last && self.is_canvas(&rel) {
                        let title = self.read_meta(&rel).map(|m| m.title).unwrap_or_default();
                        title.to_lowercase() == lseg || name.to_lowercase() == lseg
                    } else {
                        !last && !self.is_canvas(&rel) && name.to_lowercase() == lseg
                    };
                    if ok {
                        found = Some(rel);
                        break;
                    }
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
            let direct = join_rel(&cur, seg);
            if self.abs(&direct).is_dir() && !self.is_canvas(&direct) {
                cur = direct;
                continue;
            }
            let l = seg.to_lowercase();
            let hit = fs::read_dir(self.abs(&cur))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .find(|n| !n.starts_with('.') && n.to_lowercase() == l && !self.is_canvas(&join_rel(&cur, n)));
            match hit {
                Some(n) => cur = join_rel(&cur, &n),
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

    /// "Folder/Canvas/Page" or "Folder/Canvas" or "Folder".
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecentEntry {
    pub canvas: String,
    pub page: String,
    pub at: u64,
}

/// The recently opened pages, kept in ~/.local/state/varys-canvas/recent.json ($VCANVAS_STATE).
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
    pub fn touch(&self, canvas: &str, page: &str) -> Result<()> {
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as u64;
        let mut l: Vec<RecentEntry> = self.list().into_iter().filter(|e| e.canvas != canvas).collect();
        l.insert(0, RecentEntry { canvas: canvas.into(), page: page.into(), at: now });
        l.truncate(12);
        if let Some(d) = self.file.parent() {
            fs::create_dir_all(d)?;
        }
        let tmp = self.file.with_extension("json.vctmp");
        fs::write(&tmp, serde_json::to_vec_pretty(&l)?)?;
        fs::rename(tmp, &self.file)?;
        Ok(())
    }
    /// Entries whose canvas still exists.
    pub fn existing(&self, store: &Store) -> Vec<RecentEntry> {
        self.list().into_iter().filter(|e| check_rel(&e.canvas).is_ok() && store.is_canvas(&e.canvas)).collect()
    }
}
