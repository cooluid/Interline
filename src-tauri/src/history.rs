//! The commit history of the current branch, read-only: pages of the log, the files a commit
//! changed, and both versions of one of those files.
//!
//! Like reading changes, this never runs programs the repository names: signatures are not
//! checked, and diffs only compare names, never through diff drivers or text conversions.

use crate::vcs::Repository;
use crate::workspace::{
    decode_copies, git, image_copy, read_blob, relative, resolve_lfs, Contents, Document, Images,
    MAX_IMAGE_BYTES,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

/// Separates fields and records in `git log --format` output.
const FIELD: char = '\u{1f}';
const RECORD: char = '\u{1e}';
/// At most this many commits are checked for being on no remote yet.
const UNPUSHED_LIMIT: &str = "1000";

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    /// Seconds since 1970.
    pub time: i64,
    pub subject: String,
    /// Branches and tags pointing at the commit, such as `main`, `origin/main`, `tag: v1`.
    pub refs: Vec<String>,
    /// On no remote yet: made here and not pushed.
    pub unpushed: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct LogPage {
    pub commits: Vec<Commit>,
    /// Whether older commits follow.
    pub more: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub old_path: Option<String>,
    /// A for added, M modified, D deleted, R renamed or copied.
    pub status: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct CommitDetails {
    /// The whole commit message.
    pub message: String,
    /// The parent the files are compared with: the first one, for a merge.
    pub parent: Option<String>,
    pub files: Vec<CommitFile>,
}

fn failed(action: &str, stderr: &[u8]) -> String {
    let detail = String::from_utf8_lossy(stderr).trim().to_owned();
    tr!(
        format!("{action}失败：{detail}"),
        format!("{action} failed: {detail}")
    )
}

/// A full commit id, so that nothing from the page can pass as an option or a revision range.
fn checked_hash(hash: &str) -> Result<&str, String> {
    if (hash.len() == 40 || hash.len() == 64) && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(hash)
    } else {
        Err(tr!("提交编号无效", "That isn't a commit id").into())
    }
}

fn has_commits(root: &Path) -> Result<bool, String> {
    Ok(git(root, &["rev-parse", "--verify", "--quiet", "HEAD"])?
        .status
        .success())
}

/// Commits made here and on no remote yet; empty when there are no remotes at all.
fn unpushed(root: &Path) -> Result<HashSet<String>, String> {
    let remotes = git(root, &["remote"])?;
    if String::from_utf8_lossy(&remotes.stdout).trim().is_empty() {
        return Ok(HashSet::new());
    }
    let out = git(
        root,
        &[
            "rev-list",
            "--max-count",
            UNPUSHED_LIMIT,
            "HEAD",
            "--not",
            "--remotes",
        ],
    )?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_owned)
        .collect())
}

/// The names in `%D`, without `HEAD` itself or remotes' `HEAD` pointers.
fn ref_names(decoration: &str) -> Vec<String> {
    decoration
        .split(", ")
        .map(|name| name.strip_prefix("HEAD -> ").unwrap_or(name))
        .filter(|name| !name.is_empty() && *name != "HEAD" && !name.ends_with("/HEAD"))
        .map(str::to_owned)
        .collect()
}

fn parse_log(raw: &str, unpushed: &HashSet<String>) -> Vec<Commit> {
    raw.split(RECORD)
        .map(|record| record.trim_start_matches('\n'))
        .filter(|record| !record.is_empty())
        .filter_map(|record| {
            let fields: Vec<&str> = record.splitn(8, FIELD).collect();
            let [hash, short, parents, author, email, time, refs, subject] = fields[..] else {
                return None;
            };
            Some(Commit {
                hash: hash.to_owned(),
                short: short.to_owned(),
                parents: parents.split_whitespace().map(str::to_owned).collect(),
                author: author.to_owned(),
                email: email.to_owned(),
                time: time.trim().parse().unwrap_or(0),
                subject: subject.to_owned(),
                refs: ref_names(refs),
                unpushed: unpushed.contains(hash),
            })
        })
        .collect()
}

/// A page of the current branch's history, newest first.
pub fn log(root: &Path, skip: usize, limit: usize) -> Result<LogPage, String> {
    if !has_commits(root)? {
        return Ok(LogPage {
            commits: Vec::new(),
            more: false,
        });
    }
    let format = format!(
        "--format=%H{FIELD}%h{FIELD}%P{FIELD}%an{FIELD}%ae{FIELD}%at{FIELD}%D{FIELD}%s{RECORD}"
    );
    let count = (limit + 1).to_string();
    let skip = skip.to_string();
    let out = git(
        root,
        &[
            "-c",
            "log.showSignature=false",
            "log",
            "--no-color",
            &format,
            "--max-count",
            &count,
            "--skip",
            &skip,
            "HEAD",
            "--",
        ],
    )?;
    if !out.status.success() {
        return Err(failed(
            tr!("读取提交历史", "Reading the history"),
            &out.stderr,
        ));
    }
    let mut commits = parse_log(&String::from_utf8_lossy(&out.stdout), &unpushed(root)?);
    let more = commits.len() > limit;
    commits.truncate(limit);
    Ok(LogPage { commits, more })
}

