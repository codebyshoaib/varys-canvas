//! The other half of a goal's note. Varys (github.com/codebyshoaib/varys-app) keeps goals and their
//! steps in a list of its own; a note here can belong to one goal and show its steps, live. The
//! note's file only names the goal, in one line of its front matter: `goal: "goals/12"`. The steps
//! are read from Varys each time and never written down here.
//!
//! Varys leaves its address and a key in ~/.config/varys/canvas-link.json, readable by this user
//! only. The key can read one goal, tick or reopen a step of it, and undo that; it never reaches the
//! browser. Without that file (or with VCANVAS_VARYS=off) none of this shows.

use crate::server::{AppState, Event};
use crate::store::{clean_note_title, join_rel, note_title, Node, Store, OPERATOR};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The folder new goal notes go in.
pub const FOLDER: &str = "Goals";
pub const NOT_ANSWERING: &str = "Varys isn’t answering";
const GONE: &str = "That goal isn’t in The Climb any more";

// ---------- the link ----------

/// $VCANVAS_VARYS: "off", or another link file; else the one Varys writes.
pub fn link_file() -> Option<PathBuf> {
    match std::env::var("VCANVAS_VARYS") {
        Ok(v) if v.eq_ignore_ascii_case("off") => None,
        Ok(v) if !v.is_empty() => Some(PathBuf::from(v)),
        _ => Some(crate::store::home().join(".config/varys/canvas-link.json")),
    }
}

struct Link {
    port: u16,
    key: String,
}

/// Read each time: Varys may be installed, or get a new key, while this runs. Only an address on this
/// computer counts, whatever the file says.
fn link(file: &Path) -> Option<Link> {
    let v: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    let host = v["url"].as_str()?.strip_prefix("http://")?.trim_end_matches('/');
    let port = host.strip_prefix("127.0.0.1:").or_else(|| host.strip_prefix("localhost:"))?;
    let key = v["key"].as_str()?;
    let plain = !key.is_empty() && key.len() <= 200 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b));
    Some(Link { port: port.parse().ok().filter(|p| *p > 0)?, key: plain.then(|| key.to_string())? })
}

fn linked(st: &AppState) -> Option<Link> {
    link(st.varys.read().unwrap().as_deref()?)
}

/// Can this app open a goal's note? The Climb shows its button when the answer is yes.
pub fn can_open(st: &AppState) -> bool {
    linked(st).is_some()
}

/// "goals/12": a list's short name and the goal's number in it, which never change.
pub fn check_goal(s: &str) -> Result<String> {
    let ok = s.split_once('/').is_some_and(|(list, n)| {
        (1..=60).contains(&list.len())
            && list.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && (1..=9).contains(&n.len())
            && n.bytes().all(|b| b.is_ascii_digit())
    });
    if ok { Ok(s.to_string()) } else { bail!("not a goal: it looks like goals/12") }
}

/// One request to Varys on this computer. None: it doesn't answer, or not as Varys does.
fn ask(l: &Link, goal: &str, body: Option<&Value>) -> Option<(u16, Value)> {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, l.port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(800)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(4))).ok()?;
    s.set_write_timeout(Some(Duration::from_secs(4))).ok()?;
    let data = body.map(|b| b.to_string()).unwrap_or_default();
    // HTTP/1.0: the answer comes whole and the connection closes.
    let head = format!(
        "{} /api/canvas/goal/{goal} HTTP/1.0\r\nHost: 127.0.0.1:{}\r\nX-Varys-Canvas-Key: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        if body.is_some() { "POST" } else { "GET" }, l.port, l.key, data.len(),
    );
    s.write_all(head.as_bytes()).ok()?;
    s.write_all(data.as_bytes()).ok()?;
    let mut raw = vec![];
    s.take(2 << 20).read_to_end(&mut raw).ok()?;
    let at = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let status = std::str::from_utf8(&raw[..at]).ok()?.split(' ').nth(1)?.parse().ok()?;
    let v: Value = serde_json::from_slice(&raw[at + 4..]).ok()?;
    match status {
        200 | 400 | 409 => Some((status, v)),
        404 if v["gone"] == true => Some((status, v)),
        _ => None,
    }
}

// ---------- one goal, for the page ----------

/// {varys: none | off | gone | on, port, goal}. `none`: there is no Varys here, so say nothing.
pub fn read(st: &AppState, goal: &str) -> Value {
    let Ok(goal) = check_goal(goal) else { return json!({"varys": "gone"}) };
    let Some(l) = linked(st) else { return json!({"varys": "none"}) };
    match ask(&l, &goal, None) {
        Some((200, g)) => json!({"varys": "on", "port": l.port, "goal": g}),
        Some((404, _)) => json!({"varys": "gone", "port": l.port}),
        _ => json!({"varys": "off"}),
    }
}

