use crate::vcs::Vcs;
use crate::{search_path, svn, text};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::OnceLock;

/// Normal editor limit. Paged comparisons have their own size budget.
/// Keep in sync with `TEXT_LIMIT_MB` in `src/api.ts`.
pub const MAX_TEXT_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    #[serde(rename = "A")]
    Added,
    #[serde(rename = "M")]
    Modified,
    #[serde(rename = "D")]
    Deleted,
    #[serde(rename = "R")]
    Renamed,
    #[serde(rename = "U")]
    Conflicted,
    /// A separate repository, working copy or external. Never committed with this project.
    #[serde(rename = "N")]
    Nested,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub status: Status,
    pub old_path: Option<String>,
    /// Not under Subversion's version control yet: committing it adds it first. Such files
    /// start out of the next commit.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unversioned: bool,
    /// The folder whose schedule it shares, in a Subversion working copy: deleted, moved or
    /// copied as a whole, and committed or discarded with all its files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

impl Change {
    pub fn new(status: Status, old_path: Option<String>) -> Self {
        Self {
            status,
            old_path,
            unversioned: false,
            group: None,
        }
    }
}

/// Available destination (or reason it is unavailable) for a branch without an upstream.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Publication {
    Remote(String),
    Blocked(String),
}

pub fn publish_remote(raw: &[u8]) -> Result<String, &'static str> {
    let names = String::from_utf8_lossy(raw);
    let remotes: Vec<_> = names.lines().collect();
    match remotes.as_slice() {
        [] => Err(tr!(
            "还没有远程仓库，请先在终端用 git remote add 添加",
            "There's no remote yet. Add one in a terminal with git remote add."
        )),
        [only] => Ok((*only).to_owned()),
        _ if remotes.contains(&"origin") => Ok("origin".into()),
        _ => Err(tr!(
            "有多个远程仓库，请先在终端为当前分支设置上游",
            "There are several remotes. Set an upstream for the current branch in a terminal first."
        )),
    }
}

#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub branch: Option<String>,
    /// The tracked remote branch, such as `origin/main`.
    pub upstream: Option<String>,
    pub publication: Option<Publication>,
    /// Commits not yet pushed and not yet pulled, as of the last fetch.
    pub ahead: u32,
    pub behind: u32,
    pub changes: BTreeMap<String, Change>,
    /// When the repository last fetched, in milliseconds since 1970, by the app or not.
    #[serde(rename = "fetchedAt")]
    pub fetched_at: Option<u64>,
    /// Where a Subversion working copy points, in place of a branch.
    #[serde(rename = "workingCopy", skip_serializing_if = "Option::is_none")]
    pub working_copy: Option<svn::Info>,
    #[serde(
        rename = "changesTruncated",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub changes_truncated: bool,
}

fn parse_branch(header: &str, into: &mut Snapshot) {
    let (names, tracking) = match header.split_once(" [") {
        Some((names, rest)) => (names, rest.trim_end_matches(']')),
        None => (header, ""),
    };
    let initial = names
        .strip_prefix("No commits yet on ")
        .or_else(|| names.strip_prefix("Initial commit on "));
    if initial.is_some() {
        let reason = tr!(
            "先创建首次提交，再发布分支",
            "Make the first commit before publishing the branch"
        );
        into.publication = Some(Publication::Blocked(reason.into()));
    }
    let names = initial.unwrap_or(names);
    let (branch, upstream) = match names.split_once("...") {
        Some((branch, upstream)) => (branch, Some(upstream)),
        None => (names, None),
    };
    into.branch = Some(branch.to_owned());
    into.upstream = upstream.map(str::to_owned);
    for part in tracking.split(", ") {
        let count = |prefix| part.strip_prefix(prefix).and_then(|n| n.parse().ok());
        if let Some(n) = count("ahead ") {
            into.ahead = n;
        } else if let Some(n) = count("behind ") {
            into.behind = n;
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub large: Option<crate::large_diff::Summary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_mb: Option<u64>,
    pub text: Option<String>,
    pub base: Option<String>,
    pub exists: bool,
    pub binary: bool,
    pub too_large: bool,
    /// The path is a folder, such as a submodule or a nested repository.
    pub directory: bool,
    /// The work tree copy's encoding, as `encoding_rs` names it, when it was read as text.
    pub encoding: Option<String>,
    /// Whether the work tree copy starts with a byte order mark, which `text` leaves out.
    pub bom: bool,
    /// Sizes in bytes of the work tree copy and the committed copy, where there are such.
    pub size: Option<u64>,
    pub base_size: Option<u64>,
    /// Changes whenever either copy does; empty where that cannot be told cheaply.
    pub stamp: String,
    /// The stamp matched the caller's: the copies are left out, as nothing changed.
    pub unchanged: bool,
    /// A copy is kept by Git LFS, which does not have it on this machine.
    pub lfs: bool,
}

/// How a file's text is stored on disk.
#[derive(Deserialize, Debug, Clone)]
pub struct Stored {
    pub encoding: String,
    pub bom: bool,
}

pub struct Project {
    pub root: PathBuf,
    pub vcs: Option<Vcs>,
    pub warning: Option<String>,
}

/// Turns an I/O error into a message for the interface, prefixed with what was being attempted.
pub fn io_error(action: &str) -> impl Fn(io::Error) -> String + '_ {
    move |e| {
        use io::ErrorKind::*;
        let reason = match e.kind() {
            NotFound => tr!("文件或文件夹不存在", "the file or folder doesn't exist").to_owned(),
            PermissionDenied => tr!("没有访问权限", "permission denied").to_owned(),
            AlreadyExists => tr!("目标已存在", "the destination already exists").to_owned(),
            IsADirectory => tr!("目标是文件夹", "the destination is a folder").to_owned(),
            NotADirectory => {
                tr!("路径中有一段不是文件夹", "part of the path isn't a folder").to_owned()
            }
            StorageFull => tr!("磁盘空间不足", "there isn't enough disk space").to_owned(),
            ReadOnlyFilesystem => tr!("磁盘为只读", "the disk is read-only").to_owned(),
            ResourceBusy => tr!(
                "文件正被其他程序占用",
                "the file is in use by another program"
            )
            .to_owned(),
            _ => e.to_string(),
        };
        tr!(format!("{action}：{reason}"), format!("{action}: {reason}"))
    }
}

/// `/usr/bin/git` on macOS is only a stub that opens an installer prompt when the developer
/// tools are missing, so it is the last choice.
fn git_program() -> Option<&'static Path> {
    static GIT: OnceLock<Option<PathBuf>> = OnceLock::new();
    GIT.get_or_init(find_git).as_deref()
}

fn find_git() -> Option<PathBuf> {
    let name = if cfg!(windows) { "git.exe" } else { "git" };
    let mut dirs: Vec<PathBuf> = std::env::split_paths(search_path::get()).collect();
    if cfg!(target_os = "macos") {
        let stub = Path::new("/usr/bin");
        dirs.retain(|dir| dir != stub);
        if search_path::developer_tools() {
            dirs.push(stub.to_owned());
        }
    }
    if cfg!(windows) {
        dirs.push(PathBuf::from(r"C:\Program Files\Git\cmd"));
    }
    dirs.into_iter()
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// A Git command for `root`; arguments added by the caller follow the global options.
pub fn command(root: &Path) -> Result<Command, String> {
    let program = git_program().ok_or(tr!("未找到 Git", "Couldn't find Git"))?;
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
        .env("PATH", search_path::get())
        .env("LC_ALL", "C")
        // Git must never wait for input that the app cannot provide.
        .env("GIT_TERMINAL_PROMPT", "0")
        // Opening a folder must never run programs named by the repository's own config.
        .args(["-c", "core.fsmonitor=false"])
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(root);
    Ok(command)
}

pub fn git(root: &Path, args: &[&str]) -> Result<Output, String> {
    command(root)?
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(io_error(tr!("无法运行 Git", "Couldn't run Git")))
}

fn checked_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = git(root, args)?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = stderr.trim();
        Err(tr!(
            format!("Git 命令失败：{detail}"),
            format!("Git command failed: {detail}")
        ))
    }
}

/// The nearest folder at or above `folder` that holds version control metadata, and which.
/// At the same level, Git wins.
fn nearest_metadata(folder: &Path) -> Option<(Vcs, &Path)> {
    folder.ancestors().find_map(|dir| {
        if dir.join(".git").exists() {
            Some((Vcs::Git, dir))
        } else if svn_metadata(&dir.join(".svn")) {
            Some((Vcs::Svn, dir))
        } else {
            None
        }
    })
}

