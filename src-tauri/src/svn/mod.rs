//! Subversion working copies. As with Git, `svn` runs as a program rather than through a
//! library. Reading changes stays on this machine: `svn status`, `svn info` and `svn cat -r
//! BASE` only read the working copy. Committing and updating talk to the server, as `svn` on
//! the command line would. `docs/svn.md` explains how svn's states map to the interface.
//!
//! Every command runs in the working copy's root and names paths relative to it, so that what
//! svn prints back is relative too.

mod conflicts;
mod history;
mod operations;
mod patch;
mod properties;
mod status;
#[cfg(test)]
mod tests;

pub use conflicts::{conflict, resolve, Conflict, Resolution};
pub use operations::{commit, discard, update};
pub use patch::selected_patch;
pub use properties::{properties, set_property, Properties, PropertyEdit};
pub(crate) use status::{base_stamp, read_base};
pub use status::{files, search_paths, snapshot, Info};

use crate::workspace::io_error;
use crate::{search_path, workspace};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime};

/// The oldest svn whose output Interline reads: `svn info --show-item` came in 1.9.
const OLDEST: (u32, u32) = (1, 9);
/// Long enough for a large commit or update over a slow network; the user can cancel sooner.
const TIME_LIMIT: Duration = Duration::from_secs(600);
/// Past this many bytes of paths, they go to svn in a file (`--targets`) rather than as
/// arguments: Windows limits a command line to 32,767 characters.
const ARGUMENT_BYTES: usize = 24 * 1024;

/// What is kept about an open working copy between refreshes.
pub struct WorkingCopy {
    root: PathBuf,
    /// The versioned files, and the `wc.db` they were listed from.
    files: Mutex<Option<(Stamp, Arc<Vec<String>>)>>,
    /// Where the working copy points, and the `wc.db` that was read from.
    info: Mutex<Option<(Stamp, Info)>>,
    /// Paths whose changes don't show, as of the last status: what svn ignores, externals and
    /// nested working copies. The file watcher leaves out events below them.
    skipped: RwLock<HashSet<String>>,
}

/// The size and modification time of the working copy's database. Every svn command that
/// changes what is versioned writes to it (add, delete, revert, commit, update); reading
/// the status does not.
type Stamp = (u64, SystemTime);

impl WorkingCopy {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_owned(),
            files: Mutex::default(),
            info: Mutex::default(),
            skipped: RwLock::default(),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn stamp(&self) -> Option<Stamp> {
        let meta = fs::metadata(self.root.join(".svn").join("wc.db")).ok()?;
        Some((meta.len(), meta.modified().ok()?))
    }

    fn set_skipped(&self, skipped: HashSet<String>) {
        if let Ok(mut kept) = self.skipped.write() {
            *kept = skipped;
        }
    }

    /// Whether each of `paths`, relative to the root, is at or below a path whose changes
    /// don't show. An empty batch is not skipped.
    pub fn skips<'p>(&self, mut paths: impl Iterator<Item = &'p Path>) -> bool {
        let Ok(skipped) = self.skipped.read() else {
            return false;
        };
        if skipped.is_empty() {
            return false;
        }
        let mut any = false;
        let all = paths.all(|path| {
            any = true;
            let Some(name) = path.to_str() else {
                return false;
            };
            let name = slashed(name);
            let mut at = name.as_str();
            loop {
                if skipped.contains(at) {
                    return true;
                }
                match at.rfind('/') {
                    Some(slash) => at = &at[..slash],
                    None => return false,
                }
            }
        });
        any && all
    }
}

/// A path as svn prints it on this system, with `/` between its parts. On Unix `\` is a
/// character a name can hold.
fn slashed(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

enum Program {
    Found(PathBuf),
    /// Found, but older than `OLDEST`; its version.
    TooOld(String),
    Missing,
}

fn program() -> &'static Program {
    static PROGRAM: OnceLock<Program> = OnceLock::new();
    PROGRAM.get_or_init(find)
}

