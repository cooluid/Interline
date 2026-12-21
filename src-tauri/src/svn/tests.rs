use super::status::{parse_info, parse_status, Item};
use super::*;
use crate::vcs::{Repository, Vcs};
use crate::workspace::{self, Contents, Status as Shown};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;

// Reading what svn prints.

#[test]
fn reads_status_entries_wherever_they_are() {
    let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="."><wc-status item="normal" props="modified" revision="3"></wc-status></entry>
<entry path="a &amp; b.txt"><wc-status item="modified" props="none" revision="3"><commit revision="2"><author>ada</author></commit></wc-status></entry>
<entry path="moved.txt"><wc-status item="added" props="none" copied="true" moved-from="old.txt" revision="-1"></wc-status></entry>
<entry path="old.txt"><wc-status item="deleted" props="none" moved-to="moved.txt" revision="3"></wc-status></entry>
<entry path="tree"><wc-status item="normal" props="none" tree-conflicted="true" revision="3"></wc-status></entry>
<entry path="props.txt"><wc-status item="normal" props="conflicted" revision="3"></wc-status></entry>
<against revision="3"/>
</target>
<changelist name="later">
<entry path="sub/in list.txt"><wc-status item="modified" props="none" revision="3"></wc-status></entry>
</changelist>
</status>"#;
    let entries = parse_status(xml).unwrap();
    let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "",
            "a & b.txt",
            "moved.txt",
            "old.txt",
            "tree",
            "props.txt",
            "sub/in list.txt"
        ]
    );
    assert!(entries[0].props_modified);
    assert_eq!(entries[1].item, Item::Modified);
    assert_eq!(entries[2].moved_from.as_deref(), Some("old.txt"));
    assert!(entries[2].copied);
    assert_eq!(entries[3].moved_to.as_deref(), Some("moved.txt"));
    assert!(entries[4].tree_conflicted);
    assert!(entries[5].props_conflicted);
}

#[test]
fn reads_info() {
    let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry kind="file" path="a.txt" revision="12">
<url>https://svn.example/repo/trunk/a.txt?x=1&amp;y=2</url>
<relative-url>^/trunk/a.txt</relative-url>
<wc-info><checksum>3ca69e8d6c234a469d16ac28a4a658c92267c423</checksum></wc-info>
<commit revision="9"><author>ada</author></commit>
</entry>
</info>"#;
    let entry = parse_info(xml).unwrap().unwrap();
    assert_eq!(entry.revision, Some(12));
    assert_eq!(
        entry.url.as_deref(),
        Some("https://svn.example/repo/trunk/a.txt?x=1&y=2")
    );
    assert_eq!(entry.relative_url.as_deref(), Some("^/trunk/a.txt"));
    assert_eq!(
        entry.checksum.as_deref(),
        Some("3ca69e8d6c234a469d16ac28a4a658c92267c423")
    );
    assert_eq!(entry.last_changed, Some(9));
    assert!(parse_info(b"<info></info>").unwrap().is_none());
}

#[test]
fn reads_kinds_with_any_name() {
    let out = "dir        .\nfile        sp.txt\nfile       icon@2x.png\ndir        sub\nfile       sub/-dash.txt\nnone       gone\n";
    let kinds = super::status::parse_kinds_for_tests(out.as_bytes());
    assert_eq!(
        kinds.into_iter().collect::<Vec<_>>(),
        [
            (" sp.txt".to_owned(), status::Kind::File),
            ("icon@2x.png".to_owned(), status::Kind::File),
            ("sub".to_owned(), status::Kind::Dir),
            ("sub/-dash.txt".to_owned(), status::Kind::File),
        ]
    );
}

#[test]
fn reads_svn_properties_with_the_line_ends_they_are_stored_with() {
    // What svn prints on Windows: CRLF after each line, and in the values of its own
    // properties an escaped CR as well. In any other property the CR is part of the value.
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\r\n<properties>\r\n<target path=\"dir\">\r\n<property name=\"custom\">a&#13;\r\nb\r\nc</property>\r\n<property name=\"svn:ignore\">foo&#13;\r\nbar&#13;\r\n</property>\r\n</target>\r\n</properties>\r\n";
    assert_eq!(
        super::properties::render(xml.as_bytes()).unwrap(),
        "custom\na\r\nb\nc\nsvn:ignore\nfoo\nbar\n\n"
    );
}

#[test]
fn names_paths_so_svn_reads_them_literally() {
    assert_eq!(target("icon@2x.png"), "icon@2x.png@");
    assert_eq!(target("-x.txt"), "./-x.txt@");
    assert_eq!(target("a/b c.txt"), "a/b c.txt@");
}

#[test]
fn reads_global_ignores_from_the_config() {
    let config = "[auth]\nglobal-ignores = wrong\n\n[miscellany]\n# global-ignores = commented\nglobal-ignores = *.o build\n   *.tmp\nenable-auto-props = yes\n";
    assert_eq!(
        status::configured_ignores_for_tests(config).as_deref(),
        Some("*.o build *.tmp")
    );
    assert_eq!(status::configured_ignores_for_tests("[miscellany]\n"), None);
}

fn output(stderr: &str) -> Output {
    #[cfg(unix)]
    use std::os::unix::process::ExitStatusExt;
    #[cfg(windows)]
    use std::os::windows::process::ExitStatusExt;
    Output {
        status: std::process::ExitStatus::from_raw(1),
        stdout: Vec::new(),
        stderr: stderr.as_bytes().to_vec(),
    }
}

