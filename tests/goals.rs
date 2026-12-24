//! A goal's note and its steps, with a small stand-in for Varys. Every goal and step is made up.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;
use vcanvas::server::{self, AppState, Event};
use vcanvas::store::{Target, OPERATOR};
use vcanvas::varys::{check_goal, goal_of, with_goal, without_goal};

const KEY: &str = "a-made-up-key-for-the-test-0123";

/// Answers as Varys does: 403 without the key, one goal, and what it was asked, for the test to see.
struct Fake {
    port: u16,
    asked: Arc<Mutex<Vec<(String, String, Value)>>>,
    says: Arc<Mutex<(u16, Value)>>,
}

fn fake() -> Fake {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let asked = Arc::new(Mutex::new(vec![]));
    let says = Arc::new(Mutex::new((200, goal("Garden plot form"))));
    let (a, s) = (asked.clone(), says.clone());
    std::thread::spawn(move || {
        for c in l.incoming() {
            let mut c = c.unwrap();
            let mut r = BufReader::new(c.try_clone().unwrap());
            let (mut first, mut len, mut key) = (String::new(), 0, false);
            r.read_line(&mut first).unwrap();
            loop {
                let mut h = String::new();
                if r.read_line(&mut h).unwrap() == 0 || h.trim().is_empty() {
                    break;
                }
                let (name, v) = h.split_once(':').unwrap();
                match name.to_lowercase().as_str() {
                    "content-length" => len = v.trim().parse().unwrap(),
                    "x-varys-canvas-key" => key = v.trim() == KEY,
                    _ => {}
                }
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).unwrap();
            let mut w = first.split(' ');
            a.lock().unwrap().push((w.next().unwrap().into(), w.next().unwrap().into(), serde_json::from_slice(&body).unwrap_or(Value::Null)));
            let (code, v) = if key { s.lock().unwrap().clone() } else { (403, json!({"error": "forbidden"})) };
            let v = v.to_string();
            let _ = write!(c, "HTTP/1.0 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{v}", v.len());
        }
    });
    Fake { port, asked, says }
}

fn goal(text: &str) -> Value {
    json!({"list": "goals", "n": 12, "text": text, "due": "2099-01-16", "today": "2098-12-24", "done": 0, "all": 1, "top": false,
           "steps": [{"n": 13, "text": "Measure the beds", "due": null, "milestone": false, "closed": false, "note": ""}]})
}

struct T {
    dir: tempfile::TempDir,
    st: Arc<AppState>,
}

impl T {
    fn new() -> T {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::with_private(dir.path().join("root"), dir.path().join("state"));
        st.space.ensure_roots().unwrap();
        *st.port.write().unwrap() = 8776;
        T { dir, st }
    }
    fn link(&self, v: Value) -> PathBuf {
        let f = self.dir.path().join("canvas-link.json");
        std::fs::write(&f, v.to_string()).unwrap();
        *self.st.varys.write().unwrap() = Some(f.clone());
        f
    }
    fn with(f: &Fake) -> T {
        let t = T::new();
        t.link(json!({"url": format!("http://127.0.0.1:{}", f.port), "key": KEY}));
        t
    }
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut r = Request::builder().method(method).uri(path).header("host", "127.0.0.1:8776").header("content-type", "application/json");
        if method != "GET" {
            r = r.header("x-vcanvas", "1");
        }
        let r = r.body(body.map(|b| Body::from(b.to_string())).unwrap_or_default()).unwrap();
        let res = server::router(self.st.clone()).oneshot(r).await.unwrap();
        let code = res.status();
        let b = res.into_body().collect().await.unwrap().to_bytes();
        (code, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }
    async fn open(&self, goal: &str) -> (StatusCode, Value) {
        self.call("POST", "/api/goal/note", Some(json!({"goal": goal}))).await
    }
    fn notes(&self) -> Vec<String> {
        fn walk(d: &std::path::Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() { if !p.ends_with(".git") { walk(&p, out) } } else if p.extension().is_some_and(|x| x == "md") { out.push(p.display().to_string()) }
            }
        }
        let mut v = vec![];
        for s in self.st.space.stores() {
            walk(&s.root, &mut v);
        }
        v
    }
}

