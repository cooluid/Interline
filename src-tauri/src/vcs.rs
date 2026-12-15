//! Which version control a project uses, and what is kept about it while it stays open.
//!
//! Commands that both kinds support (reading changes, committing, discarding) dispatch on
//! `Repository`; those only Git has (branches, remotes) refuse the others. There are
//! two kinds and they differ a lot, so a `match` says more than a trait would.

use crate::history::{self, CommitDetails, LogPage};
use crate::repository::{self, Repo};
use crate::svn::{self, WorkingCopy};
use crate::workspace::{self, FileListing, Snapshot};
use serde::Serialize;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// The version control a project is under. A plain folder has none.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Vcs {
    Git,
    Svn,
}

/// An open project's version control. A Subversion working copy keeps what is costly to read
/// on every refresh, and what the file watcher needs in order to leave out ignored paths.
#[derive(Clone)]
pub enum Repository {
    Git,
    Svn(Arc<WorkingCopy>),
}

impl Repository {
    pub fn open(vcs: Vcs, root: &Path) -> Self {
        match vcs {
            Vcs::Git => Self::Git,
            Vcs::Svn => Self::Svn(Arc::new(WorkingCopy::new(root))),
        }
    }

    pub fn client<'a>(&'a self, root: &'a Path, cancel: &'a AtomicBool) -> Client<'a> {
        match self {
            Self::Git => Client::Git(Repo::new(root, cancel)),
            Self::Svn(wc) => Client::Svn(svn::Client::new(wc, cancel)),
        }
    }

    pub fn svn(&self) -> Result<&WorkingCopy, String> {
        match self {
            Self::Svn(wc) => Ok(wc),
            Self::Git => Err(svn_only()),
        }
    }

    pub fn log(
        &self,
        root: &Path,
        skip: usize,
        before: Option<&str>,
        limit: usize,
    ) -> Result<LogPage, String> {
        match self {
            Self::Git => history::log(root, skip, limit),
            Self::Svn(wc) => wc.log(before, limit),
        }
    }

    pub fn details(&self, root: &Path, hash: &str) -> Result<CommitDetails, String> {
        match self {
            Self::Git => history::commit(root, hash),
            Self::Svn(wc) => wc.details(hash),
        }
    }

    pub fn vcs(&self) -> Vcs {
        match self {
            Self::Git => Vcs::Git,
            Self::Svn(_) => Vcs::Svn,
        }
    }
}

pub fn snapshot(root: &Path, repo: Option<&Repository>) -> Result<Snapshot, String> {
    match repo {
        Some(Repository::Git) => workspace::git_snapshot(root),
        Some(Repository::Svn(wc)) => svn::snapshot(wc),
        None => Ok(Snapshot::default()),
    }
}

pub fn files(root: &Path, repo: Option<&Repository>) -> Result<FileListing, String> {
    match repo {
        Some(Repository::Git) => workspace::git_files(root),
        Some(Repository::Svn(wc)) => svn::files(wc),
        None => Ok(workspace::plain_files(root)),
    }
}

/// An operation borrows the open repository and its cancellation flag for one command.
pub enum Client<'a> {
    Git(Repo<'a>),
    Svn(svn::Client<'a>),
}

impl Client<'_> {
    pub fn git(&self) -> Result<&Repo<'_>, String> {
        match self {
            Self::Git(repo) => Ok(repo),
            Self::Svn(_) => Err(git_only()),
        }
    }

    pub fn svn(&self) -> Result<&svn::Client<'_>, String> {
        match self {
            Self::Svn(client) => Ok(client),
            Self::Git(_) => Err(svn_only()),
        }
    }

    pub fn commit(&self, paths: &[String], message: &str) -> Result<Option<String>, String> {
        match self {
            Self::Git(repo) => repository::commit(repo, paths, message),
            Self::Svn(client) => svn::commit(client, paths, message),
        }
    }

    pub fn discard(&self, paths: &[String]) -> Result<(), String> {
        let trash = &repository::move_to_trash;
        match self {
            Self::Git(repo) => repository::discard(repo, paths, trash),
            Self::Svn(client) => svn::discard(client, paths, trash),
        }
    }

    pub fn selected_patch(&self, paths: &[String]) -> Result<String, String> {
        match self {
            Self::Git(repo) => repository::selected_patch(repo, paths),
            Self::Svn(client) => svn::selected_patch(client, paths),
        }
    }
}

pub fn unversioned_folder() -> String {
    tr!(
        "这个文件夹没有使用版本控制",
        "This folder isn't under version control"
    )
    .into()
}

pub fn git_only() -> String {
    tr!(
        "这个文件夹不是 Git 仓库",
        "This folder is not a Git repository"
    )
    .into()
}

fn svn_only() -> String {
    tr!(
        "这个文件夹不是 SVN 工作副本",
        "This folder is not an SVN working copy"
    )
    .into()
}