#[test]
fn explains_failures_users_can_act_on() {
    let message = explain(
        "提交",
        &output("svn: E155011: Commit failed (details follow):\nsvn: E155011: File '/w/a.txt' is out of date\n"),
    );
    assert!(
        message.starts_with("提交失败：") && message.contains("请先更新"),
        "{message}"
    );
    let locked = explain(
        "更新",
        &output("svn: E155004: Run 'svn cleanup' to remove locks\n"),
    );
    assert!(locked.contains("svn cleanup"), "{locked}");
    let hook = explain(
        "提交",
        &output("svn: E165001: Commit blocked by pre-commit hook (exit code 1) with output:\nTicket number required\n"),
    );
    assert!(hook.contains("Ticket number required"), "{hook}");
    let other =
        crate::i18n::in_english(|| explain("Commit", &output("svn: E999999: Something odd\n")));
    assert_eq!(other, "Commit failed: E999999: Something odd");
}

// Working copies.

/// A repository and a working copy of it, in a temporary folder.
struct Fixture {
    _dir: tempfile::TempDir,
    base: PathBuf,
    url: String,
    root: PathBuf,
    wc: Arc<WorkingCopy>,
}

/// None, and the test is skipped, where svn isn't installed.
fn fixture() -> Option<Fixture> {
    let Program::Found(svn) = program() else {
        eprintln!("svn not found, skipping");
        return None;
    };
    let svnadmin = svn.with_file_name(if cfg!(windows) {
        "svnadmin.exe"
    } else {
        "svnadmin"
    });
    if !svnadmin.is_file() {
        eprintln!("svnadmin not found, skipping");
        return None;
    }
    let dir = tempfile::tempdir().unwrap();
    let base = workspace::real_path(dir.path());
    let out = Command::new(&svnadmin)
        .arg("create")
        .arg(base.join("repo"))
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let url = url::Url::from_file_path(base.join("repo"))
        .unwrap()
        .to_string();
    let root = base.join("wc");
    checkout(&base, &url, "wc");
    let wc = Arc::new(WorkingCopy::new(&root));
    Some(Fixture {
        _dir: dir,
        base,
        url,
        root,
        wc,
    })
}

fn checkout(base: &Path, url: &str, name: &str) {
    let out = command(base)
        .unwrap()
        .args(["checkout", "-q", url, name])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

type Row = (Shown, Option<String>, bool, Option<String>);

impl Fixture {
    fn svn_in(&self, at: &Path, args: &[&str]) -> String {
        let out = command(at).unwrap().args(args).output().unwrap();
        assert!(
            out.status.success(),
            "svn {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn svn(&self, args: &[&str]) -> String {
        self.svn_in(&self.root, args)
    }

    fn write(&self, path: &str, text: &str) {
        let full = self.root.join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, text).unwrap();
    }

    fn read(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.root.join(path)).ok()
    }

    /// Adds every file and commits, then updates so the working copy is at one revision.
    fn commit_all(&self) {
        self.svn(&["add", "-q", "--force", "."]);
        self.svn(&["commit", "-q", "-m", "fixture"]);
        self.svn(&["update", "-q"]);
    }

    fn changes(&self) -> BTreeMap<String, Row> {
        snapshot(&self.wc)
            .unwrap()
            .changes
            .into_iter()
            .map(|(path, c)| (path, (c.status, c.old_path, c.unversioned, c.group)))
            .collect()
    }

    /// What `svn status` says of one path, as its first column.
    fn state(&self, path: &str) -> String {
        let out = self.svn(&["status", "--depth", "empty", &target(path)]);
        out.chars().next().map(String::from).unwrap_or_default()
    }

    fn client<'a>(&'a self, cancel: &'a AtomicBool) -> Client<'a> {
        Client::new(&self.wc, cancel)
    }
}

fn row(status: Shown) -> Row {
    (status, None, false, None)
}

fn strings(paths: &[&str]) -> Vec<String> {
    paths.iter().map(|p| p.to_string()).collect()
}

/// Moves what it is given into `into`, as the system trash would.
fn trash_into(into: &Path) -> impl Fn(&Path) -> std::io::Result<()> + '_ {
    let count = AtomicUsize::new(0);
    move |path| {
        let n = count.fetch_add(1, Ordering::Relaxed);
        fs::rename(path, into.join(format!("{n}")))
    }
}

#[test]
fn opens_a_working_copy_from_any_folder_in_it() {
    let Some(f) = fixture() else { return };
    f.write("src/deep/a.txt", "a\n");
    f.commit_all();
    fs::create_dir_all(f.root.join("new/folder")).unwrap();
    for folder in ["", "src/deep", "new/folder"] {
        let project = workspace::project(&f.root.join(folder).to_string_lossy()).unwrap();
        assert_eq!(project.vcs, Some(Vcs::Svn), "{folder}");
        assert_eq!(project.root, f.root, "{folder}");
        assert!(project.warning.is_none());
    }
    // A folder outside opens as a plain folder.
    let plain = workspace::project(&f.base.to_string_lossy()).unwrap();
    assert_eq!(plain.vcs, None);
    assert_eq!(workspace::plain_files(&f.base).svn_roots, ["wc"]);
}

