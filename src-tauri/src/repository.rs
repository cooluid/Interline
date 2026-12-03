//! Git operations the user starts explicitly. Unlike reading changes, these run the
//! repository's hooks and filters, as `git` on the command line would.

use crate::workspace::{self, io_error, Status};
use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub const CANCELLED: &str = "操作已取消";
/// Long enough for slow hooks and networks; the user can cancel sooner.
const TIME_LIMIT: Duration = Duration::from_secs(600);

/// A repository root together with the flag that cancels whatever it is running.
pub struct Repo<'a> {
    root: &'a Path,
    cancel: &'a AtomicBool,
}

type Env<'a> = &'a [(&'a str, &'a OsStr)];

impl<'a> Repo<'a> {
    pub fn new(root: &'a Path, cancel: &'a AtomicBool) -> Self {
        Self { root, cancel }
    }

    fn run(&self, args: &[&str], input: Option<Vec<u8>>, env: Env) -> Result<Output, String> {
        let mut command = workspace::command(self.root)?;
        command.args(args).envs(env.iter().copied());
        run_cancellable(command, input, self.cancel, TIME_LIMIT)
    }

    fn succeeds(&self, args: &[&str]) -> Result<bool, String> {
        Ok(self.run(args, None, &[])?.status.success())
    }

    fn check(
        &self,
        action: &str,
        args: &[&str],
        input: Option<Vec<u8>>,
        env: Env,
    ) -> Result<Vec<u8>, String> {
        let out = self.run(args, input, env)?;
        if out.status.success() {
            Ok(out.stdout)
        } else {
            Err(explain(action, &out))
        }
    }

    fn value(&self, args: &[&str]) -> Result<Option<String>, String> {
        let out = self.run(args, None, &[])?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        Ok((out.status.success() && !text.is_empty()).then_some(text))
    }

    fn git_dir(&self) -> Result<PathBuf, String> {
        self.value(&["rev-parse", "--absolute-git-dir"])?
            .map(PathBuf::from)
            .ok_or_else(|| "无法找到仓库的 .git 目录".into())
    }

    fn branch(&self, action: &str) -> Result<String, String> {
        self.value(&["symbolic-ref", "--short", "-q", "HEAD"])?
            .ok_or_else(|| format!("{action}失败：当前没有检出分支（处于分离 HEAD 状态）"))
    }

    /// The remote and remote ref that `branch` tracks, if any.
    fn upstream(&self, branch: &str) -> Result<Option<(String, String)>, String> {
        let remote = self.value(&["config", "--get", &format!("branch.{branch}.remote")])?;
        let merge = self.value(&["config", "--get", &format!("branch.{branch}.merge")])?;
        Ok(match (remote, merge) {
            (Some(remote), Some(merge)) if remote != "." => Some((remote, merge)),
            _ => None,
        })
    }

    /// Settings for commands that talk to a remote and must fail instead of prompting.
    fn network_env(&self) -> Result<Vec<(&'static str, OsString)>, String> {
        let mut env = vec![("GIT_MERGE_AUTOEDIT", OsString::from("no"))];
        let custom_ssh = std::env::var_os("GIT_SSH_COMMAND").is_some()
            || std::env::var_os("GIT_SSH").is_some()
            || self
                .value(&["config", "--get", "core.sshCommand"])?
                .is_some();
        if !custom_ssh {
            env.push(("GIT_SSH_COMMAND", OsString::from("ssh -o BatchMode=yes")));
        }
        Ok(env)
    }

    fn network(&self, action: &str, args: &[&str]) -> Result<(), String> {
        let owned = self.network_env()?;
        let env: Vec<(&str, &OsStr)> = owned.iter().map(|(k, v)| (*k, v.as_os_str())).collect();
        self.check(action, args, None, &env).map(drop)
    }
}

