//! Notes on disk, the two roots and the folder switch, pictures, search, and the note API.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::process::Command;
use std::sync::Arc;
use tower::ServiceExt;
use vcanvas::server::{self, AppState, Event};
use vcanvas::space::{private_root, Space};
use vcanvas::store::{page_doc, Conflict, Known, Node, Store, Target, AGENT, OPERATOR};

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5];

fn store() -> (tempfile::TempDir, Store) {
    let d = tempfile::tempdir().unwrap();
    let s = Store::new(d.path().join("root"));
    s.ensure_root().unwrap();
    s.create_folder("", "Home").unwrap();
    (d, s)
}

fn space() -> (tempfile::TempDir, Space) {
    let d = tempfile::tempdir().unwrap();
    let sp = Space::with_private(d.path().join("root"), Known::default());
    sp.ensure_roots().unwrap();
    sp.open.create_folder("", "Work").unwrap();
    (d, sp)
}

fn git_log(root: &std::path::Path, args: &[&str]) -> String {
    let out = Command::new("git").arg("-C").arg(root).arg("log").args(args).output().unwrap();
    String::from_utf8_lossy(&out.stdout).to_string()
}

fn board(text: &str) -> Value {
    page_doc(json!([{"id": "t", "type": "text", "x": 0, "y": 0, "width": 5, "height": 5, "version": 1, "text": text}]), None, Value::Null, json!({}))
}

#[test]
fn a_note_is_a_plain_file_and_stale_writes_are_refused() {
    let (_d, s) = store();
    let n = s.create_note("Home", "Garden shed", "# Hi\n").unwrap();
    assert_eq!(n, "Home/Garden shed.md");
    assert_eq!(s.create_note("Home", "Garden shed.md", "").unwrap(), "Home/Garden shed 2.md");
    assert_eq!(std::fs::read_to_string(s.abs(&n)).unwrap(), "# Hi\n");
    let (text, h) = s.read_note(&n).unwrap();
    assert_eq!(text, "# Hi\n");
    let h2 = s.write_note(&n, "# Hi\n\nmore\n", &h).unwrap();
    let e = s.write_note(&n, "lost", &h).unwrap_err();
    assert_eq!(e.downcast_ref::<Conflict>().unwrap().hash, h2);
    assert_eq!(s.read_note(&n).unwrap().0, "# Hi\n\nmore\n");
    // Gone from disk: a conflict with no hash; naming "" writes it again.
    std::fs::remove_file(s.abs(&n)).unwrap();
    assert_eq!(s.write_note(&n, "x", &h2).unwrap_err().downcast_ref::<Conflict>().unwrap().hash, "");
    s.write_note(&n, "x", "").unwrap();
    for bad in ["../x.md", "Home/.hidden.md", "Home/x.txt", ".git/x.md", "Nowhere/x.md"] {
        assert!(s.write_note(bad, "x", "").is_err(), "{bad}");
    }
    assert!(s.create_note("Home", " / ", "").is_ok_and(|p| p == "Home/-.md"));
    assert!(s.create_note("Home", "..", "").is_err());
}

#[test]
fn notes_and_canvases_are_listed_together_and_pictures_folders_are_not() {
    let (_d, s) = store();
    s.create_note("Home", "Paint", "").unwrap();
    s.create_canvas("Home", "Boards", Some("P"), OPERATOR).unwrap();
    let n = s.create_note("Home", "Attic", "").unwrap();
    s.add_asset(&n, "a.png", PNG).unwrap();
    std::fs::write(s.abs("Home/boards/readme.md"), "inside a canvas: not a note").unwrap();
    let Node::Folder { children, .. } = &s.tree().unwrap()[0] else { panic!() };
    let names: Vec<_> = children.iter().map(|n| n.sort_key().1).collect();
    assert_eq!(names, ["attic", "boards", "paint"]);
    assert!(!s.is_note("Home/boards/readme.md"));
    assert!(s.create_folder("Home", "x.assets").is_err());
}