#[test]
fn lists_changes_as_files() {
    let Some(f) = fixture() else { return };
    for path in [
        "edited.txt",
        "kept.txt",
        "gone.txt",
        "removed.txt",
        "old name.txt",
        "props.txt",
        "icon@2x.png",
        "-dash.txt",
        "中文.txt",
        "dir/one.txt",
        "dir/sub/two.txt",
        "lost/three.txt",
        "from/four.txt",
        "from/sub/five.txt",
        "orig/six.txt",
    ] {
        f.write(path, &format!("{path}\n"));
    }
    f.commit_all();
    f.write("edited.txt", "changed\n");
    f.write("icon@2x.png", "changed\n");
    f.write("-dash.txt", "changed\n");
    f.write("中文.txt", "改了\n");
    fs::remove_file(f.root.join("gone.txt")).unwrap();
    f.svn(&["delete", "-q", &target("removed.txt")]);
    // A destination takes no revision, so it has no `@`.
    f.svn(&["move", "-q", &target("old name.txt"), "new name.txt"]);
    f.svn(&[
        "propset",
        "-q",
        "svn:eol-style",
        "native",
        &target("props.txt"),
    ]);
    f.svn(&["propset", "-q", "svn:ignore", "tmp", "."]);
    f.svn(&["propset", "-q", "svn:ignore", "tmp", "orig"]);
    f.svn(&["delete", "-q", &target("dir")]);
    fs::remove_dir_all(f.root.join("lost")).unwrap();
    f.svn(&["move", "-q", &target("from"), "to"]);
    f.write("to/four.txt", "edited after the move\n");
    f.svn(&["copy", "-q", &target("orig"), "copy"]);
    // New: a file, a folder of files, files svn ignores, and repositories of their own.
    f.write("new.txt", "new\n");
    f.write("fresh/a.txt", "a\n");
    f.write("fresh/deep/b.txt", "b\n");
    f.write("fresh/build.o", "object\n");
    f.write("added.txt", "added\n");
    f.svn(&["add", "-q", &target("added.txt")]);
    checkout(&f.root, &f.url, "inner");
    fs::create_dir_all(f.root.join("gitrepo/.git")).unwrap();
    f.write("gitrepo/g.txt", "g\n");

    let changes = f.changes();
    let unversioned = |path: &str| (path.to_owned(), (Shown::Added, None, true, None));
    let grouped = |status, old: Option<&str>, group: &str| {
        (
            status,
            old.map(str::to_owned),
            false,
            Some(group.to_owned()),
        )
    };
    let expected: BTreeMap<String, Row> = [
        ("./".to_owned(), row(Shown::Modified)),
        ("orig/".to_owned(), row(Shown::Modified)),
        ("-dash.txt".to_owned(), row(Shown::Modified)),
        ("added.txt".to_owned(), row(Shown::Added)),
        ("copy/".to_owned(), grouped(Shown::Modified, None, "copy")),
        (
            "copy/six.txt".to_owned(),
            grouped(Shown::Added, None, "copy"),
        ),
        (
            "dir/one.txt".to_owned(),
            grouped(Shown::Deleted, None, "dir"),
        ),
        (
            "dir/sub/two.txt".to_owned(),
            grouped(Shown::Deleted, None, "dir"),
        ),
        ("edited.txt".to_owned(), row(Shown::Modified)),
        unversioned("fresh/a.txt"),
        unversioned("fresh/deep/b.txt"),
        ("gitrepo".to_owned(), row(Shown::Nested)),
        ("gone.txt".to_owned(), row(Shown::Deleted)),
        ("icon@2x.png".to_owned(), row(Shown::Modified)),
        ("inner".to_owned(), row(Shown::Nested)),
        (
            "lost/three.txt".to_owned(),
            grouped(Shown::Deleted, None, "lost"),
        ),
        (
            "new name.txt".to_owned(),
            (Shown::Renamed, Some("old name.txt".to_owned()), false, None),
        ),
        unversioned("new.txt"),
        ("props.txt".to_owned(), row(Shown::Modified)),
        ("removed.txt".to_owned(), row(Shown::Deleted)),
        (
            "to/four.txt".to_owned(),
            grouped(Shown::Renamed, Some("from/four.txt"), "to"),
        ),
        (
            "to/sub/five.txt".to_owned(),
            grouped(Shown::Renamed, Some("from/sub/five.txt"), "to"),
        ),
        ("中文.txt".to_owned(), row(Shown::Modified)),
    ]
    .into_iter()
    .collect();
    assert_eq!(changes, expected);
    // The watcher leaves out what svn ignores and the repositories of their own.
    assert!(f.wc.skips([Path::new("fresh/build.o")].into_iter()));
    assert!(f.wc.skips([Path::new("inner/x.txt")].into_iter()));
    assert!(!f
        .wc
        .skips([Path::new("fresh/a.txt"), Path::new("fresh/build.o")].into_iter()));

    let snapshot = snapshot(&f.wc).unwrap();
    assert_eq!(snapshot.changes["./"].status, Shown::Modified);
    let info = snapshot.working_copy.unwrap();
    assert_eq!(info.relative_url, "^/");
    assert_eq!(info.revision, Some(1));
    assert_eq!(snapshot.branch, None);
}