#[test]
fn the_line_goes_in_and_out_and_nothing_else_changes() {
    for (was, now) in [
        ("Think here.\n\n![[A board/One]]\n", "---\ngoal: \"goals/12\"\n---\n\nThink here.\n\n![[A board/One]]\n"),
        ("", "---\ngoal: \"goals/12\"\n---\n\n"),
        ("---\nicon: \"🎯\"\n---\n\nText\n", "---\nicon: \"🎯\"\ngoal: \"goals/12\"\n---\n\nText\n"),
        ("---\r\ntags: a\r\n---\r\nText\r\n", "---\r\ntags: a\r\ngoal: \"goals/12\"\r\n---\r\nText\r\n"),
        ("---\n\nA divider first.\n\n---\n", "---\ngoal: \"goals/12\"\n---\n\n---\n\nA divider first.\n\n---\n"),
        ("\u{feff}Text\n", "\u{feff}---\ngoal: \"goals/12\"\n---\n\nText\n"),
        ("One\r\nTwo", "---\r\ngoal: \"goals/12\"\r\n---\r\n\r\nOne\r\nTwo"),
    ] {
        assert_eq!(goal_of(was), None, "{was:?}");
        assert_eq!(with_goal(was, "goals/12"), now);
        assert_eq!(goal_of(now).as_deref(), Some("goals/12"));
        assert_eq!(without_goal(now), was);
        assert_eq!(without_goal(was), was);
    }
    // Written by hand, or by another program.
    for t in ["---\ngoal: goals/12\n---\n", "---\na: b\ngoal: 'goals/12'  \nc: d\n...\nText"] {
        assert_eq!(goal_of(t).as_deref(), Some("goals/12"), "{t:?}");
    }
    for t in ["goal: \"goals/12\"\n", "---\ngoal: \"goals/12\"\n", "Text\n\n---\ngoal: \"goals/12\"\n---\n", "---\ngoal: ../../etc\n---\n", "---\ngoal: get fit\n---\n"] {
        assert_eq!(goal_of(t), None, "{t:?}");
    }
    for bad in ["goals", "goals/", "/12", "goals/12/3", "Goals/12", "goals/x", "a b/1", "goals/12\r\nX: y", "../1", "goals/1234567890"] {
        assert!(check_goal(bad).is_err(), "{bad:?}");
    }
}

#[tokio::test]
async fn without_varys_there_is_nothing_to_see() {
    let t = T::new();
    assert_eq!(t.call("GET", "/api/goals", None).await.1, json!({"goals": false}));
    assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1, json!({"varys": "none"}));
    let f = fake();
    // A link file that isn't one, or that points anywhere else, is no link.
    for bad in [
        json!("text"), json!({}), json!({"url": format!("http://127.0.0.1:{}", f.port)}),
        json!({"url": format!("http://example.com:{}", f.port), "key": KEY}), json!({"url": format!("https://127.0.0.1:{}", f.port), "key": KEY}),
        json!({"url": format!("http://127.0.0.1.example.com:{}", f.port), "key": KEY}), json!({"url": format!("http://127.0.0.1:{}/x", f.port), "key": KEY}),
        json!({"url": "http://127.0.0.1:0", "key": KEY}), json!({"url": format!("http://127.0.0.1:{}", f.port), "key": "a\r\nX: y"}),
    ] {
        t.link(bad.clone());
        assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1, json!({"varys": "none"}), "{bad}");
        assert_eq!(t.open("goals/12").await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    assert!(f.asked.lock().unwrap().is_empty());
    assert!(t.notes().is_empty() && !t.st.store.abs("Goals").exists());
    // "localhost" is this computer too.
    t.link(json!({"url": format!("http://localhost:{}/", f.port), "key": KEY}));
    assert_eq!(t.call("GET", "/api/goals", None).await.1, json!({"goals": true}));
    assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1["varys"], "on");
}