#[test]
fn rename_move_duplicate_and_delete_take_the_pictures_along() {
    let (_d, s) = store();
    s.create_folder("", "Other place").unwrap();
    let n = s.create_note("Home", "Shed (old)", "").unwrap();
    let src = s.add_asset(&n, "My photo.PNG", PNG).unwrap();
    assert!(src.starts_with("Shed%20%28old%29.assets/my-photo-") && src.ends_with(".png"), "{src}");
    let (_, h) = s.read_note(&n).unwrap();
    s.write_note(&n, &format!("![a]({src})\n"), &h).unwrap();
    let file = src.rsplit('/').next().unwrap().to_string();

    let Target::Note(n) = s.rename(&Target::Note(n), "Shed").unwrap() else { panic!() };
    assert_eq!(n, "Home/Shed.md");
    assert_eq!(s.read_note(&n).unwrap().0, format!("![a](Shed.assets/{file})\n"));
    assert_eq!(s.read_asset(&n, &format!("Shed.assets/{file}")).unwrap(), (PNG.to_vec(), "image/png"));

    let Target::Note(c) = s.duplicate(&Target::Note(n.clone())).unwrap() else { panic!() };
    assert_eq!(c, "Home/Shed copy.md");
    assert_eq!(s.read_note(&c).unwrap().0, format!("![a](Shed%20copy.assets/{file})\n"));

    let Target::Note(n) = s.move_to(&Target::Note(n), "Other place").unwrap() else { panic!() };
    assert_eq!(n, "Other place/Shed.md");
    assert!(s.abs(&format!("Other place/Shed.assets/{file}")).is_file() && !s.abs("Home/Shed.assets").exists());
    assert!(s.rename(&Target::Note(c), "Shed copy").is_ok(), "the same name is fine");

    s.delete(&Target::Note(n.clone())).unwrap();
    assert!(!s.abs(&n).exists() && !s.abs("Other place/Shed.assets").exists());
    assert!(git_log(&s.root, &["--format=%s", "--", &n]).contains("Deleted Other place/Shed.md"));
}

#[test]
fn deleting_the_last_thing_in_a_folder_keeps_the_folder() {
    let (_d, s) = store();
    let n = s.create_note("Home", "Only", "x").unwrap();
    s.delete(&Target::Note(n)).unwrap();
    assert!(s.abs("Home").is_dir());
    let c = s.create_canvas("Home", "Only board", Some("P"), OPERATOR).unwrap();
    s.delete(&Target::Canvas(c)).unwrap();
    assert!(s.abs("Home").is_dir());
}

#[test]
fn a_picture_link_cannot_leave_the_root() {
    let (d, s) = store();
    let n = s.create_note("Home", "N", "").unwrap();
    std::fs::write(d.path().join("secret.png"), PNG).unwrap();
    std::os::unix::fs::symlink(d.path().join("secret.png"), s.abs("Home/link.png")).unwrap();
    std::fs::write(s.abs("Home/notes.txt"), "text").unwrap();
    for bad in ["../../secret.png", "../../../etc/passwd", "link.png", "notes.txt", "../.git/HEAD", "N.md", "missing.png"] {
        assert!(s.read_asset(&n, bad).is_err(), "{bad}");
    }
    std::fs::write(s.abs("Home/ok.png"), PNG).unwrap();
    assert!(s.read_asset(&n, "./ok.png").is_ok());
    assert!(s.add_asset(&n, "x.png", b"<svg onload=alert(1)>").is_err(), "only real pictures");
}

#[test]
fn history_names_the_notes() {
    let (_d, s) = store();
    let known = Known::default();
    let s = s.with_known(known.clone());
    s.create_note("Home", "Mine", "a").unwrap();
    std::fs::write(s.abs("Home/Theirs.md"), "b").unwrap();
    vcanvas::git::commit_all_as(&s.root, Some(&known)).unwrap();
    assert_eq!(git_log(&s.root, &["-1", "--format=%s"]).trim(), "on disk: Home/Theirs; operator: Home/Mine");
}