/// A step with open items under it: Varys asks before it ticks them all.
#[derive(Debug)]
pub struct OpenUnder(pub usize);
impl std::fmt::Display for OpenUnder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} under it still open", self.0)
    }
}
impl std::error::Error for OpenUnder {}

/// Ticks or reopens a step, or undoes that. Gives what `read` gives, and `undo`.
pub fn step(st: &AppState, goal: &str, asked: &Value) -> Result<Value> {
    let goal = check_goal(goal)?;
    let l = linked(st).ok_or_else(|| anyhow!("There is no Varys here"))?;
    // Only what a note may ask for goes on, whatever came in.
    let body = match asked["action"].as_str() {
        Some(a @ ("tick" | "reopen")) => json!({"action": a, "n": asked["n"].as_u64().ok_or_else(|| anyhow!("which step?"))?, "all": asked["all"] == true}),
        Some("undo") => json!({"action": "undo", "undo": asked["undo"].as_str().unwrap_or_default()}),
        _ => bail!("tick, reopen or undo"),
    };
    match ask(&l, &goal, Some(&body)) {
        Some((200, v)) => Ok(json!({"varys": "on", "port": l.port, "goal": v["goal"], "undo": v["undo"]})),
        Some((409, v)) => Err(OpenUnder(v["open"].as_array().map_or(1, |a| a.len())).into()),
        Some((404, _)) => bail!("That step isn’t in The Climb any more"),
        Some((_, v)) => bail!("{}", v["error"].as_str().unwrap_or("Varys said no")),
        None => bail!("{NOT_ANSWERING}, so nothing changed"),
    }
}

// ---------- the goal's own note ----------

/// The goal's note: the one that names it, wherever it is now; else one in Goals with the goal's
/// title, which gets the line; else a new one with a board. Never two, however often it is asked.
pub fn open_note(st: &AppState, goal: &str) -> Result<String> {
    let goal = check_goal(goal)?;
    let _one = st.goal_notes.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = find(st, |_, _, text| goal_of(text).as_deref() == Some(&goal))? {
        return Ok(p);
    }
    let l = linked(st).ok_or_else(|| anyhow!("There is no Varys here, so there are no goals to open"))?;
    let title = match ask(&l, &goal, None) {
        Some((200, g)) => title_for(g["text"].as_str().unwrap_or_default(), &goal),
        Some((404, _)) => bail!("{GONE}"),
        _ => bail!("{NOT_ANSWERING}, so this goal’s note can’t be made yet"),
    };
    let same = |rel: &str| crate::store::parent_rel(rel) == FOLDER && note_title(rel).to_lowercase() == title.to_lowercase();
    if let Some(p) = find(st, |_, rel, text| same(rel) && goal_of(text).is_none())? {
        let store = st.space.of(&p);
        let (text, base) = store.read_note(&p)?;
        let hash = store.write_note(&p, &with_goal(&text, &goal), &base)?;
        st.emit(Event::NoteChanged { path: p.clone(), hash });
        return Ok(p);
    }
    let p = make(st.space.of(FOLDER), &title, &goal)?;
    st.emit(Event::Tree);
    Ok(p)
}

fn make(store: &Store, title: &str, goal: &str) -> Result<String> {
    store.ensure_folders(FOLDER)?;
    let clean = title.replace(['[', ']', '|'], " ");
    let base = format!("{} board", clean.trim());
    let used: Vec<String> = store
        .tree()?
        .into_iter()
        .filter_map(|n| match n { Node::Folder { path, children, .. } if path == FOLDER => Some(children), _ => None })
        .flatten()
        .filter_map(|n| match n { Node::Canvas { title, .. } => Some(title.to_lowercase()), _ => None })
        .collect();
    let board = (1..).map(|n| if n == 1 { base.clone() } else { format!("{base} {n}") }).find(|t| !used.contains(&t.to_lowercase())).unwrap();
    store.create_canvas(FOLDER, &board, Some("Page 1"), OPERATOR)?;
    let text = format!("## Why this goal\n\n## Ideas\n\n![[{board}/Page 1]]\n\n## Decisions\n\n## Open questions\n");
    store.create_note(FOLDER, title, &with_goal(&text, goal))
}

/// A goal can be a long sentence; a file's name can't.
fn title_for(text: &str, goal: &str) -> String {
    let mut t: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let long = t.chars().count() > 90 || t.len() > 180;
    while t.chars().count() > 90 || t.len() > 180 {
        t.pop();
    }
    if long {
        t = t.rsplit_once(' ').map(|(a, _)| a.to_string()).unwrap_or(t);
    }
    clean_note_title(&t).unwrap_or_else(|_| format!("Goal {}", goal.split('/').nth(1).unwrap_or_default()))
}