#[test]
fn lists_externals_and_hides_conflict_copies() {
    let Some(f) = fixture() else { return };
    f.write("lib/l.txt", "l\n");
    f.write("a.txt", "one\ntwo\nthree\n");
    f.commit_all();
    f.svn(&[
        "propset",
        "-q",
        "svn:externals",
        "^/lib ext\n^/lib/l.txt linked.txt",
        ".",
    ]);
    f.svn(&["commit", "-q", "-m", "external"]);
    f.svn(&["update", "-q"]);
    checkout(&f.base, &f.url, "other");
    let other = f.base.join("other");
    fs::write(other.join("a.txt"), "one\ntheirs\nthree\n").unwrap();
    f.svn_in(&other, &["commit", "-q", "-m", "theirs"]);
    f.write("a.txt", "one\nmine\nthree\n");
    f.svn(&["update", "-q", "--accept", "postpone"]);
    f.write("ext/l.txt", "edited in the external\n");
    f.write("linked.txt", "edited file external\n");

    let changes = f.changes();
    assert_eq!(changes["a.txt"], row(Shown::Conflicted));
    assert_eq!(changes["ext"], row(Shown::Nested));
    assert_eq!(changes["linked.txt"], row(Shown::Nested));
    assert_eq!(changes.len(), 3, "{changes:?}");
}

#[test]
fn lists_versioned_files_until_svn_changes_them() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "a\n");
    f.write("sub/b.txt", "b\n");
    f.commit_all();
    f.write("new.txt", "n\n");
    assert_eq!(files(&f.wc).unwrap().paths, ["a.txt", "sub/b.txt"]);
    // The database is read only when it changes: the cached list stands meanwhile.
    let kept = f.wc.files.lock().unwrap().as_ref().unwrap().1.clone();
    assert!(Arc::ptr_eq(&kept, &f.wc.versioned().unwrap()));
    f.svn(&["add", "-q", "new.txt"]);
    assert_eq!(
        files(&f.wc).unwrap().paths,
        ["a.txt", "new.txt", "sub/b.txt"]
    );
    f.write("untracked.txt", "u\n");
    let search = search_paths(&f.wc).unwrap().paths;
    assert_eq!(search, ["a.txt", "new.txt", "sub/b.txt", "untracked.txt"]);
}

#[test]
fn reads_committed_copies_as_the_working_file_shows_them() {
    let Some(f) = fixture() else { return };
    f.write("kw.txt", "$Rev$\nbody\n");
    f.write("crlf.txt", "one\ntwo\n");
    f.write("data.bin", "\0\x01binary");
    f.commit_all();
    f.svn(&["propset", "-q", "svn:keywords", "Rev", "kw.txt"]);
    f.svn(&["propset", "-q", "svn:eol-style", "CRLF", "crlf.txt"]);
    f.svn(&["commit", "-q", "-m", "props"]);
    f.svn(&["update", "-q"]);
    f.write(
        "kw.txt",
        &f.read("kw.txt").unwrap().replace("body", "edited"),
    );
    let svn = Some(Vcs::Svn);
    let doc = workspace::document(&f.root, svn, "kw.txt", Some("kw.txt"), None, None).unwrap();
    // The keyword reads the same on both sides, so only the edit differs.
    assert_eq!(doc.base.as_deref(), Some("$Rev: 2 $\nbody\n"));
    assert_eq!(doc.text.as_deref(), Some("$Rev: 2 $\nedited\n"));
    let crlf = workspace::document(&f.root, svn, "crlf.txt", Some("crlf.txt"), None, None).unwrap();
    assert_eq!(crlf.base.as_deref(), Some("one\r\ntwo\r\n"));
    assert_eq!(crlf.base, crlf.text);
    let new = workspace::document(&f.root, svn, "none.txt", Some("none.txt"), None, None).unwrap();
    assert!(!new.exists && new.base.is_none());
    assert!(matches!(
        read_base(&f.root, "data.bin", 4).unwrap(),
        Contents::TooLarge(_)
    ));

    // The stamp holds until the file or its committed copy changes.
    let again = workspace::document(
        &f.root,
        svn,
        "kw.txt",
        Some("kw.txt"),
        None,
        Some(&doc.stamp),
    )
    .unwrap();
    assert!(again.unchanged);
    f.svn(&["commit", "-q", "-m", "edit"]);
    let committed = workspace::document(
        &f.root,
        svn,
        "kw.txt",
        Some("kw.txt"),
        None,
        Some(&doc.stamp),
    )
    .unwrap();
    assert!(!committed.unchanged);
    assert!(committed.base.unwrap().contains("edited"));
}