#[test]
fn new_folders_start_private_and_the_switch_moves_them() {
    let (_d, sp) = space();
    let f = sp.for_new("").create_folder("", "Money").unwrap();
    assert!(sp.is_private(&f) && !sp.open.abs("Money").exists());
    assert_eq!(sp.for_new("Work").root, sp.open.root);
    let note = sp.of("Money").create_note("Money", "Budget", "rent 900").unwrap();
    let Some(Node::Folder { private, .. }) = sp.tree().unwrap().into_iter().find(|n| n.sort_key().1 == "money") else { panic!() };
    assert!(private);

    sp.set_private("Money", false).unwrap();
    assert!(!sp.is_private("Money") && sp.open.read_note(&note).is_ok());
    assert!(git_log(&sp.open.root, &["--format=%s"]).contains("Moved in Money"));
    let secret = sp.open.create_note("Money", "Later", "after").unwrap();
    sp.set_private("Money", true).unwrap();
    assert!(sp.is_private("Money") && !sp.open.abs("Money").exists());
    assert!(sp.of(&secret).read_note(&secret).is_ok());
    assert_eq!(git_log(&sp.open.root, &["-1", "--format=%s"]).trim(), "Moved out of this history");
    assert!(sp.set_private("Work/deeper", true).is_err());
    assert!(sp.set_private("Nope", true).is_err());

    // One name, one folder: the other root's names are taken too, in any case.
    assert_eq!(sp.open.create_folder("", "money").unwrap(), "money 2");
    assert!(sp.open.rename(&Target::Folder("Work".into()), "Money").is_err());
}

#[test]
fn a_whole_folder_with_boards_survives_the_switch_byte_for_byte() {
    let (_d, sp) = space();
    let c = sp.open.create_canvas("Work", "Plan", Some("One"), OPERATOR).unwrap();
    let before = std::fs::read(sp.open.abs(&c).join("one.excalidraw")).unwrap();
    let meta = std::fs::read(sp.open.abs(&c).join("canvas.json")).unwrap();
    sp.set_private("Work", true).unwrap();
    let p = sp.private.as_ref().unwrap();
    assert_eq!(std::fs::read(p.abs(&c).join("one.excalidraw")).unwrap(), before);
    assert_eq!(std::fs::read(p.abs(&c).join("canvas.json")).unwrap(), meta);
    // An empty folder has nothing for git, and still moves.
    p.create_folder("", "Empty").unwrap();
    sp.set_private("Empty", false).unwrap();
    assert!(sp.open.abs("Empty").is_dir());
}

#[test]
fn moving_between_an_open_and_a_private_folder() {
    let (_d, sp) = space();
    sp.for_new("").create_folder("", "Health").unwrap();
    let n = sp.open.create_note("Work", "Clinic", "").unwrap();
    let src = sp.open.add_asset(&n, "x.png", PNG).unwrap();
    let (_, h) = sp.open.read_note(&n).unwrap();
    sp.open.write_note(&n, &format!("![]({src})"), &h).unwrap();
    let t = sp.move_to(&Target::Note(n.clone()), "Health").unwrap();
    assert_eq!(t, Target::Note("Health/Clinic.md".into()));
    assert!(!sp.open.abs(&n).exists() && !sp.open.abs("Work/Clinic.assets").exists());
    assert!(sp.of("Health").read_asset("Health/Clinic.md", &src).is_ok());
    // Canvas, then one page of a canvas.
    let c = sp.open.create_canvas("Work", "Scans", Some("One"), OPERATOR).unwrap();
    assert_eq!(sp.move_to(&Target::Canvas(c), "Health").unwrap(), Target::Canvas("Health/scans".into()));
    let w = sp.open.create_canvas("Work", "Open board", Some("Keep"), OPERATOR).unwrap();
    let t = sp.move_to(&Target::Page("Health/scans".into(), "one".into()), &w).unwrap();
    assert_eq!(t, Target::Page(w.clone(), "one".into()));
    assert_eq!(sp.open.read_meta(&w).unwrap().pages.len(), 2);
    // To the top level: it stays as private as it was.
    sp.of("Health").create_folder("Health", "Teeth").unwrap();
    assert_eq!(sp.move_to(&Target::Folder("Health/Teeth".into()), "").unwrap(), Target::Folder("Teeth".into()));
    assert!(sp.is_private("Teeth"));
}

