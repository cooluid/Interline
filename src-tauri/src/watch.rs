use crate::vcs::Repository;
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// Events arriving within this window are reported as one change.
const QUIET: Duration = Duration::from_millis(100);
/// A steady stream of events still produces a report at least this often.
const LONGEST_BATCH: Duration = Duration::from_millis(500);
/// Batches touching more paths than this are reported without asking Git about them.
const MOST_CHECKED: usize = 5000;
/// Folders of one batch that are checked for tracked files; more are reported unchecked.
const MOST_SPECS: usize = 500;

// A working copy may version build output. Only its own ignore rules apply.
fn skipped(name: &str, svn: bool) -> bool {
    if svn {
        matches!(name, ".svn" | ".git")
    } else {
        matches!(name, ".svn" | "node_modules" | "target")
    }
}

/// Whether a change at this project-relative path can affect what the interface shows.
fn relevant(relative: &Path, svn: bool) -> bool {
    let mut parts = relative.components();
    if !svn && parts.next().is_some_and(|p| p.as_os_str() == ".git") {
        let remaining = parts.as_path();
        return remaining == Path::new("index")
            || remaining == Path::new("HEAD")
            || remaining.starts_with("refs");
    }
    !relative
        .components()
        .any(|p| p.as_os_str().to_str().is_some_and(|s| skipped(s, svn)))
}

/// Watches a project until dropped.
pub struct ProjectWatcher {
    _state: Arc<Mutex<State>>,
}

struct State {
    root: PathBuf,
    watcher: RecommendedWatcher,
    /// Set when each directory is watched on its own instead of one recursive watch.
    per_directory: Option<HashSet<PathBuf>>,
    /// A Subversion working copy, whose `.svn` folder is watched for its database.
    svn: bool,
}

impl ProjectWatcher {
    /// `per_directory` avoids watching ignored trees such as `node_modules`, which matters where
    /// every watched directory costs a kernel watch (inotify on Linux).
    /// In a repository, changes only to paths it ignores, such as a build's output, are not
    /// reported. In a Subversion working copy, its database changing is: svn run in a terminal
    /// changes what is versioned there.
    pub fn start(
        root: PathBuf,
        per_directory: bool,
        repository: Option<Repository>,
        on_change: impl Fn(bool) + Send + 'static,
    ) -> Result<Self, String> {
        let (sender, events) = mpsc::channel();
        let watcher = notify::recommended_watcher(sender).map_err(failed)?;
        let svn = matches!(repository, Some(Repository::Svn(_)));
        let mut state = State {
            root: root.clone(),
            watcher,
            per_directory: per_directory.then(HashSet::new),
            svn,
        };
        if per_directory {
            state.watch_tree(&root);
        } else {
            state
                .watcher
                .watch(&root, RecursiveMode::Recursive)
                .map_err(failed)?;
        }
        let state = Arc::new(Mutex::new(state));
        // The thread only holds a weak reference: dropping the watcher closes the channel and
        // ends the thread.
        let weak = Arc::downgrade(&state);
        std::thread::spawn(move || deliver(events, weak, root, repository, on_change));
        Ok(Self { _state: state })
    }
}

fn failed(e: notify::Error) -> String {
    tr!(
        format!("无法监听文件夹：{e}"),
        format!("Couldn't watch the folder for changes: {e}")
    )
}