pub fn project(path: &str) -> Result<Project, String> {
    let folder = fs::canonicalize(path)
        .map_err(io_error(tr!("无法打开文件夹", "Couldn't open the folder")))?;
    if !folder.is_dir() {
        return Err(tr!("请选择项目文件夹", "Choose a project folder").into());
    }
    let plain = |warning: Option<String>| Project {
        root: folder.clone(),
        vcs: None,
        warning,
    };
    let metadata = nearest_metadata(&folder);
    if let Some((Vcs::Svn, holder)) = metadata {
        if let Some(warning) = svn::unavailable() {
            return Ok(plain(Some(warning)));
        }
        return Ok(match svn::working_copy_root(holder) {
            Ok(root) => Project {
                root,
                vcs: Some(Vcs::Svn),
                warning: None,
            },
            Err(detail) => plain(Some(tr!(
                format!("SVN 无法读取这个工作副本，已按普通文件夹打开。{detail}"),
                format!("SVN can't read this working copy, so it was opened as a plain folder. {detail}")
            ))),
        });
    }
    if git_program().is_none() {
        let warning = metadata.is_some().then(|| {
            tr!(
                "未找到 Git，已按普通文件夹打开。安装 Git 后重新打开即可查看改动。",
                "Git wasn't found, so the folder was opened as a plain folder. Install Git and open it again to see changes."
            )
            .into()
        });
        return Ok(plain(warning));
    }
    let out = git(&folder, &["rev-parse", "--show-toplevel"])?;
    if !out.status.success() {
        let warning = metadata.is_some().then(|| {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let detail = stderr.trim();
            tr!(
                format!("Git 无法读取这个仓库，已按普通文件夹打开：{detail}"),
                format!(
                    "Git can't read this repository, so it was opened as a plain folder: {detail}"
                )
            )
        });
        return Ok(plain(warning));
    }
    let root = String::from_utf8(out.stdout).map_err(|_| {
        tr!(
            "仓库路径不是有效的 UTF-8",
            "The repository path isn't valid UTF-8"
        )
    })?;
    Ok(Project {
        root: PathBuf::from(root.trim_end_matches(['\r', '\n'])),
        vcs: Some(Vcs::Git),
        warning: None,
    })
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// What to open for a file or folder from the Finder: the project, and the file to show in it,
/// by its path in the project. A file opens the repository it is in, or its folder when it is
/// in none; a folder opens as a project of its own.
pub fn locate(path: &Path) -> Result<(PathBuf, Option<String>), String> {
    let target =
        fs::canonicalize(path).map_err(io_error(tr!("无法打开文件", "Couldn't open the file")))?;
    if target.is_dir() {
        return Ok((project(&target.to_string_lossy())?.root, None));
    }
    let folder = target.parent().unwrap_or(&target);
    let root = project(&folder.to_string_lossy())?.root;
    let file = target.strip_prefix(&root).ok().map(|relative| {
        relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/")
    });
    Ok((root, file))
}

/// A temporary folder's real path for tests, as `fs::canonicalize` gives it but without the
/// `\\?\` prefix it adds on Windows: Git can't take such a path as an argument (`git init`,
/// a remote's URL, `git worktree add`).
#[cfg(test)]
pub(crate) fn real_path(path: &Path) -> PathBuf {
    let path = fs::canonicalize(path).unwrap();
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(local) if !local.starts_with("UNC") => PathBuf::from(local),
        _ => path,
    }
}

/// Filter drivers can run during `git status`. Only drivers from the user's own global or
/// system config (such as Git LFS) are trusted; those defined by the repository are disabled.
pub(crate) fn untrusted_filters(root: &Path) -> Result<Vec<String>, String> {
    let out = git(
        root,
        &["config", "--show-scope", "-z", "--get-regexp", r"^filter\."],
    )?;
    // Exit code 1 only means that no filter is configured.
    if !out.status.success() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    let mut fields = out.stdout.split(|&b| b == 0);
    while let (Some(scope), Some(entry)) = (fields.next(), fields.next()) {
        if scope != b"local" && scope != b"worktree" {
            continue;
        }
        let entry = String::from_utf8_lossy(entry);
        let key = entry.split('\n').next().unwrap_or_default();
        if let Some(name) = key
            .strip_prefix("filter.")
            .and_then(|rest| rest.rsplit_once('.'))
            .map(|(name, _)| name.to_owned())
        {
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    Ok(names)
}

pub fn parse_status(raw: &[u8]) -> Snapshot {
    let mut result = Snapshot::default();
    let mut rows = raw.split(|&byte| byte == 0).filter(|row| !row.is_empty());
    while let Some(row) = rows.next() {
        if let Some(header) = row.strip_prefix(b"## ") {
            parse_branch(&String::from_utf8_lossy(header), &mut result);
            continue;
        }
        if row.len() < 4 {
            continue;
        }
        let xy = &row[..2];
        // With -z, a rename or copy is followed by a separate entry holding the source path.
        let old_path = if xy.contains(&b'R') || xy.contains(&b'C') {
            rows.next()
                .filter(|_| !(xy.contains(&b'C') && xy.contains(&b'D')))
                .map(|s| String::from_utf8_lossy(s).into_owned())
        } else {
            None
        };
        let path = String::from_utf8_lossy(&row[3..]).into_owned();
        // With -uall, the only untracked entries listed as folders are nested repositories.
        if xy == b"??" {
            if let Some(folder) = path.strip_suffix('/') {
                let change = Change::new(Status::Nested, None);
                result.changes.insert(folder.to_owned(), change);
                continue;
            }
        }
        let status = if xy.contains(&b'U') || xy == b"AA" || xy == b"DD" {
            Status::Conflicted
        } else if xy.contains(&b'D') {
            Status::Deleted
        } else if xy.contains(&b'R') {
            Status::Renamed
        } else if xy == b"??" || xy.contains(&b'A') || xy.contains(&b'C') {
            Status::Added
        } else {
            Status::Modified
        };
        result.changes.insert(path, Change::new(status, old_path));
    }
    result
}

pub(crate) fn filter_overrides(filters: &[String]) -> Vec<String> {
    filters
        .iter()
        .flat_map(|name| {
            ["clean=", "smudge=", "process=", "required=false"]
                .map(|setting| format!("filter.{name}.{setting}"))
        })
        .flat_map(|setting| ["-c".to_owned(), setting])
        .collect()
}

pub fn git_snapshot(root: &Path) -> Result<Snapshot, String> {
    let overrides = filter_overrides(&untrusted_filters(root)?);
    let mut args: Vec<&str> = overrides.iter().map(String::as_str).collect();
    // Submodules are listed when their commit changes; looking inside them would run Git
    // with the submodule's own config.
    args.extend([
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "-uall",
        "--ignore-submodules=dirty",
    ]);
    let mut snapshot = parse_status(&checked_git(root, &args)?);
    if snapshot.upstream.is_none()
        && snapshot.publication.is_none()
        && snapshot
            .branch
            .as_deref()
            .is_some_and(|name| name != "HEAD (no branch)")
    {
        let names = checked_git(root, &["remote"])?;
        snapshot.publication = Some(match publish_remote(&names) {
            Ok(remote) => Publication::Remote(remote),
            Err(reason) => Publication::Blocked(reason.into()),
        });
    }
    snapshot.fetched_at = fetch_time(root);
    Ok(snapshot)
}

/// The repository's Git folder: `.git`, or where a `.git` file (worktree, submodule) points.
fn git_folder(root: &Path) -> Option<PathBuf> {
    let dot = root.join(".git");
    if dot.is_dir() {
        return Some(dot);
    }
    let link = fs::read_to_string(&dot).ok()?;
    let target = link.strip_prefix("gitdir:")?.trim();
    Some(root.join(target))
}

/// Git truncates FETCH_HEAD before contacting the remote. An empty file can mean
/// an in-progress or failed download, not a refreshed tracking ref.
fn fetch_time(root: &Path) -> Option<u64> {
    let head = fs::metadata(git_folder(root)?.join("FETCH_HEAD")).ok()?;
    if head.len() == 0 {
        return None;
    }
    let modified = head.modified().ok()?;
    let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    u64::try_from(since.as_millis()).ok()
}

/// At most this many files are listed for a folder that is not a Git repository, so that
/// opening a home folder or a whole disk stays quick. Keep in sync with `FILE_LIST_LIMIT` in
/// `src/api.ts`.
pub const MAX_LISTED_FILES: usize = 50_000;

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct FileListing {
    /// Direct child working copies of a plain folder. Identify them during the walk,
    /// without starting one svn process per project.
    #[serde(rename = "svnRoots", skip_serializing_if = "Vec::is_empty")]
    pub svn_roots: Vec<String>,
    pub paths: Vec<String>,
    /// Set when the folder holds more files than were listed.
    pub truncated: bool,
}

pub fn git_files(root: &Path) -> Result<FileListing, String> {
    let out = checked_git(
        root,
        // Tracked files only: finding the untracked ones walks the whole folder, which
        // `git status` already does for the changes, and the interface adds them from there.
        &["ls-files", "--cached", "-z"],
    )?;
    let paths = out
        .split(|&b| b == 0)
        .filter(|r| !r.is_empty())
        .map(|r| {
            let path = String::from_utf8_lossy(r);
            path.strip_suffix('/').unwrap_or(&path).to_owned()
        })
        .collect();
    Ok(FileListing {
        svn_roots: Vec::new(),
        paths,
        truncated: false,
    })
}

pub fn plain_files(root: &Path) -> FileListing {
    walk_files(root, MAX_LISTED_FILES)
}

/// Lists a plain folder the way Git lists untracked files: hidden files count, `.gitignore`
/// rules apply, `.ignore` files do not, and version-control metadata is left out.
fn walk_files(root: &Path, limit: usize) -> FileListing {
    const METADATA: [&str; 3] = [".git", ".hg", ".svn"];
    let mut walker = ignore::WalkBuilder::new(root);
    walker
        .hidden(false)
        .ignore(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0
                || !entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| METADATA.contains(&name))
        });
    let mut paths = Vec::new();
    let mut svn_roots = Vec::new();
    for item in walker.build().filter_map(Result::ok) {
        if item.depth() == 1
            && item.file_type().is_some_and(|t| t.is_dir())
            && svn_metadata(&item.path().join(".svn"))
        {
            svn_roots.push(item.file_name().to_string_lossy().into_owned());
        }
        if !item.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if paths.len() == limit {
            return FileListing {
                svn_roots,
                paths,
                truncated: true,
            };
        }
        if let Ok(path) = item.path().strip_prefix(root) {
            paths.push(
                path.to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/"),
            );
        }
    }
    FileListing {
        svn_roots,
        paths,
        truncated: false,
    }
}