/// Parses `git diff-tree -z --name-status` output.
fn parse_files(raw: &[u8]) -> Vec<CommitFile> {
    let mut fields = raw
        .split(|&b| b == 0)
        .map(|field| String::from_utf8_lossy(field).into_owned());
    let mut files = Vec::new();
    while let Some(status) = fields.next() {
        if status.is_empty() {
            continue;
        }
        let kind = status.chars().next().unwrap_or('M');
        let Some(first) = fields.next() else { break };
        let file = match kind {
            'R' | 'C' => {
                let Some(second) = fields.next() else { break };
                CommitFile {
                    path: second,
                    old_path: Some(first),
                    status: "R".into(),
                }
            }
            'A' | 'D' => CommitFile {
                path: first,
                old_path: None,
                status: kind.to_string(),
            },
            // Modified, a changed type (a file became a link), or unmerged.
            _ => CommitFile {
                path: first,
                old_path: None,
                status: "M".into(),
            },
        };
        files.push(file);
    }
    files
}

/// A commit's message and the files it changed, compared with its first parent.
pub fn commit(root: &Path, hash: &str) -> Result<CommitDetails, String> {
    let hash = checked_hash(hash)?;
    let action = tr!("读取提交", "Reading the commit");
    let shown = git(
        root,
        &[
            "-c",
            "log.showSignature=false",
            "log",
            "--max-count=1",
            "--format=%P%x00%B",
            hash,
            "--",
        ],
    )?;
    if !shown.status.success() {
        return Err(failed(action, &shown.stderr));
    }
    let text = String::from_utf8_lossy(&shown.stdout).into_owned();
    let (parents, message) = text.split_once('\0').unwrap_or(("", &text));
    let parent = parents.split_whitespace().next().map(str::to_owned);
    let mut args = vec![
        "diff-tree",
        "-r",
        "-z",
        "--name-status",
        "-M",
        "--no-ext-diff",
    ];
    if parent.is_none() {
        args.push("--root");
    }
    args.push("--no-commit-id");
    if let Some(parent) = parent.as_deref() {
        args.push(parent);
    }
    args.push(hash);
    let out = git(root, &args)?;
    if !out.status.success() {
        return Err(failed(action, &out.stderr));
    }
    Ok(CommitDetails {
        message: message.trim_end().to_owned(),
        parent,
        files: parse_files(&out.stdout),
    })
}

/// Where one file of a commit is: its path then, its path in the parent, and that parent.
pub struct Version<'a> {
    pub deleted: bool,
    pub hash: &'a str,
    pub path: &'a str,
    pub old_path: Option<&'a str>,
    pub parent: Option<&'a str>,
}

impl Version<'_> {
    fn checked(&self) -> Result<(), String> {
        checked_hash(self.hash)?;
        if let Some(parent) = self.parent {
            checked_hash(parent)?;
        }
        relative(self.path)?;
        if let Some(old) = self.old_path {
            relative(old)?;
        }
        Ok(())
    }

    fn read(
        &self,
        root: &Path,
        repo: &Repository,
        limit: u64,
    ) -> Result<(Contents, Option<Contents>), String> {
        if let Repository::Svn(wc) = repo {
            return wc.copies(self, limit);
        }
        self.checked()?;
        // Files kept by Git LFS are shown as LFS stores them, where it has them here.
        let current = resolve_lfs(root, read_blob(root, self.hash, self.path, limit)?, limit);
        let base = match self.parent {
            Some(parent) => Some(resolve_lfs(
                root,
                read_blob(root, parent, self.old_path.unwrap_or(self.path), limit)?,
                limit,
            )),
            None => None,
        };
        Ok((current, base))
    }
}

/// A file as of a commit and as of its parent, decoded like a file in the work tree.
pub fn document(root: &Path, repo: &Repository, version: &Version) -> Result<Document, String> {
    let limit = crate::large_diff::limit(version.path);
    let (current, base) = version.read(root, repo, limit)?;
    let mut doc = decode_copies(current, base, None)?;
    if doc.too_large {
        doc.limit_mb = Some(limit / (1024 * 1024));
    }
    Ok(doc)
}

