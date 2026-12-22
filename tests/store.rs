//! Storage: create, read, rename, move, duplicate, delete, atomic writes, conflicts and the git cadence.
use serde_json::json;
use std::time::{Duration, Instant};
use vcanvas::git::{self, Cadence};
use vcanvas::store::{empty_doc, page_doc, Conflict, Node, Store, Target, AGENT, OPERATOR};

fn store() -> (tempfile::TempDir, Store) {
    let d = tempfile::tempdir().unwrap();
    let s = Store::new(d.path().join("root"));
    s.ensure_root().unwrap();
    (d, s)
}

fn doc_with(n: usize) -> serde_json::Value {
    let els: Vec<_> = (0..n).map(|i| json!({"id": format!("e{i}"), "type": "rectangle", "x": i * 10, "y": 0, "width": 5, "height": 5, "version": 1})).collect();
    page_doc(json!(els), None, serde_json::Value::Null, json!({}))
}

fn log(s: &Store) -> String {
    let o = std::process::Command::new("git").arg("-C").arg(&s.root).args(["log", "--format=%s%n%b", "--name-status"]).output().unwrap();
    String::from_utf8_lossy(&o.stdout).to_string()
}

#[test]
fn create_read_write_and_tree() {
    let (_d, s) = store();
    let f = s.create_folder("", "Project Atlas").unwrap();
    assert_eq!(f, "Project Atlas");
    let c = s.create_canvas(&f, "Launch timeline", Some("Page 1"), OPERATOR).unwrap();
    assert_eq!(c, "Project Atlas/launch-timeline");
    let pm = s.add_page(&c, "Risks & asks", doc_with(2), AGENT).unwrap();
    assert_eq!(pm.id, "risks-asks");
    assert_eq!(pm.file, "risks-asks.excalidraw");
    let (doc, h) = s.read_page(&c, "risks-asks").unwrap();
    assert_eq!(doc["type"], "excalidraw");
    assert_eq!(doc["version"], 2);
    assert_eq!(doc["elements"].as_array().unwrap().len(), 2);
    assert_eq!(h.len(), 64);

    let tree = s.tree().unwrap();
    match &tree[0] {
        Node::Folder { name, children, .. } => {
            assert_eq!(name, "Project Atlas");
            match &children[0] {
                Node::Canvas { title, pages, .. } => {
                    assert_eq!(title, "Launch timeline");
                    assert_eq!(pages.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(), ["Page 1", "Risks & asks"]);
                }
                _ => panic!("expected a canvas"),
            }
        }
        _ => panic!("expected a folder"),
    }
    // Same title again: a new slug, never an overwrite.
    let c2 = s.create_canvas(&f, "Launch timeline", None, OPERATOR).unwrap();
    assert_eq!(c2, "Project Atlas/launch-timeline-2");
}

#[test]
fn writes_are_atomic_and_stale_writes_conflict() {
    let (_d, s) = store();
    let c = s.create_canvas("", "Board", Some("One"), OPERATOR).unwrap();
    let (_, h0) = s.read_page(&c, "one").unwrap();
    let h1 = s.write_page(&c, "one", &doc_with(3), Some(&h0), OPERATOR).unwrap();
    assert_ne!(h0, h1);
    // A writer that started from h0 is refused now.
    let err = s.write_page(&c, "one", &doc_with(1), Some(&h0), OPERATOR).unwrap_err();
    let conflict = err.downcast_ref::<Conflict>().expect("a conflict");
    assert_eq!(conflict.hash, h1);
    // No temporary files are left beside the page.
    let names: Vec<String> = std::fs::read_dir(s.abs(&c)).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
    assert!(names.iter().all(|n| !n.contains("vctmp")), "{names:?}");
    // The file on disk is the whole new document.
    let (doc, h) = s.read_page(&c, "one").unwrap();
    assert_eq!(h, h1);
    assert_eq!(doc["elements"].as_array().unwrap().len(), 3);
    assert_eq!(s.page_meta(&c, "one").unwrap().by, OPERATOR);
}

#[test]
fn rename_and_move_keep_files() {
    let (_d, s) = store();
    let a = s.create_folder("", "A").unwrap();
    let b = s.create_folder("", "B").unwrap();
    let c = s.create_canvas(&a, "Plan", Some("First"), OPERATOR).unwrap();
    s.write_page(&c, "first", &doc_with(4), None, OPERATOR).unwrap();

    // Renaming a canvas or page changes the title only.
    s.rename(&Target::Canvas(c.clone()), "The plan").unwrap();
    s.rename(&Target::Page(c.clone(), "first".into()), "Opening").unwrap();
    assert!(s.abs(&c).join("first.excalidraw").is_file());
    let m = s.read_meta(&c).unwrap();
    assert_eq!(m.title, "The plan");
    assert_eq!(m.pages[0].title, "Opening");
    assert_eq!(m.pages[0].id, "first");

    // Moving a canvas moves its directory, files unchanged.
    let moved = s.move_to(&Target::Canvas(c.clone()), &b).unwrap();
    assert_eq!(moved, Target::Canvas("B/plan".into()));
    assert!(!s.abs(&c).exists());
    let (doc, _) = s.read_page("B/plan", "first").unwrap();
    assert_eq!(doc["elements"].as_array().unwrap().len(), 4);

    // A folder renames as a directory and moves into another folder, but never into itself.
    let r = s.rename(&Target::Folder(b.clone()), "Beta").unwrap();
    assert_eq!(r, Target::Folder("Beta".into()));
    assert!(s.is_canvas("Beta/plan"));
    s.move_to(&Target::Folder("Beta".into()), "A").unwrap();
    assert!(s.is_canvas("A/Beta/plan"));
    assert!(s.move_to(&Target::Folder("A".into()), "A/Beta").is_err());

    // A page moves into another canvas with its drawing.
    let other = s.create_canvas("", "Other", None, OPERATOR).unwrap();
    let t = s.move_to(&Target::Page("A/Beta/plan".into(), "first".into()), &other).unwrap();
    assert_eq!(t, Target::Page(other.clone(), "first".into()));
    assert!(s.read_meta("A/Beta/plan").unwrap().pages.is_empty());
    assert!(!s.abs("A/Beta/plan").join("first.excalidraw").exists());
    let (doc, _) = s.read_page(&other, "first").unwrap();
    assert_eq!(doc["elements"].as_array().unwrap().len(), 4);
    assert_eq!(s.page_meta(&other, "first").unwrap().title, "Opening");
}