fn find(st: &AppState, is: impl Fn(&Store, &str, &str) -> bool) -> Result<Option<String>> {
    fn walk(store: &Store, nodes: &[Node], is: &impl Fn(&Store, &str, &str) -> bool) -> Option<String> {
        nodes.iter().find_map(|n| match n {
            Node::Folder { children, .. } => walk(store, children, is),
            Node::Note { path, .. } => store.read_note(path).is_ok_and(|(t, _)| is(store, path, &t)).then(|| path.clone()),
            Node::Canvas { .. } => None,
        })
    }
    for store in st.space.stores() {
        if let Some(p) = walk(store, &store.tree()?, &is) {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

// ---------- the line in the note ----------

/// The front matter at the top of a note, as web/src/note/markdown.js reads it: where the lines
/// between the two fences start and end, and where the text begins.
fn front(text: &str) -> Option<(usize, usize, usize)> {
    let bare = |l: &str| l.trim_end_matches(['\n', '\r', ' ', '\t']).to_string();
    let mut at = text.len() - text.trim_start_matches('\u{feff}').len();
    let mut lines = text[at..].split_inclusive('\n');
    let first = lines.next().filter(|l| bare(l) == "---" && l.ends_with('\n'))?;
    at += first.len();
    let (start, mut named) = (at, None);
    for l in lines {
        let b = bare(l);
        if at > start && (b == "---" || b == "...") {
            // A note may also start with a plain divider: front matter's first line is "name: value".
            if named != Some(true) {
                return None;
            }
            let mut end = at + l.len();
            while let Some(r) = text[end..].strip_prefix("\r\n").or_else(|| text[end..].strip_prefix('\n')) {
                end = text.len() - r.len();
            }
            return Some((start, at, end));
        }
        if named.is_none() && !b.trim().is_empty() {
            let w = b.trim_start();
            let w = w.strip_prefix(['"', '\'']).unwrap_or(w);
            let (name, rest) = w.split_once(':').unwrap_or(("", "x"));
            named = Some(!name.is_empty() && !name.starts_with(['#', '"', '\'', '-']) && (rest.is_empty() || rest.starts_with(char::is_whitespace)));
        }
        at += l.len();
    }
    None
}

/// The goal a note belongs to.
pub fn goal_of(text: &str) -> Option<String> {
    let (a, b, _) = front(text)?;
    let v = text[a..b].lines().find_map(|l| l.strip_prefix("goal:"))?.trim();
    let v = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).or_else(|| v.strip_prefix('\'').and_then(|v| v.strip_suffix('\''))).unwrap_or(v);
    check_goal(v).ok()
}

/// The note with that line in it; every other byte stays.
pub fn with_goal(text: &str, goal: &str) -> String {
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let line = format!("goal: \"{goal}\"{nl}");
    if let Some((_, b, _)) = front(text) {
        return format!("{}{line}{}", &text[..b], &text[b..]);
    }
    let body = text.trim_start_matches('\u{feff}');
    format!("{}---{nl}{line}---{nl}{nl}{body}", &text[..text.len() - body.len()])
}

/// The note without it: a copy is a note of its own, and one goal has one note.
pub fn without_goal(text: &str) -> String {
    let Some((a, b, end)) = front(text) else { return text.to_string() };
    let mut mine = false;
    let rest: String = text[a..b]
        .split_inclusive('\n')
        .filter(|l| {
            mine = l.starts_with("goal:") || (mine && l.starts_with([' ', '\t']) && !l.trim().is_empty());
            !mine
        })
        .collect();
    if rest.len() == b - a {
        return text.to_string();
    }
    if rest.trim().is_empty() {
        return format!("{}{}", &text[..a - text[..a].trim_start_matches('\u{feff}').len()], &text[end..]);
    }
    format!("{}{rest}{}", &text[..a], &text[b..])
}

/// Takes the line out of every note in a copied folder.
pub(crate) fn release_folder(store: &Store, dir: &str) -> Result<()> {
    for e in std::fs::read_dir(store.abs(dir))?.flatten() {
        let rel = join_rel(dir, &e.file_name().to_string_lossy());
        let t = e.file_type()?;
        if t.is_dir() && !store.is_canvas(&rel) {
            release_folder(store, &rel)?;
        } else if t.is_file() && rel.ends_with(".md") {
            release(store, &rel)?;
        }
    }
    Ok(())
}

/// Takes the line out of one copied note. The caller holds the lock.
pub(crate) fn release(store: &Store, rel: &str) -> Result<()> {
    let p = store.abs(rel);
    if let Ok(text) = String::from_utf8(std::fs::read(&p)?) {
        let out = without_goal(&text);
        if out != text {
            store.atomic_write(&p, out.as_bytes())?;
        }
    }
    Ok(())
}