fn deliver(
    events: Receiver<notify::Result<Event>>,
    state: Weak<Mutex<State>>,
    root: PathBuf,
    repository: Option<Repository>,
    on_change: impl Fn(bool),
) {
    let svn = matches!(repository, Some(Repository::Svn(_)));
    while let Ok(first) = events.recv() {
        let started = Instant::now();
        let mut batch = Batch::default();
        batch.add(handle(first, &state, &root, svn));
        loop {
            let left = LONGEST_BATCH.saturating_sub(started.elapsed());
            match events.recv_timeout(QUIET.min(left)) {
                Ok(next) => batch.add(handle(next, &state, &root, svn)),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if left.is_zero() {
                break;
            }
        }
        let report = batch.always
            || (!batch.paths.is_empty() && !ignored(&root, repository.as_ref(), &batch.paths));
        if report {
            on_change(batch.always || batch.relist);
        }
    }
}

/// Whether the repository ignores every one of `paths`.
fn ignored(root: &Path, repository: Option<&Repository>, paths: &HashSet<PathBuf>) -> bool {
    match repository {
        Some(Repository::Git) => all_ignored(root, paths),
        // As of the last status: a path ignored since is reported once, and skipped after.
        Some(Repository::Svn(wc)) => wc.skips(paths.iter().map(PathBuf::as_path)),
        None => false,
    }
}

/// What one event means for the interface.
enum Relevance {
    None,
    /// Report it: Git's own state changed, or events were lost.
    Always,
    /// Paths in the work tree, relative to the root: reported unless Git ignores them all.
    Paths {
        paths: Vec<PathBuf>,
        relist: bool,
    },
}

#[derive(Default)]
struct Batch {
    always: bool,
    relist: bool,
    paths: HashSet<PathBuf>,
}

impl Batch {
    fn add(&mut self, relevance: Relevance) {
        match relevance {
            Relevance::None => {}
            Relevance::Always => self.always = true,
            Relevance::Paths { paths, relist } => {
                self.paths.extend(paths);
                self.relist |= relist;
            }
        }
    }
}

/// Whether Git ignores every one of `paths`. Tracked files never count as ignored, whatever
/// the rules say, so their changes are still reported. Any doubt reports the change.
///
/// `git check-ignore` alone looks each path up in the index, which takes about a
/// millisecond a path in a repository of tens of thousands of files. So the rules are checked
/// without the index, and only when they ignore everything does one `git ls-files` over the
/// paths' folders make sure none of them is tracked.
fn all_ignored(root: &Path, paths: &HashSet<PathBuf>) -> bool {
    if paths.len() > MOST_CHECKED {
        return false;
    }
    let mut names = Vec::with_capacity(paths.len());
    for path in paths {
        let Some(name) = path.to_str() else {
            return false;
        };
        names.push((name.replace('\\', "/"), root.join(path).is_dir()));
    }
    let mut input = Vec::new();
    for (name, folder) in &names {
        input.extend_from_slice(name.as_bytes());
        // A folder's rules, such as `dist/`, only match it as a folder.
        if *folder {
            input.push(b'/');
        }
        input.push(0);
    }
    let Some(ignored) = git_with_input(
        root,
        &["check-ignore", "--no-index", "--stdin", "-z"],
        input,
    ) else {
        return false;
    };
    if ignored
        .split(|&b| b == 0)
        .filter(|name| !name.is_empty())
        .count()
        != names.len()
    {
        return false;
    }
    // The folders holding the paths, or the paths themselves at the top of the project.
    let mut specs: Vec<&str> = names
        .iter()
        .map(|(name, folder)| match name.rsplit_once('/') {
            Some((parent, _)) if !*folder => parent,
            _ => name.as_str(),
        })
        .collect();
    specs.sort_unstable();
    specs.dedup();
    if specs.len() > MOST_SPECS {
        return false;
    }
    let Ok(mut command) = crate::workspace::command(root) else {
        return false;
    };
    let Ok(out) = command
        .args(["--literal-pathspecs", "ls-files", "-z", "--cached", "--"])
        .args(&specs)
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let tracked: Vec<&[u8]> = out
        .stdout
        .split(|&b| b == 0)
        .filter(|name| !name.is_empty())
        .collect();
    !names.iter().any(|(name, folder)| {
        tracked.iter().any(|entry| {
            *entry == name.as_bytes()
                || (*folder
                    && entry.len() > name.len()
                    && entry.starts_with(name.as_bytes())
                    && entry[name.len()] == b'/')
        })
    })
}

/// Runs Git with `input` on its standard input; its output, or None if it failed. Exit code
/// 1 counts as success: `check-ignore` uses it for "nothing matched".
fn git_with_input(root: &Path, args: &[&str], input: Vec<u8>) -> Option<Vec<u8>> {
    let mut child = crate::workspace::command(root)
        .ok()?
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // Written from another thread: Git answers as it reads, and a full output pipe would
    // otherwise stop it reading.
    let writer = child.stdin.take().map(|mut stdin| {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        })
    });
    let mut output = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_end(&mut output);
    }
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    let status = child.wait().ok()?;
    matches!(status.code(), Some(0 | 1)).then_some(output)
}

