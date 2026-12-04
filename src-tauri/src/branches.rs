//! The repository's branches, read-only: local ones with how they stand against their
//! upstream, and remote-tracking ones. Switching is in `repository.rs`, with the other
//! operations the user starts.

use crate::workspace::git;
use serde::Serialize;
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
            "--format=%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:unix)%00%(contents:subject)",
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
    let mut branches = Branches {
        current,
        local: Vec::new(),
        remote: Vec::new(),
        truncated: false,
    };
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let fields: Vec<&str> = line.splitn(6, '\0').collect();
        let [full, name, upstream, track, time, subject] = fields[..] else {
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
        list.push(Branch {
            name: name.to_owned(),
            upstream: (!upstream.is_empty()).then(|| upstream.to_owned()),
            ahead,
            behind,
            gone,
            time: time.trim().parse().unwrap_or(0),
            subject: subject.to_owned(),
        });
    }
    Ok(branches)
}