fn find() -> Program {
    let name = if cfg!(windows) { "svn.exe" } else { "svn" };
    let mut dirs: Vec<PathBuf> = std::env::split_paths(search_path::get()).collect();
    if cfg!(target_os = "macos") {
        // `/usr/bin/svn`, where there is one, may be a stub that offers to install the
        // developer tools: it is tried last, and only when they are installed.
        let stub = Path::new("/usr/bin");
        dirs.retain(|dir| dir != stub);
        dirs.push("/opt/local/bin".into());
        if search_path::developer_tools() {
            dirs.push(stub.to_owned());
        }
    }
    if cfg!(windows) {
        for dir in [
            r"C:\Program Files\TortoiseSVN\bin",
            r"C:\Program Files\SlikSvn\bin",
            r"C:\Program Files\Subversion\bin",
            r"C:\Program Files (x86)\Subversion\bin",
        ] {
            dirs.push(dir.into());
        }
    }
    let mut old = None;
    for candidate in dirs.into_iter().map(|dir| dir.join(name)) {
        if !candidate.is_file() {
            continue;
        }
        match version(&candidate) {
            Some((_, parsed)) if parsed >= OLDEST => return Program::Found(candidate),
            Some((number, _)) => {
                old.get_or_insert(number);
            }
            None => {}
        }
    }
    old.map_or(Program::Missing, Program::TooOld)
}

/// The version a candidate reports, such as "1.14.5", with its first two numbers; None when it
/// isn't a working svn.
fn version(candidate: &Path) -> Option<(String, (u32, u32))> {
    let mut command = Command::new(candidate);
    hide_window(&mut command);
    let out = command
        .args(["--version", "--quiet"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let mut numbers = text.split(['.', '-']).map(|part| part.parse::<u32>());
    let major = numbers.next()?.ok()?;
    let minor = numbers.next()?.ok()?;
    Some((text, (major, minor)))
}

fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// Why a folder with a working copy opens as a plain folder, when svn can't be used here.
pub fn unavailable() -> Option<String> {
    match program() {
        Program::Found(_) => None,
        Program::TooOld(version) => Some(tr!(
            format!("这里的 SVN 是 {version}，Interline 需要 1.9 或更新的版本，已按普通文件夹打开。"),
            format!("The SVN here is {version}, and Interline needs 1.9 or later, so the folder was opened as a plain folder.")
        )),
        Program::Missing => Some(tr!(
            "未找到 SVN 命令行工具（svn），已按普通文件夹打开。安装后重新打开即可查看改动；TortoiseSVN 需要在安装时选上 command line client tools。",
            "The SVN command-line client (svn) wasn't found, so the folder was opened as a plain folder. Install it and open the folder again to see changes; TortoiseSVN installs it when you choose its command line client tools."
        ).into()),
    }
}

/// A locale with UTF-8 characters: svn leaves out names it can't convert to the locale's
/// character set (in `C`, every name with Chinese in it), and refuses such names as arguments.
/// Messages stay in English (`LC_MESSAGES=C`), so that `explain` can recognise them.
fn utf8_locale() -> OsString {
    for name in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Some(value) = std::env::var_os(name) {
            let lower = value.to_string_lossy().to_lowercase();
            if lower.contains("utf-8") || lower.contains("utf8") {
                return value;
            }
        }
    }
    if cfg!(target_os = "macos") {
        "en_US.UTF-8".into()
    } else {
        "C.UTF-8".into()
    }
}

/// A folder as svn can take it: without the `\\?\` that `fs::canonicalize` puts in front of
/// paths on Windows.
pub fn local(path: &Path) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC") => PathBuf::from(plain),
        _ => path.to_owned(),
    }
}

/// An svn command run in `root`. It never waits for input: without credentials or a trusted
/// certificate it fails at once, and SSH runs in batch mode unless the user set `SVN_SSH`.
pub(crate) fn command(root: &Path) -> Result<Command, String> {
    let Program::Found(program) = program() else {
        return Err(tr!("未找到 SVN", "Couldn't find SVN").into());
    };
    let mut command = Command::new(program);
    hide_window(&mut command);
    command
        .current_dir(local(root))
        .env("PATH", search_path::get())
        .env_remove("LC_ALL")
        .env_remove("LANGUAGE")
        .env("LC_CTYPE", utf8_locale())
        .env("LC_MESSAGES", "C")
        .env("LANG", "C")
        .arg("--non-interactive");
    if std::env::var_os("SVN_SSH").is_none() {
        command.env("SVN_SSH", "ssh -q -o BatchMode=yes");
    }
    Ok(command)
}

fn cannot_run(error: std::io::Error) -> String {
    io_error(tr!("无法运行 SVN", "Couldn't run SVN"))(error)
}