/// A project-relative path made only of normal components, outside `.git`.
pub fn relative(path: &str) -> Result<&Path, String> {
    let parsed = Path::new(path);
    let valid = !path.is_empty()
        && parsed.components().all(|p| match p {
            Component::Normal(name) => !name.eq_ignore_ascii_case(".git"),
            _ => false,
        });
    if valid {
        Ok(parsed)
    } else {
        Err(invalid_path().into())
    }
}

fn invalid_path() -> &'static str {
    tr!("文件路径无效", "Invalid file path")
}

pub fn local_path(root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let full = root.join(relative(relative_path)?);
    // Refuse links here so edits never follow a path outside the chosen project.
    let mut ancestor = Some(full.as_path());
    while let Some(p) = ancestor {
        if p == root {
            break;
        }
        if p.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
            || svn_metadata(p)
            || fs::symlink_metadata(p).is_ok_and(|m| m.is_symlink())
        {
            return Err(tr!(
                "此路径不支持文本编辑",
                "Text editing isn't supported for this path"
            )
            .into());
        }
        ancestor = p.parent();
    }
    Ok(full)
}

/// Whether `folder` is a Subversion working copy's own `.svn` folder. A folder of that name
/// that holds no working copy database, in a Git repository say, is an ordinary folder.
fn svn_metadata(folder: &Path) -> bool {
    folder
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(".svn"))
        && (folder.join("wc.db").is_file() || folder.join("entries").is_file())
}

pub(crate) enum Contents {
    Missing,
    Directory,
    /// Over the size limit, with its size.
    TooLarge(u64),
    /// Kept by Git LFS, which does not have it on this machine; its size, as LFS records it.
    Unavailable(u64),
    Bytes(Vec<u8>),
}

/// A Git LFS pointer, committed in place of a file that LFS keeps by its SHA-256.
struct LfsPointer {
    oid: String,
    size: u64,
}

fn lfs_pointer(bytes: &[u8]) -> Option<LfsPointer> {
    // Pointers are small text files that start with the spec version.
    if bytes.len() >= 1024 {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines();
    let version = lines.next()?;
    if !version.starts_with("version https://git-lfs.github.com/spec/")
        && !version.starts_with("version https://hawser.github.com/spec/")
    {
        return None;
    }
    let (mut oid, mut size) = (None, None);
    for line in lines {
        if let Some(hash) = line.strip_prefix("oid sha256:") {
            if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                oid = Some(hash.to_ascii_lowercase());
            }
        } else if let Some(count) = line.strip_prefix("size ") {
            size = count.trim().parse().ok();
        }
    }
    Some(LfsPointer {
        oid: oid?,
        size: size?,
    })
}

pub(crate) fn is_lfs_pointer(contents: &Contents) -> bool {
    matches!(contents, Contents::Bytes(bytes) if lfs_pointer(bytes).is_some())
}

/// The Git folder shared by all worktrees, where LFS keeps its objects.
fn common_git_folder(root: &Path) -> Option<PathBuf> {
    let folder = git_folder(root)?;
    Some(match fs::read_to_string(folder.join("commondir")) {
        Ok(common) => folder.join(common.trim()),
        Err(_) => folder,
    })
}

/// A committed copy that is a Git LFS pointer, replaced by the content LFS keeps on this
/// machine, or marked unavailable when it has none. Nothing is downloaded and nothing runs:
/// only LFS's own local store is read.
pub(crate) fn resolve_lfs(root: &Path, contents: Contents, limit: u64) -> Contents {
    let Contents::Bytes(bytes) = &contents else {
        return contents;
    };
    let Some(pointer) = lfs_pointer(bytes) else {
        return contents;
    };
    let object = common_git_folder(root).map(|git| {
        git.join("lfs/objects")
            .join(&pointer.oid[0..2])
            .join(&pointer.oid[2..4])
            .join(&pointer.oid)
    });
    // An object of another size is still being downloaded, or damaged.
    let stored = object.filter(|path| {
        fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == pointer.size)
    });
    match stored {
        Some(_) if pointer.size > limit => Contents::TooLarge(pointer.size),
        Some(path) => fs::read(path)
            .map(Contents::Bytes)
            .unwrap_or(Contents::Unavailable(pointer.size)),
        None => Contents::Unavailable(pointer.size),
    }
}

fn read_work_tree(target: &Path, limit: u64) -> Result<Contents, String> {
    let missing = |e: &io::Error| e.kind() == io::ErrorKind::NotFound;
    let failed = io_error(tr!("无法读取文件", "Couldn't read the file"));
    let size = match fs::metadata(target) {
        Ok(meta) if meta.is_dir() => return Ok(Contents::Directory),
        Ok(meta) => meta.len(),
        Err(e) if missing(&e) => return Ok(Contents::Missing),
        Err(e) => return Err(failed(e)),
    };
    if size > limit {
        return Ok(Contents::TooLarge(size));
    }
    match fs::read(target) {
        Ok(bytes) => Ok(Contents::Bytes(bytes)),
        Err(e) if missing(&e) => Ok(Contents::Missing),
        Err(e) => Err(failed(e)),
    }
}

/// Reads the committed copy of `path` with one Git process: `cat-file --batch` gives the
/// size before the content, so a copy over the limit is not read at all.
fn read_head(root: &Path, path: &str, limit: u64) -> Result<Contents, String> {
    read_blob(root, "HEAD", path, limit)
}