#[test]
fn commits_only_the_selected_files() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "a\n");
    f.write("b.txt", "b\n");
    f.write("old.txt", "o\n");
    f.commit_all();
    f.write("a.txt", "a2\n");
    f.write("b.txt", "b2\n");
    f.write("new/deep/n.txt", "n\n");
    f.write("new/other.txt", "left out\n");
    f.write("README.md", "named like the message\n");
    f.svn(&["move", "-q", "old.txt", "renamed.txt"]);
    let cancel = AtomicBool::new(false);
    let selected = strings(&["a.txt", "new/deep/n.txt", "renamed.txt", "README.md"]);
    let warning = commit(&f.client(&cancel), &selected, "README.md").unwrap();
    assert_eq!(warning, None);
    let changes = f.changes();
    assert_eq!(
        changes.keys().collect::<Vec<_>>(),
        ["b.txt", "new/other.txt"]
    );
    assert_eq!(changes["new/other.txt"], (Shown::Added, None, true, None));
    let log = f.svn(&["log", "-l", "1", "-v", &f.url]);
    assert!(log.contains("README.md"), "{log}");
    assert!(
        log.contains("A /new/deep/n.txt") && log.contains("D /old.txt"),
        "{log}"
    );
    assert!(!log.contains("b.txt"), "{log}");

    let message = "说明第一行\r\n第二行";
    commit(&f.client(&cancel), &strings(&["b.txt"]), message).unwrap();
    // Not from plain `svn log`, which on Windows prints in the system's character set.
    f.svn(&["update", "-q"]);
    assert_eq!(f.wc.details("r3").unwrap().message, "说明第一行\n第二行");
    assert!(commit(&f.client(&cancel), &strings(&["b.txt"]), "again").is_err());
    assert!(commit(&f.client(&cancel), &strings(&["new/other.txt"]), "  ").is_err());
}

#[test]
fn commits_folders_deleted_or_moved_as_a_whole() {
    let Some(f) = fixture() else { return };
    f.write("gone/a.txt", "a\n");
    f.write("gone/b.txt", "b\n");
    f.write("from/c.txt", "c\n");
    f.write("from/d.txt", "d\n");
    f.commit_all();
    f.svn(&["delete", "-q", "gone"]);
    f.svn(&["move", "-q", "from", "to"]);
    f.write("to/c.txt", "c, edited\n");
    let cancel = AtomicBool::new(false);
    let partial = commit(&f.client(&cancel), &strings(&["gone/a.txt"]), "part").unwrap_err();
    assert!(
        partial.contains("gone") && partial.contains('2'),
        "{partial}"
    );
    commit(
        &f.client(&cancel),
        &strings(&["gone/a.txt", "gone/b.txt"]),
        "folder",
    )
    .unwrap();
    // The move goes in whole; the edit too, as its file was selected.
    commit(
        &f.client(&cancel),
        &strings(&["to/c.txt", "to/d.txt"]),
        "moved",
    )
    .unwrap();
    assert!(f.changes().is_empty(), "{:?}", f.changes());
    let log = f.svn(&["log", "-l", "1", "-v", &f.url]);
    assert!(
        log.contains("D /from") && log.contains("A /to (from /from"),
        "{log}"
    );
}

#[test]
fn reports_newer_versions_and_conflicts_from_updates() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "one\ntwo\nthree\n");
    f.write("b.txt", "b\n");
    f.commit_all();
    checkout(&f.base, &f.url, "other");
    let other = f.base.join("other");
    fs::write(other.join("a.txt"), "one\ntheirs\nthree\n").unwrap();
    fs::write(other.join("b.txt"), "b, theirs\n").unwrap();
    f.svn_in(&other, &["commit", "-q", "-m", "theirs"]);
    f.write("a.txt", "one\nmine\nthree\n");
    let cancel = AtomicBool::new(false);
    let error = commit(&f.client(&cancel), &strings(&["a.txt"]), "mine").unwrap_err();
    assert!(error.contains("请先更新"), "{error}");
    let warning = update(&f.client(&cancel)).unwrap().unwrap();
    assert!(warning.contains('1'), "{warning}");
    assert_eq!(f.read("b.txt").as_deref(), Some("b, theirs\n"));
    let error = commit(&f.client(&cancel), &strings(&["a.txt"]), "mine").unwrap_err();
    assert!(error.contains("解决冲突"), "{error}");
    let error = discard(&f.client(&cancel), &strings(&["a.txt"]), &|_| Ok(())).unwrap_err();
    assert!(error.contains("解决冲突"), "{error}");
    f.svn(&["resolve", "-q", "--accept", "working", "a.txt"]);
    assert_eq!(update(&f.client(&cancel)).unwrap(), None);
}

#[test]
fn discards_changes_into_the_trash() {
    let Some(f) = fixture() else { return };
    for path in [
        "edited.txt",
        "gone.txt",
        "removed.txt",
        "old.txt",
        "from/a.txt",
        "from/sub/b.txt",
        "dir/c.txt",
    ] {
        f.write(path, &format!("{path}\n"));
    }
    f.commit_all();
    f.write("edited.txt", "changed\n");
    fs::remove_file(f.root.join("gone.txt")).unwrap();
    f.svn(&["delete", "-q", "removed.txt"]);
    f.svn(&["move", "-q", "old.txt", "new.txt"]);
    f.svn(&["move", "-q", "from", "to"]);
    f.svn(&["delete", "-q", "dir"]);
    f.write("fresh/deep/n.txt", "n\n");
    f.write("added/inner/x.txt", "x\n");
    f.svn(&["add", "-q", "added"]);
    let trash = f.base.join("trash");
    fs::create_dir(&trash).unwrap();
    let cancel = AtomicBool::new(false);
    let all: Vec<String> = f.changes().into_keys().collect();
    discard(&f.client(&cancel), &all, &trash_into(&trash)).unwrap();

    assert!(f.changes().is_empty(), "{:?}", f.changes());
    assert_eq!(f.svn(&["status"]), "");
    for path in [
        "edited.txt",
        "gone.txt",
        "removed.txt",
        "old.txt",
        "from/a.txt",
        "dir/c.txt",
    ] {
        assert_eq!(f.read(path), Some(format!("{path}\n")), "{path}");
    }
    // New files and the folders they leave empty are gone; their content is in the trash.
    for gone in ["new.txt", "to", "fresh", "added"] {
        assert!(!f.root.join(gone).exists(), "{gone}");
    }
    // Several files go to the trash as one folder.
    assert_eq!(fs::read_dir(&trash).unwrap().count(), 1);
}