/// How a path in the working copy is named on svn's command line. `./` keeps a name that
/// starts with `-` from reading as an option, and the final `@` keeps a name with an `@` in
/// it, such as `icon@2x.png`, from reading as one at a revision.
pub(crate) fn target(path: &str) -> String {
    let path = path.trim_end_matches('/');
    let mut named = String::with_capacity(path.len() + 3);
    if path.starts_with('-') || path.starts_with("^/") {
        named.push_str("./");
    }
    named.push_str(path);
    named.push('@');
    named
}

/// Runs a command that only reads. SQLite reports the working copy's database as busy while
/// another svn process writes to it, so that is tried again a few times.
pub(crate) fn read(root: &Path, action: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    const ATTEMPTS: u32 = 4;
    let mut attempt = 0;
    loop {
        attempt += 1;
        let out = command(root)?
            .args(args)
            .stdin(Stdio::null())
            .output()
            .map_err(cannot_run)?;
        if out.status.success() {
            return Ok(out.stdout);
        }
        if attempt == ATTEMPTS || !busy(&out) {
            return Err(explain(action, &out));
        }
        std::thread::sleep(Duration::from_millis(100) * attempt);
    }
}

/// `E200033`: SQLite's "database is locked".
fn busy(out: &Output) -> bool {
    String::from_utf8_lossy(&out.stderr).contains("E200033")
}

/// A working copy together with the flag that cancels what it runs: for the operations the
/// user starts.
pub struct Client<'a> {
    wc: &'a WorkingCopy,
    cancel: &'a AtomicBool,
}

impl<'a> Client<'a> {
    pub fn new(wc: &'a WorkingCopy, cancel: &'a AtomicBool) -> Self {
        Self { wc, cancel }
    }

    fn root(&self) -> &Path {
        &self.wc.root
    }

    fn run(&self, args: &[OsString]) -> Result<Output, String> {
        let mut command = command(self.root())?;
        command.args(args);
        crate::repository::run_cancellable_as(command, None, self.cancel, TIME_LIMIT, "SVN")
    }

    fn check(&self, action: &str, args: &[OsString]) -> Result<Vec<u8>, String> {
        let out = self.run(args)?;
        if out.status.success() {
            Ok(out.stdout)
        } else {
            Err(explain(action, &out))
        }
    }

    /// Runs `args` on `paths`, as arguments or, when there are many, through a file.
    fn check_on(&self, action: &str, args: &[&str], paths: &[String]) -> Result<Vec<u8>, String> {
        let mut all: Vec<OsString> = args.iter().map(OsString::from).collect();
        let _file = add_targets(&mut all, paths)?;
        self.check(action, &all)
    }
}

/// Adds `paths` to `args`: as arguments, or past `ARGUMENT_BYTES` in a file named by
/// `--targets`, which the caller keeps until the command has run. svn reads that file in the
/// system's character set, which on Windows may not hold every name; selections that large
/// are rare.
fn add_targets(
    args: &mut Vec<OsString>,
    paths: &[String],
) -> Result<Option<tempfile::NamedTempFile>, String> {
    let named: Vec<String> = paths.iter().map(|path| target(path)).collect();
    if named.iter().map(|name| name.len() + 3).sum::<usize>() < ARGUMENT_BYTES {
        args.extend(named.into_iter().map(OsString::from));
        return Ok(None);
    }
    use std::io::Write;
    let failed = io_error(tr!(
        "无法准备文件列表",
        "Couldn't prepare the list of files"
    ));
    let mut file = tempfile::NamedTempFile::new().map_err(&failed)?;
    for name in &named {
        writeln!(file, "{name}").map_err(&failed)?;
    }
    file.flush().map_err(&failed)?;
    args.push("--targets".into());
    args.push(file.path().as_os_str().to_owned());
    Ok(Some(file))
}