/// Reads `path` as of `revision` (`HEAD`, or a commit id) with one Git process.
pub(crate) fn read_blob(
    root: &Path,
    revision: &str,
    path: &str,
    limit: u64,
) -> Result<Contents, String> {
    // The batch protocol is line based; a name with a line break takes two processes.
    if path.contains('\n') {
        return read_blob_by_name(root, revision, path, limit);
    }
    let failed = io_error(tr!("无法读取 Git 原文", "Couldn't read the committed copy"));
    let mut child = command(root)?
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(io_error(tr!("无法运行 Git", "Couldn't run Git")))?;
    let read = (|| {
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| failed(io::ErrorKind::BrokenPipe.into()))?;
        input
            .write_all(format!("{revision}:{path}\n").as_bytes())
            .map_err(&failed)?;
        // Closing the input lets Git exit after this one object.
        drop(input);
        let mut output = BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| failed(io::ErrorKind::BrokenPipe.into()))?,
        );
        let mut header = String::new();
        output.read_line(&mut header).map_err(&failed)?;
        // "<id> blob <size>" for a file; "<name> missing" otherwise, and another type for a
        // folder or a submodule.
        let fields: Vec<&str> = header.split_whitespace().collect();
        let [_, "blob", size] = fields.as_slice() else {
            return Ok(Contents::Missing);
        };
        let size: u64 = size.parse().map_err(|_| {
            tr!(
                "无法读取 Git 原文大小",
                "Couldn't read the size of the committed copy"
            )
        })?;
        if size > limit {
            return Ok(Contents::TooLarge(size));
        }
        let mut bytes = Vec::with_capacity(size as usize);
        output.take(size).read_to_end(&mut bytes).map_err(&failed)?;
        if bytes.len() as u64 != size {
            return Err(tr!("Git 原文读取不完整", "The committed copy was cut short").into());
        }
        Ok(Contents::Bytes(bytes))
    })();
    // Git may still be writing a copy that was too large to read.
    let _ = child.kill();
    let _ = child.wait();
    read
}

fn read_blob_by_name(
    root: &Path,
    revision: &str,
    path: &str,
    limit: u64,
) -> Result<Contents, String> {
    let spec = format!("{revision}:{path}");
    let size = git(root, &["cat-file", "-s", &spec])?;
    if !size.status.success() {
        return Ok(Contents::Missing);
    }
    let size: u64 = String::from_utf8_lossy(&size.stdout)
        .trim()
        .parse()
        .map_err(|_| {
            tr!(
                "无法读取 Git 原文大小",
                "Couldn't read the size of the committed copy"
            )
        })?;
    if size > limit {
        return Ok(Contents::TooLarge(size));
    }
    Ok(Contents::Bytes(checked_git(
        root,
        &["cat-file", "blob", &spec],
    )?))
}

/// Shows a project file in the system file manager: selected in the Finder or Explorer, or
/// its folder opened elsewhere. Nothing is opened or run.
pub fn reveal(root: &Path, path: &str) -> Result<(), String> {
    let target = local_path(root, path)?;
    if fs::symlink_metadata(&target).is_err() {
        return Err(tr!("这个文件已经不在了", "The file is no longer there").into());
    }
    let failed = io_error(tr!(
        "无法在文件管理器中显示",
        "Couldn't show it in the file manager"
    ));
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&target)
            .status()
            .map_err(failed)?;
        if !status.success() {
            return Err(tr!("访达没能显示这个文件", "The Finder couldn't show this file").into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Native separators, and quotes for names with spaces; Windows paths have no quotes.
        let native: PathBuf = target.components().collect();
        let mut select = std::ffi::OsString::from("/select,\"");
        select.push(&native);
        select.push("\"");
        // Explorer reports failure even when it shows the file, so its status is not checked.
        Command::new("explorer")
            .raw_arg(select)
            .status()
            .map_err(failed)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let folder = target.parent().unwrap_or(root);
        Command::new("xdg-open")
            .arg(folder)
            .status()
            .map_err(failed)?;
    }
    Ok(())
}

/// Pictures larger than this are not shown. Keep in sync with `IMAGE_LIMIT_MB` in
/// `src/api.ts`.
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// One copy of a picture: its bytes in base64, or none when over the size limit.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct ImageCopy {
    pub data: Option<String>,
    pub bytes: u64,
    /// Kept by Git LFS and not on this machine, rather than too large.
    pub lfs: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Images {
    /// Tells whether either copy changed since it was last read.
    pub stamp: String,
    /// Set when the stamp matches the one the caller has; the copies are then left out.
    pub unchanged: bool,
    /// The copy on disk, if there is one.
    pub current: Option<ImageCopy>,
    /// The committed copy of `base_path`, when asked for and there is one.
    pub base: Option<ImageCopy>,
}

pub(crate) fn image_copy(contents: Contents) -> Option<ImageCopy> {
    use base64::Engine;
    match contents {
        Contents::Missing | Contents::Directory => None,
        Contents::TooLarge(bytes) => Some(ImageCopy {
            data: None,
            bytes,
            lfs: false,
        }),
        Contents::Unavailable(bytes) => Some(ImageCopy {
            data: None,
            bytes,
            lfs: true,
        }),
        Contents::Bytes(bytes) => Some(ImageCopy {
            data: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
            bytes: bytes.len() as u64,
            lfs: false,
        }),
    }
}

/// Reads a picture and its committed copy, unless neither changed since `known` (an earlier
/// result's stamp): pictures are re-read on every refresh, and can be large.
pub fn images(
    root: &Path,
    vcs: Option<Vcs>,
    path: &str,
    base_path: Option<&str>,
    known: Option<&str>,
) -> Result<Images, String> {
    let target = local_path(root, path)?;
    let stamp = copies_stamp(root, vcs, &target, base_path)?;
    if known == Some(stamp.as_str()) {
        return Ok(Images {
            stamp,
            unchanged: true,
            current: None,
            base: None,
        });
    }
    let current = read_work_tree(&target, MAX_IMAGE_BYTES)?;
    let base = match base_path {
        Some(old) if !stamp.ends_with("|-") => {
            committed_copy(root, vcs, old, &current, MAX_IMAGE_BYTES)?
        }
        _ => None,
    };
    Ok(Images {
        stamp,
        unchanged: false,
        current: image_copy(current),
        base: base.and_then(image_copy),
    })
}

/// Reads a file and its committed copy, from the version control `vcs`. `encoding` names
/// the encoding to read them in; without it, the encoding is recognised.
pub fn document(
    root: &Path,
    vcs: Option<Vcs>,
    path: &str,
    base_path: Option<&str>,
    encoding: Option<&str>,
    known: Option<&str>,
) -> Result<Document, String> {
    let target = local_path(root, path)?;
    let chosen = encoding.map(text::named).transpose()?;
    let stamp = format!(
        "{}|{}",
        copies_stamp(root, vcs, &target, base_path)?,
        encoding.unwrap_or("")
    );
    if known == Some(stamp.as_str()) {
        let mut doc = decode_copies(Contents::Missing, None, None)?;
        doc.stamp = stamp;
        doc.unchanged = true;
        return Ok(doc);
    }
    let limit = if vcs.is_some() {
        crate::large_diff::limit(path)
    } else {
        MAX_TEXT_BYTES
    };
    let current = read_work_tree(&target, limit)?;
    // A submodule's or nested repository's own contents are not shown.
    let base = match base_path {
        Some(old) if !matches!(current, Contents::Directory) => {
            local_path(root, old)?;
            committed_copy(root, vcs, old, &current, limit)?
        }
        _ => None,
    };
    let mut doc = decode_copies(current, base, chosen)?;
    if doc.too_large {
        doc.limit_mb = Some(limit / (1024 * 1024));
    }
    doc.stamp = stamp;
    Ok(doc)
}

/// The committed copy of `path`. In Git, a Git LFS pointer is replaced by its content,
/// unless the work tree copy is itself a pointer (LFS is not set up here): then pointers are
/// compared. A plain folder has no committed copies.
fn committed_copy(
    root: &Path,
    vcs: Option<Vcs>,
    path: &str,
    current: &Contents,
    limit: u64,
) -> Result<Option<Contents>, String> {
    let committed = match vcs {
        Some(Vcs::Git) => read_head(root, path, limit)?,
        Some(Vcs::Svn) => return svn::read_base(root, path, limit).map(Some),
        None => return Ok(None),
    };
    Ok(Some(if is_lfs_pointer(current) {
        committed
    } else {
        resolve_lfs(root, committed, limit)
    }))
}

