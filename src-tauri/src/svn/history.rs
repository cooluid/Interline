//! Remote history of the checked-out path. Revision cursors are stable across new commits.
use super::{properties, xml, WorkingCopy};
use crate::history::{Commit, CommitDetails, CommitFile, LogPage, Version};
use crate::workspace::{relative, Contents};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

#[derive(Deserialize)]
struct Log {
    #[serde(default, rename = "logentry")]
    entries: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "@revision")]
    revision: u64,
    #[serde(default)]
    author: String,
    #[serde(default)]
    date: String,
    #[serde(default)]
    msg: String,
    paths: Option<Paths>,
}
#[derive(Deserialize)]
struct Paths {
    #[serde(default, rename = "path")]
    items: Vec<Changed>,
}
#[derive(Deserialize)]
struct Changed {
    #[serde(rename = "@action")]
    action: String,
    #[serde(rename = "@kind")]
    kind: Option<String>,
    #[serde(rename = "@copyfrom-path")]
    from: Option<String>,
    #[serde(rename = "$text")]
    path: String,
}

fn revision(hash: &str) -> Result<u64, String> {
    hash.strip_prefix('r')
        .and_then(|s| s.parse().ok())
        .filter(|r| *r > 0)
        .ok_or_else(|| tr!("SVN 版本号无效", "Invalid SVN revision").into())
}

impl WorkingCopy {
    fn remote(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        let mut cmd = super::command(self.root())?;
        cmd.args(args);
        let out = crate::repository::run_cancellable_as(
            cmd,
            None,
            &AtomicBool::new(false),
            Duration::from_secs(60),
            "SVN",
        )?;
        if !out.status.success() {
            return Err(super::explain(tr!("读取提交历史", "Reading history"), &out));
        }
        Ok(out.stdout)
    }

    pub fn log(&self, before: Option<&str>, limit: usize) -> Result<LogPage, String> {
        let start = match before {
            Some(hash) => (revision(hash)? - 1).to_string(),
            None => "HEAD".into(),
        };
        let mut log: Log = xml(&self.remote(&[
            "log",
            "--xml",
            "--stop-on-copy",
            "-r",
            &format!("{start}:0"),
            "--limit",
            &(limit + 1).to_string(),
            ".",
        ])?)?;
        log.entries.retain(|entry| entry.revision != 0);
        let more = log.entries.len() > limit;
        let commits = log
            .entries
            .into_iter()
            .take(limit)
            .map(|entry| {
                let hash = format!("r{}", entry.revision);
                let time = chrono::DateTime::parse_from_rfc3339(&entry.date)
                    .map(|date| date.timestamp())
                    .unwrap_or_default();
                let subject = entry.msg.lines().next().unwrap_or_default().to_owned();
                Commit {
                    short: hash.clone(),
                    refs: vec![hash.clone()],
                    hash,
                    parents: vec![],
                    author: entry.author,
                    email: String::new(),
                    time,
                    subject,
                    unpushed: false,
                }
            })
            .collect();
        Ok(LogPage { commits, more })
    }

    pub fn details(&self, hash: &str) -> Result<CommitDetails, String> {
        let rev = revision(hash)?;
        let log: Log = xml(&self.remote(&["log", "--xml", "-v", "-r", &rev.to_string(), "."])?)?;
        let entry = log
            .entries
            .into_iter()
            .next()
            .ok_or(tr!("找不到这个版本", "Revision not found"))?;
        // A commit can span unrelated projects. The log uses decoded, repository-absolute paths.
        let info = self.info()?;
        let prefix = percent_encoding::percent_decode_str(
            info.relative_url
                .trim_start_matches('^')
                .trim_end_matches('/'),
        )
        .decode_utf8_lossy();
        let local = |path: &str| -> Option<String> {
            let rest = path.strip_prefix(prefix.as_ref())?;
            if rest.is_empty() {
                return Some(".".into());
            }
            rest.strip_prefix('/').map(str::to_owned)
        };
        let mut files = BTreeMap::new();
        let mut copies = Vec::new();
        for item in entry.paths.into_iter().flat_map(|p| p.items) {
            let Some(mut path) = local(&item.path) else {
                continue;
            };
            let dir = item.kind.as_deref() == Some("dir");
            if dir {
                path.push('/');
            }
            if item.action == "A" && !dir {
                if let Some(from) = item.from.as_deref().and_then(local) {
                    copies.push((path.clone(), from));
                }
            }
            let status = match item.action.as_str() {
                "A" => "A",
                "D" => "D",
                _ => "M",
            };
            files.insert(
                path.clone(),
                CommitFile {
                    path,
                    old_path: None,
                    status: status.into(),
                },
            );
        }
        // SVN records a move as a copy and a deletion in the same revision.
        for (to, from) in copies {
            if files.get(&from).is_some_and(|f| f.status == "D") {
                files.remove(&from);
                let moved = files.get_mut(&to).unwrap();
                moved.status = "R".into();
                moved.old_path = Some(from);
            }
        }
        Ok(CommitDetails {
            message: entry.msg,
            parent: (rev > 1).then(|| format!("r{}", rev - 1)),
            files: files.into_values().collect(),
        })
    }

    fn historical(&self, hash: &str, path: &str, limit: u64) -> Result<Contents, String> {
        let rev = revision(hash)?;
        let mut url = url::Url::parse(&self.info()?.url).map_err(|e| e.to_string())?;
        if path != "./" {
            relative(path)?;
            url.path_segments_mut()
                .map_err(|_| tr!("仓库地址无效", "Invalid repository URL"))?
                .pop_if_empty()
                .extend(path.trim_end_matches('/').split('/'));
        }
        let target = format!("{url}@{rev}");
        if path.ends_with('/') {
            let data = self.remote(&["proplist", "--xml", "-v", &target])?;
            return Ok(Contents::Bytes(properties::render(&data)?.into_bytes()));
        }
        // Do not download a large binary just to find out that the editor cannot show it.
        #[derive(Deserialize)]
        struct Info {
            entry: Node,
        }
        #[derive(Deserialize)]
        struct Node {
            #[serde(rename = "@size")]
            size: Option<u64>,
        }
        let info: Info = xml(&self.remote(&["info", "--xml", &target])?)?;
        if let Some(size) = info.entry.size.filter(|n| *n > limit) {
            return Ok(Contents::TooLarge(size));
        }
        Ok(Contents::Bytes(self.remote(&["cat", &target])?))
    }

    pub fn copies(&self, v: &Version, limit: u64) -> Result<(Contents, Option<Contents>), String> {
        let current = || self.historical(v.hash, v.path, limit);
        let Some(parent) = v.parent else {
            return Ok((current()?, None));
        };
        let base = || self.historical(parent, v.old_path.unwrap_or(v.path), limit);
        if v.deleted {
            return Ok((Contents::Missing, Some(base()?)));
        }
        // The two revisions are independent. Each still checks the size before downloading.
        std::thread::scope(|scope| {
            let old = scope.spawn(base);
            let new = current();
            let previous = old
                .join()
                .map_err(|_| tr!("读取旧版本失败", "Couldn't read the previous revision"))?;
            Ok((new?, Some(previous?)))
        })
    }
}