#[test]
fn search_reads_names_notes_and_boards() {
    let (_d, sp) = space();
    sp.open.create_note("Work", "Garden", "---\nx: 1\n---\n\n- [ ] Order two SHELF brackets\n").unwrap();
    sp.open.create_note("Work", "اردو نوٹ", "یہ ایک کتاب ہے").unwrap();
    let c = sp.open.create_canvas("Work", "Shelf ideas", None, AGENT).unwrap();
    sp.open.add_page(&c, "Layout", board("two\nshelves"), AGENT).unwrap();
    sp.for_new("").create_folder("", "Money").unwrap();
    sp.of("Money").create_note("Money", "Bills", "a shelf cost 40").unwrap();
    let r = vcanvas::search::search(&sp, "shel");
    assert_eq!(r.notes.iter().map(|h| (h.title.as_str(), h.snippet.as_str())).collect::<Vec<_>>(), [("Garden", "Order two SHELF brackets"), ("Bills", "a shelf cost 40")]);
    assert_eq!((r.boards[0].title.as_str(), r.boards[0].snippet.as_str(), r.boards[0].place.as_str()), ("Layout", "two shelves", "Work / Shelf ideas"));
    assert_eq!(r.names[0].title, "Shelf ideas");
    assert_eq!(vcanvas::search::search(&sp, "brackets order").notes.len(), 1, "every word, any order");
    assert_eq!(vcanvas::search::search(&sp, "کتاب").notes[0].snippet, "یہ ایک کتاب ہے");
    assert!(vcanvas::search::search(&sp, "  ").notes.is_empty());
}

// ---------- the API ----------

fn app_state() -> (tempfile::TempDir, Arc<AppState>) {
    let d = tempfile::tempdir().unwrap();
    let st = AppState::with_private(d.path().join("root"), d.path().join("state"));
    st.space.ensure_roots().unwrap();
    st.store.create_folder("", "Work").unwrap();
    (d, st)
}

async fn call(st: &Arc<AppState>, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let mut b = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:0").header("x-vcanvas", "1");
    if body.is_some() {
        b = b.header("content-type", "application/json");
    }
    let r = b.body(body.map(|v| Body::from(v.to_string())).unwrap_or_default()).unwrap();
    let res = server::app(st.clone()).oneshot(r).await.unwrap();
    let (s, h) = (res.status(), res.headers().clone());
    (s, h, res.into_body().collect().await.unwrap().to_bytes().to_vec())
}
fn js(b: &[u8]) -> Value {
    serde_json::from_slice(b).unwrap_or(Value::Null)
}

