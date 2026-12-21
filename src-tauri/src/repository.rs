//! Git operations the user starts explicitly. Unlike reading changes, these run the
//! repository's hooks and filters, as `git` on the command line would.

use crate::workspace::{self, io_error, Status};
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// The error of a cancelled operation. The interface recognises a cancellation by this exact
/// text (`CANCELLED` in `src/operations.ts`).
pub fn cancelled() -> &'static str {
    tr!("操作已取消", "Operation cancelled")
}
/// Long enough for slow hooks and networks; the user can cancel sooner.
const TIME_LIMIT: Duration = Duration::from_secs(600);
/// How long to keep reading output once the command has exited. A program it left running,
/// such as one started by a hook, can hold the pipes open indefinitely.
const OUTPUT_GRACE: Duration = Duration::from_secs(2);
/// The cancel flag of steps that must finish once they start.
static NEVER: AtomicBool = AtomicBool::new(false);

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

    /// The same repository with nothing able to cancel it, for steps that must finish.
    fn steady(&self) -> Repo<'a> {
        Repo {
            root: self.root,
            cancel: &NEVER,
        }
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
            .ok_or_else(|| {
                tr!(
                    "无法找到仓库的 .git 目录",
                    "Couldn't find the repository's .git folder"
                )
                .into()
            })
    }

    fn branch(&self, action: &str) -> Result<String, String> {
        self.value(&["symbolic-ref", "--short", "-q", "HEAD"])?
            .ok_or_else(|| {
                tr!(
                    format!("{action}失败：当前没有检出分支（处于分离 HEAD 状态）"),
                    format!("{action} failed: no branch is checked out (HEAD is detached)")
                )
            })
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
    /// In the background, credential helpers and SSH must not open windows either.
    fn network_env(&self, background: bool) -> Result<Vec<(&'static str, OsString)>, String> {
        let mut env = vec![("GIT_MERGE_AUTOEDIT", OsString::from("no"))];
        if background {
            env.push(("GCM_INTERACTIVE", OsString::from("never")));
            env.push(("SSH_ASKPASS_REQUIRE", OsString::from("never")));
        }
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
        self.network_as(action, args, false).map(drop)
    }

    fn network_as(&self, action: &str, args: &[&str], background: bool) -> Result<Vec<u8>, String> {
        let owned = self.network_env(background)?;
        let env: Vec<(&str, &OsStr)> = owned.iter().map(|(k, v)| (*k, v.as_os_str())).collect();
        self.check(action, args, None, &env)
    }
}

/// Runs `command` to completion unless `cancel` is set or `limit` passes first.
pub fn run_cancellable(
    command: Command,
    input: Option<Vec<u8>>,
    cancel: &AtomicBool,
    limit: Duration,
) -> Result<Output, String> {
    run_cancellable_as(command, input, cancel, limit, "Git")
}

/// `run_cancellable` for a command of `program`, which its messages name.
pub(crate) fn run_cancellable_as(
    mut command: Command,
    input: Option<Vec<u8>>,
    cancel: &AtomicBool,
    limit: Duration,
    program: &str,
) -> Result<Output, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled().into());
    }
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // A process group of its own lets `terminate` stop the hooks, ssh and helpers Git starts.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let action = tr!(
        format!("无法运行 {program}"),
        format!("Couldn't run {program}")
    );
    let cannot_run = io_error(&action);
    let mut child = command.spawn().map_err(&cannot_run)?;
    if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
        thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
        });
    }
    let stdout = Pipe::read(child.stdout.take());
    let stderr = Pipe::read(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(&cannot_run)? {
            break status;
        }
        if cancel.load(Ordering::Relaxed) {
            terminate(&mut child);
            return Err(cancelled().into());
        }
        if started.elapsed() > limit {
            terminate(&mut child);
            return Err(tr!(
                format!("{program} 操作超时，已停止"),
                format!("The {program} operation took too long and was stopped")
            ));
        }
        thread::sleep(Duration::from_millis(40));
    };
    let until = Instant::now() + OUTPUT_GRACE;
    Ok(Output {
        status,
        stdout: stdout.finish(until),
        stderr: stderr.finish(until),
    })
}

/// Output read on a thread of its own, so that a pipe left open cannot hold up the caller.
struct Pipe {
    bytes: Arc<Mutex<Vec<u8>>>,
    closed: mpsc::Receiver<()>,
}

impl Pipe {
    fn read(pipe: Option<impl Read + Send + 'static>) -> Self {
        let bytes = Arc::new(Mutex::new(Vec::new()));
        let (sender, closed) = mpsc::channel();
        let shared = bytes.clone();
        thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut chunk = [0; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            if let Ok(mut bytes) = shared.lock() {
                                bytes.extend_from_slice(&chunk[..n]);
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            }
            let _ = sender.send(());
        });
        Self { bytes, closed }
    }

    /// Everything read so far, after waiting until `until` at most for the pipe to close.
    fn finish(self, until: Instant) -> Vec<u8> {
        let _ = self
            .closed
            .recv_timeout(until.saturating_duration_since(Instant::now()));
        self.bytes
            .lock()
            .map(|mut bytes| std::mem::take(&mut *bytes))
            .unwrap_or_default()
    }
}