#[test]
fn duplicate_and_delete_through_git() {
    let (_d, s) = store();
    let c = s.create_canvas("", "Map", Some("Main"), OPERATOR).unwrap();
    s.write_page(&c, "main", &doc_with(2), None, OPERATOR).unwrap();
    let t = s.duplicate(&Target::Page(c.clone(), "main".into())).unwrap();
    assert_eq!(t, Target::Page(c.clone(), "main-copy".into()));
    assert_eq!(s.read_meta(&c).unwrap().pages.iter().map(|p| p.title.clone()).collect::<Vec<_>>(), ["Main", "Main copy"]);
    let t = s.duplicate(&Target::Canvas(c.clone())).unwrap();
    assert_eq!(t, Target::Canvas("map-copy".into()));
    assert_eq!(s.read_meta("map-copy").unwrap().title, "Map copy");

    // Delete: gone from disk, kept in history.
    s.delete(&Target::Page(c.clone(), "main-copy".into())).unwrap();
    assert!(!s.abs(&c).join("main-copy.excalidraw").exists());
    assert_eq!(s.read_meta(&c).unwrap().pages.len(), 1);
    s.delete(&Target::Canvas("map-copy".into())).unwrap();
    assert!(!s.abs("map-copy").exists());
    let l = log(&s);
    assert!(l.contains("Deleted Map › Main copy"), "{l}");
    assert!(l.contains("Deleted map-copy"), "{l}");
    assert!(l.contains("D\tmap-copy/main.excalidraw"), "{l}");
    // It can be brought back from the commit before the delete.
    let o = std::process::Command::new("git").arg("-C").arg(&s.root).args(["show", "HEAD~1:map-copy/main.excalidraw"]).output().unwrap();
    assert!(o.status.success());
}

#[test]
fn resolve_by_names() {
    let (_d, s) = store();
    s.create_folder("", "Varys").unwrap();
    let c = s.create_canvas("Varys", "Varys task flow", Some("Task flow"), OPERATOR).unwrap();
    assert_eq!(s.resolve_canvas("Varys/Varys task flow").unwrap(), Some(c.clone()));
    assert_eq!(s.resolve_canvas("varys/varys-task-flow").unwrap(), Some(c.clone()));
    assert_eq!(s.resolve_page("Varys/Varys task flow/task flow").unwrap(), (c.clone(), "task-flow".into()));
    assert_eq!(s.resolve_any("Varys").unwrap(), Target::Folder("Varys".into()));
    assert!(s.resolve_page("Varys/Varys task flow/Nope").is_err());
}

#[test]
fn git_commits_on_idle_or_every_ten_minutes() {
    // The cadence, on a clock the test drives.
    let t0 = Instant::now();
    let mut c = Cadence::default();
    assert!(!c.due(t0));
    c.changed(t0);
    assert!(!c.due(t0 + Duration::from_secs(59)));
    assert!(c.due(t0 + Duration::from_secs(60)), "a quiet minute");
    // Edits every 30 s never leave a quiet minute; the commit comes at ten minutes.
    let mut c = Cadence::default();
    let mut t = t0;
    let mut due_at = None;
    for i in 0..30 {
        t = t0 + Duration::from_secs(30 * i);
        c.changed(t);
        if c.due(t + Duration::from_secs(29)) {
            due_at = Some(30 * i + 29);
            break;
        }
    }
    let _ = t;
    let due_at = due_at.expect("due while dirty");
    assert!((600..630).contains(&due_at), "{due_at}");
    c.committed();
    assert!(!c.dirty());

    // The commit names the pages and who changed them.
    let (_d, s) = store();
    let cv = s.create_canvas("", "Flow", Some("Main"), OPERATOR).unwrap();
    git::commit_all(&s.root).unwrap();
    s.add_page(&cv, "Agent sketch", empty_doc(), AGENT).unwrap();
    s.write_page(&cv, "main", &doc_with(1), None, OPERATOR).unwrap();
    assert!(git::commit_all(&s.root).unwrap());
    let l = log(&s);
    let first = l.lines().next().unwrap();
    assert!(first.contains("agent: Flow › Agent sketch"), "{first}");
    assert!(first.contains("operator: Flow › Main"), "{first}");
    assert!(!git::commit_all(&s.root).unwrap(), "nothing left to commit");
    assert!(git::last_commit(&s.root).is_some());
}

#[test]
fn a_half_made_repository_is_mended() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path().join("root");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    let s = Store::new(&root);
    s.ensure_root().unwrap();
    s.create_canvas("", "Board", Some("One"), OPERATOR).unwrap();
    assert!(git::commit_all(&s.root).unwrap());
}
