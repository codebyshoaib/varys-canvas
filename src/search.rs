//! Search over names, note text and board text. It reads the files each time: no index to keep.

use crate::space::Space;
use crate::store::{Node, Store};
use serde::Serialize;

const PER_GROUP: usize = 50;
const BEFORE: usize = 30;
const SNIPPET: usize = 140;

#[derive(Debug, Default, Serialize)]
pub struct Results {
    pub notes: Vec<Hit>,
    pub boards: Vec<Hit>,
    pub names: Vec<Hit>,
}

#[derive(Debug, Serialize)]
pub struct Hit {
    pub kind: &'static str,
    /// The folder, canvas or note path; `page` when it's a page of the canvas.
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    pub title: String,
    /// Where it is, in names.
    pub place: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub snippet: String,
}

/// One lowercase char for each char, so positions stay the same.
fn fold(s: &str) -> Vec<char> {
    s.chars().map(|c| c.to_lowercase().next().unwrap_or(c)).collect()
}

fn find(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

struct Terms(Vec<Vec<char>>);

impl Terms {
    fn new(q: &str) -> Self {
        Terms(q.split_whitespace().map(fold).collect())
    }
    /// Every word is somewhere in the text.
    fn all_in(&self, folded: &[char]) -> bool {
        self.0.iter().all(|t| find(folded, t).is_some())
    }
    /// The first line with one of the words, cut to size around it.
    fn snippet(&self, text: &str) -> String {
        for line in text.lines() {
            let folded = fold(line);
            let Some(at) = self.0.iter().filter_map(|t| find(&folded, t)).min() else { continue };
            let chars: Vec<char> = line.chars().collect();
            let start = if at > BEFORE + 10 { at - BEFORE } else { 0 };
            let end = (start + SNIPPET).min(chars.len());
            let cut: String = chars[start..end].iter().collect();
            let cut = if start == 0 { cut.trim_start_matches(|c: char| "#>-*+|[] \t".contains(c)).to_string() } else { format!("…{cut}") };
            return if end < chars.len() { format!("{cut}…") } else { cut };
        }
        String::new()
    }
}

/// The words on a board, one text element per line.
fn board_text(doc: &serde_json::Value) -> String {
    let els = doc["elements"].as_array().map(|v| v.as_slice()).unwrap_or_default();
    let live = els.iter().filter(|e| !e["isDeleted"].as_bool().unwrap_or(false));
    live.filter_map(|e| e["text"].as_str()).map(|t| t.replace('\n', " ")).collect::<Vec<_>>().join("\n")
}

pub fn search(space: &Space, query: &str) -> Results {
    let terms = Terms::new(query);
    let mut out = Results::default();
    if terms.0.is_empty() {
        return out;
    }
    for store in space.stores() {
        walk(store, &store.tree().unwrap_or_default(), "", &terms, &mut out);
    }
    out.notes.truncate(PER_GROUP);
    out.boards.truncate(PER_GROUP);
    out.names.truncate(PER_GROUP);
    out
}

fn walk(store: &Store, nodes: &[Node], place: &str, terms: &Terms, out: &mut Results) {
    let hit = |kind, path: &str, page: Option<&str>, title: &str, place: &str, snippet| Hit {
        kind,
        path: path.into(),
        page: page.map(String::from),
        title: title.into(),
        place: place.into(),
        snippet,
    };
    for n in nodes {
        match n {
            Node::Folder { name, path, children, .. } => {
                if terms.all_in(&fold(name)) {
                    out.names.push(hit("folder", path, None, name, place, String::new()));
                }
                walk(store, children, &path.replace('/', " / "), terms, out);
            }
            Node::Note { title, path, .. } => {
                let Ok((text, _)) = store.read_note(path) else { continue };
                let whole = format!("{title}\n{text}");
                if terms.all_in(&fold(&whole)) {
                    out.notes.push(hit("note", path, None, title, place, terms.snippet(&text)));
                }
            }
            Node::Canvas { title, path, pages, .. } => {
                if terms.all_in(&fold(title)) {
                    out.names.push(hit("canvas", path, pages.first().map(|p| p.id.as_str()), title, place, String::new()));
                }
                let here = if place.is_empty() { title.clone() } else { format!("{place} / {title}") };
                for p in pages {
                    if terms.all_in(&fold(&p.title)) {
                        out.names.push(hit("page", path, Some(&p.id), &p.title, &here, String::new()));
                        continue;
                    }
                    let text = store.read_page(path, &p.id).map(|(d, _)| board_text(&d)).unwrap_or_default();
                    if terms.all_in(&fold(&format!("{}\n{text}", p.title))) {
                        out.boards.push(hit("page", path, Some(&p.id), &p.title, &here, terms.snippet(&text)));
                    }
                }
            }
        }
    }
}
