//! The repository holds the program only: scripts/check-public.mjs and the pre-push hook refuse
//! anybody's own notes, boards and data. The pushes here are real ones, to bare repositories in a
//! temporary folder.
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const SRC: &str = env!("CARGO_MANIFEST_DIR");

fn have_node() -> bool {
    Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

struct Repo {
    dir: PathBuf,
    config: PathBuf,
}

impl Repo {
    fn git(&self, args: &[&str]) -> Output {
        Command::new("git")
            .arg("-C")
            .arg(&self.dir)
            .args(args)
            // Not this person's own git settings and hooks.
            .env("GIT_CONFIG_GLOBAL", &self.config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_DIR")
            .env_remove("GIT_INDEX_FILE")
            .output()
            .unwrap()
    }
    fn ok(&self, args: &[&str]) -> String {
        let o = self.git(args);
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }
    fn put(&self, rel: &str, text: &str) {
        let p = self.dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    /// Commits one file (past .gitignore) on a new branch from main.
    fn commit(&self, branch: &str, rel: &str, text: &str, msg: &str) {
        self.ok(&["checkout", "-q", "-B", branch, "main"]);
        self.put(rel, text);
        self.ok(&["add", "-f", "--", rel]);
        self.ok(&["commit", "-q", "-m", msg]);
    }
    /// Pushes the branch; what the hook said if it refused.
    fn push(&self, branch: &str) -> Result<(), String> {
        let o = self.git(&["push", "-q", "origin", branch]);
        let there = !self.ok(&["ls-remote", "origin", branch]).is_empty();
        assert_eq!(o.status.success(), there, "refused means nothing arrived");
        if there { Ok(()) } else { Err(String::from_utf8_lossy(&o.stderr).to_string()) }
    }
}

/// A repository with this one's files (as they are now), the hook on, and a bare one to push to.
fn repo(tmp: &Path) -> Repo {
    let r = Repo { dir: tmp.join("clone"), config: tmp.join("gitconfig") };
    fs::write(&r.config, "[user]\n\tname = Someone\n\temail = someone@example.com\n[init]\n\tdefaultBranch = main\n").unwrap();
    fs::create_dir_all(&r.dir).unwrap();
    r.ok(&["init", "-q"]);
    let list = Command::new("git").args(["-C", SRC, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).output().unwrap();
    for f in String::from_utf8(list.stdout).unwrap().split('\0').filter(|f| !f.is_empty()) {
        if Path::new(SRC).join(f).is_file() {
            fs::create_dir_all(r.dir.join(f).parent().unwrap()).unwrap();
            fs::copy(Path::new(SRC).join(f), r.dir.join(f)).unwrap();
        }
    }
    r.ok(&["add", "-A"]);
    r.ok(&["commit", "-q", "-m", "The program"]);
    let bare = tmp.join("public.git");
    r.ok(&["init", "-q", "--bare", bare.to_str().unwrap()]);
    r.ok(&["remote", "add", "origin", bare.to_str().unwrap()]);
    let o = Command::new("sh").arg("scripts/install-hooks.sh").current_dir(&r.dir).env("GIT_CONFIG_GLOBAL", &r.config).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    r
}

fn ready() -> bool {
    let ok = have_node() && Path::new(SRC).join(".git").exists();
    if !ok {
        eprintln!("skipped: needs node and a git checkout");
    }
    ok
}

#[test]
fn this_repository_holds_the_program_only() {
    if !ready() {
        return;
    }
    let o = Command::new("node").arg("scripts/check-public.mjs").current_dir(SRC).output().unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    // The ignore list and the samples list agree: git ignores no sample.
    let o = Command::new("git").args(["-C", SRC, "ls-files", "-i", "-c", "--exclude-standard"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&o.stdout), "");
    for own in ["Home/Diary.md", "note.md", "docs/notes.md", "docs/screenshots/mine.png", "x/canvas.json", "a.excalidraw", "varys-canvases/x.rs", "Trip.assets/a.png", "varys-canvases-private/y"] {
        let o = Command::new("git").args(["-C", SRC, "check-ignore", "-q", "--no-index", own]).status().unwrap();
        assert!(o.success(), "{own} should be ignored");
    }
}

#[test]
fn a_push_with_somebodys_own_things_is_refused() {
    if !ready() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let r = repo(tmp.path());
    assert_eq!(r.push("main"), Ok(()));
    // Put together here, or this file would be refused itself.
    let own = ["acme", "corp"].join("-");
    r.ok(&["config", "--add", "vcanvas.private", &own]);

    let home = format!("// see /{}/sam/varys-canvases", "home");
    let tail = format!("// https://laptop.tail9f.{}.net", "ts");
    let mail = format!("// ask sam{}acme.org", "@");
    let long = "not in scripts/public-files.txt";
    for (n, (rel, text, why)) in [
        ("Home/Diary.md", "# Dear diary", long),
        ("docs/ideas.md", "x", long),
        ("Plans/roadmap/week-1.excalidraw", "{}", long),
        ("Plans/roadmap/canvas.json", "{}", long),
        ("docs/screenshots/mine.png", "png", long),
        ("budget.csv", "1,2", long),
        ("a file with no kind", "x", long),
        ("varys-canvases/tool.js", "1", "in a data folder"),
        ("src/a.rs", &home, "a home folder"),
        ("src/b.rs", &tail, "a tailnet name"),
        ("src/c.rs", &mail, "an email address"),
        ("src/d.rs", &format!("// for {}", own.to_uppercase()), "private word 1"),
        (&format!("src/{own}.rs"), "", "private word 1"),
    ]
    .into_iter()
    .enumerate()
    {
        let b = format!("try{n}");
        r.commit(&b, rel, text, "A change");
        let said = r.push(&b).expect_err(rel);
        assert!(said.contains(why), "{rel}: {said}");
    }

    // Added, then deleted: it would still be in the history.
    r.commit("gone", "Home/Diary.md", "# Dear diary", "Add");
    r.ok(&["rm", "-q", "Home/Diary.md"]);
    r.ok(&["commit", "-q", "-m", "Delete"]);
    assert!(r.push("gone").expect_err("history").contains("Home/Diary.md in commit"));
    // Having it on another, private remote doesn't make it public.
    let other = tmp.path().join("private.git");
    r.ok(&["init", "-q", "--bare", other.to_str().unwrap()]);
    r.ok(&["remote", "add", "backup", other.to_str().unwrap()]);
    r.ok(&["push", "-q", "--no-verify", "backup", "gone"]);
    assert!(r.push("gone").is_err());

    // In words: a commit message, a branch name, an annotated tag.
    r.commit("msg", "src/ok.rs", "", &format!("Fix\n\nhttps://claude.ai/code/{}_01abc", "session"));
    assert!(r.push("msg").expect_err("message").contains("a link to a Claude session"));
    let b = format!("{own}-fix");
    r.commit(&b, "src/ok.rs", "", "Fix");
    assert!(r.push(&b).expect_err("branch").contains("private word"));
    r.ok(&["tag", "-a", "v9", "main", "-m", &format!("for {own}")]);
    assert!(r.push("v9").expect_err("tag").contains("private word"));

    // A link out of the repository.
    r.ok(&["checkout", "-q", "-B", "link", "main"]);
    std::os::unix::fs::symlink("/tmp", r.dir.join("mine.js")).unwrap();
    r.ok(&["add", "-f", "mine.js"]);
    r.ok(&["commit", "-q", "-m", "Link"]);
    assert!(r.push("link").expect_err("link").contains("a link to another file"));

    // Ordinary work goes through.
    r.commit("work", "src/ok.rs", "// all fine: /home/you, someone@example.com", "Work");
    assert_eq!(r.push("work"), Ok(()));
}

#[test]
fn the_check_runs_after_a_global_hook_and_never_instead_of_it() {
    if !ready() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let r = repo(tmp.path());
    // A global core.hooksPath that does its own check and then calls the repository's hook.
    let hooks = tmp.path().join("global");
    fs::create_dir_all(&hooks).unwrap();
    fs::write(
        hooks.join("pre-push"),
        "#!/bin/sh\necho ran >> \"$GLOBAL_LOG\"\n[ -z \"$GLOBAL_SAYS_NO\" ] || exit 1\nexec \"$(git rev-parse --git-common-dir)/hooks/pre-push\" \"$@\"\n",
    )
    .unwrap();
    Command::new("chmod").arg("+x").arg(hooks.join("pre-push")).status().unwrap();
    r.ok(&["config", "--global", "core.hooksPath", hooks.to_str().unwrap()]);
    let log = tmp.path().join("log");
    let push = |branch: &str, no: &str| {
        Command::new("git").arg("-C").arg(&r.dir).args(["push", "-q", "origin", branch]).env("GIT_CONFIG_GLOBAL", &r.config).env("GLOBAL_LOG", &log).env("GLOBAL_SAYS_NO", no).output().unwrap()
    };
    assert!(!push("main", "1").status.success(), "the global hook can still refuse");
    assert!(push("main", "").status.success());
    r.commit("try", "Home/Diary.md", "x", "Add");
    let o = push("try", "");
    assert!(!o.status.success() && String::from_utf8_lossy(&o.stderr).contains("Home/Diary.md"));
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 3, "the global hook ran each time");
    // The installer leaves somebody's own hook alone.
    let own = r.dir.join(".git/hooks/pre-push");
    fs::write(&own, "#!/bin/sh\nexit 0\n").unwrap();
    let o = Command::new("sh").arg("scripts/install-hooks.sh").current_dir(&r.dir).env("GIT_CONFIG_GLOBAL", &r.config).output().unwrap();
    assert!(!o.status.success());
    assert_eq!(fs::read_to_string(&own).unwrap(), "#!/bin/sh\nexit 0\n");
}

#[test]
fn the_data_folder_cannot_be_inside_the_source() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("Cargo.toml"), "[package]\nname = \"vcanvas\"\n").unwrap();
    std::os::unix::fs::symlink(tmp.path(), tmp.path().join("link")).unwrap();
    for root in ["data", "deep/er/data", "link/data"] {
        let o = Command::new(env!("CARGO_BIN_EXE_vcanvas")).arg("--root").arg(tmp.path().join(root)).args(["new", "Home/x"]).env("HOME", tmp.path()).output().unwrap();
        assert!(!o.status.success());
        assert!(String::from_utf8_lossy(&o.stderr).contains("Keep your files outside it"), "{}", String::from_utf8_lossy(&o.stderr));
        assert!(!tmp.path().join(root).exists());
    }
}