/// Runs `command` to completion unless `cancel` is set or `limit` passes first.
pub fn run_cancellable(
    mut command: Command,
    input: Option<Vec<u8>>,
    cancel: &AtomicBool,
    limit: Duration,
) -> Result<Output, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(io_error("无法运行 Git"))?;
    if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
        thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
        });
    }
    let stdout = collect(child.stdout.take());
    let stderr = collect(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(io_error("无法运行 Git"))? {
            break status;
        }
        if cancel.load(Ordering::Relaxed) {
            terminate(&mut child);
            return Err(CANCELLED.into());
        }
        if started.elapsed() > limit {
            terminate(&mut child);
            return Err("Git 操作超时，已停止".into());
        }
        thread::sleep(Duration::from_millis(40));
    };
    Ok(Output {
        status,
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
    })
}

fn collect(pipe: Option<impl Read + Send + 'static>) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        bytes
    })
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        // SIGTERM lets Git remove its lock files; SIGKILL would leave index.lock behind.
        if let Ok(pid) = libc::pid_t::try_from(child.id()) {
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(40));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Turns a failed command's output into a message, explaining the failures users can act on.
fn explain(action: &str, out: &Output) -> String {
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    let lower = text.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    let hint = if has(&["please tell me who you are", "author identity unknown"]) {
        Some("还没有设置 Git 的用户名和邮箱。请在终端运行 git config --global user.name \"名字\" 和 git config --global user.email \"邮箱\"。")
    } else if has(&["not possible to fast-forward"]) {
        Some("本地和远程各有新的提交，无法直接快进。请在终端合并或变基后再继续。")
    } else if has(&[
        "would be overwritten by merge",
        "untracked working tree files would be overwritten",
    ]) {
        Some("拉取会覆盖本地尚未提交的改动。请先提交或放弃这些文件，再拉取。")
    } else if has(&["[rejected]", "non-fast-forward", "fetch first"]) {
        Some("远程有本地还没有的提交，请先拉取。")
    } else if has(&[
        "terminal prompts disabled",
        "could not read username",
        "could not read password",
        "authentication failed",
        "permission denied (publickey",
        "host key verification failed",
    ]) {
        Some("远程仓库需要认证。请先确认在终端里能正常运行 git push 和 git pull，例如配置凭据管理器或 SSH 密钥。")
    } else if has(&[
        "could not resolve host",
        "connection timed out",
        "network is unreachable",
        "connection refused",
        "failed to connect",
    ]) {
        Some("无法连接远程仓库，请检查网络。")
    } else {
        None
    };
    if let Some(hint) = hint {
        return format!("{action}失败：{hint}");
    }
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let detail = lines[lines.len().saturating_sub(12)..].join("\n");
    if detail.is_empty() {
        format!("{action}失败")
    } else {
        format!("{action}失败：{detail}")
    }
}

fn in_progress(git_dir: &Path) -> bool {
    [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
    ]
    .iter()
    .any(|name| git_dir.join(name).exists())
}

fn pathspec(paths: &[String]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for path in paths {
        bytes.extend_from_slice(path.as_bytes());
        bytes.push(0);
    }
    bytes
}

const FROM_STDIN: [&str; 2] = ["--pathspec-from-file=-", "--pathspec-file-nul"];

/// The selected changed paths, plus the source path of each rename.
fn expand(snapshot: &workspace::Snapshot, selected: &[String]) -> Result<Vec<String>, String> {
    let mut paths: Vec<String> = Vec::new();
    for path in selected {
        workspace::relative(path)?;
        let Some(change) = snapshot.changes.get(path) else {
            continue;
        };
        if change.status == Status::Conflicted {
            return Err(format!("“{path}”有未解决的冲突，请在终端处理"));
        }
        for candidate in std::iter::once(path).chain(change.old_path.as_ref()) {
            workspace::relative(candidate)?;
            if !paths.contains(candidate) {
                paths.push(candidate.clone());
            }
        }
    }
    if paths.is_empty() {
        return Err("选中的文件已经没有改动".into());
    }
    Ok(paths)
}