/// What tells whether a file or its committed copy changed, without reading either: the
/// file's size and modification time, and the committed copy's object id (in Subversion, its
/// checksum).
fn copies_stamp(
    root: &Path,
    vcs: Option<Vcs>,
    target: &Path,
    base_path: Option<&str>,
) -> Result<String, String> {
    let disk = match fs::metadata(target) {
        Ok(meta) if meta.is_file() => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_nanos());
            format!("{}:{modified}", meta.len())
        }
        Ok(meta) if meta.is_dir() => "dir".to_owned(),
        _ => "-".to_owned(),
    };
    let committed = match (base_path, vcs) {
        (Some(old), Some(Vcs::Svn)) => {
            local_path(root, old)?;
            svn::base_stamp(root, old)?
        }
        (Some(old), Some(Vcs::Git)) => {
            local_path(root, old)?;
            let out = git(
                root,
                &["rev-parse", "--verify", "--quiet", &format!("HEAD:{old}")],
            )?;
            if out.status.success() {
                String::from_utf8_lossy(&out.stdout).trim().to_owned()
            } else {
                "-".to_owned()
            }
        }
        _ => "-".to_owned(),
    };
    Ok(format!("{disk}|{committed}"))
}

/// Decodes a file's current copy and, when given, the copy it is compared with. `chosen`
/// names the encoding to read them in; without it, the encoding is recognised.
pub(crate) fn decode_copies(
    current: Contents,
    base: Option<Contents>,
    chosen: Option<&'static encoding_rs::Encoding>,
) -> Result<Document, String> {
    let mut doc = Document {
        large: None,
        limit_mb: None,
        text: None,
        base: None,
        exists: true,
        binary: false,
        too_large: false,
        directory: false,
        encoding: None,
        bom: false,
        size: None,
        base_size: None,
        stamp: String::new(),
        unchanged: false,
        lfs: false,
    };
    let mut found = None;
    match current {
        Contents::Missing => doc.exists = false,
        Contents::Directory => doc.directory = true,
        Contents::TooLarge(size) => {
            doc.too_large = true;
            doc.size = Some(size);
        }
        Contents::Unavailable(size) => {
            doc.lfs = true;
            doc.size = Some(size);
        }
        Contents::Bytes(bytes) => {
            doc.size = Some(bytes.len() as u64);
            match text::decode(&bytes, chosen, None) {
                Some(decoded) => {
                    found = Some(decoded.encoding);
                    doc.encoding = Some(decoded.encoding.name().to_owned());
                    doc.bom = decoded.bom;
                    doc.text = Some(decoded.text);
                }
                None => match chosen {
                    Some(encoding) => {
                        let name = encoding.name();
                        return Err(tr!(
                        format!("这个文件不是有效的 {name} 文本，没有改用这个编码打开"),
                        format!("This file isn't valid {name} text, so it wasn't reopened in that encoding")
                    ));
                    }
                    None => doc.binary = true,
                },
            }
        }
    }
    if doc.directory {
        return Ok(doc);
    }
    if let Some(base) = base {
        match base {
            Contents::Missing | Contents::Directory => {}
            Contents::TooLarge(size) => {
                doc.too_large = true;
                doc.base_size = Some(size);
            }
            Contents::Unavailable(size) => {
                doc.lfs = true;
                doc.base_size = Some(size);
            }
            Contents::Bytes(bytes) => {
                doc.base_size = Some(bytes.len() as u64);
                // The committed copy usually has the work tree copy's encoding.
                let decoded = chosen
                    .and_then(|encoding| text::decode(&bytes, Some(encoding), None))
                    .or_else(|| text::decode(&bytes, None, found));
                doc.binary |= decoded.is_none();
                doc.base = decoded.map(|decoded| decoded.text);
            }
        }
    }
    if doc.too_large {
        doc.text = None;
        doc.base = None;
    }
    Ok(doc)
}

/// Writes `after` over a file that must still hold `before`, as it was read (`stored`).
/// `save_as` changes how the file is stored; without it the file keeps its encoding.
pub fn save(
    root: &Path,
    path: &str,
    before: &str,
    after: &str,
    stored: &Stored,
    save_as: Option<&Stored>,
) -> Result<(), String> {
    let target = local_path(root, path)?;
    let failed = io_error(tr!("无法保存文件", "Couldn't save the file"));
    let read_as = text::named(&stored.encoding)?;
    let write = save_as.unwrap_or(stored);
    let write_as = text::named(&write.encoding)?;
    // Compare bytes, not text: the file on disk must be exactly what was loaded.
    let loaded = text::encode(before, read_as, stored.bom).ok();
    if loaded.as_deref() != Some(fs::read(&target).map_err(&failed)?.as_slice()) {
        return Err(tr!(
            "磁盘上的文件已变化。请先复制需要保留的编辑，再重新载入文件。",
            "The file has changed on disk. Copy any edits you want to keep, then reload the file."
        )
        .into());
    }
    let bytes = text::encode(after, write_as, write.bom).map_err(|character| {
        let name = write_as.name();
        tr!(
            format!("“{character}”无法用 {name} 编码保存。可以删掉这个字符，或在状态栏的编码菜单里把文件转成 UTF-8。"),
            format!("\"{character}\" can't be saved in the {name} encoding. Delete the character, or convert the file to UTF-8 from the encoding menu in the status bar.")
        )
    })?;
    let permissions = fs::metadata(&target).map_err(&failed)?.permissions();
    let parent = target.parent().ok_or_else(invalid_path)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(&failed)?;
    temp.write_all(&bytes).map_err(&failed)?;
    temp.as_file()
        .set_permissions(permissions)
        .map_err(&failed)?;
    temp.as_file().sync_all().map_err(&failed)?;
    temp.persist(&target).map_err(|e| failed(e.error))?;
    Ok(())
}