#[tokio::test]
async fn note_api_saves_refuses_stale_and_tells_other_browsers() {
    let (_d, st) = app_state();
    let mut rx = st.events.subscribe();
    let (s, _, b) = call(&st, "POST", "/api/note", Some(json!({"folder": "Work", "title": "Plan"}))).await;
    assert_eq!((s, js(&b)["path"].as_str()), (StatusCode::OK, Some("Work/Plan.md")));
    let (_, _, b) = call(&st, "GET", "/api/note?path=Work%2FPlan.md", None).await;
    let h0 = js(&b)["hash"].clone();
    let put = |text: &str, base: &Value| json!({"text": text, "base": base, "client": "c1"});
    let (s, _, b) = call(&st, "PUT", "/api/note?path=Work%2FPlan.md", Some(put("one", &h0))).await;
    assert_eq!(s, StatusCode::OK);
    let h1 = js(&b)["hash"].clone();
    let (s, _, b) = call(&st, "PUT", "/api/note?path=Work%2FPlan.md", Some(put("two", &h0))).await;
    assert_eq!((s, &js(&b)["hash"]), (StatusCode::CONFLICT, &h1));
    let (s, _, _) = call(&st, "PUT", "/api/note?path=Work%2FPlan.md", Some(json!({"text": "no base"}))).await;
    assert!(s.is_client_error(), "a save must name its version: {s}");
    let mut saved = false;
    while let Ok(e) = rx.try_recv() {
        saved |= matches!(e, Event::NoteSaved { ref client, .. } if client == "c1");
    }
    assert!(saved);
    let (s, _, _) = call(&st, "GET", "/api/note?path=..%2F..%2Fetc%2Fpasswd", None).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_board_save_without_a_version_is_refused() {
    let (_d, st) = app_state();
    let c = st.store.create_canvas("Work", "B", Some("Main"), OPERATOR).unwrap();
    let (s, _, _) = call(&st, "PUT", &format!("/api/page?canvas={c}&page=main"), Some(json!({"doc": {"elements": []}}))).await;
    assert!(s.is_client_error(), "{s}");
}

#[tokio::test]
async fn private_names_stay_out_of_the_open_state_and_pages_carry_the_policy() {
    let (d, st) = app_state();
    let (_, _, b) = call(&st, "POST", "/api/folder", Some(json!({"name": "Money"}))).await;
    assert_eq!(js(&b)["path"], "Money");
    call(&st, "POST", "/api/note", Some(json!({"folder": "Money", "title": "Budget"}))).await;
    call(&st, "POST", "/api/recent", Some(json!({"note": "Money/Budget.md"}))).await;
    let (_, h, b) = call(&st, "GET", "/api/tree", None).await;
    assert_eq!(js(&b)["recent"][0]["note"], "Money/Budget.md");
    assert!(!d.path().join("state/recent.json").exists(), "a private name isn't in the open state");
    let csp = h["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("default-src 'none'") && !csp.contains("http") && !csp.contains('*'), "{csp}");
    assert_eq!(h["x-dns-prefetch-control"], "off");
    // Open, then private again: the open recent list forgets it.
    call(&st, "POST", "/api/private", Some(json!({"path": "Money", "private": false}))).await;
    call(&st, "POST", "/api/recent", Some(json!({"note": "Money/Budget.md"}))).await;
    assert!(std::fs::read_to_string(d.path().join("state/recent.json")).unwrap().contains("Budget"));
    let (s, _, _) = call(&st, "POST", "/api/private", Some(json!({"path": "Money", "private": true}))).await;
    assert_eq!(s, StatusCode::OK);
    assert!(!std::fs::read_to_string(d.path().join("state/recent.json")).unwrap().contains("Money"));
    assert!(private_root(&st.store.root).join("Money/Budget.md").is_file());
}

// ---------- found in review ----------

#[test]
fn the_private_root_is_beside_the_open_one_even_with_a_trailing_slash() {
    assert_eq!(private_root(std::path::Path::new("/a/root/")), std::path::Path::new("/a/root-private"));
    assert_eq!(private_root(std::path::Path::new("/a/./root")), std::path::Path::new("/a/root-private"));
}

#[test]
fn delete_never_removes_what_the_history_could_not_keep() {
    let (_d, s) = store();
    // A folder that git was told to ignore is kept in the history all the same.
    std::fs::write(s.root.join(".git/info/exclude"), "Build/\n").unwrap();
    s.create_folder("", "Build").unwrap();
    s.create_note("Build", "Plan", "keep me").unwrap();
    s.delete(&Target::Folder("Build".into())).unwrap();
    assert!(!s.abs("Build").exists());
    let shown = Command::new("git").arg("-C").arg(&s.root).args(["show", "HEAD~1:Build/Plan.md"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&shown.stdout), "keep me");
    // A folder with a git repository of its own can't be: refuse, and touch nothing.
    s.create_folder("", "Vault").unwrap();
    s.create_note("Vault", "Diary", "words").unwrap();
    let v = s.abs("Vault");
    for a in [vec!["init", "-q"], vec!["-c", "user.name=x", "-c", "user.email=x@localhost", "commit", "-q", "--allow-empty", "-m", "x"]] {
        assert!(Command::new("git").arg("-C").arg(&v).args(a).status().unwrap().success());
    }
    let e = s.delete(&Target::Folder("Vault".into())).unwrap_err().to_string();
    assert!(e.contains("history can't keep"), "{e}");
    assert_eq!(std::fs::read_to_string(v.join("Diary.md")).unwrap(), "words");
}

#[test]
fn a_name_with_a_star_or_brackets_means_only_itself() {
    let (_d, s) = store();
    s.create_note("Home", "What now", "a").unwrap();
    s.create_note("Home", "What*", "b").unwrap();
    vcanvas::git::commit_all(&s.root).unwrap();
    s.delete(&Target::Note("Home/What*.md".into())).unwrap();
    let left = Command::new("git").arg("-C").arg(&s.root).args(["ls-tree", "-r", "--name-only", "HEAD"]).output().unwrap();
    assert!(String::from_utf8_lossy(&left.stdout).contains("Home/What now.md"));
}

#[test]
fn a_picture_that_waited_for_a_move_does_not_bring_the_folder_back() {
    let (_d, s) = store();
    let n = s.create_note("Home", "Trip", "").unwrap();
    let l = s.lock().unwrap();
    let t = { let (s, n) = (s.clone(), n.clone()); std::thread::spawn(move || s.add_asset(&n, "a.png", PNG)) };
    std::thread::sleep(std::time::Duration::from_millis(200));
    std::fs::rename(s.abs("Home"), s.root.with_file_name("elsewhere")).unwrap();
    drop(l);
    assert!(t.join().unwrap().is_err());
    assert!(!s.abs("Home").exists());
}

#[tokio::test]
async fn a_lost_top_level_note_is_written_again_in_the_private_root() {
    let (_d, st) = app_state();
    let (c, _, b) = call(&st, "PUT", "/api/note?path=Diary.md", Some(json!({"text": "dear", "base": ""}))).await;
    assert_eq!(c, StatusCode::OK, "{}", String::from_utf8_lossy(&b));
    assert!(st.space.is_private("Diary.md"));
    assert!(!st.store.abs("Diary.md").exists());
}

#[tokio::test]
async fn the_open_recent_list_forgets_what_moved_to_a_private_folder() {
    let (_d, st) = app_state();
    st.space.open.create_folder("", "Projects").unwrap();
    st.space.for_new("").create_folder("", "Health").unwrap();
    let n = st.space.open.create_note("Projects", "Resignation", "").unwrap();
    call(&st, "POST", "/api/recent", Some(json!({"note": n}))).await;
    let open = || std::fs::read_to_string(&st.recent.file).unwrap_or_default();
    assert!(open().contains("Resignation"));
    let (c, _, _) = call(&st, "POST", "/api/move", Some(json!({"kind": "note", "path": n, "dest": "Health"}))).await;
    assert_eq!(c, StatusCode::OK);
    assert!(!open().contains("Resignation"));
    // A late call about something that isn't there any more is not written down anywhere.
    call(&st, "POST", "/api/recent", Some(json!({"note": "Old health/Test results.md"}))).await;
    call(&st, "POST", "/api/recent", Some(json!({"canvas": "Old health/scan", "page": "p"}))).await;
    assert!(!open().contains("ealth"), "{}", open());
}
