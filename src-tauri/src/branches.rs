//! The repository's branches, read-only: local ones with how they stand against their
//! upstream, and remote-tracking ones, and the stashes that keep changes left on a branch.
//! Switching is in `repository.rs`, with the other operations the user starts.

use crate::workspace::git;
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

/// At most this many branches of each kind are listed, most recently committed first.
const MOST: usize = 1000;

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// `main`, or `origin/main` for a remote-tracking branch.
    pub name: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// The upstream was deleted on the remote.
    pub gone: bool,
    /// When its last commit was made, in seconds since 1970.
    pub time: i64,
    pub subject: String,
    /// Uncommitted changes were left on it when switching away, and are stashed until it is
    /// switched to again.
    pub left: bool,
    /// The folder of another worktree that has it checked out. Git checks a branch out in
    /// one worktree at a time, so it can't be switched to here.
    pub worktree: Option<String>,
    /// That folder is gone, deleted without `git worktree remove`: Git still counts the
    /// branch as checked out there until `git worktree prune` forgets it.
    pub worktree_missing: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Branches {
    /// The branch checked out; none when HEAD is detached.
    pub current: Option<String>,
    pub local: Vec<Branch>,
    pub remote: Vec<Branch>,
    /// Whether there were more than are listed.
    pub truncated: bool,
}

/// The message of the stash that keeps the changes left on `branch` when switching away from
/// it. Git saves it as `On <branch>: <message>`, which `left` reads back.
pub fn left_message(branch: &str) -> String {
    format!("Interline: left on {branch}")
}

/// A stash that keeps the uncommitted changes left on a branch.
#[derive(Debug, PartialEq, Eq)]
pub struct Left {
    pub branch: String,
    /// `stash@{1}`: how `git stash pop` names it, until another stash is made.
    pub reference: String,
    pub commit: String,
    /// The commit HEAD was at when the changes were stashed.
    pub base: String,
    /// Whether it holds untracked files too.
    pub untracked: bool,
}

/// The stashes that keep changes left on a branch, newest first.
pub fn left(root: &Path) -> Result<Vec<Left>, String> {
    let out = git(root, &["stash", "list", "--format=%gd%x00%H%x00%P%x00%gs"])?;
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(tr!(
            format!("读取储藏失败：{detail}"),
            format!("Reading the stashes failed: {detail}")
        ));
    }
    let mut found = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let fields: Vec<&str> = line.splitn(4, '\0').collect();
        let [reference, commit, parents, subject] = fields[..] else {
            continue;
        };
        // Branch names have no spaces or colons, so the first `: ` ends the name; a stash
        // made on another branch, or by hand with some other message, is not one of these.
        let Some((branch, message)) = subject
            .strip_prefix("On ")
            .and_then(|rest| rest.split_once(": "))
        else {
            continue;
        };
        let parents: Vec<&str> = parents.split(' ').collect();
        if message != left_message(branch) || parents.len() < 2 {
            continue;
        }
        found.push(Left {
            branch: branch.to_owned(),
            reference: reference.to_owned(),
            commit: commit.to_owned(),
            base: parents[0].to_owned(),
            untracked: parents.len() > 2,
        });
    }
    Ok(found)
}

/// `ahead 1, behind 2`, `gone` or nothing, as `%(upstream:track,nobracket)` puts it.
fn tracking(text: &str) -> (u32, u32, bool) {
    let (mut ahead, mut behind, mut gone) = (0, 0, false);
    for part in text.split(", ") {
        if let Some(count) = part.strip_prefix("ahead ") {
            ahead = count.parse().unwrap_or(0);
        } else if let Some(count) = part.strip_prefix("behind ") {
            behind = count.parse().unwrap_or(0);
        } else if part == "gone" {
            gone = true;
        }
    }
    (ahead, behind, gone)
}

pub fn list(root: &Path) -> Result<Branches, String> {
    let head = git(root, &["symbolic-ref", "--short", "-q", "HEAD"])?;
    let current = head
        .status
        .success()
        .then(|| String::from_utf8_lossy(&head.stdout).trim().to_owned())
        .filter(|name| !name.is_empty());
    let out = git(
        root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(worktreepath)%00%(contents:subject)",
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(tr!(
            format!("读取分支失败：{detail}"),
            format!("Reading the branches failed: {detail}")
        ));
    }
    let with_left: HashSet<String> = left(root)?.into_iter().map(|l| l.branch).collect();
    let mut branches = Branches {
        current,
        local: Vec::new(),
        remote: Vec::new(),
        truncated: false,
    };
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let fields: Vec<&str> = line.splitn(7, '\0').collect();
        let [full, name, upstream, track, time, worktree, subject] = fields[..] else {
            continue;
        };
        let local = full.starts_with("refs/heads/");
        // `origin/HEAD` only points at another remote branch.
        if !local && full.ends_with("/HEAD") {
            continue;
        }
        let list = if local {
            &mut branches.local
        } else {
            &mut branches.remote
        };
        if list.len() >= MOST {
            branches.truncated = true;
            continue;
        }
        let (ahead, behind, gone) = tracking(track);
        // The branch checked out here is in this worktree's folder.
        let worktree = (local && !worktree.is_empty() && branches.current.as_deref() != Some(name))
            .then(|| worktree.to_owned());
        list.push(Branch {
            name: name.to_owned(),
            upstream: (!upstream.is_empty()).then(|| upstream.to_owned()),
            ahead,
            behind,
            gone,
            time: time.trim().parse().unwrap_or(0),
            subject: subject.to_owned(),
            left: local && with_left.contains(name),
            worktree_missing: worktree
                .as_deref()
                .is_some_and(|folder| !Path::new(folder).exists()),
            worktree,
        });
    }
    Ok(branches)
}