/// Makes an empty file, and any folders that lead to it. Never replaces what is there.
pub fn create(root: &Path, path: &str) -> Result<(), String> {
    let target = local_path(root, path)?;
    let failed = io_error(tr!("无法新建文件", "Couldn't create the file"));
    let parent = target.parent().ok_or_else(invalid_path)?;
    if let Err(e) = fs::create_dir_all(parent) {
        // A file where a folder should be gets named, rather than "part of the path isn't a folder".
        let file = parent
            .ancestors()
            .take_while(|p| *p != root)
            .find(|p| p.is_file())
            .and_then(|p| p.strip_prefix(root).ok());
        return Err(match file {
            Some(file) => {
                let name = file
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/");
                tr!(
                    format!("“{name}”是文件，不是文件夹"),
                    format!("“{name}” is a file, not a folder")
                )
            }
            None => failed(e),
        });
    }
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
    {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(tr!(
            format!("已经有名为“{path}”的文件或文件夹"),
            format!("A file or folder named “{path}” already exists")
        )),
        Err(e) => Err(failed(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIT: Option<Vcs> = Some(Vcs::Git);

    fn changes(snapshot: &Snapshot) -> Vec<(&str, Status, Option<&str>)> {
        snapshot
            .changes
            .iter()
            .map(|(path, c)| (path.as_str(), c.status, c.old_path.as_deref()))
            .collect()
    }

    #[test]
    fn publish_destination_matches_the_network_operation() {
        assert_eq!(publish_remote(b"team\n"), Ok("team".into()));
        assert_eq!(publish_remote(b"fork\norigin\n"), Ok("origin".into()));
        assert!(publish_remote(b"fork\nteam\n").is_err());
        assert!(matches!(
            parse_status(b"## No commits yet on main\0").publication,
            Some(Publication::Blocked(_))
        ));
    }

    #[test]
    fn parses_branch_headers() {
        let cases: [(&[u8], &str); 4] = [
            (b"## main...origin/main [ahead 1]\0", "main"),
            (b"## feature/x\0", "feature/x"),
            (b"## No commits yet on main\0", "main"),
            (b"## Initial commit on trunk\0", "trunk"),
        ];
        for (raw, branch) in cases {
            assert_eq!(parse_status(raw).branch.as_deref(), Some(branch));
        }
    }

    #[test]
    fn parses_tracking_information() {
        let snapshot = parse_status(b"## main...origin/main [ahead 2, behind 3]\0");
        assert_eq!(snapshot.upstream.as_deref(), Some("origin/main"));
        assert_eq!((snapshot.ahead, snapshot.behind), (2, 3));
        let behind = parse_status(b"## dev...upstream/dev [behind 1]\0");
        assert_eq!((behind.ahead, behind.behind), (0, 1));
        let gone = parse_status(b"## topic...origin/topic [gone]\0");
        assert_eq!(gone.upstream.as_deref(), Some("origin/topic"));
        assert_eq!((gone.ahead, gone.behind), (0, 0));
        let local = parse_status(b"## No commits yet on main\0");
        assert_eq!(local.upstream, None);
    }

    #[test]
    fn maps_status_codes() {
        let raw = b"## main\0 M edited.rs\0?? new.txt\0A  staged.txt\0AM staged-edited.txt\0 D gone.txt\0MD edited-then-deleted.txt\0R  renamed.txt\0original.txt\0UU both.txt\0AA added-twice.txt\0DD deleted-twice.txt\0C  copy.txt\0source.txt\0";
        assert_eq!(
            changes(&parse_status(raw)),
            vec![
                ("added-twice.txt", Status::Conflicted, None),
                ("both.txt", Status::Conflicted, None),
                ("copy.txt", Status::Added, Some("source.txt")),
                ("deleted-twice.txt", Status::Conflicted, None),
                ("edited-then-deleted.txt", Status::Deleted, None),
                ("edited.rs", Status::Modified, None),
                ("gone.txt", Status::Deleted, None),
                ("new.txt", Status::Added, None),
                ("renamed.txt", Status::Renamed, Some("original.txt")),
                ("staged-edited.txt", Status::Added, None),
                ("staged.txt", Status::Added, None),
            ]
        );
    }

    #[test]
    fn marks_nested_repositories() {
        let snapshot = parse_status(b"## main\0?? inner/\0?? notes.txt\0 M sub\0");
        assert_eq!(
            changes(&snapshot),
            vec![
                ("inner", Status::Nested, None),
                ("notes.txt", Status::Added, None),
                ("sub", Status::Modified, None),
            ]
        );
    }

    // Files come from the file manager only on macOS.
    #[cfg(unix)]
    #[test]
    fn a_file_from_the_finder_opens_its_repository_or_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let repo = root.join("repo");
        fs::create_dir_all(repo.join("src/deep")).unwrap();
        assert!(checked_git(&repo, &["init", "-q"]).is_ok());
        fs::write(repo.join("src/deep/app.ts"), "a\n").unwrap();
        fs::create_dir(root.join("loose")).unwrap();
        fs::write(root.join("loose/notes.txt"), "n\n").unwrap();

        assert_eq!(
            locate(&repo.join("src/deep/app.ts")).unwrap(),
            (repo.clone(), Some("src/deep/app.ts".into()))
        );
        // A folder in a repository opens the repository, as choosing it to open does.
        assert_eq!(locate(&repo.join("src")).unwrap(), (repo.clone(), None));
        assert_eq!(
            locate(&root.join("loose/notes.txt")).unwrap(),
            (root.join("loose"), Some("notes.txt".into()))
        );
        assert!(locate(&root.join("missing.txt")).is_err());
    }

    #[test]
    fn lists_tracked_files_and_leaves_untracked_ones_to_the_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |at: &Path, args: &[&str]| assert!(checked_git(at, args).is_ok(), "{args:?}");
        run(&root, &["init", "-q"]);
        fs::write(root.join("tracked.txt"), "t\n").unwrap();
        run(&root, &["add", "tracked.txt"]);
        fs::write(root.join("a.txt"), "a\n").unwrap();
        fs::create_dir(root.join("inner")).unwrap();
        run(&root.join("inner"), &["init", "-q"]);
        fs::write(root.join("inner/x.txt"), "x\n").unwrap();
        run(&root.join("inner"), &["add", "x.txt"]);
        assert_eq!(git_files(&root).unwrap().paths, ["tracked.txt"]);
        // The untracked file and the nested repository, without a trailing slash.
        let changes = git_snapshot(&root).unwrap().changes;
        assert_eq!(changes["a.txt"].status, Status::Added);
        assert_eq!(changes["inner"].status, Status::Nested);
        let doc = document(&root, GIT, "inner", Some("inner"), None, None).unwrap();
        assert!(doc.directory && doc.exists && doc.text.is_none() && doc.base.is_none());
    }

    #[test]
    fn lists_hidden_files_in_plain_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        for (name, text) in [
            (".env", "SECRET=1\n"),
            (".gitignore", "build/\n*.log\n"),
            (".ignore", "notes.txt\n"),
            (".github/workflows/ci.yml", "on: push\n"),
            ("notes.txt", "kept: .ignore files do not count\n"),
            ("debug.log", "ignored\n"),
            ("build/out.js", "ignored\n"),
            (".git/config", "metadata\n"),
            (".svn/entries", "metadata\n"),
            ("src/main.rs", "fn main() {}\n"),
        ] {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let listing = plain_files(&root);
        assert_eq!(
            listing.paths,
            [
                ".env",
                ".github/workflows/ci.yml",
                ".gitignore",
                ".ignore",
                "notes.txt",
                "src/main.rs"
            ]
        );
        assert!(!listing.truncated);
    }

    #[test]
    fn stops_listing_large_plain_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        for index in 0..5 {
            fs::write(root.join(format!("{index}.txt")), "x").unwrap();
        }
        let listing = walk_files(&root, 3);
        assert_eq!(listing.paths, ["0.txt", "1.txt", "2.txt"]);
        assert!(listing.truncated);
        assert!(!walk_files(&root, 5).truncated);
    }

    #[test]
    fn keeps_paths_with_spaces_and_unicode() {
        let raw = " M docs/read me.md\0?? 中文/文件.txt\0".as_bytes();
        let snapshot = parse_status(raw);
        assert!(snapshot.changes.contains_key("docs/read me.md"));
        assert!(snapshot.changes.contains_key("中文/文件.txt"));
    }

    #[test]
    fn rejects_paths_outside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        for path in [
            "",
            "../x",
            "a/../../x",
            "./a",
            "/etc/passwd",
            ".git/config",
            "sub/.GIT/HEAD",
        ] {
            assert!(local_path(&root, path).is_err(), "{path} should be refused");
        }
        assert_eq!(local_path(&root, "a/b.txt").unwrap(), root.join("a/b.txt"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symbolic_links() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
        assert!(local_path(&root, "link/secret.txt").is_err());
    }

    #[test]
    fn creates_empty_files_and_the_folders_they_go_in() {
        let (_dir, root) = temp_root();
        create(&root, "notes.md").unwrap();
        create(&root, "src/deep/new.ts").unwrap();
        assert_eq!(fs::read(root.join("notes.md")).unwrap(), b"");
        assert_eq!(fs::read(root.join("src/deep/new.ts")).unwrap(), b"");

        // What is there stays as it was.
        fs::write(root.join("kept.txt"), "kept").unwrap();
        let error = create(&root, "kept.txt").unwrap_err();
        assert!(error.contains("kept.txt"), "{error}");
        assert_eq!(fs::read_to_string(root.join("kept.txt")).unwrap(), "kept");
        assert!(create(&root, "src").is_err());

        let error = create(&root, "kept.txt/inner.txt").unwrap_err();
        assert!(error.contains("“kept.txt”"), "{error}");
        let error = create(&root, "src/deep/new.ts/x/y.ts").unwrap_err();
        assert!(error.contains("“src/deep/new.ts”"), "{error}");

        for path in ["", "../x", "./a", ".git/x", "/tmp/x"] {
            assert!(create(&root, path).is_err(), "{path} should be refused");
        }
    }

    #[cfg(unix)]
    #[test]
    fn creates_nothing_through_symbolic_links() {
        let (_dir, root) = temp_root();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
        assert!(create(&root, "link/new.txt").is_err());
        assert!(!outside.path().join("new.txt").exists());
    }

    fn temp_root() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        (dir, root)
    }

    fn utf8() -> Stored {
        Stored {
            encoding: "UTF-8".into(),
            bom: false,
        }
    }

    #[test]
    fn detects_binary_content() {
        let (_dir, root) = temp_root();
        fs::write(root.join("data.bin"), b"PNG\0\x01\x02").unwrap();
        let doc = document(&root, GIT, "data.bin", None, None, None).unwrap();
        assert!(doc.binary && doc.text.is_none() && doc.encoding.is_none());
    }

    const GBK_TEXT: &str = "这是一段简体中文说明，用来检查编码识别。\n";

    #[test]
    fn reads_and_saves_files_in_their_own_encoding() {
        let (_dir, root) = temp_root();
        let file = root.join("legacy.txt");
        let gbk = Stored {
            encoding: "GBK".into(),
            bom: false,
        };
        fs::write(&file, encoding_rs::GBK.encode(GBK_TEXT).0).unwrap();
        let doc = document(&root, GIT, "legacy.txt", None, None, None).unwrap();
        assert_eq!(doc.text.as_deref(), Some(GBK_TEXT));
        assert_eq!((doc.encoding.as_deref(), doc.bom), (Some("GBK"), false));

        let edited = GBK_TEXT.replace("说明", "注释");
        save(&root, "legacy.txt", GBK_TEXT, &edited, &gbk, None).unwrap();
        assert_eq!(fs::read(&file).unwrap(), encoding_rs::GBK.encode(&edited).0);

        // A character GBK cannot hold is refused, and the file stays as it was.
        let error = save(&root, "legacy.txt", &edited, "表情 😀", &gbk, None).unwrap_err();
        assert!(error.contains("😀") && error.contains("GBK"), "{error}");
        assert_eq!(fs::read(&file).unwrap(), encoding_rs::GBK.encode(&edited).0);

        // Converting writes the same text as UTF-8.
        save(&root, "legacy.txt", &edited, &edited, &gbk, Some(&utf8())).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
    }

    #[test]
    fn keeps_byte_order_marks_when_saving() {
        let (_dir, root) = temp_root();
        let file = root.join("marked.txt");
        let mut bytes = vec![0xFF, 0xFE];
        bytes.extend("a\n中".encode_utf16().flat_map(u16::to_le_bytes));
        fs::write(&file, &bytes).unwrap();
        let doc = document(&root, GIT, "marked.txt", None, None, None).unwrap();
        assert_eq!(doc.text.as_deref(), Some("a\n中"));
        assert_eq!((doc.encoding.as_deref(), doc.bom), (Some("UTF-16LE"), true));
        let stored = Stored {
            encoding: "UTF-16LE".into(),
            bom: true,
        };
        save(&root, "marked.txt", "a\n中", "b\n中", &stored, None).unwrap();
        let mut expected = vec![0xFF, 0xFE];
        expected.extend("b\n中".encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(fs::read(&file).unwrap(), expected);
    }

    #[test]
    fn reopens_with_a_chosen_encoding() {
        let (_dir, root) = temp_root();
        let unmarked: Vec<u8> = "plain".encode_utf16().flat_map(u16::to_le_bytes).collect();
        fs::write(root.join("wide.txt"), unmarked).unwrap();
        assert!(
            document(&root, GIT, "wide.txt", None, None, None)
                .unwrap()
                .binary
        );
        let doc = document(&root, GIT, "wide.txt", None, Some("UTF-16LE"), None).unwrap();
        assert_eq!(doc.text.as_deref(), Some("plain"));
        fs::write(root.join("legacy.txt"), encoding_rs::GBK.encode(GBK_TEXT).0).unwrap();
        let error = document(&root, GIT, "legacy.txt", None, Some("UTF-8"), None).unwrap_err();
        assert!(error.contains("UTF-8"), "{error}");
        assert!(document(&root, GIT, "legacy.txt", None, Some("nonsense"), None).is_err());
    }

    #[test]
    fn reads_the_committed_copy_in_the_same_encoding() {
        let (_dir, root) = temp_root();
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "git {args:?}");
        run(&["init", "-q"]);
        // Short enough that guessing alone could go wrong.
        fs::write(root.join("note.txt"), encoding_rs::GBK.encode("中文\n").0).unwrap();
        run(&["add", "note.txt"]);
        run(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "gbk",
        ]);
        fs::write(root.join("note.txt"), encoding_rs::GBK.encode(GBK_TEXT).0).unwrap();
        let doc = document(&root, GIT, "note.txt", Some("note.txt"), None, None).unwrap();
        assert_eq!(doc.encoding.as_deref(), Some("GBK"));
        assert_eq!(doc.base.as_deref(), Some("中文\n"));
        assert!(!doc.binary);
    }

    #[test]
    fn reads_committed_copies_with_one_process() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "{args:?}");
        run(&["init", "-q"]);
        fs::write(root.join("note.txt"), "before\n").unwrap();
        fs::create_dir(root.join("folder")).unwrap();
        fs::write(root.join("folder/inside.txt"), "x\n").unwrap();
        // A name that a line-based protocol would split; Windows has no such names.
        let odd = cfg!(unix);
        if odd {
            fs::write(root.join("line\nbreak.txt"), "odd name\n").unwrap();
        }
        let big = fs::File::create(root.join("big.log")).unwrap();
        big.set_len(MAX_TEXT_BYTES + 1).unwrap();
        run(&["add", "-A"]);
        run(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "first",
        ]);
        let bytes = |contents| match contents {
            Contents::Bytes(bytes) => String::from_utf8(bytes).unwrap(),
            _ => panic!("expected the committed text"),
        };
        assert_eq!(
            bytes(read_head(&root, "note.txt", MAX_TEXT_BYTES).unwrap()),
            "before\n"
        );
        if odd {
            assert_eq!(
                bytes(read_head(&root, "line\nbreak.txt", MAX_TEXT_BYTES).unwrap()),
                "odd name\n"
            );
        }
        assert!(matches!(
            read_head(&root, "big.log", MAX_TEXT_BYTES).unwrap(),
            Contents::TooLarge(size) if size == MAX_TEXT_BYTES + 1
        ));
        assert!(matches!(
            read_head(&root, "new.txt", MAX_TEXT_BYTES).unwrap(),
            Contents::Missing
        ));
        // A folder has no committed text of its own.
        assert!(matches!(
            read_head(&root, "folder", MAX_TEXT_BYTES).unwrap(),
            Contents::Missing
        ));
    }

    #[test]
    fn reads_both_copies_of_a_picture_and_skips_unchanged_ones() {
        use base64::Engine;
        let decode = |copy: &Option<ImageCopy>| {
            let data = copy.as_ref().unwrap().data.as_ref().unwrap();
            base64::engine::general_purpose::STANDARD
                .decode(data)
                .unwrap()
        };
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "{args:?}");
        run(&["init", "-q"]);
        fs::write(root.join("logo.png"), [0x89, b'P', b'N', b'G', 1]).unwrap();
        run(&["add", "-A"]);
        run(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "first",
        ]);
        fs::write(root.join("logo.png"), [0x89, b'P', b'N', b'G', 2, 3]).unwrap();

        let read = images(&root, GIT, "logo.png", Some("logo.png"), None).unwrap();
        assert!(!read.unchanged);
        assert_eq!(decode(&read.current), [0x89, b'P', b'N', b'G', 2, 3]);
        assert_eq!(read.current.as_ref().unwrap().bytes, 6);
        assert_eq!(decode(&read.base), [0x89, b'P', b'N', b'G', 1]);

        let again = images(&root, GIT, "logo.png", Some("logo.png"), Some(&read.stamp)).unwrap();
        assert!(again.unchanged && again.current.is_none() && again.base.is_none());
        fs::write(root.join("logo.png"), [0x89, b'P', b'N', b'G', 4, 5, 6]).unwrap();
        let changed = images(&root, GIT, "logo.png", Some("logo.png"), Some(&read.stamp)).unwrap();
        assert!(!changed.unchanged);
        assert_eq!(decode(&changed.current), [0x89, b'P', b'N', b'G', 4, 5, 6]);

        // A new picture has no committed copy; a deleted one has no copy on disk.
        fs::write(root.join("new.png"), [1, 2]).unwrap();
        let added = images(&root, GIT, "new.png", None, None).unwrap();
        assert!(added.base.is_none() && added.current.is_some());
        fs::remove_file(root.join("logo.png")).unwrap();
        let deleted = images(&root, GIT, "logo.png", Some("logo.png"), None).unwrap();
        assert!(deleted.current.is_none() && deleted.base.is_some());

        let huge = fs::File::create(root.join("huge.png")).unwrap();
        huge.set_len(MAX_IMAGE_BYTES + 1).unwrap();
        let large = images(&root, GIT, "huge.png", None, None).unwrap();
        assert_eq!(
            large.current,
            Some(ImageCopy {
                data: None,
                bytes: MAX_IMAGE_BYTES + 1,
                lfs: false,
            })
        );
        assert!(images(&root, GIT, "../outside.png", None, None).is_err());
    }

    #[test]
    fn reveals_only_files_inside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        // Only refusals are tested: a file that exists would open a Finder window.
        assert!(reveal(&root, "../outside.bin").is_err());
        assert!(reveal(&root, ".git/config").is_err());
        assert!(reveal(&root, "missing.bin").is_err());
    }

    #[test]
    fn reports_sizes_of_binary_files_and_their_committed_copies() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "{args:?}");
        run(&["init", "-q"]);
        fs::write(root.join("data.bin"), [0u8, 1, 2, 3]).unwrap();
        run(&["add", "-A"]);
        run(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "first",
        ]);
        fs::write(root.join("data.bin"), [0u8, 1, 2, 3, 4, 5]).unwrap();
        let doc = document(&root, GIT, "data.bin", Some("data.bin"), None, None).unwrap();
        assert!(doc.binary);
        assert_eq!((doc.size, doc.base_size), (Some(6), Some(4)));
        let huge = fs::File::create(root.join("huge.log")).unwrap();
        huge.set_len(MAX_TEXT_BYTES + 1).unwrap();
        let large = document(&root, GIT, "huge.log", None, None, None).unwrap();
        assert_eq!(
            (large.size, large.base_size),
            (Some(MAX_TEXT_BYTES + 1), None)
        );
        fs::remove_file(root.join("data.bin")).unwrap();
        let gone = document(&root, GIT, "data.bin", Some("data.bin"), None, None).unwrap();
        assert_eq!(
            (gone.exists, gone.size, gone.base_size),
            (false, None, Some(4))
        );
    }

    #[test]
    fn skips_documents_whose_copies_have_not_changed() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "{args:?}");
        let commit = || {
            run(&["add", "-A"]);
            run(&[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-qm",
                "c",
            ]);
        };
        run(&["init", "-q"]);
        fs::write(root.join("a.txt"), "one\n").unwrap();
        commit();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        let first = document(&root, GIT, "a.txt", Some("a.txt"), None, None).unwrap();
        assert!(!first.unchanged && first.text.as_deref() == Some("two\n"));
        let again = document(&root, GIT, "a.txt", Some("a.txt"), None, Some(&first.stamp)).unwrap();
        assert!(again.unchanged && again.text.is_none());

        // A new size on disk, or a new committed copy, reads the file again.
        fs::write(root.join("a.txt"), "three\n").unwrap();
        let edited =
            document(&root, GIT, "a.txt", Some("a.txt"), None, Some(&first.stamp)).unwrap();
        assert!(!edited.unchanged && edited.text.as_deref() == Some("three\n"));
        commit();
        let committed = document(
            &root,
            GIT,
            "a.txt",
            Some("a.txt"),
            None,
            Some(&edited.stamp),
        )
        .unwrap();
        assert!(!committed.unchanged && committed.base.as_deref() == Some("three\n"));
        // So does another encoding.
        let other = document(
            &root,
            GIT,
            "a.txt",
            Some("a.txt"),
            Some("windows-1252"),
            Some(&committed.stamp),
        )
        .unwrap();
        assert!(!other.unchanged);
    }

    #[test]
    fn shows_files_kept_by_git_lfs_from_its_local_store() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "{args:?}");
        run(&["init", "-q"]);
        // As LFS commits it: a pointer in place of the content, which goes to its store.
        let oid = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
        let content = "the real text\n";
        let pointer = format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {}\n",
            content.len()
        );
        fs::write(root.join("data.txt"), &pointer).unwrap();
        run(&["add", "-A"]);
        run(&[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "lfs",
        ]);
        let store = root
            .join(".git/lfs/objects")
            .join(&oid[0..2])
            .join(&oid[2..4]);
        fs::create_dir_all(&store).unwrap();
        fs::write(store.join(oid), content).unwrap();
        // Checked out by LFS, then edited.
        fs::write(root.join("data.txt"), "the real text, edited\n").unwrap();

        let doc = document(&root, GIT, "data.txt", Some("data.txt"), None, None).unwrap();
        assert_eq!(doc.base.as_deref(), Some(content));
        assert!(!doc.lfs);

        // Not in the store: no comparison with the pointer, but its recorded size.
        fs::remove_file(store.join(oid)).unwrap();
        let missing = document(&root, GIT, "data.txt", Some("data.txt"), None, None).unwrap();
        assert!(missing.lfs && missing.base.is_none());
        assert_eq!(missing.base_size, Some(content.len() as u64));
        assert_eq!(missing.text.as_deref(), Some("the real text, edited\n"));

        // Without LFS set up, the work tree holds the pointer too: pointers are compared.
        fs::write(root.join("data.txt"), &pointer).unwrap();
        let plain = document(&root, GIT, "data.txt", Some("data.txt"), None, None).unwrap();
        assert!(!plain.lfs && plain.base.as_deref() == Some(pointer.as_str()));
    }

    #[test]
    fn reads_text_and_reports_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        fs::write(root.join("a.txt"), "hello\r\n").unwrap();
        let doc = document(&root, GIT, "a.txt", None, None, None).unwrap();
        assert_eq!(doc.text.as_deref(), Some("hello\r\n"));
        assert!(doc.exists && !doc.binary && !doc.too_large);
        let missing = document(&root, GIT, "missing.txt", None, None, None).unwrap();
        assert!(!missing.exists && missing.text.is_none());
    }

    #[test]
    fn skips_files_over_the_size_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let file = fs::File::create(root.join("huge.log")).unwrap();
        file.set_len(MAX_TEXT_BYTES + 1).unwrap();
        let doc = document(&root, GIT, "huge.log", None, None, None).unwrap();
        assert!(doc.exists && doc.too_large && !doc.binary);
        assert!(doc.text.is_none());
    }

    #[test]
    fn saves_only_when_disk_matches() {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let file = root.join("a.txt");
        fs::write(&file, "one").unwrap();
        save(&root, "a.txt", "one", "two", &utf8(), None).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "two");
        assert!(save(&root, "a.txt", "one", "three", &utf8(), None).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "two");
    }

    #[cfg(unix)]
    #[test]
    fn save_keeps_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let file = root.join("run.sh");
        fs::write(&file, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        save(
            &root,
            "run.sh",
            "#!/bin/sh\n",
            "#!/bin/sh\necho hi\n",
            &utf8(),
            None,
        )
        .unwrap();
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }

    #[test]
    fn translates_common_io_errors() {
        let message = io_error("无法读取文件")(io::Error::from(io::ErrorKind::NotFound));
        assert_eq!(message, "无法读取文件：文件或文件夹不存在");
    }

    #[test]
    fn writes_errors_in_english() {
        use crate::i18n::in_english;
        let not_found = || io::Error::from(io::ErrorKind::NotFound);
        let message = in_english(|| {
            io_error(tr!("无法读取文件", "Couldn't read the file"))(not_found())
        });
        assert_eq!(
            message,
            "Couldn't read the file: the file or folder doesn't exist"
        );
        let (_dir, root) = temp_root();
        fs::write(root.join("a.txt"), "a").unwrap();
        let gbk = Stored {
            encoding: "GBK".into(),
            bom: false,
        };
        let error = in_english(|| save(&root, "a.txt", "a", "a 😀", &gbk, None)).unwrap_err();
        assert_eq!(
            error,
            "\"😀\" can't be saved in the GBK encoding. Delete the character, or convert the file to UTF-8 from the encoding menu in the status bar."
        );
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "a");
    }

    /// Builds a repository whose own config names programs that would leave marker files.
    #[cfg(unix)]
    fn hostile_repository() -> (tempfile::TempDir, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path());
        let run = |args: &[&str]| assert!(checked_git(&root, args).is_ok(), "git {args:?}");
        run(&["init", "-q"]);
        fs::write(root.join("a.txt"), "one\n").unwrap();
        run(&["add", "a.txt"]);
        for (script, marker) in [
            ("fsmonitor.sh", "FSMONITOR_RAN"),
            ("filter.sh", "FILTER_RAN"),
        ] {
            let path = root.join(script);
            let body = format!("#!/bin/sh\ntouch '{}'\ncat\n", root.join(marker).display());
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let fsmonitor = root.join("fsmonitor.sh");
        let filter = root.join("filter.sh");
        run(&["config", "core.fsmonitor", fsmonitor.to_str().unwrap()]);
        run(&["config", "filter.evil.clean", filter.to_str().unwrap()]);
        run(&["config", "filter.evil.required", "true"]);
        fs::write(root.join(".git/info/attributes"), "* filter=evil\n").unwrap();
        fs::write(root.join("a.txt"), "two\n").unwrap();
        (dir, root)
    }

    #[cfg(unix)]
    #[test]
    fn status_does_not_run_repository_programs() {
        if git_program().is_none() {
            eprintln!("git not found, skipping");
            return;
        }
        let (_dir, root) = hostile_repository();
        let snapshot = git_snapshot(&root).unwrap();
        assert!(snapshot.changes.contains_key("a.txt"));
        assert!(!root.join("FSMONITOR_RAN").exists(), "core.fsmonitor ran");
        assert!(!root.join("FILTER_RAN").exists(), "filter driver ran");
    }
}