/// Commits the work-tree state of the selected files and nothing else. Other staged
/// changes stay staged, like `git commit --only`.
pub fn commit(repo: &Repo, selected: &[String], message: &str) -> Result<(), String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("请填写提交信息".into());
    }
    let git_dir = repo.git_dir()?;
    if in_progress(&git_dir) {
        return Err("仓库正在合并、变基或拣选，请在终端完成后再提交".into());
    }
    let paths = expand(&workspace::snapshot(repo.root, true)?, selected)?;
    let has_head = repo.succeeds(&["rev-parse", "--verify", "-q", "HEAD"])?;
    // `git add` on a scratch index built from HEAD stages deletions and renames of the
    // selected paths without touching the user's own index.
    let scratch = tempfile::Builder::new()
        .prefix("interline-")
        .tempdir_in(&git_dir)
        .map_err(io_error("无法准备提交"))?;
    let index = scratch.path().join("index");
    let env: &[(&str, &OsStr)] = &[("GIT_INDEX_FILE", index.as_os_str())];
    let base = if has_head { "HEAD" } else { "--empty" };
    repo.check("提交", &["read-tree", base], None, env)?;
    let add = [&["--literal-pathspecs", "add", "-A"][..], &FROM_STDIN].concat();
    repo.check("提交", &add, Some(pathspec(&paths)), env)?;
    let unchanged = if has_head {
        repo.run(&["diff", "--cached", "--quiet", "HEAD"], None, env)?
            .status
            .success()
    } else {
        repo.check("提交", &["ls-files"], None, env)?.is_empty()
    };
    if unchanged {
        return Err("选中的文件与上次提交相同，没有可提交的内容".into());
    }
    repo.check("提交", &["commit", "-q", "-m", message], None, env)?;
    // Bring the user's index in line with the new commit for exactly these paths.
    let reset = [&["--literal-pathspecs", "reset", "-q"][..], &FROM_STDIN].concat();
    repo.check("更新暂存区", &reset, Some(pathspec(&paths)), &[])?;
    Ok(())
}

/// Pushes the current branch to its upstream, or publishes it when it has none.
pub fn push(repo: &Repo) -> Result<(), String> {
    let branch = repo.branch("推送")?;
    if let Some((remote, merge)) = repo.upstream(&branch)? {
        return repo.network("推送", &["push", &remote, &format!("HEAD:{merge}")]);
    }
    let remotes = String::from_utf8_lossy(&repo.check("推送", &["remote"], None, &[])?)
        .lines()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let remote = match remotes.as_slice() {
        [] => return Err("推送失败：还没有远程仓库，请先在终端用 git remote add 添加".into()),
        [only] => only.clone(),
        _ if remotes.iter().any(|r| r == "origin") => "origin".to_owned(),
        _ => return Err("推送失败：有多个远程仓库，请先在终端为当前分支设置上游".into()),
    };
    let target = format!("HEAD:refs/heads/{branch}");
    repo.network("推送", &["push", "-u", &remote, &target])
}

/// Fetches the upstream and fast-forwards to it; never creates a merge or rebases.
pub fn pull(repo: &Repo) -> Result<(), String> {
    let branch = repo.branch("拉取")?;
    if repo.upstream(&branch)?.is_none() {
        return Err("拉取失败：当前分支还没有对应的远程分支。推送一次即可建立关联。".into());
    }
    repo.network("拉取", &["pull", "--ff-only", "--no-rebase"])
}