/// A picture as of a commit and as of its parent.
pub fn images(root: &Path, repo: &Repository, version: &Version) -> Result<Images, String> {
    let (current, base) = version.read(root, repo, MAX_IMAGE_BYTES)?;
    Ok(Images {
        stamp: version.hash.to_owned(),
        unchanged: false,
        current: image_copy(current),
        base: base.and_then(image_copy),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace;
    use std::fs;

    fn run(root: &Path, args: &[&str]) -> String {
        let out = workspace::command(root)
            .unwrap()
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    fn commit_all(root: &Path, message: &str) -> String {
        run(root, &["add", "-A"]);
        run(
            root,
            &[
                "-c",
                "user.name=Ada",
                "-c",
                "user.email=ada@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                message,
            ],
        );
        run(root, &["rev-parse", "HEAD"])
    }

    #[test]
    fn reads_the_history_in_pages_with_files_and_versions() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::workspace::real_path(dir.path());
        run(&root, &["init", "-q", "-b", "main"]);
        assert_eq!(
            log(&root, 0, 10).unwrap(),
            LogPage {
                commits: vec![],
                more: false
            }
        );

        fs::write(root.join("a.txt"), "one\n").unwrap();
        fs::write(root.join("old.txt"), "moving\n").unwrap();
        let first = commit_all(&root, "First\n\nWith a body.");
        fs::write(root.join("a.txt"), "two\n").unwrap();
        fs::rename(root.join("old.txt"), root.join("new.txt")).unwrap();
        fs::write(root.join("b.bin"), [0u8, 1, 2]).unwrap();
        let second = commit_all(&root, "Second");
        run(&root, &["tag", "v1"]);
        fs::remove_file(root.join("b.bin")).unwrap();
        let third = commit_all(&root, "Third");

        let page = log(&root, 0, 2).unwrap();
        assert!(page.more);
        assert_eq!(
            page.commits
                .iter()
                .map(|c| c.subject.as_str())
                .collect::<Vec<_>>(),
            ["Third", "Second"]
        );
        let top = &page.commits[0];
        assert_eq!(
            (top.hash.as_str(), top.author.as_str()),
            (third.as_str(), "Ada")
        );
        assert_eq!(top.refs, ["main"]);
        assert_eq!(page.commits[1].refs, ["tag: v1"]);
        assert_eq!(page.commits[1].parents, std::slice::from_ref(&first));
        // No remotes: nothing is marked as not pushed.
        assert!(!top.unpushed);
        let rest = log(&root, 2, 2).unwrap();
        assert!(!rest.more);
        assert_eq!(rest.commits[0].hash, first);

        let details = commit(&root, &second).unwrap();
        assert_eq!(details.parent.as_deref(), Some(first.as_str()));
        let mut files = details.files;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(
            files,
            [
                CommitFile {
                    path: "a.txt".into(),
                    old_path: None,
                    status: "M".into()
                },
                CommitFile {
                    path: "b.bin".into(),
                    old_path: None,
                    status: "A".into()
                },
                CommitFile {
                    path: "new.txt".into(),
                    old_path: Some("old.txt".into()),
                    status: "R".into()
                },
            ]
        );
        let root_commit = commit(&root, &first).unwrap();
        assert_eq!(root_commit.message, "First\n\nWith a body.");
        assert_eq!((root_commit.parent, root_commit.files.len()), (None, 2));

        let changed = document(
            &root,
            &Repository::Git,
            &Version {
                deleted: false,
                hash: &second,
                path: "a.txt",
                old_path: None,
                parent: Some(&first),
            },
        )
        .unwrap();
        assert_eq!(
            (changed.text.as_deref(), changed.base.as_deref()),
            (Some("two\n"), Some("one\n"))
        );
        let deleted = document(
            &root,
            &Repository::Git,
            &Version {
                deleted: false,
                hash: &third,
                path: "b.bin",
                old_path: None,
                parent: Some(&second),
            },
        )
        .unwrap();
        assert!(!deleted.exists && deleted.binary && deleted.base_size == Some(3));

        assert!(commit(&root, "HEAD").is_err());
        assert!(commit(&root, "--output=/tmp/x").is_err());
        assert!(document(
            &root,
            &Repository::Git,
            &Version {
                deleted: false,
                hash: &second,
                path: "../outside",
                old_path: None,
                parent: None
            }
        )
        .is_err());
    }

    #[test]
    fn marks_commits_on_no_remote_yet() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::workspace::real_path(dir.path());
        let remote = root.join("remote.git");
        let work = root.join("work");
        run(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        run(
            &root,
            &[
                "clone",
                "-q",
                remote.to_str().unwrap(),
                work.to_str().unwrap(),
            ],
        );
        fs::write(work.join("a.txt"), "a\n").unwrap();
        commit_all(&work, "Pushed");
        run(&work, &["push", "-q", "origin", "HEAD:main"]);
        fs::write(work.join("a.txt"), "b\n").unwrap();
        commit_all(&work, "Local");
        let page = log(&work, 0, 10).unwrap();
        let marks: Vec<_> = page
            .commits
            .iter()
            .map(|c| (c.subject.as_str(), c.unpushed))
            .collect();
        assert_eq!(marks, [("Local", true), ("Pushed", false)]);
    }
}