#[test]
fn discards_one_file_and_refuses_part_of_a_folder() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "a\n");
    f.write("dir/b.txt", "b\n");
    f.write("dir/c.txt", "c\n");
    f.commit_all();
    f.write("a.txt", "changed\n");
    f.svn(&["delete", "-q", "dir"]);
    let trash = f.base.join("trash");
    fs::create_dir(&trash).unwrap();
    let cancel = AtomicBool::new(false);
    let error = discard(
        &f.client(&cancel),
        &strings(&["dir/b.txt"]),
        &trash_into(&trash),
    )
    .unwrap_err();
    assert!(error.contains("dir"), "{error}");
    assert_eq!(f.state("dir"), "D");
    discard(
        &f.client(&cancel),
        &strings(&["a.txt"]),
        &trash_into(&trash),
    )
    .unwrap();
    assert_eq!(f.read("a.txt").as_deref(), Some("a\n"));
    assert_eq!(fs::read_to_string(trash.join("0")).unwrap(), "changed\n");
    let error = discard(
        &f.client(&cancel),
        &strings(&["a.txt"]),
        &trash_into(&trash),
    )
    .unwrap_err();
    assert!(error.contains("没有改动"), "{error}");
}

#[test]
fn describes_the_selected_changes_without_changing_them() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "one\ntwo\nthree\n");
    f.write("old.txt", "same\n");
    f.write("gone.txt", "bye\n");
    f.commit_all();
    f.write("a.txt", "one\nTWO\nthree\n");
    f.write("new.txt", "fresh\n");
    f.svn(&["move", "-q", "old.txt", "moved.txt"]);
    fs::remove_file(f.root.join("gone.txt")).unwrap();
    let before = f.svn(&["status"]);
    let cancel = AtomicBool::new(false);
    let all = strings(&["a.txt", "new.txt", "moved.txt", "gone.txt"]);
    let patch = selected_patch(&f.client(&cancel), &all).unwrap();
    assert!(
        patch.contains("diff --git a/a.txt b/a.txt") && patch.contains("+TWO"),
        "{patch}"
    );
    assert!(
        patch.contains("new file mode") && patch.contains("+fresh"),
        "{patch}"
    );
    assert!(
        patch.contains("rename from old.txt\nrename to moved.txt"),
        "{patch}"
    );
    assert!(
        patch.contains("deleted file mode") && patch.contains("-bye"),
        "{patch}"
    );
    assert!(!patch.contains("Index: "), "{patch}");
    assert_eq!(f.svn(&["status"]), before);
}

#[test]
fn searches_versioned_and_new_files() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "needle\n");
    f.write("ignored.o", "needle\n");
    f.svn(&["add", "-q", "--no-ignore", "ignored.o"]);
    f.commit_all();
    f.write("new/b.txt", "needle too\n");
    f.write("new/c.o", "needle\n");
    let repository = Repository::Svn(f.wc.clone());
    let query: crate::search::Query =
        serde_json::from_value(serde_json::json!({"pattern": "needle", "caseSensitive": false, "wholeWord": false, "regex": false})).unwrap();
    let results =
        crate::search::search(&f.root, Some(&repository), &query, &AtomicBool::new(false))
            .unwrap()
            .unwrap();
    let paths: Vec<&str> = results
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect();
    // The versioned object file is searched; the new one is ignored.
    assert_eq!(paths, ["a.txt", "ignored.o", "new/b.txt"]);
}

#[test]
fn refuses_to_edit_svn_metadata() {
    let Some(f) = fixture() else { return };
    assert!(workspace::local_path(&f.root, ".svn/wc.db").is_err());
    assert!(workspace::create(&f.root, ".svn/new.txt").is_err());
    // A folder of that name without a working copy in it is an ordinary folder.
    fs::create_dir_all(f.root.join("docs/.svn")).unwrap();
    assert!(workspace::local_path(&f.root, "docs/.svn/notes.txt").is_ok());
    let project = workspace::project(&f.root.join("docs").to_string_lossy()).unwrap();
    assert_eq!(project.root, f.root);
    assert_eq!(project.vcs, Some(Vcs::Svn));
}

#[test]
fn the_watcher_reports_svn_commands_and_skips_ignored_paths() {
    let Some(f) = fixture() else { return };
    f.write("a.txt", "a\n");
    f.commit_all();
    fs::create_dir_all(f.root.join("build")).unwrap();
    f.svn(&["propset", "-q", "svn:ignore", "build", "."]);
    f.svn(&["commit", "-q", "-m", "ignore"]);
    f.write("b.txt", "b\n");
    // The status the interface reads first tells the watcher what svn ignores.
    snapshot(&f.wc).unwrap();
    let (sender, changes) = mpsc::channel();
    let repository = Some(Repository::Svn(f.wc.clone()));
    let per_directory = cfg!(target_os = "linux");
    let _watcher =
        crate::watch::ProjectWatcher::start(f.root.clone(), per_directory, repository, move |_| {
            let _ = sender.send(());
        })
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let quiet = |what: &str| {
        assert!(
            changes.recv_timeout(Duration::from_millis(800)).is_err(),
            "{what} was reported"
        )
    };
    let reported = |what: &str| {
        changes
            .recv_timeout(Duration::from_secs(10))
            .unwrap_or_else(|_| panic!("{what} was not reported"));
        while changes.recv_timeout(Duration::from_millis(700)).is_ok() {}
    };
    f.write("build/out.js", "built\n");
    quiet("a change in an ignored folder");
    // svn in a terminal changes only its database.
    f.svn(&["add", "-q", "b.txt"]);
    reported("svn add");
    f.write("a.txt", "edited\n");
    reported("an edit");
}