/// Restores one changed file to HEAD. The current work-tree copy goes to `trash` first,
/// so a mistaken discard can be undone from there.
pub fn discard(
    repo: &Repo,
    path: &str,
    trash: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<(), String> {
    let snapshot = workspace::snapshot(repo.root, true)?;
    let change = snapshot
        .changes
        .get(path)
        .ok_or("放弃失败：这个文件已经没有改动")?;
    if change.status == Status::Conflicted {
        return Err(format!("“{path}”有未解决的冲突，请在终端处理"));
    }
    let paths = expand(&snapshot, &[path.to_owned()])?;
    let mut present = Vec::new();
    for p in &paths {
        let full = workspace::local_path(repo.root, p)?;
        match std::fs::symlink_metadata(&full) {
            Ok(meta) if meta.is_dir() => {
                return Err("放弃失败：不支持文件夹或子模块".into());
            }
            Ok(_) => present.push(full),
            Err(_) => {}
        }
    }
    for full in present {
        trash(&full).map_err(|e| format!("无法移到废纸篓：{e}"))?;
    }
    let (mut restore, mut untrack) = (Vec::new(), Vec::new());
    for p in paths {
        if repo.succeeds(&["cat-file", "-e", &format!("HEAD:{p}")])? {
            restore.push(p);
        } else if repo.succeeds(&[
            "--literal-pathspecs",
            "ls-files",
            "--error-unmatch",
            "--",
            &p,
        ])? {
            untrack.push(p);
        }
    }
    if !restore.is_empty() {
        let args = [
            &[
                "--literal-pathspecs",
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
            ][..],
            &FROM_STDIN,
        ]
        .concat();
        repo.check("放弃", &args, Some(pathspec(&restore)), &[])?;
    }
    if !untrack.is_empty() {
        let args = [
            &["--literal-pathspecs", "rm", "-q", "--cached"][..],
            &FROM_STDIN,
        ]
        .concat();
        repo.check("放弃", &args, Some(pathspec(&untrack)), &[])?;
    }
    Ok(())
}

pub fn move_to_trash(path: &Path) -> io::Result<()> {
    #[allow(unused_mut)]
    let mut context = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        // The Finder method needs an automation permission prompt.
        context.set_delete_method(DeleteMethod::NsFileManager);
    }
    context
        .delete(path)
        .map_err(|e| io::Error::other(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Arc;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = workspace::command(dir)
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

    /// Fixture repositories carry their own throwaway identity and ignore global hooks.
    fn configure(dir: &Path) {
        for (key, value) in [
            ("user.name", "Interline Test"),
            ("user.email", "test@example.invalid"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", ".git/hooks"),
        ] {
            git(dir, &["config", key, value]);
        }
    }

    struct Fixture {
        _dirs: Vec<tempfile::TempDir>,
        root: PathBuf,
    }

    fn temp() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap();
        (dir, path)
    }

    fn repository(files: &[(&str, &str)]) -> Fixture {
        let (dir, root) = temp();
        git(&root, &["init", "-q", "-b", "main"]);
        configure(&root);
        for (name, text) in files {
            write(&root, name, text);
        }
        if !files.is_empty() {
            git(&root, &["add", "-A"]);
            git(&root, &["commit", "-q", "-m", "initial"]);
        }
        Fixture {
            _dirs: vec![dir],
            root,
        }
    }

    fn write(root: &Path, name: &str, text: &str) {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn status(root: &Path) -> String {
        git(root, &["status", "--porcelain=v1", "-uall"])
    }

    fn committed(root: &Path) -> String {
        git(root, &["show", "--name-status", "--format=", "HEAD"])
    }

    fn with_repo<T>(root: &Path, job: impl FnOnce(&Repo) -> T) -> T {
        let cancel = AtomicBool::new(false);
        job(&Repo::new(root, &cancel))
    }

    fn paths(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[test]
    fn commits_only_the_selected_files() {
        let f = repository(&[("a.txt", "a\n"), ("b.txt", "b\n"), ("staged.txt", "s\n")]);
        write(&f.root, "a.txt", "a2\n");
        write(&f.root, "b.txt", "b2\n");
        write(&f.root, "new.txt", "n\n");
        write(&f.root, "staged.txt", "s2\n");
        git(&f.root, &["add", "staged.txt"]);
        with_repo(&f.root, |r| {
            commit(r, &paths(&["a.txt", "new.txt"]), "  Pick two\n")
        })
        .unwrap();
        assert_eq!(committed(&f.root), "M\ta.txt\nA\tnew.txt");
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "Pick two");
        assert_eq!(status(&f.root), "M b.txt\nM  staged.txt");
    }

    #[test]
    fn commits_renames_and_deletions() {
        let f = repository(&[("old.txt", "same\n"), ("gone.txt", "g\n")]);
        git(&f.root, &["mv", "old.txt", "new.txt"]);
        fs::remove_file(f.root.join("gone.txt")).unwrap();
        with_repo(&f.root, |r| {
            commit(r, &paths(&["new.txt", "gone.txt"]), "Move")
        })
        .unwrap();
        assert_eq!(committed(&f.root), "D\tgone.txt\nR100\told.txt\tnew.txt");
        assert_eq!(status(&f.root), "");
    }

    #[cfg(unix)]
    #[test]
    fn treats_paths_literally() {
        let f = repository(&[("base.txt", "x\n")]);
        write(&f.root, "*.md", "star\n");
        write(&f.root, "other.md", "other\n");
        with_repo(&f.root, |r| commit(r, &paths(&["*.md"]), "Literal")).unwrap();
        assert_eq!(committed(&f.root), "A\t*.md");
        assert_eq!(status(&f.root), "?? other.md");
    }

    #[test]
    fn makes_the_first_commit() {
        let f = repository(&[]);
        write(&f.root, "a.txt", "a\n");
        write(&f.root, "b.txt", "b\n");
        with_repo(&f.root, |r| commit(r, &paths(&["a.txt"]), "First")).unwrap();
        assert_eq!(committed(&f.root), "A\ta.txt");
        assert_eq!(status(&f.root), "?? b.txt");
    }

    #[test]
    fn refuses_commits_it_cannot_make() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "a2\n");
        let attempt = |selected: &[&str], message: &str| {
            with_repo(&f.root, |r| commit(r, &paths(selected), message)).unwrap_err()
        };
        assert_eq!(attempt(&["a.txt"], "  "), "请填写提交信息");
        assert_eq!(attempt(&["unchanged.txt"], "x"), "选中的文件已经没有改动");
        assert_eq!(attempt(&["../a.txt"], "x"), "文件路径无效");
        fs::write(f.root.join(".git/MERGE_HEAD"), "0000\n").unwrap();
        assert!(attempt(&["a.txt"], "x").contains("正在合并"));
    }

    #[cfg(unix)]
    #[test]
    fn reports_hook_output() {
        use std::os::unix::fs::PermissionsExt;
        let f = repository(&[("a.txt", "a\n")]);
        let hook = f.root.join(".git/hooks/pre-commit");
        fs::write(
            &hook,
            "#!/bin/sh\necho 'lint: missing semicolon' >&2\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        write(&f.root, "a.txt", "a2\n");
        let error = with_repo(&f.root, |r| commit(r, &paths(&["a.txt"]), "Try")).unwrap_err();
        assert!(error.starts_with("提交失败："), "{error}");
        assert!(error.contains("lint: missing semicolon"), "{error}");
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "initial");
        assert_eq!(status(&f.root), "M a.txt");
    }

    #[test]
    fn explains_a_missing_identity() {
        let f = repository(&[("a.txt", "a\n")]);
        git(&f.root, &["config", "user.useConfigOnly", "true"]);
        git(&f.root, &["config", "--unset", "user.email"]);
        write(&f.root, "a.txt", "a2\n");
        let cancel = AtomicBool::new(false);
        let repo = Repo::new(&f.root, &cancel);
        // Identity from the environment would hide the missing configuration.
        // Hide the global config, which may provide an email.
        let env: &[(&str, &OsStr)] = &[
            ("HOME", f.root.as_os_str()),
            ("XDG_CONFIG_HOME", f.root.as_os_str()),
            ("GIT_CONFIG_NOSYSTEM", OsStr::new("1")),
        ];
        let out = repo.run(&["commit", "-q", "-am", "x"], None, env).unwrap();
        assert!(!out.status.success());
        assert!(explain("提交", &out).contains("用户名和邮箱"));
    }

    /// A bare remote with two clones that share its `main` branch.
    fn remote_pair() -> (Fixture, PathBuf, PathBuf) {
        let (remote_dir, remote) = temp();
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        let seed = repository(&[("a.txt", "a\n")]);
        git(
            &seed.root,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&seed.root, &["push", "-q", "-u", "origin", "main"]);
        let (other_dir, other) = temp();
        git(&other, &["clone", "-q", remote.to_str().unwrap(), "."]);
        configure(&other);
        let root = seed.root.clone();
        let mut dirs = seed._dirs;
        dirs.extend([remote_dir, other_dir]);
        (
            Fixture {
                _dirs: dirs,
                root: root.clone(),
            },
            root,
            other,
        )
    }

    fn change_and_commit(root: &Path, name: &str, text: &str) {
        write(root, name, text);
        git(root, &["add", name]);
        git(root, &["commit", "-q", "-m", name]);
    }

    #[test]
    fn publishes_a_new_branch_and_tracks_it() {
        let (_f, mine, _other) = remote_pair();
        git(&mine, &["switch", "-q", "-c", "topic"]);
        change_and_commit(&mine, "t.txt", "t\n");
        with_repo(&mine, push).unwrap();
        assert_eq!(
            git(&mine, &["rev-parse", "--abbrev-ref", "@{u}"]),
            "origin/topic"
        );
        let snapshot = workspace::snapshot(&mine, true).unwrap();
        assert_eq!(snapshot.upstream.as_deref(), Some("origin/topic"));
        assert_eq!(snapshot.ahead, 0);
    }

    #[test]
    fn pushes_and_pulls_with_fast_forwards() {
        let (_f, mine, other) = remote_pair();
        change_and_commit(&mine, "a.txt", "mine\n");
        assert_eq!(workspace::snapshot(&mine, true).unwrap().ahead, 1);
        with_repo(&mine, push).unwrap();
        with_repo(&other, pull).unwrap();
        assert_eq!(fs::read_to_string(other.join("a.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn explains_rejected_pushes_and_diverged_pulls() {
        let (_f, mine, other) = remote_pair();
        change_and_commit(&other, "b.txt", "theirs\n");
        with_repo(&other, push).unwrap();
        change_and_commit(&mine, "c.txt", "mine\n");
        let error = with_repo(&mine, push).unwrap_err();
        assert_eq!(error, "推送失败：远程有本地还没有的提交，请先拉取。");
        let error = with_repo(&mine, pull).unwrap_err();
        assert!(error.contains("无法直接快进"), "{error}");
        assert_eq!(fs::read_to_string(mine.join("c.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn explains_pulls_that_would_overwrite_local_edits() {
        let (_f, mine, other) = remote_pair();
        change_and_commit(&other, "a.txt", "theirs\n");
        with_repo(&other, push).unwrap();
        write(&mine, "a.txt", "local edit\n");
        let error = with_repo(&mine, pull).unwrap_err();
        assert!(error.contains("覆盖本地尚未提交的改动"), "{error}");
        assert_eq!(
            fs::read_to_string(mine.join("a.txt")).unwrap(),
            "local edit\n"
        );
    }

    #[test]
    fn needs_an_upstream_or_a_remote() {
        let f = repository(&[("a.txt", "a\n")]);
        assert!(with_repo(&f.root, pull)
            .unwrap_err()
            .contains("还没有对应的远程分支"));
        assert!(with_repo(&f.root, push)
            .unwrap_err()
            .contains("还没有远程仓库"));
    }

    /// A trash that moves files into a scratch folder and records what it received.
    fn recording_trash(into: &Path) -> impl Fn(&Path) -> io::Result<()> + '_ {
        move |path: &Path| fs::rename(path, into.join(path.file_name().unwrap()))
    }

    #[test]
    fn discards_edits_after_trashing_them() {
        let f = repository(&[("a.txt", "a\n"), ("gone.txt", "g\n")]);
        let (_bin_dir, bin) = temp();
        write(&f.root, "a.txt", "edited\n");
        git(&f.root, &["add", "a.txt"]);
        write(&f.root, "a.txt", "edited again\n");
        fs::remove_file(f.root.join("gone.txt")).unwrap();
        with_repo(&f.root, |r| discard(r, "a.txt", &recording_trash(&bin))).unwrap();
        with_repo(&f.root, |r| discard(r, "gone.txt", &recording_trash(&bin))).unwrap();
        assert_eq!(fs::read_to_string(f.root.join("a.txt")).unwrap(), "a\n");
        assert_eq!(
            fs::read_to_string(bin.join("a.txt")).unwrap(),
            "edited again\n"
        );
        assert_eq!(fs::read_to_string(f.root.join("gone.txt")).unwrap(), "g\n");
        assert_eq!(status(&f.root), "");
    }

    #[test]
    fn discards_new_and_renamed_files() {
        let f = repository(&[("old.txt", "o\n")]);
        let (_bin_dir, bin) = temp();
        write(&f.root, "untracked.txt", "u\n");
        write(&f.root, "staged-new.txt", "s\n");
        git(&f.root, &["add", "staged-new.txt"]);
        git(&f.root, &["mv", "old.txt", "new.txt"]);
        for path in ["untracked.txt", "staged-new.txt", "new.txt"] {
            with_repo(&f.root, |r| discard(r, path, &recording_trash(&bin))).unwrap();
        }
        assert_eq!(status(&f.root), "");
        assert!(f.root.join("old.txt").exists());
        for path in ["untracked.txt", "staged-new.txt", "new.txt"] {
            assert!(bin.join(path).exists(), "{path} was not trashed");
        }
    }

    #[test]
    fn keeps_files_when_the_trash_fails() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "precious\n");
        let refuse = |_: &Path| -> io::Result<()> { Err(io::Error::other("no trash here")) };
        let error = with_repo(&f.root, |r| discard(r, "a.txt", &refuse)).unwrap_err();
        assert!(error.contains("no trash here"));
        assert_eq!(
            fs::read_to_string(f.root.join("a.txt")).unwrap(),
            "precious\n"
        );
    }

    /// Touches the real system trash, so it only runs on request:
    /// `cargo test -- --ignored moves_files_to_the_system_trash`.
    #[test]
    #[ignore]
    fn moves_files_to_the_system_trash() {
        let (_dir, root) = temp();
        let file = root.join(format!("interline-trash-check-{}.txt", std::process::id()));
        fs::write(&file, "safe to delete\n").unwrap();
        move_to_trash(&file).unwrap();
        assert!(!file.exists());
    }

    #[cfg(unix)]
    fn sleeper() -> Command {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 30"]);
        command
    }

    #[cfg(unix)]
    #[test]
    fn cancels_a_running_command() {
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            flag.store(true, Ordering::Relaxed);
        });
        let started = Instant::now();
        let result = run_cancellable(sleeper(), None, &cancel, TIME_LIMIT);
        assert_eq!(result.unwrap_err(), CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn stops_commands_that_take_too_long() {
        let cancel = AtomicBool::new(false);
        let result = run_cancellable(sleeper(), None, &cancel, Duration::from_millis(200));
        assert!(result.unwrap_err().contains("超时"));
    }
}
