//! Local history through the `git` CLI. The root is its own repository with no remote. The server
//! commits after a quiet minute, or every ten minutes while edits keep coming; the message names the
//! pages and who last changed each (the operator or an agent).

use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

pub const IDLE: Duration = Duration::from_secs(60);
pub const MAX_DIRTY: Duration = Duration::from_secs(600);

fn git(root: &Path) -> Command {
    let mut c = Command::new("git");
    c.arg("-C").arg(root);
    // The person's own ignore list is about code: here everything is kept.
    c.args(["-c", "commit.gpgsign=false", "-c", "core.quotepath=false", "-c", "core.excludesFile=/dev/null"]);
    // A note called "What*" is that note, not a pattern.
    c.env("GIT_LITERAL_PATHSPECS", "1");
    c.env("GIT_AUTHOR_NAME", "Varys Canvas")
        .env("GIT_AUTHOR_EMAIL", "canvas@localhost")
        .env("GIT_COMMITTER_NAME", "Varys Canvas")
        .env("GIT_COMMITTER_EMAIL", "canvas@localhost")
        .env("GIT_TERMINAL_PROMPT", "0");
    c
}

fn run(mut c: Command) -> Result<String> {
    let out = c.output().context("running git")?;
    if !out.status.success() {
        bail!("git failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

pub fn ensure_repo(root: &Path) -> Result<()> {
    // A whole repository has HEAD, objects and refs; a half-made one (a process stopped during
    // `git init`) is initialised again, which is safe and fills in what's missing.
    let g = root.join(".git");
    if g.join("HEAD").is_file() && g.join("objects").is_dir() && g.join("refs").is_dir() {
        return Ok(());
    }
    let mut c = git(root);
    c.args(["init", "-q", "-b", "main"]);
    run(c)?;
    Ok(())
}

/// Changed paths (relative to the root), from `git status`.
pub fn changed(root: &Path) -> Result<Vec<String>> {
    let mut c = git(root);
    c.args(["status", "--porcelain", "-z", "--untracked-files=all"]);
    let out = run(c)?;
    let mut v = vec![];
    let mut it = out.split('\0').filter(|s| !s.is_empty());
    while let Some(entry) = it.next() {
        if entry.len() < 4 {
            continue;
        }
        let (code, path) = entry.split_at(3);
        if code.starts_with('R') || code.starts_with('C') {
            it.next(); // the old name of a rename
        }
        v.push(path.to_string());
    }
    Ok(v)
}

/// "operator: Varys/Varys task flow › Task flow" style lines for the changed pages and notes. A
/// note keeps no record of who wrote it, so `known` (what the app itself saved) tells.
pub fn describe(root: &Path, paths: &[String], known: Option<&crate::store::Known>) -> (String, String) {
    let store = crate::store::Store::new(root);
    let mut by_who: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut other = 0usize;
    for p in paths {
        let path = p.trim_end_matches('/');
        let (dir, file) = path.rsplit_once('/').unwrap_or(("", path));
        if file.ends_with(".excalidraw") && store.is_canvas(dir) {
            if let Ok(m) = store.read_meta(dir) {
                if let Some(pm) = m.pages.iter().find(|pm| pm.file == file) {
                    let who = if pm.by.is_empty() { "someone".to_string() } else { pm.by.clone() };
                    by_who.entry(who).or_default().push(format!("{} › {}", store.display_path(dir), pm.title));
                    continue;
                }
            }
            by_who.entry("removed".into()).or_default().push(path.to_string());
        } else if file.ends_with(".md") && !store.is_canvas(dir) {
            let who = match std::fs::read(root.join(path)) {
                Err(_) => "removed",
                Ok(b) => {
                    let h = crate::store::hash_bytes(&b);
                    let ours = known.is_some_and(|k| k.lock().unwrap().get(&root.join(path)) == Some(&h));
                    if ours { crate::store::OPERATOR } else { "on disk" }
                }
            };
            by_who.entry(who.into()).or_default().push(path.trim_end_matches(".md").to_string());
        } else if file == "canvas.json" || file == ".gitignore" || dir.ends_with(crate::store::ASSETS_SUFFIX) {
            // titles, page order and pictures: told by the page and note lines
        } else {
            other += 1;
        }
    }
    let mut subject_parts = vec![];
    let mut body = vec![];
    for (who, items) in &by_who {
        let shown: Vec<_> = items.iter().take(2).cloned().collect();
        let more = if items.len() > 2 { format!(" +{}", items.len() - 2) } else { String::new() };
        subject_parts.push(format!("{who}: {}{more}", shown.join(", ")));
        for i in items {
            body.push(format!("- {i} ({who})"));
        }
    }
    let subject = if subject_parts.is_empty() {
        if other > 0 { "Canvas files changed".to_string() } else { "Canvas titles and order".to_string() }
    } else {
        subject_parts.join("; ")
    };
    (subject, body.join("\n"))
}

/// Commits everything that changed. Returns false when there was nothing to commit.
pub fn commit_all(root: &Path) -> Result<bool> {
    commit_all_as(root, None)
}

pub fn commit_all_as(root: &Path, known: Option<&crate::store::Known>) -> Result<bool> {
    ensure_repo(root)?;
    let paths = changed(root)?;
    if paths.is_empty() {
        return Ok(false);
    }
    let (subject, body) = describe(root, &paths, known);
    let mut c = git(root);
    c.args(["add", "-A"]);
    run(c)?;
    let mut c = git(root);
    c.args(["commit", "-q", "-m", &subject]);
    if !body.is_empty() {
        c.args(["-m", &body]);
    }
    run(c)?;
    Ok(true)
}

/// Commits these paths only (adding them first), if they changed.
pub fn commit_paths(root: &Path, paths: &[String], msg: &str) -> Result<bool> {
    ensure_repo(root)?;
    let mut c = git(root);
    c.args(["add", "-A"]);
    run(c)?;
    let mut c = git(root);
    c.args(["diff", "--cached", "--quiet", "--"]).args(paths);
    if c.status()?.success() {
        return Ok(false);
    }
    let mut c = git(root);
    c.args(["commit", "-q", "-m", msg, "--"]).args(paths);
    run(c)?;
    Ok(true)
}

/// Commits these paths, ignored or not, and makes sure that every file in them is in the last
/// commit, so that they can be removed. Fails, naming one that isn't, otherwise (git doesn't take
/// the files of a folder that is a repository of its own).
pub fn keep(root: &Path, paths: &[String], msg: &str) -> Result<()> {
    ensure_repo(root)?;
    let there: Vec<&String> = paths.iter().filter(|p| root.join(p).symlink_metadata().is_ok()).collect();
    if there.is_empty() {
        return Ok(());
    }
    let mut c = git(root);
    c.args(["add", "-A", "-f", "--"]).args(&there);
    let added = run(c);
    if added.is_ok() {
        commit_paths(root, paths, msg)?;
    }
    let mut c = git(root);
    c.args(["ls-tree", "-r", "-z", "--name-only", "HEAD"]);
    let kept: std::collections::HashSet<String> = run(c).unwrap_or_default().split('\0').map(String::from).collect();
    for p in there {
        if let Some(lost) = first_missing(root, p, &kept)? {
            bail!("the history can't keep {lost}, so nothing was deleted. Is there a .git folder in it?");
        }
    }
    added.map(|_| ())
}

/// The first file at or under `rel` that isn't in `kept`.
fn first_missing(root: &Path, rel: &str, kept: &std::collections::HashSet<String>) -> Result<Option<String>> {
    let p = root.join(rel);
    if !p.symlink_metadata()?.is_dir() {
        return Ok((!kept.contains(rel)).then(|| rel.to_string()));
    }
    for e in std::fs::read_dir(&p)? {
        let name = e?.file_name();
        let Some(name) = name.to_str() else { return Ok(Some(format!("{rel}/{}", name.to_string_lossy()))) };
        if let Some(m) = first_missing(root, &format!("{rel}/{name}"), kept)? {
            return Ok(Some(m));
        }
    }
    Ok(None)
}

/// Takes a path out of git's list; the caller removes the files. (`git rm` without --cached would
/// also remove the folder they were in once it's empty.)
pub fn rm(root: &Path, path: &str) -> Result<()> {
    let mut c = git(root);
    c.args(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", path]);
    run(c)?;
    Ok(())
}

/// Unix time of the last commit, if any.
pub fn last_commit(root: &Path) -> Option<u64> {
    let mut c = git(root);
    c.args(["log", "-1", "--format=%ct"]);
    run(c).ok().and_then(|s| s.trim().parse().ok())
}

/// When to commit: a quiet minute after the last change, or ten minutes after the first
/// uncommitted one. Time comes in from outside so tests can drive it.
#[derive(Debug)]
pub struct Cadence {
    pub last_change: Option<Instant>,
    pub dirty_since: Option<Instant>,
    pub idle: Duration,
    pub max_dirty: Duration,
}

impl Default for Cadence {
    fn default() -> Self {
        Cadence { last_change: None, dirty_since: None, idle: IDLE, max_dirty: MAX_DIRTY }
    }
}

impl Cadence {
    /// The defaults, or $VCANVAS_COMMIT_IDLE_SECS for the quiet window (the e2e tests shorten it).
    pub fn from_env() -> Self {
        let mut c = Cadence::default();
        if let Some(s) = std::env::var("VCANVAS_COMMIT_IDLE_SECS").ok().and_then(|v| v.parse::<u64>().ok()) {
            c.idle = Duration::from_secs(s);
        }
        c
    }
    pub fn changed(&mut self, now: Instant) {
        self.last_change = Some(now);
        if self.dirty_since.is_none() {
            self.dirty_since = Some(now);
        }
    }
    pub fn due(&self, now: Instant) -> bool {
        match (self.last_change, self.dirty_since) {
            (Some(l), Some(d)) => now.duration_since(l) >= self.idle || now.duration_since(d) >= self.max_dirty,
            _ => false,
        }
    }
    pub fn committed(&mut self) {
        self.last_change = None;
        self.dirty_since = None;
    }
    pub fn dirty(&self) -> bool {
        self.dirty_since.is_some()
    }
}