#[test]
fn missing_tree_is_one_selection_even_when_status_lists_each_descendant() {
    let Some(f) = fixture() else { return };
    f.write("dir/top.txt", "top\n");
    f.write("dir/sub/deep/file.txt", "nested\n");
    f.commit_all();
    let paths = strings(&["dir/top.txt", "dir/sub/deep/file.txt"]);
    let cancel = AtomicBool::new(false);
    let client = f.client(&cancel);
    fs::remove_dir_all(f.root.join("dir")).unwrap();
    let changes = f.changes();
    for path in &paths {
        assert_eq!(changes[path].3.as_deref(), Some("dir"));
    }
    assert!(commit(&client, &paths[..1], "partial").is_err());
    assert!(discard(&client, &paths[1..], &|_| unreachable!()).is_err());
    discard(&client, &paths, &|_| unreachable!()).unwrap();
    assert_eq!(f.read(&paths[1]).as_deref(), Some("nested\n"));
    fs::remove_dir_all(f.root.join("dir")).unwrap();
    commit(&client, &paths, "remove tree").unwrap();
    assert!(f.changes().is_empty());
    assert!(f.svn(&["log", "-l", "1", "-v", &f.url]).contains("D /dir"));
}

#[test]
fn a_move_includes_nested_deletions_but_leaves_new_files_alone() {
    let Some(f) = fixture() else { return };
    f.write("src/keep.txt", "keep\n");
    f.write("src/old/removed.txt", "old\n");
    f.commit_all();
    f.svn(&["move", "-q", "src", "lib"]);
    f.svn(&["delete", "-q", "lib/old"]);
    f.write("lib/local.txt", "new\n");
    let changes = f.changes();
    assert_eq!(changes["lib/old/removed.txt"].3.as_deref(), Some("lib"));
    assert!(changes["lib/local.txt"].3.is_none());
    let cancel = AtomicBool::new(false);
    let repo = Repository::Svn(f.wc.clone());
    let client = repo.client(&f.root, &cancel);
    let paths = strings(&["lib/keep.txt", "lib/old/removed.txt"]);
    assert!(client.commit(&paths[..1], "partial").is_err());
    client.commit(&paths, "move and remove").unwrap();
    let log = f.svn(&["log", "-l", "1", "-v", &f.url]);
    assert!(
        log.contains("D /lib/old") && log.contains("D /src"),
        "{log}"
    );
    assert_eq!(f.state("lib/local.txt"), "?");
    assert_eq!(f.changes().len(), 1);
}

#[test]
fn history_pages_and_reads_previous_paths_in_a_subproject() {
    let Some(f) = fixture() else { return };
    f.write("项目/old@file.txt", "first\n");
    f.write("项目/remove", "gone\n");
    f.write("other", "outside\n");
    f.commit_all();
    // On Windows svn takes arguments in the system's character set. These commands run in the
    // folder so as not to name it, and `§` is in the Western and the Chinese one.
    let project = f.root.join("项目");
    f.svn_in(&project, &["move", "old@file.txt@", "new & §.txt"]);
    f.svn_in(&project, &["delete", "remove"]);
    f.write("项目/new & §.txt", "second\n");
    f.write("other", "also changed\n");
    f.svn(&["commit", "-m", "move & edit\n\nbody"]);
    let wc = WorkingCopy::new(&project);
    let page = wc.log(None, 1).unwrap();
    assert!(page.more);
    assert_eq!(page.commits[0].subject, "move & edit");
    assert!(page.commits[0].time > 0);
    let older = wc.log(Some("r2"), 1).unwrap();
    assert!(!older.more);
    assert_eq!(older.commits[0].hash, "r1");
    let details = wc.details("r2").unwrap();
    assert_eq!(details.message, "move & edit\n\nbody");
    assert_eq!(details.files.len(), 2, "{details:?}");
    assert_eq!(details.files[0].old_path.as_deref(), Some("old@file.txt"));
    let repo = Repository::Svn(Arc::new(wc));
    for file in details.files {
        let v = crate::history::Version {
            hash: "r2",
            path: &file.path,
            old_path: file.old_path.as_deref(),
            parent: Some("r1"),
            deleted: file.status == "D",
        };
        let doc = crate::history::document(&f.root, &repo, &v).unwrap();
        if v.deleted {
            assert!(!doc.exists);
            assert_eq!(doc.base.unwrap(), "gone\n");
        } else {
            assert_eq!(doc.text.unwrap(), "second\n");
            assert_eq!(doc.base.unwrap(), "first\n");
        }
    }
}