/// Says what an event means, and keeps per-directory watches up to date. `svn`: the project
/// is a Subversion working copy.
fn handle(
    event: notify::Result<Event>,
    state: &Weak<Mutex<State>>,
    root: &Path,
    svn: bool,
) -> Relevance {
    let Ok(event) = event else {
        // Lost or failed events leave the view possibly stale, so refresh it.
        return Relevance::Always;
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return Relevance::None;
    }
    let structural = event.need_rescan()
        || matches!(
            event.kind,
            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_)) | EventKind::Any
        );
    let ignore_rules = !svn
        && event
            .paths
            .iter()
            .any(|p| p.file_name().is_some_and(|n| n == ".gitignore"));
    if structural || ignore_rules {
        if let Some(state) = state.upgrade() {
            if let Ok(mut state) = state.lock() {
                if event.need_rescan() || ignore_rules {
                    state.watch_tree(root);
                } else {
                    for path in &event.paths {
                        state.watch_new(path);
                    }
                }
            }
        }
    }
    if event.need_rescan() {
        return Relevance::Always;
    }
    // Windows also reports a folder as modified when an entry is added to it or removed from
    // it. The entry has an event of its own, and the folder may hold tracked files although
    // the entry is ignored, so such an event would refresh the view for nothing.
    let content_changed =
        matches!(event.kind, EventKind::Modify(kind) if !matches!(kind, ModifyKind::Name(_)));
    let mut paths = Vec::new();
    for (path, relative) in event
        .paths
        .iter()
        .filter_map(|p| Some((p, p.strip_prefix(root).ok()?)))
    {
        if svn && relative == Path::new(".svn/wc.db") {
            return Relevance::Always;
        }
        if !relevant(relative, svn) || (content_changed && path.is_dir()) {
            continue;
        }
        if relative.starts_with(".git") || relative.as_os_str().is_empty() {
            return Relevance::Always;
        }
        paths.push(relative.to_owned());
    }
    if paths.is_empty() {
        Relevance::None
    } else {
        // Editing an existing file doesn't change the listing. An ignore rule can.
        Relevance::Paths {
            paths,
            relist: !content_changed || ignore_rules,
        }
    }
}

impl State {
    fn watch_dir(&mut self, dir: &Path) {
        let Some(watched) = self.per_directory.as_mut() else {
            return;
        };
        if watched.contains(dir) {
            return;
        }
        // A directory can vanish before it is watched; its parent reports that removal anyway.
        if self.watcher.watch(dir, RecursiveMode::NonRecursive).is_ok() {
            watched.insert(dir.to_owned());
        }
    }

    /// Watches `start` and every directory below it that Git would not ignore.
    fn watch_tree(&mut self, start: &Path) {
        if self.per_directory.is_none() {
            return;
        }
        for dir in directories(&self.root, start, self.svn) {
            self.watch_dir(&dir);
        }
        if start == self.root {
            let git = self.root.join(".git");
            if git.is_dir() {
                self.watch_dir(&git);
                self.watch_refs(&git.join("refs"));
            }
            if self.svn {
                self.watch_dir(&self.root.join(".svn"));
            }
        }
    }

    fn watch_refs(&mut self, dir: &Path) {
        if !dir.is_dir() {
            return;
        }
        self.watch_dir(dir);
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    self.watch_refs(&entry.path());
                }
            }
        }
    }

    fn watch_new(&mut self, path: &Path) {
        if self.per_directory.is_none() || !path.is_dir() {
            return;
        }
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return;
        };
        if self.svn {
            if relevant(relative, true) {
                self.watch_tree(path);
            }
        } else if relative.starts_with(".git/refs") {
            self.watch_refs(path);
        } else if !relative.starts_with(".git") && included(&self.root, path) {
            self.watch_tree(path);
        }
    }
}

fn walker(root: &Path, start: &Path, svn: bool) -> ignore::WalkBuilder {
    let mut builder = ignore::WalkBuilder::new(start);
    // Match what Git reports: hidden directories count, `.ignore` files do not.
    builder.hidden(false).ignore(false).require_git(false);
    if svn {
        builder
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false);
    }
    let skip_git = root.join(".git");
    builder.filter_entry(move |entry| {
        entry.path() != skip_git
            && !entry
                .file_name()
                .to_str()
                .is_some_and(|name| skipped(name, svn))
    });
    builder
}

