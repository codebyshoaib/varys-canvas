//! The agent CLI, one test per subcommand. Conversion and export need Chrome; they're skipped
//! (with a note) when it isn't installed.
use assert_cmd::Command;
use predicates::str::contains;
use serde_json::{json, Value};
use vcanvas::store::{page_doc, Store, OPERATOR};

struct Env {
    d: tempfile::TempDir,
}
impl Env {
    fn new() -> Self {
        Env { d: tempfile::tempdir().unwrap() }
    }
    fn root(&self) -> std::path::PathBuf {
        self.d.path().join("root")
    }
    fn store(&self) -> Store {
        Store::new(self.root())
    }
    fn cmd(&self) -> Command {
        let mut c = Command::cargo_bin("vcanvas").unwrap();
        c.env("HOME", self.d.path())
            .env("VCANVAS_STATE", self.d.path().join("state"))
            .env_remove("VCANVAS_ROOT")
            .env_remove("VCANVAS_PORT")
            .arg("--root")
            .arg(self.root())
            .current_dir(self.d.path());
        c
    }
    fn file(&self, name: &str, v: &Value) -> String {
        let p = self.d.path().join(name);
        std::fs::write(&p, v.to_string()).unwrap();
        p.to_string_lossy().to_string()
    }
}

fn chrome() -> bool {
    let ok = vcanvas::headless::chrome_available() && std::env::var("VCANVAS_SKIP_CHROME").is_err();
    if !ok {
        eprintln!("skipped: Chrome not available");
    }
    ok
}

fn full_doc(n: usize) -> Value {
    let els: Vec<_> = (0..n).map(|i| json!({"id": format!("e{i}"), "type": "rectangle", "x": i * 10, "y": 0, "width": 5, "height": 5, "version": 1})).collect();
    page_doc(json!(els), None, Value::Null, json!({}))
}

#[test]
fn new_makes_folders_and_canvas() {
    let e = Env::new();
    e.cmd().args(["new", "Work/Q1 plans"]).assert().success().stdout(contains("made canvas \"Work/Q1 plans\"")).stdout(contains("http://127.0.0.1:8776/#/Work/q1-plans"));
    assert!(e.store().is_canvas("Work/q1-plans"));
    e.cmd().args(["new", "Work/Q1 plans"]).assert().failure().stderr(contains("already"));
}

#[test]
fn ls_lists_and_json_parses() {
    let e = Env::new();
    e.cmd().args(["new", "Varys/Varys task flow"]).assert().success();
    let s = e.store();
    let c = s.resolve_canvas("Varys/Varys task flow").unwrap().unwrap();
    s.add_page(&c, "Task flow", full_doc(1), OPERATOR).unwrap();
    s.add_page(&c, "Ideas", full_doc(1), "agent").unwrap();
    e.cmd().args(["ls"]).assert().success().stdout(contains("Varys/")).stdout(contains("Varys task flow")).stdout(contains("2 pages"));
    e.cmd().args(["ls", "Varys/Varys task flow"]).assert().success().stdout(contains("Task flow")).stdout(contains("operator")).stdout(contains("Ideas"));
    let out = e.cmd().args(["ls", "--json"]).output().unwrap();
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v[0]["name"], "Varys");
    assert_eq!(v[0]["children"][0]["pages"][1]["by"], "agent");
}

#[test]
fn page_adds_from_a_full_document_and_makes_the_canvas() {
    let e = Env::new();
    let f = e.file("d.excalidraw", &full_doc(3));
    e.cmd().args(["page", "Ideas/Paths", "Options", "--from", &f]).assert().success().stdout(contains("made canvas")).stdout(contains("added page \"Options\" (3 shapes"));
    let pm = e.store().page_meta("Ideas/paths", "options").unwrap();
    assert_eq!(pm.by, "agent");
}

#[test]
fn write_is_refused_on_an_operator_page_unless_forced() {
    let e = Env::new();
    e.cmd().args(["new", "Varys/Flow"]).assert().success();
    let s = e.store();
    s.add_page("Varys/flow", "Task flow", full_doc(2), OPERATOR).unwrap();
    let f = e.file("d.excalidraw", &full_doc(5));
    e.cmd().args(["write", "Varys/Flow/Task flow", "--from", &f]).assert().code(2).stderr(contains("refused: \"Task flow\" was last edited by the operator"));
    let (doc, _) = s.read_page("Varys/flow", "task-flow").unwrap();
    assert_eq!(doc["elements"].as_array().unwrap().len(), 2, "unchanged");
    e.cmd().args(["write", "Varys/Flow/Task flow", "--from", &f, "--force"]).assert().success().stdout(contains("wrote \"Task flow\""));
    let (doc, _) = s.read_page("Varys/flow", "task-flow").unwrap();
    assert_eq!(doc["elements"].as_array().unwrap().len(), 5);
    assert_eq!(s.page_meta("Varys/flow", "task-flow").unwrap().by, "agent");
    // An agent's own page needs no --force.
    e.cmd().args(["write", "Varys/Flow/Task flow", "--from", &f]).assert().success();
}