/// Stops the command and everything it started. SIGTERM comes first so Git can remove its
/// lock files (SIGKILL would leave index.lock behind); whatever still runs after three
/// seconds is killed.
fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        let group = libc::pid_t::try_from(child.id()).ok();
        // SAFETY: `kill` only sends a signal; a negative pid addresses the process group that
        // `run_cancellable` created for this command.
        let signal = |number| group.map(|pid| unsafe { libc::kill(-pid, number) });
        signal(libc::SIGTERM);
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let exited = matches!(child.try_wait(), Ok(Some(_)));
            if exited && signal(0) != Some(0) {
                break;
            }
            if Instant::now() >= deadline {
                signal(libc::SIGKILL);
                break;
            }
            thread::sleep(Duration::from_millis(40));
        }
    }
    #[cfg(windows)]
    {
        // Git for Windows runs the real git.exe from a launcher, so end the whole tree.
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// The folder of the worktree that has a branch checked out, when that is why Git refused
/// to switch to it: `is already used by worktree at '<folder>'`, or in older versions,
/// `is already checked out at '<folder>'`.
fn elsewhere(text: &str) -> Option<&str> {
    [
        "is already used by worktree at '",
        "is already checked out at '",
    ]
    .iter()
    .find_map(|lead| {
        let rest = &text[text.find(lead)? + lead.len()..];
        rest.find('\'').map(|end| &rest[..end])
    })
}

/// Turns a failed command's output into a message, explaining the failures users can act on.
fn explain(action: &str, out: &Output) -> String {
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    if let Some(folder) = elsewhere(&text) {
        return tr!(
            format!("{action}失败：这个分支已经在另一个工作树里检出：{folder}。Git 不允许同一个分支同时在两处检出，请在那个文件夹里使用它，或者先在那边切换到别的分支。"),
            format!("{action} failed: that branch is already checked out in another worktree: {folder}. Git checks a branch out in one place at a time, so use it in that folder, or switch that worktree to another branch first.")
        );
    }
    let lower = text.to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    let hint = if has(&["please tell me who you are", "author identity unknown"]) {
        Some(tr!(
            "还没有设置 Git 的用户名和邮箱。请在终端运行 git config --global user.name \"名字\" 和 git config --global user.email \"邮箱\"。",
            "Git doesn't have your name and email yet. In a terminal, run git config --global user.name \"Your Name\" and git config --global user.email \"you@example.com\"."
        ))
    } else if has(&["not possible to fast-forward"]) {
        Some(tr!(
            "本地和远程各有新的提交，无法直接快进。请在终端合并或变基后再继续。",
            "The local branch and the remote both have new commits, so a fast-forward isn't possible. Merge or rebase in a terminal, then continue."
        ))
    } else if has(&[
        "would be overwritten by checkout",
        "before you switch branches",
    ]) {
        Some(tr!(
            "切换分支会覆盖尚未提交的改动。请先提交或放弃这些文件，再切换。",
            "Switching would overwrite changes that aren't committed yet. Commit or discard those files first, then switch."
        ))
    } else if has(&["already exists"]) {
        Some(tr!(
            "已经有同名的本地分支。",
            "A local branch with that name already exists."
        ))
    } else if has(&[
        "would be overwritten by merge",
        "untracked working tree files would be overwritten",
    ]) {
        Some(tr!(
            "拉取会覆盖本地尚未提交的改动。请先提交或放弃这些文件，再拉取。",
            "Pulling would overwrite local changes that aren't committed yet. Commit or discard those files first, then pull."
        ))
    } else if has(&["[rejected]", "non-fast-forward", "fetch first"]) {
        Some(tr!(
            "远程有本地还没有的提交，请先拉取。",
            "The remote has commits that you don't have locally. Pull first."
        ))
    } else if has(&[
        "terminal prompts disabled",
        "could not read username",
        "could not read password",
        "authentication failed",
        "permission denied (publickey",
        "host key verification failed",
    ]) {
        Some(tr!(
            "远程仓库需要认证。请先确认在终端里能正常运行 git push 和 git pull，例如配置凭据管理器或 SSH 密钥。",
            "The remote repository requires authentication. First make sure git push and git pull work in a terminal, for example by setting up a credential manager or an SSH key."
        ))
    } else if has(&[
        "could not resolve host",
        "connection timed out",
        "network is unreachable",
        "connection refused",
        "failed to connect",
    ]) {
        Some(tr!(
            "无法连接远程仓库，请检查网络。",
            "Can't connect to the remote repository. Check your network connection."
        ))
    } else {
        None
    };
    if let Some(hint) = hint {
        return tr!(
            format!("{action}失败：{hint}"),
            format!("{action} failed: {hint}")
        );
    }
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let detail = lines[lines.len().saturating_sub(12)..].join("\n");
    if detail.is_empty() {
        tr!(format!("{action}失败"), format!("{action} failed"))
    } else {
        tr!(
            format!("{action}失败：{detail}"),
            format!("{action} failed: {detail}")
        )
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
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for path in selected {
        workspace::relative(path)?;
        let Some(change) = snapshot.changes.get(path) else {
            continue;
        };
        match change.status {
            Status::Conflicted => return Err(unresolved(path)),
            Status::Nested => {
                return Err(tr!(
                    format!("“{path}”是另一个 Git 仓库，请在终端处理"),
                    format!("\"{path}\" is a separate Git repository. Handle it in a terminal.")
                ))
            }
            _ => {}
        }
        for candidate in std::iter::once(path).chain(
            change
                .old_path
                .as_ref()
                .filter(|_| change.status != Status::Added),
        ) {
            workspace::relative(candidate)?;
            if seen.insert(candidate) {
                paths.push(candidate.clone());
            }
        }
    }
    if paths.is_empty() {
        return Err(tr!(
            "选中的文件已经没有改动",
            "The selected files no longer have changes"
        )
        .into());
    }
    Ok(paths)
}

fn unresolved(path: &str) -> String {
    tr!(
        format!("“{path}”有未解决的冲突，请在终端处理"),
        format!("\"{path}\" has unresolved conflicts. Resolve them in a terminal.")
    )
}

struct SelectedIndex {
    scratch: tempfile::TempDir,
    paths: Vec<String>,
    base: String,
}

fn preview_options(repo: &Repo, paths: &[String], scratch: &Path) -> Result<Vec<String>, String> {
    // Building a model preview must not execute repository-defined hooks or programs.
    let mut options = vec![
        "-c".to_owned(),
        format!("core.hooksPath={}", scratch.display()),
    ];
    let local = workspace::untrusted_filters(repo.root)?;
    if !local.is_empty() {
        let attrs = repo.check(
            tr!("检查文件过滤器", "Checking file filters"),
            &["check-attr", "-z", "--stdin", "filter"],
            Some(pathspec(paths)),
            &[],
        )?;
        if attrs
            .split(|b| *b == 0)
            .skip(2)
            .step_by(3)
            .any(|name| local.iter().any(|f| f.as_bytes() == name))
        {
            return Err(tr!(
                "所选文件使用仓库自定义的内容过滤器，无法只读生成说明；请手写提交信息。",
                "The selected files use a content filter defined by the repository, so a message can't be generated without running it. Write the commit message yourself."
            )
            .into());
        }
    }
    options.extend(workspace::filter_overrides(&local));
    Ok(options)
}

impl SelectedIndex {
    fn prepare(repo: &Repo, selected: &[String], preview: bool) -> Result<Self, String> {
        let git_dir = repo.git_dir()?;
        if in_progress(&git_dir) {
            return Err(tr!(
                "仓库正在合并、变基或拣选，请在终端完成后再提交",
                "A merge, rebase or cherry-pick is in progress. Finish it in a terminal, then commit."
            )
            .into());
        }
        let snapshot = workspace::git_snapshot(repo.root)?;
        let paths = expand(&snapshot, selected)?;
        let base = match repo.value(&["rev-parse", "--verify", "-q", "HEAD^{tree}"])? {
            Some(tree) => tree,
            None => String::from_utf8_lossy(&repo.check(
                tr!("读取空目录树", "Reading the empty tree"),
                &["hash-object", "-t", "tree", "--stdin"],
                None,
                &[],
            )?)
            .trim()
            .to_owned(),
        };
        let scratch = tempfile::Builder::new()
            .prefix("interline-")
            .tempdir_in(git_dir)
            .map_err(io_error(tr!(
                "无法准备所选改动",
                "Couldn't prepare the selected changes"
            )))?;
        let index = scratch.path().join("index");
        let env: Env = &[("GIT_INDEX_FILE", index.as_os_str())];
        let options = if preview {
            preview_options(repo, &paths, scratch.path())?
        } else {
            Vec::new()
        };
        let options: Vec<&str> = options.iter().map(String::as_str).collect();
        repo.check(
            tr!("准备所选改动", "Preparing the selected changes"),
            &[options.as_slice(), &["read-tree", &base]].concat(),
            None,
            env,
        )?;
        // A former file can now be a directory. Passing that deletion to git add
        // would recursively include unselected children. Remove its exact index entry.
        let selected: HashSet<_> = selected.iter().collect();
        let (remove, add): (Vec<_>, Vec<_>) = paths.iter().cloned().partition(|p| {
            !selected.contains(p)
                || snapshot
                    .changes
                    .get(p)
                    .is_some_and(|c| c.status == Status::Deleted)
        });
        if !remove.is_empty() {
            let args = [
                options.as_slice(),
                &["update-index", "--force-remove", "-z", "--stdin"],
            ]
            .concat();
            let action = tr!("读取所选删除", "Reading the selected deletions");
            repo.check(action, &args, Some(pathspec(&remove)), env)?;
        }
        if !add.is_empty() {
            let args = [
                options.as_slice(),
                &["--literal-pathspecs", "add", "-A"],
                &FROM_STDIN,
            ]
            .concat();
            let action = tr!("读取所选改动", "Reading the selected changes");
            repo.check(action, &args, Some(pathspec(&add)), env)?;
        }
        let changed = repo.check(
            tr!("核对所选文件", "Checking the selected files"),
            &[
                "diff",
                "--cached",
                "--no-renames",
                "--name-only",
                "-z",
                &base,
                "--",
            ],
            None,
            env,
        )?;
        let allowed: HashSet<_> = paths.iter().map(String::as_bytes).collect();
        // Adding a file can implicitly delete a whole subtree. Also check the reverse:
        // resetting a former file after commit would unstage children that weren't picked.
        let resets_other_paths = !preview
            && snapshot.changes.keys().any(|path| {
                !allowed.contains(path.as_bytes())
                    && path
                        .match_indices('/')
                        .any(|(i, _)| allowed.contains(&path.as_bytes()[..i]))
            });
        if resets_other_paths
            || changed
                .split(|b| *b == 0)
                .filter(|p| !p.is_empty())
                .any(|p| !allowed.contains(p))
        {
            return Err(tr!(
                "文件结构变化还涉及其他路径，请一并勾选相关的新增或删除文件。",
                "These changes to the file layout also involve other paths. Select the related added or deleted files as well."
            )
            .into());
        }
        if !preview && changed.is_empty() {
            return Err(tr!(
                "选中的文件与上次提交相同，没有可提交的内容",
                "The selected files match the last commit, so there's nothing to commit"
            )
            .into());
        }
        Ok(Self {
            scratch,
            paths,
            base,
        })
    }
}

/// Commits the work-tree state of the selected files and nothing else. Other staged
/// changes stay staged, like `git commit --only`. Returns a warning when the commit was
/// made but the user's index could not be brought in line with it.
pub fn commit(repo: &Repo, selected: &[String], message: &str) -> Result<Option<String>, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err(tr!("请填写提交信息", "Enter a commit message").into());
    }
    let prepared = SelectedIndex::prepare(repo, selected, false)?;
    let index = prepared.scratch.path().join("index");
    let env: Env = &[("GIT_INDEX_FILE", index.as_os_str())];
    let head = || {
        repo.steady()
            .value(&["rev-parse", "-q", "--verify", "HEAD"])
    };
    let before = head()?;
    let mut problems = Vec::new();
    let action = tr!("提交", "Commit");
    if let Err(error) = repo.check(action, &["commit", "-q", "-m", message], None, env) {
        // The post-commit hook runs once the commit exists, so stopping Git there still
        // leaves a commit behind.
        if head()? == before {
            return Err(error);
        }
        problems.push(if error == cancelled() {
            tr!(
                "提交后运行的 post-commit hook 被取消了",
                "the post-commit hook was cancelled"
            )
            .to_owned()
        } else {
            error
        });
    }
    // The commit exists now, so report what follows as a warning, not as a failed commit.
    if let Err(reason) = sync_index(repo, &prepared.paths) {
        problems.push(tr!(
            format!(
                "{reason}。这些文件在暂存区里仍是提交前的内容，\
                 可以在终端对它们运行 git reset -q -- <文件>，让暂存区与新提交一致"
            ),
            format!(
                "{reason}. The index still has these files as they were before the commit. \
                 To match it to the new commit, run git reset -q -- <file> on them in a terminal"
            )
        ));
    }
    Ok((!problems.is_empty()).then(|| {
        tr!(
            format!("提交已完成，但{}。", problems.join("；")),
            format!("The commit was made, but {}.", problems.join("; "))
        )
    }))
}

/// Brings the user's index in line with the new commit for exactly these paths. It cannot be
/// cancelled, and it waits briefly for another Git process (an editor, say) to release the
/// index lock.
fn sync_index(repo: &Repo, paths: &[String]) -> Result<(), String> {
    const ATTEMPTS: u32 = 5;
    let repo = repo.steady();
    let reset = [&["--literal-pathspecs", "reset", "-q"][..], &FROM_STDIN].concat();
    let mut attempt = 0;
    loop {
        attempt += 1;
        let out = repo.run(&reset, Some(pathspec(paths)), &[])?;
        if out.status.success() {
            return Ok(());
        }
        let locked = String::from_utf8_lossy(&out.stderr).contains("index.lock");
        // In lower case, as the reason follows "but" in the warning that `commit` returns.
        if !locked {
            return Err(explain(tr!("更新暂存区", "updating the index"), &out));
        }
        if attempt == ATTEMPTS {
            return Err(tr!(
                "暂存区被其他 Git 程序占用（.git/index.lock）",
                "the index is locked by another Git process (.git/index.lock)"
            )
            .into());
        }
        thread::sleep(Duration::from_millis(150) * attempt);
    }
}

/// The most diff text sent to the model. A longer diff is shortened to fit, by `condense`.
pub(crate) const PATCH_LIMIT: usize = 96 * 1024;
/// The most diff text read from Git; past it the rest is left out.
pub(crate) const PATCH_READ_LIMIT: usize = 8 * 1024 * 1024;
/// Options shared by the diff and the line counts sent to the model. Paths stay readable
/// rather than escaped, whatever the user's own `core.quotePath`.
const MODEL_DIFF: [&str; 10] = [
    "-c",
    "core.quotePath=false",
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-relative",
    "--find-renames",
    "--submodule=short",
];

