use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// Events arriving within this window are reported as one change.
const QUIET: Duration = Duration::from_millis(100);
/// A steady stream of events still produces a report at least this often.
const LONGEST_BATCH: Duration = Duration::from_millis(500);
const SKIPPED: [&str; 3] = ["node_modules", "target", ".svn"];

/// Whether a change at this project-relative path can affect what the interface shows.
pub fn relevant(relative: &Path) -> bool {
    let mut parts = relative.components();
    if parts.next().is_some_and(|p| p.as_os_str() == ".git") {
        let remaining = parts.as_path();
        return remaining == Path::new("index")
            || remaining == Path::new("HEAD")
            || remaining.starts_with("refs");
    }
    !relative
        .components()
        .any(|p| p.as_os_str().to_str().is_some_and(|s| SKIPPED.contains(&s)))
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
}

impl ProjectWatcher {
    /// `per_directory` avoids watching ignored trees such as `node_modules`, which matters where
    /// every watched directory costs a kernel watch (inotify on Linux).
    pub fn start(
        root: PathBuf,
        per_directory: bool,
        on_change: impl Fn() + Send + 'static,
    ) -> Result<Self, String> {
        let (sender, events) = mpsc::channel();
        let watcher = notify::recommended_watcher(sender).map_err(failed)?;
        let mut state = State {
            root: root.clone(),
            watcher,
            per_directory: per_directory.then(HashSet::new),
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
        std::thread::spawn(move || deliver(events, weak, root, on_change));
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
    on_change: impl Fn(),
) {
    while let Ok(first) = events.recv() {
        let started = Instant::now();
        let mut changed = handle(first, &state, &root);
        loop {
            let left = LONGEST_BATCH.saturating_sub(started.elapsed());
            match events.recv_timeout(QUIET.min(left)) {
                Ok(next) => changed |= handle(next, &state, &root),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if left.is_zero() {
                break;
            }
        }
        if changed {
            on_change();
        }
    }
}

/// Returns whether the event is worth reporting, and keeps per-directory watches up to date.
fn handle(event: notify::Result<Event>, state: &Weak<Mutex<State>>, root: &Path) -> bool {
    let Ok(event) = event else {
        // Lost or failed events leave the view possibly stale, so refresh it.
        return true;
    };
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    let structural = event.need_rescan()
        || matches!(
            event.kind,
            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_)) | EventKind::Any
        );
    let ignore_rules = event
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
    event.need_rescan()
        || event
            .paths
            .iter()
            .filter_map(|p| p.strip_prefix(root).ok())
            .any(relevant)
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
        for dir in directories(&self.root, start) {
            self.watch_dir(&dir);
        }
        if start == self.root {
            let git = self.root.join(".git");
            if git.is_dir() {
                self.watch_dir(&git);
                self.watch_refs(&git.join("refs"));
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
        if relative.starts_with(".git/refs") {
            self.watch_refs(path);
        } else if !relative.starts_with(".git") && included(&self.root, path) {
            self.watch_tree(path);
        }
    }
}

fn walker(root: &Path, start: &Path) -> ignore::WalkBuilder {
    let mut builder = ignore::WalkBuilder::new(start);
    // Match what Git reports: hidden directories count, `.ignore` files do not.
    builder.hidden(false).ignore(false).require_git(false);
    let skip_git = root.join(".git");
    builder.filter_entry(move |entry| {
        entry.path() != skip_git
            && !entry
                .file_name()
                .to_str()
                .is_some_and(|name| SKIPPED.contains(&name))
    });
    builder
}

/// Directories at or below `start` that are neither ignored nor skipped.
fn directories(root: &Path, start: &Path) -> Vec<PathBuf> {
    walker(root, start)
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
    walker(root, parent)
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
        let root = fs::canonicalize(dir.path()).unwrap();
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
    fn filters_irrelevant_paths() {
        assert!(relevant(Path::new("src/main.rs")));
        assert!(relevant(Path::new(".git/index")));
        assert!(relevant(Path::new(".git/HEAD")));
        assert!(relevant(Path::new(".git/refs/heads/main")));
        assert!(!relevant(Path::new(".git/objects/ab/cdef")));
        assert!(!relevant(Path::new("web/node_modules/pkg/index.js")));
        assert!(!relevant(Path::new("target/debug/app")));
    }

    #[test]
    fn lists_only_directories_git_would_show() {
        let (_dir, root) = project();
        let mut found: Vec<_> = directories(&root, &root)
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

    fn wait_for(changes: &Receiver<()>, what: &str) {
        changes
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| panic!("no change reported after {what}"));
        // Drop follow-up batches so the next expectation starts clean.
        while changes.recv_timeout(Duration::from_millis(700)).is_ok() {}
    }

    fn start(root: &Path, per_directory: bool) -> (ProjectWatcher, Receiver<()>) {
        let (sender, changes): (Sender<()>, _) = mpsc::channel();
        let watcher = ProjectWatcher::start(root.to_owned(), per_directory, move || {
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
