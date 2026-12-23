//! The two roots the app shows as one list: the open one (~/varys-canvases), which `vcanvas` and so
//! agents can use, and the private one (~/varys-canvases-private), which only the app opens. Each
//! has its own git history. A top-level folder is in one or the other, never in both; the folder
//! switch ("Varys can read this folder") moves it. New folders start private.

use crate::store::{base_name, check_rel, move_path, note_title, Known, Node, Store, Target, PRIVATE_MARK};
use anyhow::{bail, Result};
use std::path::{Path, PathBuf};

/// Where a root's private folders live: "<root>-private", beside it.
pub fn private_root(root: &Path) -> PathBuf {
    // Without a trailing slash, which would put it inside the open root.
    let mut s = root.components().collect::<PathBuf>().into_os_string();
    s.push("-private");
    PathBuf::from(s)
}

#[derive(Clone)]
pub struct Space {
    pub open: Store,
    /// None in the CLI's throwaway servers: they never see private folders.
    pub private: Option<Store>,
}

impl Space {
    pub fn open_only(root: PathBuf, known: Known) -> Self {
        Space { open: Store::new(root).with_known(known), private: None }
    }

    pub fn with_private(root: PathBuf, known: Known) -> Self {
        let p = private_root(&root);
        Space {
            open: Store::new(&root).with_known(known.clone()).with_peer(Some(p.clone())),
            private: Some(Store::new(p).with_known(known).with_peer(Some(root))),
        }
    }

    pub fn stores(&self) -> Vec<&Store> {
        std::iter::once(&self.open).chain(self.private.as_ref()).collect()
    }

    pub fn ensure_roots(&self) -> Result<()> {
        self.open.ensure_root()?;
        if let Some(p) = &self.private {
            use std::os::unix::fs::PermissionsExt;
            std::fs::create_dir_all(&p.root)?;
            std::fs::set_permissions(&p.root, std::fs::Permissions::from_mode(0o700))?;
            let mark = p.root.join(PRIVATE_MARK);
            if !mark.exists() {
                std::fs::write(&mark, "Folders here are private: vcanvas and agents leave them out.\n")?;
            }
            let gi = p.root.join(".gitignore");
            if !gi.exists() {
                std::fs::write(&gi, ".lock\n*.vctmp\n.state/\n")?;
            }
            p.ensure_root()?;
        }
        Ok(())
    }

    pub fn is_private(&self, rel: &str) -> bool {
        let top = rel.trim_matches('/').split('/').next().unwrap_or("");
        !top.is_empty() && !top.starts_with('.') && self.private.as_ref().is_some_and(|p| p.abs(top).exists())
    }

    /// The root that holds `rel`.
    pub fn of(&self, rel: &str) -> &Store {
        match &self.private {
            Some(p) if self.is_private(rel) => p,
            _ => &self.open,
        }
    }

    /// Where something new goes: into its folder's root; at the top level, private.
    pub fn for_new(&self, folder: &str) -> &Store {
        if folder.trim_matches('/').is_empty() {
            self.private.as_ref().unwrap_or(&self.open)
        } else {
            self.of(folder)
        }
    }

    pub fn tree(&self) -> Result<Vec<Node>> {
        let mut out = self.open.tree()?;
        if let Some(p) = &self.private {
            for mut n in p.tree()? {
                n.set_private(true);
                out.push(n);
            }
        }
        out.sort_by_key(|n| n.sort_key());
        Ok(out)
    }

    pub fn move_to(&self, t: &Target, dest: &str) -> Result<Target> {
        let dest = check_rel(dest)?;
        let from = self.of(t.path());
        // Moving to the top level never changes who can read it.
        let to = if dest.is_empty() { from } else { self.of(&dest) };
        if from.root == to.root {
            return from.move_to(t, &dest);
        }
        if let Target::Page(canvas, id) = t {
            if !to.is_canvas(&dest) {
                bail!("pages move into a canvas; {dest} isn't one");
            }
            let pm = from.page_meta(canvas, id)?;
            let (doc, _) = from.read_page(canvas, id)?;
            let np = to.add_page(&dest, &pm.title, doc, &pm.by)?;
            from.delete(t)?;
            return Ok(Target::Page(dest, np.id));
        }
        if !to.is_folder(&dest) {
            bail!("no folder at {dest}");
        }
        let rel = check_rel(t.path())?;
        let landed = match t {
            Target::Folder(_) => Target::Folder(to.unique_dir(&dest, &base_name(&rel), " ")?),
            Target::Canvas(_) => Target::Canvas(to.unique_dir(&dest, &base_name(&rel), "-")?),
            _ => Target::Note(to.unique_note(&dest, &note_title(&rel))),
        };
        self.transfer(from, to, t, &landed)?;
        Ok(landed)
    }

    /// The folder switch: moves a top-level folder to the other root, under the same name.
    pub fn set_private(&self, folder: &str, private: bool) -> Result<()> {
        let folder = check_rel(folder)?;
        let Some(p) = &self.private else { bail!("there are no private folders here") };
        if folder.is_empty() || folder.contains('/') {
            bail!("the switch is on top-level folders; the folders inside follow");
        }
        let from = self.of(&folder);
        if !from.is_folder(&folder) {
            bail!("no folder at {folder}");
        }
        let to = if private { p } else { &self.open };
        if from.root == to.root {
            return Ok(());
        }
        let t = Target::Folder(folder);
        self.transfer(from, to, &t, &t)
    }

    /// Moves files between the roots. Each history keeps what it had; the open one never gets a
    /// message naming where something went.
    fn transfer(&self, from: &Store, to: &Store, t: &Target, landed: &Target) -> Result<()> {
        self.ensure_roots()?;
        // Always the open root's lock first, so two moves can't wait for each other.
        let _a = self.open.lock()?;
        let _b = self.private.as_ref().map(|p| p.lock()).transpose()?;
        let (rel, dest) = (t.path(), landed.path());
        if to.abs(dest).exists() {
            bail!("there is already a \"{dest}\" there");
        }
        let is_note = matches!(t, Target::Note(_));
        if !(if is_note { from.is_note(rel) } else { from.abs(rel).is_dir() }) {
            bail!("nothing at {rel}");
        }
        let gone = if is_note { from.note_files(rel) } else { vec![rel.to_string()] };
        crate::git::commit_paths(&from.root, &gone, &format!("Keep {rel} before moving it"))?;
        if is_note {
            from.relocate_note(rel, to, dest, false)?;
        } else {
            move_path(&from.abs(rel), &to.abs(dest))?;
        }
        for g in &gone {
            crate::git::rm(&from.root, g)?;
        }
        crate::git::commit_paths(&from.root, &gone, "Moved out of this history")?;
        let came = if is_note { to.note_files(dest) } else { vec![dest.to_string()] };
        crate::git::commit_paths(&to.root, &came, &format!("Moved in {dest}"))?;
        Ok(())
    }
}