/// Turns a failed command's output into a message, explaining the failures users can act on
/// by svn's error codes.
pub(crate) fn explain(action: &str, out: &Output) -> String {
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    let has = |codes: &[&str]| codes.iter().any(|code| text.contains(code));
    let hint = if has(&["E155011", "E160028", "E160024", "E170004"]) {
        Some(
            tr!(
                "服务器上有更新的版本。请先更新，再提交。",
                "The server has a newer version. Update first, then commit."
            )
            .to_owned(),
        )
    } else if has(&["E155036"]) {
        Some(
            tr!(
                "工作副本的格式太旧。请在终端运行 svn upgrade。",
                "The working copy's format is too old. Run svn upgrade in a terminal."
            )
            .to_owned(),
        )
    } else if has(&["E155004", "E155037", "E200033"]) {
        Some(tr!(
            "工作副本被锁定，或上次的操作没有完成。请确认没有别的程序在使用它，然后在终端运行 svn cleanup 再重试。",
            "The working copy is locked, or an earlier operation didn't finish. Make sure no other program is using it, then run svn cleanup in a terminal and try again."
        ).to_owned())
    } else if has(&["E230001"]) {
        Some(tr!(
            "服务器的证书不受信任。请先在终端运行一次 svn update，确认并接受证书。",
            "The server's certificate isn't trusted. Run svn update once in a terminal to review and accept it."
        ).to_owned())
    } else if has(&["E170001", "E215004", "E210002", "E170009"]) {
        Some(tr!(
            "服务器需要认证。请先确认在终端里能正常运行 svn update，让 svn 记住凭据，或配置好 SSH 密钥。",
            "The server requires authentication. First make sure svn update works in a terminal, so that svn remembers your credentials, or set up an SSH key."
        ).to_owned())
    } else if has(&["E160035", "E160039", "E195022", "E160040"]) {
        Some(tr!(
            "文件被别人锁定了（svn lock）。请联系锁定它的人，或在终端处理。",
            "A file is locked by someone else (svn lock). Ask whoever locked it, or deal with it in a terminal."
        ).to_owned())
    } else if has(&["E165001"]) {
        let output = text
            .lines()
            .skip_while(|line| !line.contains("E165001"))
            .skip(1)
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .take(12)
            .collect::<Vec<_>>()
            .join("\n");
        Some(tr!(
            format!("服务器的 pre-commit hook 拒绝了这次提交。{output}"),
            format!("The server's pre-commit hook refused the commit. {output}")
        ))
    } else if has(&["E155015"]) {
        Some(
            tr!(
                "请先在改动列表中选择冲突项并解决冲突。",
                "Resolve the conflicts in Changes before continuing."
            )
            .to_owned(),
        )
    } else if has(&[
        "E170013", "E670002", "E670008", "E731001", "E000060", "E000061", "E000065",
    ]) {
        Some(tr!(
            "无法连接服务器，请检查网络和仓库地址。",
            "Can't connect to the server. Check your network connection and the repository's address."
        ).to_owned())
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
        .map(|line| line.trim().trim_start_matches("svn: ").trim())
        .filter(|line| !line.is_empty())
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

/// The root of the working copy that `folder`, which holds a `.svn` folder, belongs to.
pub fn working_copy_root(folder: &Path) -> Result<PathBuf, String> {
    let out = read(
        folder,
        tr!("读取工作副本", "Reading the working copy"),
        &["info", "--show-item", "wc-root", "."],
    )?;
    let printed = String::from_utf8(out).map_err(|_| {
        tr!(
            "工作副本的路径不是有效的 UTF-8",
            "The working copy's path isn't valid UTF-8"
        )
    })?;
    let root = fs::canonicalize(printed.trim_end_matches(['\r', '\n'])).map_err(io_error(tr!(
        "无法打开工作副本",
        "Couldn't open the working copy"
    )))?;
    Ok(local(&root))
}

fn xml<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T, String> {
    quick_xml::de::from_reader(bytes).map_err(|error| {
        tr!(
            format!("无法读取 SVN 的输出：{error}"),
            format!("Couldn't read SVN output: {error}")
        )
    })
}

/// Only the working copy root may use ".". The trailing slash distinguishes a directory
/// change from a child of the same directory in the file tree.
fn node(root: &Path, path: &str) -> Result<PathBuf, String> {
    if path == "." || path == "./" {
        return Ok(root.to_owned());
    }
    let full = workspace::local_path(root, path.trim_end_matches('/'))?;
    if full
        .ancestors()
        .take_while(|dir| *dir != root)
        .any(|dir| dir.join(".svn/wc.db").is_file())
    {
        return Err(tr!(
            "请在嵌套项目自己的工作副本中处理。",
            "Open the nested working copy separately."
        )
        .into());
    }
    Ok(full)
}