#[tokio::test]
async fn the_steps_come_from_varys_and_the_key_stays_here() {
    let f = fake();
    let t = T::with(&f);
    let (code, v) = t.call("GET", "/api/goal?goal=goals/12", None).await;
    assert_eq!((code, &v["varys"], &v["goal"]["steps"][0]["text"]), (StatusCode::OK, &json!("on"), &json!("Measure the beds")));
    assert_eq!(v["port"], f.port);
    assert!(!v.to_string().contains(KEY));

    let step = |b: Value| t.call("POST", "/api/goal/step", Some(b));
    *f.says.lock().unwrap() = (200, json!({"ok": true, "undo": "abc", "goal": goal("Garden plot form")}));
    let (code, v) = step(json!({"goal": "goals/12", "action": "tick", "n": 13, "list": "other", "text": "x"})).await;
    assert_eq!((code, &v["undo"]), (StatusCode::OK, &json!("abc")));
    let last = f.asked.lock().unwrap().last().unwrap().clone();
    assert_eq!(last, ("POST".into(), "/api/canvas/goal/goals/12".into(), json!({"action": "tick", "n": 13, "all": false})), "only what a note may ask");
    assert_eq!(step(json!({"goal": "goals/12", "action": "undo", "undo": "abc"})).await.0, StatusCode::OK);
    let n = f.asked.lock().unwrap().len();
    for bad in [json!({"goal": "goals/12", "action": "drop", "n": 13}), json!({"goal": "../x", "action": "tick", "n": 13}), json!({"goal": "goals/12", "action": "tick"}), json!({})] {
        assert_eq!(step(bad).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(f.asked.lock().unwrap().len(), n, "none of these reached Varys");

    *f.says.lock().unwrap() = (409, json!({"error": "x", "open": [14, 15]}));
    let (code, v) = step(json!({"goal": "goals/12", "action": "tick", "n": 13})).await;
    assert_eq!((code, &v["open"]), (StatusCode::CONFLICT, &json!(2)));
    *f.says.lock().unwrap() = (404, json!({"error": "x", "gone": true}));
    assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1["varys"], "gone");
    // Another program on that port, a refused key, or nobody at all.
    for other in [(404, json!({"error": "not found"})), (403, json!({})), (500, json!({}))] {
        *f.says.lock().unwrap() = other;
        assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1, json!({"varys": "off"}));
    }
    t.link(json!({"url": "http://127.0.0.1:1", "key": KEY}));
    assert_eq!(t.call("GET", "/api/goal?goal=goals/12", None).await.1, json!({"varys": "off"}));
    let (code, v) = step(json!({"goal": "goals/12", "action": "tick", "n": 13})).await;
    assert!(code == StatusCode::BAD_REQUEST && v["error"].as_str().unwrap().contains("isn’t answering"));
    // A write needs the page's own header, like every other.
    let r = Request::post("/api/goal/note").header("host", "127.0.0.1:8776").header("content-type", "application/json").body(Body::from("{\"goal\":\"goals/12\"}")).unwrap();
    assert_eq!(server::router(t.st.clone()).oneshot(r).await.unwrap().status(), StatusCode::FORBIDDEN);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_first_click_makes_the_note_and_every_later_one_opens_it() {
    let f = fake();
    let t = Arc::new(T::with(&f));
    // Two clicks at once, on two screens.
    let all = (0..6).map(|_| { let t = t.clone(); tokio::spawn(async move { t.open("goals/12").await }) }).collect::<Vec<_>>();
    for a in all {
        assert_eq!(a.await.unwrap(), (StatusCode::OK, json!({"path": "Goals/Garden plot form.md"})));
    }
    assert_eq!(t.notes().len(), 1);
    let s = &t.st.store;
    let (text, _) = s.read_note("Goals/Garden plot form.md").unwrap();
    assert_eq!(text, "---\ngoal: \"goals/12\"\n---\n\n## Why this goal\n\n## Ideas\n\n![[Garden plot form board/Page 1]]\n\n## Decisions\n\n## Open questions\n");
    assert!(s.is_canvas("Goals/garden-plot-form-board"));
    assert!(!t.st.space.is_private("Goals"));

    // The goal gets another name; the note gets another name and another folder, a private one too.
    f.says.lock().unwrap().1 = goal("Something else");
    assert_eq!(t.open("goals/12").await.1["path"], "Goals/Garden plot form.md");
    s.create_folder("", "Outside").unwrap();
    s.rename(&Target::Note("Goals/Garden plot form.md".into()), "Beds").unwrap();
    s.move_to(&Target::Note("Goals/Beds.md".into()), "Outside").unwrap();
    assert_eq!(t.open("goals/12").await.1["path"], "Outside/Beds.md");
    t.st.space.set_private("Outside", true).unwrap();
    assert_eq!(t.open("goals/12").await.1["path"], "Outside/Beds.md");
    // Also while Varys is off.
    t.link(json!({"url": "http://127.0.0.1:1", "key": KEY}));
    assert_eq!(t.open("goals/12").await.1["path"], "Outside/Beds.md");
    let (code, v) = t.open("goals/7").await;
    assert!(code == StatusCode::BAD_REQUEST && v["error"].as_str().unwrap().contains("isn’t answering"), "{v}");
    assert_eq!(t.notes().len(), 1);
}

#[tokio::test]
async fn a_note_with_the_goals_title_is_linked_not_made_again() {
    let f = fake();
    let t = T::with(&f);
    let s = &t.st.store;
    s.create_folder("", "Goals").unwrap();
    let c = s.create_canvas("Goals", "Beds board", Some("One"), OPERATOR).unwrap();
    let was = "Think here.\n\n![[Beds board/One]]\n\n## Why this goal\n\n*Yours to write*\n";
    let n = s.create_note("Goals", "Garden plot form", was).unwrap();
    s.create_folder("", "Else").unwrap();
    s.create_note("Else", "Garden plot form", "not this one").unwrap();
    let board = std::fs::read(s.abs(&c).join("one.excalidraw")).unwrap();
    let mut ev = t.st.events.subscribe();
    assert_eq!(t.open("goals/12").await.1["path"], json!(n));
    assert_eq!(s.read_note(&n).unwrap().0, format!("---\ngoal: \"goals/12\"\n---\n\n{was}"));
    assert_eq!(std::fs::read(s.abs(&c).join("one.excalidraw")).unwrap(), board);
    assert_eq!(std::fs::read_dir(s.abs("Goals")).unwrap().count(), 2, "no second board or note");
    assert!(matches!(ev.try_recv().unwrap(), Event::NoteChanged { path, .. } if path == n), "a screen with it open hears of it");
    assert_eq!(t.open("goals/12").await.1["path"], json!(n));
    // Another goal with the same words gets a note of its own.
    let (_, v) = t.open("goals/40").await;
    assert_eq!(v["path"], "Goals/Garden plot form 2.md");
    assert_eq!(t.open("goals/12").await.1["path"], json!(n));
}

#[tokio::test]
async fn a_goal_that_is_not_there_makes_nothing() {
    let f = fake();
    let t = T::with(&f);
    *f.says.lock().unwrap() = (404, json!({"error": "x", "gone": true}));
    let (code, v) = t.open("goals/99").await;
    assert!(code == StatusCode::BAD_REQUEST && v["error"].as_str().unwrap().contains("isn’t in The Climb"), "{v}");
    assert_eq!(t.open("../99").await.0, StatusCode::BAD_REQUEST);
    assert!(t.notes().is_empty() && !t.st.store.abs("Goals").exists());
}

#[tokio::test]
async fn odd_titles_still_make_a_note_that_shows_its_board() {
    for (i, (text, name)) in [
        ("Ship v2 / beta [soon] | maybe", "Ship v2 - beta [soon] | maybe"), ("ماسٹرز کا داخلہ", "ماسٹرز کا داخلہ"), ("...", "Goal 12"),
        ("one very long goal that goes on and on, with every reason for it written out in full, and then some more of them", "one very long goal that goes on and on, with every reason for it written out in full, and"),
    ].into_iter().enumerate() {
        let f = fake();
        f.says.lock().unwrap().1 = goal(text);
        let t = T::with(&f);
        let (code, v) = t.open("goals/12").await;
        assert_eq!((code, v["path"].as_str().unwrap()), (StatusCode::OK, format!("Goals/{name}.md").as_str()), "{i}");
        let text = t.st.store.read_note(v["path"].as_str().unwrap()).unwrap().0;
        let spec = text.split("![[").nth(1).unwrap().split("]]").next().unwrap();
        assert!(!spec.contains(['[', ']', '|', '\n']) && spec.split('/').count() == 2, "{spec}");
        assert_eq!(t.open("goals/12").await.1, v);
    }
}

#[tokio::test]
async fn a_copy_never_claims_the_goal() {
    let f = fake();
    let t = T::with(&f);
    let n = t.open("goals/12").await.1["path"].as_str().unwrap().to_string();
    let s = &t.st.store;
    let text = s.read_note(&n).unwrap().0;
    let Target::Note(c) = s.duplicate(&Target::Note(n.clone())).unwrap() else { panic!() };
    assert_eq!(s.read_note(&c).unwrap().0, without_goal(&text));
    let Target::Folder(d) = s.duplicate(&Target::Folder("Goals".into())).unwrap() else { panic!() };
    assert_eq!(goal_of(&s.read_note(&format!("{d}/Garden plot form.md")).unwrap().0), None);
    // "Keep both" writes the other version as a note of its own.
    let (_, v) = t.call("POST", "/api/note", Some(json!({"folder": "Goals", "title": "Garden plot form (theirs)", "text": text}))).await;
    assert_eq!(goal_of(&s.read_note(v["path"].as_str().unwrap()).unwrap().0), None);
    assert_eq!(goal_of(&s.read_note(&n).unwrap().0).as_deref(), Some("goals/12"));
}
