//! Watches the roots. A page or note someone else wrote (an agent's `vcanvas`, an editor) becomes a
//! `page-changed` or `note-changed` event for open browsers; the server's own writes are skipped by their hash. Any
//! change marks the history dirty for the git committer.

use crate::server::{AppState, Event};
use crate::store::{hash_bytes, Store, CANVAS_FILE, NOTE_EXT, PAGE_EXT};
use anyhow::Result;
use notify::{RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

pub fn spawn(st: Arc<AppState>) -> Result<()> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<notify::Event>();
    let mut w = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            // Reads (open, close without writing) aren't changes.
            if matches!(ev.kind, notify::EventKind::Access(_)) {
                return;
            }
            let _ = tx.send(ev);
        }
    })?;
    for s in st.space.stores() {
        w.watch(&s.root, RecursiveMode::Recursive)?;
    }
    tokio::spawn(async move {
        let _keep = w;
        while let Some(ev) = rx.recv().await {
            let mut batch = vec![ev];
            // Gather what arrives together (a rename is several events).
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            while let Ok(e) = rx.try_recv() {
                batch.push(e);
            }
            let s = st.clone();
            let paths: Vec<PathBuf> = batch.into_iter().flat_map(|e| e.paths).collect();
            let out = tokio::task::spawn_blocking(move || classify(&s, &paths)).await.unwrap_or_default();
            for e in out {
                st.emit(e);
            }
        }
    });
    Ok(())
}

fn ignored(root: &Path, p: &Path) -> bool {
    let Ok(rel) = p.strip_prefix(root) else { return true };
    let s = rel.to_string_lossy();
    s.is_empty()
        || s.starts_with(".git")
        || s == ".lock"
        || s.ends_with(".vctmp")
        || rel.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.') && c.as_os_str() != ".gitignore")
}

fn known_already(store: &Store, p: &Path, h: &String) -> bool {
    let Some(known) = store.known.as_ref() else { return false };
    let mut k = known.lock().unwrap();
    let same = k.get(p) == Some(h);
    k.insert(p.to_path_buf(), h.clone());
    same
}

/// Turns changed paths into events: page-changed for an outside write to a page, tree when the
/// list of folders, canvases or pages may have changed.
pub fn classify(st: &AppState, paths: &[PathBuf]) -> Vec<Event> {
    let mut out = vec![];
    let mut tree = false;
    let mut any = false;
    let mut seen = std::collections::HashSet::new();
    for p in paths {
        let Some(store) = st.space.stores().into_iter().find(|s| p.starts_with(&s.root)) else { continue };
        let root = &store.root;
        if ignored(root, p) || !seen.insert(p.clone()) {
            continue;
        }
        any = true;
        let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let is_page = p.extension().map(|e| e == PAGE_EXT).unwrap_or(false);
        let is_note = p.extension().map(|e| e == NOTE_EXT).unwrap_or(false);
        if !(is_page || is_note || name == CANVAS_FILE) || !p.is_file() {
            tree = true;
            continue;
        }
        let Ok(bytes) = std::fs::read(p) else { continue };
        let h = hash_bytes(&bytes);
        if is_note {
            // Not marked as ours: the history says who wrote a note by what the app saved.
            if store.known.as_ref().is_some_and(|k| k.lock().unwrap().get(p) == Some(&h)) {
                continue;
            }
            let path = p.strip_prefix(root).unwrap_or(p).to_string_lossy().to_string();
            if store.is_note(&path) {
                out.push(Event::NoteChanged { path, hash: h });
                tree = true;
            }
            continue;
        }
        let mine = known_already(store, p, &h);
        if mine {
            continue;
        }
        if name == CANVAS_FILE {
            tree = true;
            continue;
        }
        let dir = p.parent().unwrap();
        let canvas = dir.strip_prefix(root).unwrap_or(dir).to_string_lossy().to_string();
        if let Ok(m) = store.read_meta(&canvas) {
            if let Some(pm) = m.pages.iter().find(|pm| pm.file == name) {
                out.push(Event::PageChanged { canvas, page: pm.id.clone(), hash: h, by: pm.by.clone() });
            } else {
                tree = true;
            }
        }
    }
    if any {
        st.cadence.lock().unwrap().changed(Instant::now());
        out.push(Event::Status);
    }
    if tree {
        out.push(Event::Tree);
    }
    out
}