#[test]
fn link_prints_the_local_url() {
    let e = Env::new();
    e.cmd().args(["new", "Project Atlas/Launch timeline"]).assert().success();
    e.store().add_page("Project Atlas/launch-timeline", "Week 1", full_doc(1), OPERATOR).unwrap();
    e.cmd().args(["link", "Project Atlas/Launch timeline/Week 1"]).assert().success().stdout(contains("http://127.0.0.1:8776/#/Project%20Atlas/launch-timeline/week-1"));
    e.cmd().args(["link", "Nowhere/Nothing"]).assert().failure();
}

#[test]
fn page_converts_skeletons_in_chrome() {
    if !chrome() {
        return;
    }
    let e = Env::new();
    let sk = json!([
        {"type": "rectangle", "id": "a", "x": 0, "y": 0, "width": 200, "height": 100, "label": {"text": "Start"}},
        {"type": "ellipse", "id": "b", "x": 400, "y": 0, "width": 200, "height": 100, "label": {"text": "End"}},
        {"type": "arrow", "id": "ab", "x": 200, "y": 50, "start": {"id": "a"}, "end": {"id": "b"}, "label": {"text": "go"}},
        {"type": "text", "id": "t", "x": 0, "y": -60, "text": "Title", "fontSize": 28}
    ]);
    let f = e.file("sk.json", &sk);
    e.cmd().args(["page", "Varys/Agent board", "States", "--from", &f]).assert().success().stdout(contains("added page \"States\" (2 shapes, 1 arrow, 1 text)"));
    let (doc, _) = e.store().read_page("Varys/agent-board", "states").unwrap();
    let els = doc["elements"].as_array().unwrap();
    let by_id = |id: &str| els.iter().find(|x| x["id"] == id).unwrap().clone();
    // Ids kept, labels bound to their shapes, the arrow bound at both ends, Virgil by default.
    let a = by_id("a");
    assert!(a["boundElements"].as_array().unwrap().iter().any(|b| b["type"] == "text"));
    let ab = by_id("ab");
    assert_eq!(ab["startBinding"]["elementId"], "a");
    assert_eq!(ab["endBinding"]["elementId"], "b");
    let label = els.iter().find(|x| x["type"] == "text" && x["containerId"] == "a").unwrap();
    assert_eq!(label["text"], "Start");
    assert_eq!(label["fontFamily"], 1);
    assert_eq!(by_id("t")["fontFamily"], 1);
}

#[test]
fn export_png_and_svg_with_no_outside_urls() {
    if !chrome() {
        return;
    }
    let e = Env::new();
    let sk = json!({"elements": [
        {"type": "rectangle", "id": "a", "x": 0, "y": 0, "width": 220, "height": 110, "backgroundColor": "#e7f5ff", "label": {"text": "Plan"}},
        {"type": "text", "id": "t", "x": 0, "y": -50, "text": "Hello", "fontSize": 24}
    ]});
    let f = e.file("sk.json", &sk);
    e.cmd().args(["page", "Varys/Export me", "One", "--from", &f]).assert().success();
    e.cmd().args(["export", "Varys/Export me/One", "--png", "-o", "one.png"]).assert().success().stdout(contains("wrote one.png ("));
    let png = std::fs::read(e.d.path().join("one.png")).unwrap();
    assert_eq!(&png[1..4], b"PNG");
    assert!(png.len() > 2000);
    e.cmd().args(["export", "Varys/Export me/One", "--svg"]).assert().success().stdout(contains("wrote one.svg"));
    let svg = std::fs::read_to_string(e.d.path().join("one.svg")).unwrap();
    assert!(svg.starts_with("<svg"));
    assert!(svg.contains("font-family: \"Virgil\"; src: url(\"data:font/woff2;base64,"), "Virgil inlined");
    let outside: Vec<&str> = svg.match_indices("http").map(|(i, _)| &svg[i..(i + 40).min(svg.len())]).filter(|s| !s.starts_with("http://www.w3.org/")).collect();
    assert!(outside.is_empty(), "outside URLs: {outside:?}");
}

#[test]
fn seed_makes_generic_folders_and_the_sample_board() {
    if !chrome() {
        return;
    }
    let e = Env::new();
    e.cmd().args(["seed"]).assert().success().stdout(contains("made Varys/Varys task flow"));
    let s = e.store();
    for f in ["Projects", "Ideas", "Varys"] {
        assert!(s.resolve_folder(f).unwrap().is_some(), "folder {f}");
    }
    let names: Vec<String> = std::fs::read_dir(e.root()).unwrap().map(|d| d.unwrap().file_name().to_string_lossy().to_string()).filter(|n| !n.starts_with('.')).collect();
    assert_eq!(names.len(), 3, "only the three starting folders: {names:?}");
    assert!(s.resolve_canvas("Varys/Varys task flow").unwrap().is_some());
}
