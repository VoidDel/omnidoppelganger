//! Approvals the user gave for good: "always allow `cargo test` in this
//! workspace". They are kept in one file, by workspace, and outlive the app.
//!
//! Three kinds of grant can be kept, because each names one thing that stays
//! the same from one day to the next: a command's, which names a program
//! and subcommand (see `safety::grants_needed`); an MCP tool's, which names
//! that tool; and a web site's, which names its host. So can the grant to
//! search the web, of which there is one. An approval of edits or of paths outside the workspace
//! lasts for the session it was given in.

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::fsutil::{ensure_private_dir, write_private_atomically};
use crate::sync_ext::MutexExt;

/// Grant key marking a workspace as trusted to load project-local instructions (`AGENTS.md` / `CLAUDE.md`),
/// `.odg/skills/`, and `.odg/prompts/`.
pub const PROJECT_TRUST_GRANT: &str = "project-trust";

/// Grants by workspace path.
pub type Grants = BTreeMap<String, BTreeSet<String>>;

pub type GrantChangeListener = Arc<dyn Fn(&str, &str, bool) + Send + Sync>;

pub struct GrantStore {
    path: PathBuf,
    /// Held across a read-change-write of the file.
    writing: Mutex<()>,
    listener: Mutex<Option<GrantChangeListener>>,
}

impl GrantStore {
    /// A store kept in the file at `path`, which need not exist yet.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            writing: Mutex::new(()),
            listener: Mutex::new(None),
        }
    }

    pub fn set_change_listener(&self, listener: GrantChangeListener) {
        *self.listener.lock_unpoisoned() = Some(listener);
    }

    pub fn replace_all(&self, mut next: Grants) -> io::Result<()> {
        let _guard = self.writing.lock_unpoisoned();
        next.retain(|_, kept| !kept.is_empty());
        if let Some(directory) = self.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            ensure_private_dir(directory)?;
        }
        write_private_atomically(&self.path, &serde_json::to_vec_pretty(&next).map_err(io::Error::other)?)
    }

    /// Whether an approval of this grant can be kept for good.
    pub fn keeps(grant: &str) -> bool {
        // `search` covers every web search: there is one search service, and nothing narrower to name.
        grant == "search"
            || grant == PROJECT_TRUST_GRANT
            || ["command:", "mcp:", "mcp-resource:", "web:", "lsp:"]
                .iter()
                .any(|kind| grant.starts_with(kind))
    }

    pub fn is_trusted_workspace(&self, workspace: &Path) -> bool {
        self.allows(workspace, PROJECT_TRUST_GRANT)
    }

    pub fn set_trusted_workspace(&self, workspace: &Path, trusted: bool) -> io::Result<()> {
        if trusted {
            self.add(workspace, PROJECT_TRUST_GRANT)
        } else {
            self.remove(&workspace.to_string_lossy(), PROJECT_TRUST_GRANT)
        }
    }

    /// Every kept grant. A missing or unreadable file holds none.
    pub fn all(&self) -> Grants {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn allows(&self, workspace: &Path, grant: &str) -> bool {
        self.allows_key(workspace.to_string_lossy().as_ref(), grant)
    }

    pub fn allows_key(&self, workspace_key: &str, grant: &str) -> bool {
        self.all()
            .get(workspace_key)
            .is_some_and(|grants| grants.contains(grant))
    }

    fn change(&self, change: impl FnOnce(&mut Grants)) -> io::Result<()> {
        let _guard = self.writing.lock_unpoisoned();
        let mut grants = self.all();
        change(&mut grants);
        grants.retain(|_, kept| !kept.is_empty());
        if let Some(directory) = self.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            ensure_private_dir(directory)?;
        }
        write_private_atomically(
            &self.path,
            &serde_json::to_vec_pretty(&grants).map_err(io::Error::other)?,
        )
    }

    /// Keep `grant` for `workspace`. A grant that cannot be kept is refused.
    pub fn add(&self, workspace: &Path, grant: &str) -> io::Result<()> {
        self.add_key(&workspace.to_string_lossy(), grant)
    }

    /// Keep `grant` under an explicit workspace or namespaced remote URI key (`wsl://...`, `ssh://...`).
    pub fn add_key(&self, ws_key: &str, grant: &str) -> io::Result<()> {
        if !Self::keeps(grant) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("`{grant}` cannot be allowed for good"),
            ));
        }
        let owned_key = ws_key.to_string();
        let res = self.change(|grants| {
            grants.entry(owned_key.clone()).or_default().insert(grant.to_string());
        });
        if res.is_ok()
            && let Some(cb) = self.listener.lock_unpoisoned().clone()
        {
            cb(ws_key, grant, true);
        }
        res
    }

    /// Take back a kept grant. Taking back one that is not there succeeds.
    pub fn remove(&self, workspace: &str, grant: &str) -> io::Result<()> {
        let res = self.change(|grants| {
            if let Some(kept) = grants.get_mut(workspace) {
                kept.remove(grant);
            }
        });
        if res.is_ok()
            && let Some(cb) = self.listener.lock_unpoisoned().clone()
        {
            cb(workspace, grant, false);
        }
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_command_grants_by_workspace_and_gives_them_back() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("home/grants.json");
        let store = GrantStore::new(&file);
        let (one, two) = (Path::new("/work/one"), Path::new("/work/two"));
        assert!(store.all().is_empty() && !store.allows(one, "command:cargo test"));

        store.add(one, "command:cargo test").unwrap();
        store.add(one, "command:git status").unwrap();
        store.add(one, "command:cargo test").unwrap();
        // Another store on the same file sees it: the grant outlives the app.
        let reopened = GrantStore::new(&file);
        assert!(reopened.allows(one, "command:cargo test") && !reopened.allows(two, "command:cargo test"));
        assert!(!reopened.allows(one, "command:cargo publish"));
        assert_eq!(reopened.all()["/work/one"].len(), 2);

        // Only a command's grant is kept.
        assert!(store.add(one, "edit").is_err() && store.add(one, "outside_write").is_err());

        store.remove("/work/one", "command:cargo test").unwrap();
        store.remove("/work/one", "command:never given").unwrap();
        assert!(!store.allows(one, "command:cargo test") && store.allows(one, "command:git status"));
        // A workspace with nothing left is dropped from the file.
        store.remove("/work/one", "command:git status").unwrap();
        assert!(store.all().is_empty());
    }
}