/// Directories at or below `start` that are neither ignored nor skipped.
fn directories(root: &Path, start: &Path, svn: bool) -> Vec<PathBuf> {
    walker(root, start, svn)
        .build()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_some_and(|t| t.is_dir()))
        .map(ignore::DirEntry::into_path)
        .collect()
}

/// Whether a directory and each of its ancestors below `root` survive the ignore rules,
/// judged by listing each one's parent.
fn included(root: &Path, dir: &Path) -> bool {
    dir.starts_with(root)
        && dir
            .ancestors()
            .take_while(|p| *p != root)
            .all(|p| listed_by_parent(root, p))
}

fn listed_by_parent(root: &Path, dir: &Path) -> bool {
    let Some(parent) = dir.parent() else {
        return false;
    };
    walker(root, parent, false)
        .max_depth(Some(1))
        .build()
        .filter_map(Result::ok)
        .any(|entry| entry.path() == dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc::Sender;

    fn project() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::workspace::real_path(dir.path());
        for sub in [
            "src/ui",
            "node_modules/pkg",
            "build/out",
            ".git/refs/heads",
            ".github",
        ] {
            fs::create_dir_all(root.join(sub)).unwrap();
        }
        fs::write(root.join(".gitignore"), "build/\n").unwrap();
        (dir, root)
    }

    #[test]
    fn content_batches_only_relist_for_structural_or_ignore_changes() {
        use notify::event::{DataChange, RemoveKind};
        let root = Path::new("project");
        let data = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        let event = |kind, path: &str| {
            handle(
                Ok(Event::new(kind).add_path(root.join(path))),
                &Weak::new(),
                root,
                false,
            )
        };
        let mut batch = Batch::default();
        batch.add(event(data, "lib.rs"));
        assert!(!batch.relist && !batch.always && !batch.paths.is_empty());
        batch.add(event(EventKind::Remove(RemoveKind::File), "old.rs"));
        batch.add(event(data, "lib.rs"));
        assert!(batch.relist);
        assert!(matches!(
            event(data, ".gitignore"),
            Relevance::Paths { relist: true, .. }
        ));
        assert!(matches!(event(data, ".git/index"), Relevance::Always));
    }

    #[test]
    fn filters_irrelevant_paths() {
        assert!(relevant(Path::new("src/main.rs"), false));
        assert!(relevant(Path::new(".git/index"), false));
        assert!(relevant(Path::new(".git/HEAD"), false));
        assert!(relevant(Path::new(".git/refs/heads/main"), false));
        assert!(!relevant(Path::new(".git/objects/ab/cdef"), false));
        assert!(!relevant(Path::new("web/node_modules/pkg/index.js"), false));
        assert!(!relevant(Path::new("target/debug/app"), false));
    }

    #[test]
    fn lists_only_directories_git_would_show() {
        let (_dir, root) = project();
        let mut found: Vec<_> = directories(&root, &root, false)
            .into_iter()
            .map(|p| p.strip_prefix(&root).unwrap().to_owned())
            .collect();
        found.sort();
        let expected: Vec<PathBuf> = ["", ".github", "src", "src/ui"]
            .iter()
            .map(PathBuf::from)
            .collect();
        assert_eq!(found, expected);
        assert!(included(&root, &root.join("src/ui")));
        assert!(!included(&root, &root.join("build/out")));
        assert!(!included(&root, &root.join("node_modules")));
    }

    #[test]
    fn svn_watches_versioned_paths_regardless_of_gitignore() {
        let (_dir, root) = project();
        fs::create_dir_all(root.join(".svn/pristine")).unwrap();
        let watched = directories(&root, &root, true);
        assert!(watched.contains(&root.join("build/out")));
        assert!(watched.contains(&root.join("node_modules/pkg")));
        assert!(!watched.contains(&root.join(".svn/pristine")));
        assert!(relevant(Path::new("target/debug/app"), true));
    }

    fn wait_for(changes: &Receiver<()>, what: &str) {
        changes
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| panic!("no change reported after {what}"));
        // Drop follow-up batches so the next expectation starts clean.
        while changes.recv_timeout(Duration::from_millis(700)).is_ok() {}
    }

    fn start(root: &Path, per_directory: bool) -> (ProjectWatcher, Receiver<()>) {
        start_in(root, per_directory, false)
    }

    fn start_in(root: &Path, per_directory: bool, git: bool) -> (ProjectWatcher, Receiver<()>) {
        start_with(root, per_directory, git.then_some(Repository::Git))
    }

    fn start_with(
        root: &Path,
        per_directory: bool,
        repository: Option<Repository>,
    ) -> (ProjectWatcher, Receiver<()>) {
        let (sender, changes): (Sender<()>, _) = mpsc::channel();
        let watcher =
            ProjectWatcher::start(root.to_owned(), per_directory, repository, move |_| {
                let _ = sender.send(());
            })
            .unwrap();
        // Some backends need a moment before the first events arrive.
        std::thread::sleep(Duration::from_millis(300));
        (watcher, changes)
    }

    fn reports_changes(per_directory: bool) {
        let (_dir, root) = project();
        let (watcher, changes) = start(&root, per_directory);
        fs::write(root.join("src/ui/view.ts"), "a").unwrap();
        wait_for(&changes, "editing a file");
        fs::create_dir_all(root.join("src/new/deeper")).unwrap();
        wait_for(&changes, "creating directories");
        fs::write(root.join("src/new/deeper/file.txt"), "a").unwrap();
        wait_for(&changes, "editing a file in a new directory");
        fs::write(root.join("node_modules/pkg/index.js"), "a").unwrap();
        assert!(
            changes.recv_timeout(Duration::from_millis(800)).is_err(),
            "node_modules change was reported"
        );
        drop(watcher);
    }

    #[test]
    fn reports_changes_with_recursive_watch() {
        reports_changes(false);
    }

    #[test]
    fn reports_changes_with_per_directory_watches() {
        reports_changes(true);
    }

    #[test]
    fn skips_changes_git_ignores_but_not_to_tracked_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::workspace::real_path(dir.path());
        let git = |args: &[&str]| {
            let out = crate::workspace::command(&root)
                .unwrap()
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}");
        };
        git(&["init", "-q"]);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::create_dir_all(root.join("build")).unwrap();
        fs::write(root.join(".gitignore"), "dist/\nbuild/\n*.log\n").unwrap();
        fs::write(root.join("src/a.txt"), "a").unwrap();
        fs::write(root.join("dist/keep.js"), "kept").unwrap();
        git(&["add", "-A"]);
        // Tracked although the rules ignore it.
        git(&["add", "-f", "dist/keep.js"]);

        let set = |paths: &[&str]| paths.iter().map(PathBuf::from).collect::<HashSet<_>>();
        assert!(all_ignored(&root, &set(&["dist/out.js", "debug.log"])));
        // An ignored folder counts as ignored, unless it holds tracked files, as `dist` does.
        assert!(all_ignored(&root, &set(&["build"])));
        assert!(!all_ignored(&root, &set(&["dist"])));
        assert!(!all_ignored(&root, &set(&["dist/out.js", "src/a.txt"])));
        assert!(!all_ignored(&root, &set(&["dist/keep.js"])));

        let (watcher, changes) = start_in(&root, false, true);
        fs::write(root.join("dist/out.js"), "built").unwrap();
        fs::write(root.join("debug.log"), "log").unwrap();
        assert!(
            changes.recv_timeout(Duration::from_millis(800)).is_err(),
            "a change to ignored files was reported"
        );
        fs::write(root.join("dist/keep.js"), "changed").unwrap();
        wait_for(&changes, "editing a tracked file in an ignored folder");
        fs::write(root.join("src/a.txt"), "b").unwrap();
        wait_for(&changes, "editing a file");
        drop(watcher);
    }

    #[test]
    fn per_directory_mode_skips_ignored_trees() {
        let (_dir, root) = project();
        let (watcher, _changes) = start(&root, true);
        let state = watcher._state.lock().unwrap();
        let watched = state.per_directory.as_ref().unwrap();
        assert!(watched.contains(&root.join("src/ui")));
        assert!(watched.contains(&root.join(".git/refs/heads")));
        assert!(!watched.contains(&root.join("node_modules/pkg")));
        assert!(!watched.contains(&root.join("build/out")));
    }
}