pub fn selected_patch(repo: &Repo, selected: &[String]) -> Result<String, String> {
    let prepared = SelectedIndex::prepare(repo, selected, true)?;
    let index = prepared.scratch.path().join("index");
    let env: Env = &[("GIT_INDEX_FILE", index.as_os_str())];
    let unreadable = io_error(tr!("无法读取所选差异", "Couldn't read the selected diff"));
    let mut child = workspace::command(repo.root)?
        .env("GIT_INDEX_FILE", &index)
        .args(MODEL_DIFF)
        .args(["--unified=2", &prepared.base, "--"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(&unreadable)?;
    let mut bytes = Vec::new();
    let result = child
        .stdout
        .take()
        .unwrap()
        .take((PATCH_READ_LIMIT + 1) as u64)
        .read_to_end(&mut bytes);
    let cut = bytes.len() > PATCH_READ_LIMIT;
    if result.is_err() || cut {
        let _ = child.kill();
    }
    let status = child.wait().map_err(&unreadable)?;
    result.map_err(&unreadable)?;
    if !cut && !status.success() {
        return Err(tr!(
            "无法读取所选文件的差异",
            "Couldn't read the diff of the selected files"
        )
        .into());
    }
    if bytes.is_empty() {
        return Err(tr!(
            "所选文件没有可生成说明的差异",
            "The selected files have no differences to describe"
        )
        .into());
    }
    if bytes.len() > PATCH_LIMIT {
        if cut {
            // Leave out the line the limit fell in.
            let end = bytes[..PATCH_READ_LIMIT]
                .iter()
                .rposition(|b| *b == b'\n')
                .map_or(0, |at| at + 1);
            bytes.truncate(end);
        }
        let counts = repo.check(
            tr!("统计所选改动", "Counting the selected changes"),
            &[&MODEL_DIFF[..], &["--numstat", &prepared.base, "--"]].concat(),
            None,
            env,
        )?;
        bytes = condense(&counts, &bytes, PATCH_LIMIT);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Fits a diff longer than `limit` into it. First comes every changed file with the lines it
/// adds and removes, from `git diff --numstat`, so the model sees the whole change. Then
/// each file's diff: shorter ones whole, longer ones cut to an equal share of what is left,
/// so one large file (a lock file, say) cannot crowd out the rest. When there are too many
/// files for each to get a useful share, the diffs of the largest are left out; the list
/// still has them.
pub(crate) fn condense(numstat: &[u8], patch: &[u8], limit: usize) -> Vec<u8> {
    /// Room for the note that ends a shortened file, or the whole diff.
    const NOTE: usize = 160;
    /// The least a shortened file is given: its header and a few lines.
    const LEAST: usize = 1024;
    let lines = |text: &[u8]| {
        text.split(|b| *b == b'\n')
            .filter(|l| !l.is_empty())
            .count()
    };

    let (mut files, mut added, mut removed) = (0usize, 0u64, 0u64);
    let mut listing = Vec::new();
    let mut unlisted = 0;
    for line in numstat.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        files += 1;
        let mut fields = line.splitn(3, |b| *b == b'\t');
        let count = |field: Option<&[u8]>| std::str::from_utf8(field?).ok()?.parse::<u64>().ok();
        let (plus, minus) = (count(fields.next()), count(fields.next()));
        let path = String::from_utf8_lossy(fields.next().unwrap_or_default());
        let entry = match (plus, minus) {
            (Some(plus), Some(minus)) => {
                added += plus;
                removed += minus;
                format!("+{plus} -{minus}\t{path}\n")
            }
            _ => format!("{}\t{path}\n", tr!("二进制", "binary")),
        };
        if unlisted == 0 && listing.len() + entry.len() <= limit / 4 {
            listing.extend_from_slice(entry.as_bytes());
        } else {
            unlisted += 1;
        }
    }
    let mut out = tr!(
        format!("差异过长，以下已截短。所选改动共 {files} 个文件，+{added} -{removed} 行：\n"),
        format!("The diff is too long and is shortened below. The selected changes touch {files} files, +{added} -{removed} lines:\n")
    )
    .into_bytes();
    out.extend_from_slice(&listing);
    if unlisted > 0 {
        out.extend_from_slice(
            tr!(
                format!("……另有 {unlisted} 个文件\n"),
                format!("... and {unlisted} more files\n")
            )
            .as_bytes(),
        );
    }
    out.push(b'\n');

    // One section per file, each starting at its `diff --git` line.
    let mut starts = Vec::new();
    let mut at = 0;
    for line in patch.split_inclusive(|b| *b == b'\n') {
        if at == 0 || line.starts_with(b"diff --git ") {
            starts.push(at);
        }
        at += line.len();
    }
    starts.push(patch.len());
    let sections: Vec<&[u8]> = starts.windows(2).map(|w| &patch[w[0]..w[1]]).collect();

    // As many files as can each get the least, smallest first, so breadth wins over depth.
    // Then, smallest first again, each takes what it needs up to an equal share of what is
    // left, which never falls below the least.
    let budget = limit.saturating_sub(out.len() + NOTE);
    let mut order: Vec<usize> = (0..sections.len()).collect();
    order.sort_by_key(|&i| sections[i].len());
    let mut need = 0;
    let room = order
        .iter()
        .take_while(|&&i| {
            need += sections[i].len().min(LEAST);
            need <= budget
        })
        .count();
    order.truncate(room);
    let mut share = vec![0; sections.len()];
    let mut left = budget;
    for (taken, &i) in order.iter().enumerate() {
        share[i] = sections[i].len().min(left / (order.len() - taken));
        left -= share[i];
    }

    let mut hidden = files.saturating_sub(sections.len());
    for (section, share) in sections.into_iter().zip(share) {
        if share == section.len() {
            out.extend_from_slice(section);
            continue;
        }
        // Keep the header and as many whole lines of the hunks after it as fit; a header
        // with none of its changes is left out.
        let (mut kept, mut changes) = (0, 0);
        let mut in_hunk = false;
        for line in section.split_inclusive(|b| *b == b'\n') {
            if kept + line.len() + NOTE > share {
                break;
            }
            kept += line.len();
            changes += usize::from(in_hunk);
            in_hunk |= line.starts_with(b"@@");
        }
        if changes == 0 {
            hidden += 1;
            continue;
        }
        out.extend_from_slice(&section[..kept]);
        let more = lines(&section[kept..]);
        out.extend_from_slice(
            tr!(
                format!("[……此文件另有 {more} 行差异未显示]\n"),
                format!("[... {more} more lines of this file's diff are not shown]\n")
            )
            .as_bytes(),
        );
    }
    if hidden > 0 {
        out.extend_from_slice(
            tr!(
                format!("[……另有 {hidden} 个文件的差异未显示，见开头的文件列表]\n"),
                format!("[... the diffs of {hidden} more files are not shown; see the list of files at the top]\n")
            )
            .as_bytes(),
        );
    }
    out
}

/// Pushes the current branch to its upstream, or publishes it when it has none.
pub fn push(repo: &Repo) -> Result<(), String> {
    let action = tr!("推送", "Push");
    let branch = repo.branch(action)?;
    if let Some((remote, merge)) = repo.upstream(&branch)? {
        return repo.network(action, &["push", &remote, &format!("HEAD:{merge}")]);
    }
    let names = repo.check(action, &["remote"], None, &[])?;
    let remote = workspace::publish_remote(&names).map_err(|reason| {
        tr!(
            format!("推送失败：{reason}"),
            format!("Push failed: {reason}")
        )
    })?;
    let target = format!("HEAD:refs/heads/{branch}");
    repo.network(action, &["push", "-u", &remote, &target])
}

/// Fetches the upstream and fast-forwards to it; never creates a merge or rebases.
pub fn pull(repo: &Repo) -> Result<(), String> {
    let action = tr!("拉取", "Pull");
    let branch = repo.branch(action)?;
    if repo.upstream(&branch)?.is_none() {
        return Err(tr!(
            "拉取失败：当前分支还没有对应的远程分支。推送一次即可建立关联。",
            "Pull failed: The current branch has no remote branch yet. Push once to link them."
        )
        .into());
    }
    repo.network(action, &["pull", "--ff-only", "--no-rebase"])
}

/// The remote a fetch reads: the upstream's, or the one a first push would publish to.
fn fetch_remote(repo: &Repo, action: &str) -> Result<String, String> {
    if let Some(branch) = repo.value(&["symbolic-ref", "--short", "-q", "HEAD"])? {
        if let Some((remote, _)) = repo.upstream(&branch)? {
            return Ok(remote);
        }
    }
    let names = repo.check(action, &["remote"], None, &[])?;
    workspace::publish_remote(&names).map_err(|reason| {
        tr!(
            format!("{action}失败：{reason}"),
            format!("{action} failed: {reason}")
        )
    })
}

/// Fetches the current branch's remote, dropping branches deleted there. Started by the
/// user, it runs as `git fetch` on the command line would.
pub fn fetch(repo: &Repo) -> Result<(), String> {
    let action = tr!("获取", "Fetch");
    let remote = fetch_remote(repo, action)?;
    repo.network(action, &["fetch", "--prune", &remote])
}

/// Settings in a repository's own config that make Git run programs, or reach places other
/// than the network, when it fetches. A fetch the app starts by itself stays away from them:
/// the repository may have come from anywhere.
fn runs_programs(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(
        key.as_str(),
        "core.sshcommand" | "core.askpass" | "core.gitproxy" | "core.fsmonitor"
    ) || ["credential.", "include.", "includeif.", "url.", "protocol."]
        .iter()
        .any(|prefix| key.starts_with(prefix))
        || (key.starts_with("remote.")
            && [".uploadpack", ".receivepack", ".vcs", ".proxy"]
                .iter()
                .any(|suffix| key.ends_with(suffix)))
}

/// Whether a remote URL goes over the network: http(s), SSH or the Git protocol, not a local
/// path, `file://` or a remote helper (`ext::…`, `other::…`).
fn network_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    if [
        "https://",
        "http://",
        "ssh://",
        "git://",
        "git+ssh://",
        "ssh+git://",
    ]
    .iter()
    .any(|scheme| lower.starts_with(scheme))
    {
        return true;
    }
    // The scp-like form, `user@host:path`.
    match url.split_once(':') {
        Some((host, path)) => {
            host.len() > 1
                && !host.contains(['/', '\\'])
                && !path.starts_with("//")
                && !path.starts_with(':')
        }
        None => false,
    }
}

/// Reject unsafe repository settings before asking the remote about its refs.
fn background_refusal(repo: &Repo, remote: &str) -> Result<Option<String>, String> {
    let refusal = || {
        Some(
            tr!(
                "这个仓库的设置会让 Git 运行其他程序或读取本机路径，为安全起见不自动检查。可以手动获取。",
                "This repository's settings would have Git run other programs or read local paths, so it isn't checked automatically. You can still fetch by hand."
            )
            .to_owned(),
        )
    };
    // `--local` alone does not follow includes, so an include shows up as a key here.
    let keys = repo.run(&["config", "--local", "--name-only", "--list"], None, &[])?;
    if String::from_utf8_lossy(&keys.stdout)
        .lines()
        .any(runs_programs)
    {
        return Ok(refusal());
    }
    let url = repo.value(&["config", "--get", &format!("remote.{remote}.url")])?;
    Ok(if url.as_deref().is_some_and(network_url) {
        None
    } else {
        refusal()
    })
}

/// Compare the advertised ref with the last fetched upstream, never with local HEAD.
/// ls-remote does not negotiate a pack or write FETCH_HEAD or remote-tracking refs.
pub fn check_upstream(repo: &Repo) -> Result<bool, String> {
    let action = tr!("检查远程更新", "Check for remote changes");
    let branch = repo.branch(action)?;
    let Some((remote, merge)) = repo.upstream(&branch)? else {
        return Ok(false);
    };
    if let Some(reason) = background_refusal(repo, &remote)? {
        return Err(reason);
    }
    let refs = repo.network_as(
        action,
        &[
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "-c",
            "protocol.http.allow=always",
            "-c",
            "protocol.ssh.allow=always",
            "-c",
            "protocol.git.allow=always",
            "ls-remote",
            "--refs",
            "--",
            &remote,
            &merge,
        ],
        true,
    )?;
    upstream_changed(repo, &merge, &refs)
}

fn upstream_changed(repo: &Repo, merge: &str, refs: &[u8]) -> Result<bool, String> {
    // ls-remote patterns can match a suffix. Only the exact ref counts.
    let refs = String::from_utf8_lossy(refs);
    let advertised = refs
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .find_map(|(oid, name)| (name == merge).then_some(oid));
    let tracked = repo.value(&["rev-parse", "--verify", "--quiet", "@{upstream}"])?;
    Ok(advertised != tracked.as_deref())
}

/// Where to switch: a local branch, a new local branch tracking a remote one (`origin/x`
/// gives `x`), or a new branch made from where HEAD is.
#[derive(serde::Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SwitchTarget {
    Local { name: String },
    Remote { name: String },
    New { name: String },
}

/// What came of switching branches.
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Switched {
    /// Switched. `kept` says why changes left on that branch earlier stay stashed.
    Done { kept: Option<String> },
    /// Nothing changed: switching would overwrite the uncommitted changes to `files`. They
    /// can be left on `branch`, the one checked out, and the switch tried again.
    Blocked { branch: String, files: Vec<String> },
}

/// Switches branches as `git switch` would: changes not committed yet come along. When the
/// switch would overwrite some of them, nothing changes and the result says which, unless
/// `leave`: then every uncommitted change is stashed as left on the branch checked out
/// first. Switching to a local branch brings back what was left on it, when that is safe.
pub fn switch(repo: &Repo, target: &SwitchTarget, leave: bool) -> Result<Switched, String> {
    let action = tr!("切换分支", "Switch branch");
    let refused = |name: &str| {
        tr!(
            format!("{action}失败：没有名为 {name} 的分支"),
            format!("{action} failed: there is no branch named {name}")
        )
    };
    let exists =
        |reference: String| repo.succeeds(&["show-ref", "--verify", "--quiet", &reference]);
    let args = match target {
        SwitchTarget::Local { name } => {
            if name.starts_with('-') || !exists(format!("refs/heads/{name}"))? {
                return Err(refused(name));
            }
            ["switch", "--no-guess", name.as_str()]
        }
        SwitchTarget::Remote { name } => {
            if name.starts_with('-') || !exists(format!("refs/remotes/{name}"))? {
                return Err(refused(name));
            }
            ["switch", "--track", name.as_str()]
        }
        SwitchTarget::New { name } => {
            // Git's own rules for branch names, which also refuse a leading dash.
            if !repo.succeeds(&["check-ref-format", "--branch", name])? || name.starts_with('-') {
                return Err(tr!(
                    format!("「{name}」不能用作分支名"),
                    format!("“{name}” can't be used as a branch name")
                ));
            }
            ["switch", "-c", name.as_str()]
        }
    };
    // Once changes are stashed, every step must finish, so nothing here can be cancelled.
    let repo = repo.steady();
    let stashed = leave && leave_changes(&repo, action)?;
    let out = repo.run(&args, None, &[])?;
    if !out.status.success() {
        let error = explain(action, &out);
        if stashed {
            // HEAD has not moved and the work tree is clean, so the changes go back as they were.
            if !repo.succeeds(&["stash", "pop", "--index", "-q"])? {
                return Err(tr!(
                    format!("{error}\n尚未提交的改动还在 Git 的储藏里，可以在终端用 git stash pop 恢复。"),
                    format!("{error}\nThe uncommitted changes are still stashed; to restore them, run git stash pop in a terminal.")
                ));
            }
        } else if let Some(files) = overwritten(&out) {
            // Changes on a detached HEAD have no branch to be left on.
            if let Some(branch) = repo.value(&["symbolic-ref", "--short", "-q", "HEAD"])? {
                return Ok(Switched::Blocked { branch, files });
            }
        }
        return Err(error);
    }
    let kept = match target {
        SwitchTarget::Local { name } => restore_left(&repo, name)?,
        _ => None,
    };
    Ok(Switched::Done { kept })
}

/// Forgets the worktrees whose folders are gone, as `git worktree prune` does, so that the
/// branches Git still counts as checked out there can be checked out here. Only Git's
/// records of them go; locked worktrees, such as ones on a drive not connected, stay.
pub fn prune_worktrees(repo: &Repo) -> Result<(), String> {
    let action = tr!("清理工作树记录", "Clean up worktrees");
    repo.check(action, &["worktree", "prune"], None, &[])
        .map(drop)
}

/// The files whose uncommitted changes `git switch` would have overwritten, if that is why
/// it failed. Git lists them each on a line of its own, after a tab.
fn overwritten(out: &Output) -> Option<Vec<String>> {
    let text = String::from_utf8_lossy(&out.stderr);
    if !text.contains("would be overwritten by checkout")
        && !text.contains("would be removed by checkout")
    {
        return None;
    }
    Some(
        text.lines()
            .filter_map(|line| line.strip_prefix('\t'))
            .map(str::to_owned)
            .collect(),
    )
}

/// Stashes every uncommitted change, untracked files included, as left on the branch
/// checked out. Resolves to whether there was anything to stash.
fn leave_changes(repo: &Repo, action: &str) -> Result<bool, String> {
    let branch = repo.branch(action)?;
    let top = || repo.value(&["rev-parse", "-q", "--verify", "refs/stash"]);
    let before = top()?;
    let message = crate::branches::left_message(&branch);
    repo.check(
        action,
        &["stash", "push", "--include-untracked", "-m", &message],
        None,
        &[],
    )?;
    Ok(top()? != before)
}

/// Brings back the changes left on `branch` when switching away from it, but only when that
/// cannot conflict: HEAD is where it was then, and none of the files they touch has changed
/// since. Otherwise they stay stashed; the message says why, and how to restore them.
fn restore_left(repo: &Repo, branch: &str) -> Result<Option<String>, String> {
    let Some(left) = crate::branches::left(repo.root)?
        .into_iter()
        .find(|left| left.branch == branch)
    else {
        return Ok(None);
    };
    let head = repo.value(&["rev-parse", "-q", "--verify", "HEAD"])?;
    let reason = if head.as_deref() != Some(left.base.as_str()) {
        tr!(
            "分支在那之后有了新的提交",
            "the branch has new commits since then"
        )
        .to_owned()
    } else if touches_changes(repo, &left)? {
        tr!(
            "其中有的文件现在又有了改动",
            "some of those files have changed since"
        )
        .to_owned()
    } else {
        let out = repo.run(
            &["stash", "pop", "--index", "-q", &left.reference],
            None,
            &[],
        )?;
        if out.status.success() {
            return Ok(None);
        }
        String::from_utf8_lossy(&out.stderr)
            .lines()
            .map(str::trim)
            .rfind(|line| !line.is_empty())
            .unwrap_or_default()
            .to_owned()
    };
    let reference = &left.reference;
    Ok(Some(tr!(
        format!("留在 {branch} 上的改动没有恢复：{reason}。它们还在 Git 的储藏里，可以在终端用 git stash pop {reference} 恢复。"),
        format!("The changes left on {branch} weren't brought back: {reason}. They are still stashed; to restore them, run git stash pop {reference} in a terminal.")
    )))
}

/// Whether any file the stash would bring back has uncommitted changes now, or is an
/// untracked file in the way.
fn touches_changes(repo: &Repo, left: &crate::branches::Left) -> Result<bool, String> {
    let names = |args: &[&str]| -> Result<Vec<String>, String> {
        let out = repo.check(tr!("恢复改动", "Restore changes"), args, None, &[])?;
        Ok(out
            .split(|&b| b == 0)
            .filter(|name| !name.is_empty())
            .map(|name| String::from_utf8_lossy(name).into_owned())
            .collect())
    };
    let (base, commit) = (left.base.as_str(), left.commit.as_str());
    let index = format!("{commit}^2");
    let mut stashed = names(&["diff", "--name-only", "-z", "--no-renames", base, commit])?;
    stashed.extend(names(&[
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        base,
        &index,
    ])?);
    if left.untracked {
        let untracked = format!("{commit}^3");
        stashed.extend(names(&["ls-tree", "-r", "--name-only", "-z", &untracked])?);
    }
    // Untracked folders are listed once, with a trailing slash.
    let changed: Vec<String> = names(&[
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=normal",
    ])?
    .into_iter()
    .filter_map(|entry| {
        entry
            .get(3..)
            .map(|path| path.trim_end_matches('/').to_owned())
    })
    .collect();
    Ok(stashed.iter().any(|path| {
        changed.iter().any(|now| {
            path == now
                || path
                    .strip_prefix(now.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    }))
}

/// Restores changed files to HEAD. Their current copies go to `trash` first, so a mistaken
/// discard can be undone from there. Files that lost their changes since they were chosen
/// are left out.
pub fn discard(
    repo: &Repo,
    selected: &[String],
    trash: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<(), String> {
    let action = tr!("放弃", "Discard");
    let snapshot = workspace::git_snapshot(repo.root)?;
    if let [path] = selected {
        if !snapshot.changes.contains_key(path) {
            return Err(tr!(
                "放弃失败：这个文件已经没有改动",
                "Discard failed: this file no longer has changes"
            )
            .into());
        }
    }
    let paths = expand(&snapshot, selected)?;
    let mut present = Vec::new();
    for p in &paths {
        let full = workspace::local_path(repo.root, p)?;
        match std::fs::symlink_metadata(&full) {
            Ok(meta) if meta.is_dir() => {
                return Err(tr!(
                    "放弃失败：不支持文件夹或子模块",
                    "Discard failed: folders and submodules aren't supported"
                )
                .into());
            }
            Ok(_) => present.push((p.as_str(), full)),
            Err(_) => {}
        }
    }
    match present.as_slice() {
        [] => {}
        [(_, full)] => trash(full).map_err(trash_failed)?,
        _ => trash_together(repo.root, &present, trash)?,
    }
    let (mut restore, mut untrack) = (Vec::new(), Vec::new());
    for (p, committed) in paths.iter().zip(in_head(repo, &paths)?) {
        if committed {
            restore.push(p.clone());
        } else {
            untrack.push(p.clone());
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
        repo.check(action, &args, Some(pathspec(&restore)), &[])?;
    }
    // New files leave the index too, if they were added to it.
    if !untrack.is_empty() {
        let args = [
            &[
                "--literal-pathspecs",
                "rm",
                "-q",
                "--cached",
                "--ignore-unmatch",
            ][..],
            &FROM_STDIN,
        ]
        .concat();
        repo.check(action, &args, Some(pathspec(&untrack)), &[])?;
    }
    let trashed: Vec<PathBuf> = present.into_iter().map(|(_, full)| full).collect();
    remove_emptied(repo.root, &trashed);
    Ok(())
}

pub(crate) fn trash_failed(error: io::Error) -> String {
    tr!(
        format!("无法移到废纸篓：{error}"),
        format!("Couldn't move to the Trash: {error}")
    )
}

/// Trashes several files as one folder named after the project, each at its place in the
/// project. Loose in the Trash, files of the same name would be told apart only by a
/// number, and where each came from would be lost. When it fails, every file goes back.
pub(crate) fn trash_together(
    root: &Path,
    files: &[(&str, PathBuf)],
    trash: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<(), String> {
    // Gathered inside the project, where moving a file is a rename on the same disk. Should
    // the app stop midway, the folder shows among the changes instead of hiding in `.git`.
    let scratch = tempfile::Builder::new()
        .prefix(".interline-discard-")
        .tempdir_in(root)
        .map_err(trash_failed)?;
    let project = root
        .file_name()
        .unwrap_or(OsStr::new("Interline"))
        .to_string_lossy();
    let folder = scratch.path().join(tr!(
        format!("{project} 放弃的改动"),
        format!("{project} discarded changes")
    ));
    let mut moved: Vec<(&Path, PathBuf)> = Vec::new();
    let mut gather = || -> io::Result<()> {
        for (path, from) in files {
            let to = folder.join(path);
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::rename(from, &to)?;
            moved.push((from.as_path(), to));
        }
        trash(&folder)
    };
    let Err(error) = gather() else {
        return Ok(());
    };
    let mut stuck = false;
    for (from, to) in moved.iter().rev() {
        stuck |= std::fs::rename(to, from).is_err();
    }
    if stuck {
        // Removing the scratch folder now would delete them.
        let kept = scratch.keep();
        return Err(tr!(
            format!(
                "无法移到废纸篓：{error}。有些文件没能放回原处，它们在 {} 里。",
                kept.display()
            ),
            format!(
                "Couldn't move to the Trash: {error}. Some files couldn't be put back; they are in {}.",
                kept.display()
            )
        ));
    }
    Err(trash_failed(error))
}

/// Which of `paths` the last commit has. One Git process answers for all of them but names
/// with a line break, which its line-based input can't carry: those take one each.
fn in_head(repo: &Repo, paths: &[String]) -> Result<Vec<bool>, String> {
    let lined = |p: &str| p.contains(['\n', '\r']);
    let mut input = Vec::new();
    for p in paths.iter().filter(|p| !lined(p.as_str())) {
        input.extend_from_slice(format!("HEAD:{p}\n").as_bytes());
    }
    let mut answers = Vec::new();
    if !input.is_empty() {
        // A missing name is echoed back with " missing", never as a bare object type.
        let out = repo.check(
            tr!("读取上次提交", "Reading the last commit"),
            &["cat-file", "--batch-check=%(objecttype)"],
            Some(input),
            &[],
        )?;
        answers = out
            .split(|b| *b == b'\n')
            .map(|line| matches!(line, b"blob" | b"tree" | b"commit" | b"tag"))
            .collect();
    }
    let mut answers = answers.into_iter();
    paths
        .iter()
        .map(|p| {
            if lined(p.as_str()) {
                repo.succeeds(&["cat-file", "-e", &format!("HEAD:{p}")])
            } else {
                Ok(answers.next().unwrap_or(false))
            }
        })
        .collect()
}

/// Removes the folders that discarding `trashed` left empty, up to the project's root.
fn remove_emptied(root: &Path, trashed: &[PathBuf]) {
    for file in trashed {
        let mut folder = file.parent();
        while let Some(dir) = folder.filter(|dir| *dir != root && dir.starts_with(root)) {
            // Fails, and stops here, unless the folder is empty.
            if std::fs::remove_dir(dir).is_err() {
                break;
            }
            folder = dir.parent();
        }
    }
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
            // Git for Windows turns line ends into CRLF on checkout by default.
            ("core.autocrlf", "false"),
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
        let path = workspace::real_path(dir.path());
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
    fn model_patch_uses_working_copy_and_only_selected_paths() {
        let f = repository(&[
            ("a.txt", "base\n"),
            ("private.txt", "private base\n"),
            ("old.txt", "remove me\n"),
        ]);
        write(&f.root, "a.txt", "staged version\n");
        write(&f.root, "private.txt", "excluded staged content\n");
        git(&f.root, &["add", "a.txt", "private.txt"]);
        write(&f.root, "a.txt", "working version\n");
        write(&f.root, "new [x].txt", "new selection\n");
        fs::remove_file(f.root.join("old.txt")).unwrap();
        let staged = git(&f.root, &["diff", "--cached"]);
        let paths = ["a.txt", "new [x].txt", "old.txt"].map(String::from);
        let patch = with_repo(&f.root, |r| selected_patch(r, &paths)).unwrap();
        for value in ["+working version", "+new selection", "-remove me"] {
            assert!(patch.contains(value));
        }
        for value in ["staged version", "private.txt", "excluded staged content"] {
            assert!(!patch.contains(value));
        }
        assert_eq!(git(&f.root, &["diff", "--cached"]), staged);
    }

    #[test]
    fn model_patch_excludes_unselected_children_and_includes_both_sides_of_rename() {
        let f = repository(&[("old-dir", "was a file\n"), ("one.txt", "renamed text\n")]);
        fs::remove_file(f.root.join("old-dir")).unwrap();
        fs::create_dir(f.root.join("old-dir")).unwrap();
        write(&f.root, "old-dir/private.txt", "not selected\n");
        git(&f.root, &["mv", "one.txt", "two.txt"]);
        let patch = with_repo(&f.root, |r| {
            selected_patch(r, &paths(&["old-dir", "two.txt"]))
        })
        .unwrap();
        assert!(
            patch.contains("-was a file")
                && patch.contains("rename from one.txt")
                && patch.contains("rename to two.txt")
        );
        assert!(!patch.contains("not selected") && !patch.contains("private.txt"));
        let copied = workspace::parse_status(b"## main\0C  copy.txt\0private.txt\0");
        assert_eq!(
            expand(&copied, &paths(&["copy.txt"])).unwrap(),
            paths(&["copy.txt"])
        );
    }

    #[test]
    fn model_patch_handles_initial_commit_and_shortens_a_long_diff() {
        let (_dir, root) = temp();
        git(&root, &["init", "-q", "-b", "main"]);
        write(&root, "first.txt", "first text\n");
        let paths = paths(&["first.txt", "中文.txt", "big.txt"]);
        assert!(with_repo(&root, |r| selected_patch(r, &paths[..1]))
            .unwrap()
            .contains("+first text"));
        write(&root, "中文.txt", "small change\n");
        write(&root, "big.txt", &"more text\n".repeat(15000));
        let patch = with_repo(&root, |r| selected_patch(r, &paths)).unwrap();
        assert!(patch.len() <= PATCH_LIMIT, "{}", patch.len());
        // Every file is listed with its line counts, by its readable name.
        for value in [
            "共 3 个文件，+15002 -0 行",
            "+15000 -0\tbig.txt",
            "+1 -0\t中文.txt",
        ] {
            assert!(patch.contains(value), "{value}");
        }
        // The short diffs are whole and the long one is cut, with a note.
        assert!(patch.contains("+first text") && patch.contains("+small change"));
        assert!(patch.contains("diff --git a/big.txt b/big.txt") && patch.contains("+more text"));
        assert!(patch.contains("行差异未显示"));
        // Nothing was staged in the real index.
        assert_eq!(git(&root, &["ls-files"]), "");
    }

    #[test]
    fn a_long_diff_of_many_files_keeps_within_the_limit_and_lists_them_all() {
        let (mut numstat, mut patch) = (String::new(), String::new());
        for i in 0..2000 {
            numstat += &format!("40\t0\tdir/file-{i}.txt\n");
            patch += &format!(
                "diff --git a/dir/file-{i}.txt b/dir/file-{i}.txt\nnew file mode 100644\n\
                 index 0000000..1111111\n--- /dev/null\n+++ b/dir/file-{i}.txt\n@@ -0,0 +1,40 @@\n"
            );
            patch += &"+a line of text in this file\n".repeat(40);
        }
        numstat += "-\t-\timage.png\n";
        patch += "diff --git a/image.png b/image.png\nBinary files differ\n";
        let out =
            String::from_utf8(condense(numstat.as_bytes(), patch.as_bytes(), PATCH_LIMIT)).unwrap();
        assert!(out.len() <= PATCH_LIMIT, "{}", out.len());
        assert!(out.starts_with("差异过长，以下已截短。所选改动共 2001 个文件，+80000 -0 行：\n"));
        assert!(out.contains("+40 -0\tdir/file-0.txt\n") && out.contains("个文件\n\n"));
        // The short binary entry is whole; files without room are counted, not dropped silently.
        assert!(out.contains("Binary files differ"));
        let shown = out.matches("diff --git ").count();
        assert!(shown > 10 && shown < 2001, "{shown}");
        assert!(out.ends_with(&format!(
            "[……另有 {} 个文件的差异未显示，见开头的文件列表]\n",
            2001 - shown
        )));
        // With room for every file, one long file is cut and the short one stays whole.
        let two = format!(
            "diff --git a/a b/a\n@@ -1 +1 @@\n{}diff --git a/b b/b\n@@ -1 +1 @@\n+b\n",
            "+aaaaaaaaaaaaaaa\n".repeat(10000)
        );
        let out = String::from_utf8(condense(
            b"10000\t1\ta\n1\t1\tb\n",
            two.as_bytes(),
            PATCH_LIMIT,
        ))
        .unwrap();
        assert!(out.len() <= PATCH_LIMIT && out.contains("diff --git a/b b/b\n@@ -1 +1 @@\n+b\n"));
        assert!(!out.contains("个文件的差异未显示"));
    }

    #[test]
    fn commits_only_the_selected_files() {
        let f = repository(&[("a.txt", "a\n"), ("b.txt", "b\n"), ("staged.txt", "s\n")]);
        write(&f.root, "a.txt", "a2\n");
        write(&f.root, "b.txt", "b2\n");
        write(&f.root, "new.txt", "n\n");
        write(&f.root, "staged.txt", "s2\n");
        git(&f.root, &["add", "staged.txt"]);
        let warning = with_repo(&f.root, |r| {
            commit(r, &paths(&["a.txt", "new.txt"]), "  Pick two\n")
        });
        assert_eq!(warning, Ok(None));
        assert_eq!(committed(&f.root), "M\ta.txt\nA\tnew.txt");
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "Pick two");
        assert_eq!(status(&f.root), "M b.txt\nM  staged.txt");
    }

    #[test]
    fn replacing_a_directory_cannot_commit_unselected_deletions() {
        let f = repository(&[("foo/a", "a"), ("foo/b", "b")]);
        fs::remove_dir_all(f.root.join("foo")).unwrap();
        write(&f.root, "foo", "replacement");
        with_repo(&f.root, |repo| {
            let partial = paths(&["foo"]);
            assert!(commit(repo, &partial, "partial")
                .unwrap_err()
                .contains("一并勾选"));
            assert!(selected_patch(repo, &partial)
                .unwrap_err()
                .contains("一并勾选"));
            assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "initial");
            commit(repo, &paths(&["foo", "foo/a", "foo/b"]), "all").unwrap();
        });
        assert_eq!(status(&f.root), "");
    }

    #[test]
    fn deleting_a_former_file_does_not_unstage_its_children() {
        let f = repository(&[("foo", "old")]);
        fs::remove_file(f.root.join("foo")).unwrap();
        write(&f.root, "foo/child", "staged");
        git(&f.root, &["add", "-A"]);
        write(&f.root, "foo/child", "on disk");
        let before = git(&f.root, &["diff", "--cached"]);
        with_repo(&f.root, |repo| {
            assert!(commit(repo, &paths(&["foo"]), "partial")
                .unwrap_err()
                .contains("一并勾选"));
            assert_eq!(git(&f.root, &["diff", "--cached"]), before);
            commit(repo, &paths(&["foo", "foo/child"]), "all").unwrap();
        });
        assert_eq!(status(&f.root), "");
        assert_eq!(git(&f.root, &["show", "HEAD:foo/child"]), "on disk");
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

    /// Adds `inner`, an untracked folder that is a repository with a commit of its own.
    fn nest_repository(root: &Path) {
        let inner = root.join("inner");
        fs::create_dir(&inner).unwrap();
        git(&inner, &["init", "-q"]);
        configure(&inner);
        change_and_commit(&inner, "x.txt", "x\n");
    }

    #[test]
    fn never_commits_a_nested_repository() {
        let f = repository(&[("a.txt", "a\n")]);
        nest_repository(&f.root);
        write(&f.root, "a.txt", "a2\n");
        let snapshot = workspace::git_snapshot(&f.root).unwrap();
        assert_eq!(snapshot.changes["inner"].status, Status::Nested);
        let error = with_repo(&f.root, |r| commit(r, &paths(&["a.txt", "inner"]), "x"));
        assert!(error.unwrap_err().contains("另一个 Git 仓库"));
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "initial");

        with_repo(&f.root, |r| commit(r, &paths(&["a.txt"]), "Only a")).unwrap();
        assert_eq!(committed(&f.root), "M\ta.txt");
        assert_eq!(status(&f.root), "?? inner/");
        let error = with_repo(&f.root, |r| {
            discard(r, &paths(&["inner"]), &|_: &Path| Ok(()))
        });
        assert!(error.unwrap_err().contains("另一个 Git 仓库"));
    }

    #[test]
    fn warns_when_the_index_stays_locked_after_committing() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "a2\n");
        // Another Git process holds the user's index; the commit itself uses its own index.
        fs::write(f.root.join(".git/index.lock"), "").unwrap();
        let warning = with_repo(&f.root, |r| commit(r, &paths(&["a.txt"]), "Locked"))
            .unwrap()
            .expect("a warning about the index");
        assert!(
            warning.starts_with("提交已完成，但暂存区被其他 Git 程序占用"),
            "{warning}"
        );
        assert!(warning.contains("git reset -q --"), "{warning}");
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "Locked");
    }

    #[test]
    fn waits_for_the_index_lock_after_committing() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "a2\n");
        let lock = f.root.join(".git/index.lock");
        fs::write(&lock, "").unwrap();
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(250));
            fs::remove_file(lock).unwrap();
        });
        let warning = with_repo(&f.root, |r| commit(r, &paths(&["a.txt"]), "Waited"));
        release.join().unwrap();
        assert_eq!(warning, Ok(None));
        assert_eq!(status(&f.root), "");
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
        // Set before the checkout, which would otherwise write CRLF on Windows.
        git(
            &other,
            &[
                "clone",
                "-q",
                "-c",
                "core.autocrlf=false",
                remote.to_str().unwrap(),
                ".",
            ],
        );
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
        assert_eq!(
            workspace::git_snapshot(&mine).unwrap().publication,
            Some(workspace::Publication::Remote("origin".into()))
        );
        with_repo(&mine, push).unwrap();
        assert_eq!(
            git(&mine, &["rev-parse", "--abbrev-ref", "@{u}"]),
            "origin/topic"
        );
        let snapshot = workspace::git_snapshot(&mine).unwrap();
        assert_eq!(snapshot.upstream.as_deref(), Some("origin/topic"));
        assert_eq!(snapshot.publication, None);
        assert_eq!(snapshot.ahead, 0);
    }

    #[test]
    fn fetches_new_commits_and_records_when() {
        let (_f, mine, other) = remote_pair();
        change_and_commit(&other, "b.txt", "theirs\n");
        git(&other, &["push", "-q"]);
        let before = workspace::git_snapshot(&mine).unwrap();
        assert_eq!(before.behind, 0);
        with_repo(&mine, fetch).unwrap();
        let after = workspace::git_snapshot(&mine).unwrap();
        assert_eq!(after.behind, 1);
        assert!(after.fetched_at.is_some());
        assert!(after.fetched_at >= before.fetched_at);
        std::fs::write(mine.join(".git/FETCH_HEAD"), "").unwrap();
        assert!(workspace::git_snapshot(&mine).unwrap().fetched_at.is_none());
    }

    #[test]
    fn checks_the_remote_tip_against_the_tracking_ref_without_fetching() {
        let (_f, mine, other) = remote_pair();
        git(
            &mine,
            &["switch", "-q", "-c", "local", "--track", "origin/main"],
        );
        change_and_commit(&mine, "local.txt", "ours");
        let check = || {
            let refs = git(&mine, &["ls-remote", "--refs", "origin", "refs/heads/main"]);
            with_repo(&mine, |repo| {
                upstream_changed(repo, "refs/heads/main", refs.as_bytes())
            })
            .unwrap()
        };
        assert!(!check());
        change_and_commit(&other, "b.txt", "theirs");
        git(&other, &["push", "-q"]);
        let before = workspace::git_snapshot(&mine).unwrap();
        assert!(check());
        let after = workspace::git_snapshot(&mine).unwrap();
        assert_eq!(after.fetched_at, before.fetched_at);
        assert_eq!(after.behind, 0);
        with_repo(&mine, fetch).unwrap();
        assert!(!check());
        assert_eq!(workspace::git_snapshot(&mine).unwrap().behind, 1);
    }

    #[test]
    fn background_check_stays_away_from_local_remotes_and_risky_settings() {
        let (_f, mine, _other) = remote_pair();
        // The test remote is a local folder, which only a fetch by hand may read.
        let refused = with_repo(&mine, check_upstream).unwrap_err();
        assert!(refused.contains("自动检查") || refused.contains("automatically"));
        git(
            &mine,
            &[
                "remote",
                "set-url",
                "origin",
                "https://example.invalid/r.git",
            ],
        );
        assert_eq!(
            with_repo(&mine, |repo| background_refusal(repo, "origin")).unwrap(),
            None
        );
        git(&mine, &["config", "core.sshCommand", "touch /tmp/owned"]);
        assert!(with_repo(&mine, |repo| background_refusal(repo, "origin"))
            .unwrap()
            .is_some());
        git(&mine, &["config", "--unset", "core.sshCommand"]);
        git(&mine, &["config", "include.path", "elsewhere"]);
        assert!(with_repo(&mine, |repo| background_refusal(repo, "origin"))
            .unwrap()
            .is_some());

        for url in [
            "https://github.com/a/b.git",
            "git@github.com:a/b.git",
            "ssh://git@host/a.git",
            "git://host/a.git",
        ] {
            assert!(network_url(url), "{url}");
        }
        for url in [
            "/srv/repo.git",
            "../repo",
            "file:///srv/repo.git",
            "ext::sh -c touch% /tmp/owned",
            "fd::3",
            "C:\\repos\\a",
            "C:/repos/a",
        ] {
            assert!(!network_url(url), "{url}");
        }
    }

    #[test]
    fn lists_and_switches_branches() {
        let (_f, mine, other) = remote_pair();
        git(&other, &["switch", "-q", "-c", "feature"]);
        change_and_commit(&other, "f.txt", "feature\n");
        git(&other, &["push", "-q", "-u", "origin", "feature"]);
        with_repo(&mine, fetch).unwrap();
        change_and_commit(&mine, "m.txt", "mine\n");

        let listed = crate::branches::list(&mine).unwrap();
        assert_eq!(listed.current.as_deref(), Some("main"));
        let main = &listed.local[0];
        assert_eq!(
            (main.name.as_str(), main.upstream.as_deref(), main.ahead),
            ("main", Some("origin/main"), 1)
        );
        let mut remote: Vec<_> = listed.remote.iter().map(|b| b.name.as_str()).collect();
        remote.sort();
        // No `origin/HEAD`, which only points at another branch.
        assert_eq!(remote, ["origin/feature", "origin/main"]);

        // A remote branch becomes a local one that tracks it.
        let target = SwitchTarget::Remote {
            name: "origin/feature".into(),
        };
        assert_eq!(
            with_repo(&mine, |r| switch(r, &target, false)).unwrap(),
            Switched::Done { kept: None }
        );
        let listed = crate::branches::list(&mine).unwrap();
        assert_eq!(listed.current.as_deref(), Some("feature"));
        assert!(mine.join("f.txt").exists());
        let feature = listed.local.iter().find(|b| b.name == "feature").unwrap();
        assert_eq!(feature.upstream.as_deref(), Some("origin/feature"));

        let created = SwitchTarget::New {
            name: "topic/x".into(),
        };
        with_repo(&mine, |r| switch(r, &created, false)).unwrap();
        assert_eq!(
            crate::branches::list(&mine).unwrap().current.as_deref(),
            Some("topic/x")
        );
        for refused in [
            SwitchTarget::New {
                name: "bad..name".into(),
            },
            SwitchTarget::New { name: "-f".into() },
            SwitchTarget::Local {
                name: "nowhere".into(),
            },
            SwitchTarget::Local { name: "-f".into() },
            SwitchTarget::Remote {
                name: "origin/nowhere".into(),
            },
        ] {
            assert!(
                with_repo(&mine, |r| switch(r, &refused, false)).is_err(),
                "{refused:?}"
            );
        }

        // An edit that switching would overwrite stops it, and the result says which.
        write(&mine, "f.txt", "edited\n");
        let back = SwitchTarget::Local {
            name: "main".into(),
        };
        assert_eq!(
            with_repo(&mine, |r| switch(r, &back, false)).unwrap(),
            Switched::Blocked {
                branch: "topic/x".into(),
                files: paths(&["f.txt"]),
            }
        );
        assert_eq!(
            crate::branches::list(&mine).unwrap().current.as_deref(),
            Some("topic/x")
        );
        assert_eq!(status(&mine), "M f.txt");
    }

    /// A repository whose `other` branch changes `shared.txt` and adds `new.txt`, checked
    /// out on `main` with edits that switching to `other` would overwrite: a change to
    /// `shared.txt`, an untracked `new.txt`, and a staged `staged.txt`; and an untracked
    /// nested repository, which stashing leaves alone.
    fn blocked_switch() -> Fixture {
        let fixture = repository(&[("shared.txt", "shared\n")]);
        let root = &fixture.root;
        git(root, &["switch", "-q", "-c", "other"]);
        write(root, "shared.txt", "other\n");
        write(root, "new.txt", "other\n");
        git(root, &["add", "."]);
        git(root, &["commit", "-q", "-m", "other"]);
        git(root, &["switch", "-q", "main"]);
        write(root, "shared.txt", "mine\n");
        write(root, "new.txt", "mine\n");
        write(root, "staged.txt", "staged\n");
        git(root, &["add", "staged.txt"]);
        write(root, "inner/x.txt", "x\n");
        git(&root.join("inner"), &["init", "-q"]);
        fixture
    }

    fn lines(text: String) -> Vec<String> {
        let mut lines: Vec<String> = text.lines().map(|l| l.trim().to_owned()).collect();
        lines.sort();
        lines
    }

    fn left_on(root: &Path, branch: &str) -> bool {
        let listed = crate::branches::list(root).unwrap();
        listed.local.iter().any(|b| b.name == branch && b.left)
    }

    #[test]
    fn leaves_changes_on_a_branch_and_brings_them_back() {
        let fixture = blocked_switch();
        let root = &fixture.root;
        let before = lines(status(root));
        let other = SwitchTarget::Local {
            name: "other".into(),
        };
        let main = SwitchTarget::Local {
            name: "main".into(),
        };
        let Switched::Blocked { branch, mut files } =
            with_repo(root, |r| switch(r, &other, false)).unwrap()
        else {
            panic!("the switch should have been blocked");
        };
        files.sort();
        assert_eq!(
            (branch.as_str(), files),
            ("main", paths(&["new.txt", "shared.txt"]))
        );
        assert_eq!(lines(status(root)), before);

        // Every uncommitted change stays behind; the nested repository is not touched.
        assert_eq!(
            with_repo(root, |r| switch(r, &other, true)).unwrap(),
            Switched::Done { kept: None }
        );
        assert_eq!(git(root, &["branch", "--show-current"]), "other");
        assert_eq!(status(root), "?? inner/");
        assert_eq!(
            fs::read_to_string(root.join("shared.txt")).unwrap(),
            "other\n"
        );
        assert!(root.join("inner/.git").exists());
        assert!(left_on(root, "main"));

        // Coming back brings them back, staged ones staged.
        assert_eq!(
            with_repo(root, |r| switch(r, &main, false)).unwrap(),
            Switched::Done { kept: None }
        );
        assert_eq!(lines(status(root)), before);
        assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "mine\n");
        assert_eq!(git(root, &["stash", "list"]), "");
        assert!(!left_on(root, "main"));
    }

    #[test]
    fn keeps_left_changes_stashed_when_bringing_them_back_could_conflict() {
        let fixture = blocked_switch();
        let root = &fixture.root;
        let before = lines(status(root));
        let base = git(root, &["rev-parse", "HEAD"]);
        let other = SwitchTarget::Local {
            name: "other".into(),
        };
        let main = SwitchTarget::Local {
            name: "main".into(),
        };
        with_repo(root, |r| switch(r, &other, true)).unwrap();

        // `main` moved on while they were away.
        git(root, &["branch", "-f", "main", "other"]);
        let Switched::Done { kept: Some(kept) } =
            with_repo(root, |r| switch(r, &main, false)).unwrap()
        else {
            panic!("the changes should have stayed stashed");
        };
        assert!(kept.contains("git stash pop stash@{0}"), "{kept}");
        assert!(
            kept.contains("新的提交") || kept.contains("new commits"),
            "{kept}"
        );
        assert_eq!(status(root), "?? inner/");
        assert!(left_on(root, "main"));

        // A file they touch has changed again, though switching carried it along.
        with_repo(root, |r| switch(r, &other, false)).unwrap();
        git(root, &["branch", "-f", "main", &base]);
        write(root, "staged.txt", "again\n");
        let Switched::Done { kept: Some(kept) } =
            with_repo(root, |r| switch(r, &main, false)).unwrap()
        else {
            panic!("the changes should have stayed stashed");
        };
        assert!(
            kept.contains("又有了改动") || kept.contains("changed since"),
            "{kept}"
        );

        // With that out of the way, they come back.
        fs::remove_file(root.join("staged.txt")).unwrap();
        with_repo(root, |r| switch(r, &other, false)).unwrap();
        assert_eq!(
            with_repo(root, |r| switch(r, &main, false)).unwrap(),
            Switched::Done { kept: None }
        );
        assert_eq!(lines(status(root)), before);
    }

    #[test]
    fn puts_left_changes_back_when_the_switch_fails() {
        let fixture = blocked_switch();
        let root = &fixture.root;
        let before = lines(status(root));
        // Tracking `origin/other` would make a second local `other`.
        let other = git(root, &["rev-parse", "other"]);
        git(root, &["update-ref", "refs/remotes/origin/other", &other]);
        let target = SwitchTarget::Remote {
            name: "origin/other".into(),
        };
        let error = with_repo(root, |r| switch(r, &target, true)).unwrap_err();
        assert!(
            error.contains("已经有同名") || error.contains("already exists"),
            "{error}"
        );
        assert_eq!(git(root, &["branch", "--show-current"]), "main");
        assert_eq!(lines(status(root)), before);
        assert_eq!(git(root, &["stash", "list"]), "");
    }

    #[test]
    fn leaves_branches_checked_out_in_other_worktrees_to_them() {
        let fixture = repository(&[("a.txt", "a\n")]);
        let root = &fixture.root;
        let (_dir, parent) = temp();
        let folder = parent.join("side");
        let folder_name = folder.to_str().unwrap();
        git(root, &["worktree", "add", "-q", "-b", "side", folder_name]);

        let worktree = |at: &Path, name: &str| {
            let listed = crate::branches::list(at).unwrap();
            let branch = listed.local.into_iter().find(|b| b.name == name).unwrap();
            branch.worktree
        };
        // Git writes these paths with `/` on Windows too: compare them as paths.
        assert_eq!(worktree(root, "main"), None);
        assert_eq!(
            worktree(root, "side").map(PathBuf::from),
            Some(folder.clone())
        );
        // Seen from the other worktree, it is `main` that is elsewhere.
        assert_eq!(worktree(&folder, "side"), None);
        assert_eq!(
            worktree(&folder, "main").map(PathBuf::from),
            Some(root.clone())
        );
        let missing = |name: &str| {
            let listed = crate::branches::list(root).unwrap();
            let branch = listed.local.into_iter().find(|b| b.name == name).unwrap();
            branch.worktree_missing
        };
        assert!(!missing("side"));

        let side = SwitchTarget::Local {
            name: "side".into(),
        };
        let error = with_repo(root, |r| switch(r, &side, false)).unwrap_err();
        assert!(
            error.contains("另一个工作树") || error.contains("another worktree"),
            "{error}"
        );
        assert!(
            error.contains(folder_name) || error.contains(&folder_name.replace('\\', "/")),
            "{error}"
        );
        assert_eq!(git(root, &["branch", "--show-current"]), "main");

        // A folder deleted by hand still holds the branch, until Git forgets the worktree.
        fs::remove_dir_all(&folder).unwrap();
        assert!(missing("side"));
        assert!(with_repo(root, |r| switch(r, &side, false)).is_err());
        with_repo(root, prune_worktrees).unwrap();
        assert_eq!(worktree(root, "side"), None);
        assert_eq!(
            with_repo(root, |r| switch(r, &side, false)).unwrap(),
            Switched::Done { kept: None }
        );
        assert_eq!(git(root, &["branch", "--show-current"]), "side");
        // Older versions of Git put it another way.
        assert_eq!(
            elsewhere("fatal: 'side' is already checked out at '/some/folder'\n"),
            Some("/some/folder")
        );
    }

    #[test]
    fn explains_a_blocked_switch_on_a_detached_head() {
        let fixture = blocked_switch();
        let root = &fixture.root;
        git(root, &["switch", "-q", "--detach"]);
        let other = SwitchTarget::Local {
            name: "other".into(),
        };
        let error = with_repo(root, |r| switch(r, &other, false)).unwrap_err();
        assert!(
            error.contains("提交或放弃") || error.contains("Commit or discard"),
            "{error}"
        );
        // And there is no branch to leave them on.
        assert!(with_repo(root, |r| switch(r, &other, true)).is_err());
        assert_eq!(git(root, &["stash", "list"]), "");
    }

    #[test]
    fn pushes_and_pulls_with_fast_forwards() {
        let (_f, mine, other) = remote_pair();
        change_and_commit(&mine, "a.txt", "mine\n");
        assert_eq!(workspace::git_snapshot(&mine).unwrap().ahead, 1);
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
    fn explains_failures_in_english() {
        use crate::i18n::in_english;
        let (_f, mine, other) = remote_pair();
        change_and_commit(&other, "b.txt", "theirs\n");
        with_repo(&other, push).unwrap();
        write(&mine, "c.txt", "mine\n");
        let empty = in_english(|| with_repo(&mine, |r| commit(r, &paths(&["c.txt"]), " ")));
        assert_eq!(empty.unwrap_err(), "Enter a commit message");
        git(&mine, &["add", "c.txt"]);
        git(&mine, &["commit", "-q", "-m", "c.txt"]);
        let error = in_english(|| with_repo(&mine, push)).unwrap_err();
        assert_eq!(
            error,
            "Push failed: The remote has commits that you don't have locally. Pull first."
        );
        let error = in_english(|| with_repo(&mine, pull)).unwrap_err();
        assert!(
            error.starts_with("Pull failed: The local branch"),
            "{error}"
        );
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
        with_repo(&f.root, |r| {
            discard(r, &paths(&["a.txt"]), &recording_trash(&bin))
        })
        .unwrap();
        with_repo(&f.root, |r| {
            discard(r, &paths(&["gone.txt"]), &recording_trash(&bin))
        })
        .unwrap();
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
            with_repo(&f.root, |r| {
                discard(r, &paths(&[path]), &recording_trash(&bin))
            })
            .unwrap();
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
        let error = with_repo(&f.root, |r| discard(r, &paths(&["a.txt"]), &refuse)).unwrap_err();
        assert!(error.contains("no trash here"));
        assert_eq!(
            fs::read_to_string(f.root.join("a.txt")).unwrap(),
            "precious\n"
        );
    }

    #[test]
    fn discards_many_files_as_one_folder_in_the_trash() {
        let f = repository(&[
            ("a.txt", "a\n"),
            ("src/b.txt", "b\n"),
            ("src/gone.txt", "g\n"),
            ("old.txt", "o\n"),
            ("keep.txt", "k\n"),
        ]);
        let (_bin_dir, bin) = temp();
        write(&f.root, "a.txt", "edited\n");
        write(&f.root, "src/b.txt", "edited\n");
        fs::remove_file(f.root.join("src/gone.txt")).unwrap();
        write(&f.root, "feature/new.txt", "n\n");
        write(&f.root, "feature/deep/staged.txt", "s\n");
        git(&f.root, &["add", "feature/deep/staged.txt"]);
        git(&f.root, &["mv", "old.txt", "renamed.txt"]);
        write(&f.root, "keep.txt", "not chosen\n");
        let chosen = paths(&[
            "a.txt",
            "src/b.txt",
            "src/gone.txt",
            "feature/new.txt",
            "feature/deep/staged.txt",
            "renamed.txt",
            // Changed by now: left out.
            "no-longer-changed.txt",
        ]);
        with_repo(&f.root, |r| discard(r, &chosen, &recording_trash(&bin))).unwrap();

        assert_eq!(status(&f.root), "M keep.txt");
        assert_eq!(fs::read_to_string(f.root.join("a.txt")).unwrap(), "a\n");
        assert_eq!(
            fs::read_to_string(f.root.join("src/gone.txt")).unwrap(),
            "g\n"
        );
        assert!(f.root.join("old.txt").exists());
        // The new files' folders went with them.
        assert!(!f.root.join("feature").exists());
        let project = f.root.file_name().unwrap().to_string_lossy();
        let folder = bin.join(tr!(
            format!("{project} 放弃的改动"),
            format!("{project} discarded changes")
        ));
        for (path, text) in [
            ("a.txt", "edited\n"),
            ("src/b.txt", "edited\n"),
            ("feature/new.txt", "n\n"),
            ("feature/deep/staged.txt", "s\n"),
            ("renamed.txt", "o\n"),
        ] {
            assert_eq!(
                fs::read_to_string(folder.join(path)).unwrap(),
                text,
                "{path}"
            );
        }
        assert_eq!(fs::read_dir(&bin).unwrap().count(), 1);
        // Nothing of the scratch folder is left in the project.
        let leftovers: Vec<_> = fs::read_dir(&f.root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".interline"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn puts_every_file_back_when_the_trash_fails() {
        let f = repository(&[("a.txt", "a\n"), ("src/b.txt", "b\n")]);
        write(&f.root, "a.txt", "precious\n");
        write(&f.root, "src/b.txt", "precious too\n");
        write(&f.root, "src/new/c.txt", "new\n");
        let before = status(&f.root);
        let refuse = |_: &Path| -> io::Result<()> { Err(io::Error::other("no trash here")) };
        let chosen = paths(&["a.txt", "src/b.txt", "src/new/c.txt"]);
        let error = with_repo(&f.root, |r| discard(r, &chosen, &refuse)).unwrap_err();
        assert!(error.contains("no trash here"), "{error}");
        assert_eq!(status(&f.root), before);
        assert_eq!(
            fs::read_to_string(f.root.join("a.txt")).unwrap(),
            "precious\n"
        );
        assert_eq!(
            fs::read_to_string(f.root.join("src/new/c.txt")).unwrap(),
            "new\n"
        );
    }

    #[test]
    fn refuses_files_that_all_lost_their_changes() {
        let f = repository(&[("a.txt", "a\n")]);
        let none = |_: &Path| -> io::Result<()> { panic!("nothing to trash") };
        let error = with_repo(&f.root, |r| discard(r, &paths(&["a.txt", "b.txt"]), &none));
        assert!(error.is_err());
        let error = with_repo(&f.root, |r| discard(r, &paths(&["a.txt"]), &none)).unwrap_err();
        assert!(error.contains("没有改动") || error.contains("no longer has changes"));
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
        assert_eq!(result.unwrap_err(), cancelled());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// Whether a process with this id still runs; reaping an orphan can take a moment.
    #[cfg(unix)]
    fn still_running(pid: libc::pid_t) -> bool {
        let deadline = Instant::now() + Duration::from_secs(2);
        // SAFETY: signal 0 only checks that the process exists.
        while unsafe { libc::kill(pid, 0) } == 0 {
            if Instant::now() > deadline {
                return true;
            }
            thread::sleep(Duration::from_millis(40));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn cancelling_stops_what_the_command_started() {
        let (_dir, scratch) = temp();
        let pid_file = scratch.join("pid");
        let mut command = Command::new("sh");
        command.args([
            "-c",
            &format!("sleep 30 & echo $! > '{}'; wait", pid_file.display()),
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            flag.store(true, Ordering::Relaxed);
        });
        let result = run_cancellable(command, None, &cancel, TIME_LIMIT);
        assert_eq!(result.unwrap_err(), cancelled());
        let pid: libc::pid_t = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(!still_running(pid), "the child's own child kept running");
    }

    #[cfg(unix)]
    #[test]
    fn does_not_wait_for_programs_left_holding_the_output() {
        let mut command = Command::new("sh");
        command.args(["-c", "(sleep 30 &); echo finished"]);
        let cancel = AtomicBool::new(false);
        let started = Instant::now();
        let out = run_cancellable(command, None, &cancel, TIME_LIMIT).unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "finished");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    fn hook(root: &Path, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = root.join(".git/hooks").join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// Installs a hook that never finishes on its own, commits `a.txt`, and cancels once
    /// the hook has started.
    #[cfg(unix)]
    fn commit_cancelled_in(root: &Path, hook_name: &str) -> Result<Option<String>, String> {
        let started = root.join(".git/hook-started");
        hook(root, hook_name, "touch .git/hook-started\nsleep 30");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(20);
            while !started.exists() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            flag.store(true, Ordering::Relaxed);
        });
        commit(&Repo::new(root, &cancel), &paths(&["a.txt"]), "Slow hook")
    }

    #[cfg(unix)]
    #[test]
    fn cancels_a_commit_while_its_hook_runs() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "a2\n");
        let started = Instant::now();
        let error = commit_cancelled_in(&f.root, "pre-commit").unwrap_err();
        assert_eq!(error, cancelled());
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "initial");
        assert_eq!(status(&f.root), "M a.txt");
        let leftovers = fs::read_dir(f.root.join(".git"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("interline-"))
            .count();
        assert_eq!(leftovers, 0, "the scratch index was left behind");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_a_commit_cancelled_in_its_post_commit_hook() {
        let f = repository(&[("a.txt", "a\n")]);
        write(&f.root, "a.txt", "a2\n");
        let warning = commit_cancelled_in(&f.root, "post-commit")
            .unwrap()
            .expect("a warning about the hook");
        assert!(warning.starts_with("提交已完成"), "{warning}");
        assert!(warning.contains("post-commit"), "{warning}");
        assert_eq!(git(&f.root, &["log", "-1", "--format=%s"]), "Slow hook");
        assert_eq!(status(&f.root), "");
    }

    #[cfg(unix)]
    #[test]
    fn stops_commands_that_take_too_long() {
        let cancel = AtomicBool::new(false);
        let result = run_cancellable(sleeper(), None, &cancel, Duration::from_millis(200));
        assert!(result.unwrap_err().contains("超时"));
    }
}