#[test]
fn editing_properties_commits_and_reverts_only_the_directory() {
    let Some(f) = fixture() else { return };
    f.write("dir/keep", "original\n");
    f.commit_all();
    f.write("dir/keep", "local\n");
    let flag = AtomicBool::new(false);
    let client = f.client(&flag);
    let edit = |name: &str, old: Option<&str>, value: Option<&str>| PropertyEdit {
        name: name.to_owned(),
        before: old.map(str::to_owned),
        value: value.map(str::to_owned),
    };
    set_property(
        &client,
        "dir/",
        edit("svn:ignore", None, Some("foo\nbar\n")),
    )
    .unwrap();
    set_property(
        &client,
        "./",
        edit("custom:tag", None, Some(" value & more ")),
    )
    .unwrap();
    let props = properties(&f.wc, "./").unwrap();
    assert_eq!(props.current["custom:tag"].value, " value & more ");
    assert!(set_property(&client, "./", edit("custom:tag", None, Some("oops"))).is_err());
    assert_eq!(
        properties(&f.wc, "dir/").unwrap().current["svn:ignore"].value,
        "foo\nbar\n"
    );
    let dirs = strings(&["./", "dir/"]);
    let patch = selected_patch(&client, &dirs).unwrap();
    assert!(
        patch.contains("svn:ignore") && !patch.contains("+local"),
        "{patch}"
    );
    commit(&client, &dirs, "properties only").unwrap();
    assert_eq!(f.state("dir/keep"), "M");
    let details = f.wc.details("r2").unwrap();
    assert_eq!(details.files.len(), 2);
    let v = crate::history::Version {
        hash: "r2",
        path: "./",
        old_path: None,
        parent: Some("r1"),
        deleted: false,
    };
    let repo = Repository::Svn(f.wc.clone());
    let doc = crate::history::document(&f.root, &repo, &v).unwrap();
    assert!(doc.text.unwrap().contains("custom:tag"));
    set_property(
        &client,
        "dir/",
        edit("svn:ignore", Some("foo\nbar\n"), None),
    )
    .unwrap();
    discard(&client, &dirs[1..], &|_| unreachable!()).unwrap();
    assert_eq!(f.state("dir/keep"), "M");
    assert!(properties(&f.wc, "dir/")
        .unwrap()
        .current
        .contains_key("svn:ignore"));
}

#[test]
fn resolves_text_and_directory_conflicts_independently() {
    let Some(f) = fixture() else { return };
    f.write("dir/a", "a\n");
    f.write("dir/b", "b\n");
    f.commit_all();
    checkout(&f.base, &f.url, "other");
    let other = f.base.join("other");
    for path in ["dir/a", "dir/b"] {
        fs::write(other.join(path), "incoming\n").unwrap();
        f.write(path, "local\n");
    }
    f.svn_in(&other, &["propset", "custom:tag", "server", "dir"]);
    f.svn_in(&other, &["commit", "-m", "incoming"]);
    f.svn(&["propset", "custom:tag", "mine", "dir"]);
    let flag = AtomicBool::new(false);
    let client = f.client(&flag);
    update(&client).unwrap();
    assert_eq!(f.changes().len(), 3, "{:?}", f.changes());
    let property = conflict(&f.wc, "dir/").unwrap();
    assert!(property.property && property.report.unwrap().contains("custom:tag"));
    resolve(&client, "dir/", &property.stamp, Resolution::Theirs).unwrap();
    assert_eq!(
        properties(&f.wc, "dir/").unwrap().current["custom:tag"].value,
        "server"
    );
    let a = conflict(&f.wc, "dir/a").unwrap();
    assert_eq!(a.mine.as_deref(), Some("local\n"));
    assert_eq!(a.theirs.as_deref(), Some("incoming\n"));
    assert_eq!(a.base.as_deref(), Some("a\n"));
    assert!(resolve(&client, "dir/a", &a.stamp, Resolution::Working).is_err());
    resolve(
        &client,
        "dir/a",
        &a.stamp,
        Resolution::Merge {
            result: "combined\n".into(),
        },
    )
    .unwrap();
    assert_eq!(f.read("dir/a").unwrap(), "combined\n");
    let b = conflict(&f.wc, "dir/b").unwrap();
    f.write("dir/b", "new edits\n");
    assert!(resolve(&client, "dir/b", &b.stamp, Resolution::Mine).is_err());
    let b = conflict(&f.wc, "dir/b").unwrap();
    resolve(&client, "dir/b", &b.stamp, Resolution::Mine).unwrap();
    assert_eq!(f.read("dir/b").unwrap(), "local\n");
    assert!(f.changes().values().all(|entry| entry.0 == Shown::Modified));
}

#[test]
fn added_directories_never_silently_commit_unselected_properties() {
    let Some(f) = fixture() else { return };
    f.write("new/file", "content");
    f.svn(&["add", "new"]);
    f.svn(&["propset", "custom:tag", "test", "new"]);
    let flag = AtomicBool::new(false);
    let client = f.client(&flag);
    assert!(f.changes().contains_key("new/"));
    assert!(commit(&client, &strings(&["new/file"]), "child").is_err());
    discard(&client, &strings(&["new/"]), &|_| unreachable!()).unwrap();
    assert_eq!(f.state("new/file"), "A");
    assert!(properties(&f.wc, "new").unwrap().current.is_empty());
    f.svn(&["propset", "custom:tag", "test", "new"]);
    commit(&client, &strings(&["new/", "new/file"]), "new directory").unwrap();
    assert_eq!(f.svn(&["status"]), "");
}
