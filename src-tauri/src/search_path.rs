//! The PATH for Git and for the programs Git starts: hooks, Git LFS, gpg, credential helpers.
//!
//! Apps opened from the Finder get launchd's minimal PATH, without Homebrew or the version
//! managers (nvm, fnm, pyenv) that hooks rely on. Interline starts from the PATH that the
//! user's login shell sets up, as a new terminal window would.

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use std::sync::OnceLock;

pub fn get() -> &'static OsStr {
    static PATH: OnceLock<OsString> = OnceLock::new();
    PATH.get_or_init(build)
}

/// Whether the macOS developer tools are installed. Without them, the `git` and `svn` in
/// `/usr/bin` are stubs that offer to install them.
pub fn developer_tools() -> bool {
    static INSTALLED: OnceLock<bool> = OnceLock::new();
    *INSTALLED.get_or_init(|| {
        cfg!(target_os = "macos")
            && std::process::Command::new("/usr/bin/xcode-select")
                .arg("-p")
                .output()
                .is_ok_and(|out| out.status.success())
    })
}

/// Works out the search path in the background, so opening the first project need not wait
/// for the login shell.
pub fn prepare() {
    std::thread::spawn(|| {
        get();
    });
}

fn build() -> OsString {
    let inherited = std::env::var_os("PATH").unwrap_or_default();
    let mut groups: Vec<Vec<PathBuf>> = Vec::new();
    groups.extend(login_shell());
    groups.push(std::env::split_paths(&inherited).collect());
    if cfg!(target_os = "macos") {
        groups.push(vec!["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
    }
    std::env::join_paths(merge(groups)).unwrap_or(inherited)
}

/// Directories in order of first appearance, without repeats or empty entries.
fn merge(groups: Vec<Vec<PathBuf>>) -> Vec<PathBuf> {
    let mut merged: Vec<PathBuf> = Vec::new();
    for dir in groups.into_iter().flatten() {
        if !dir.as_os_str().is_empty() && !merged.contains(&dir) {
            merged.push(dir);
        }
    }
    merged
}

#[cfg(unix)]
fn login_shell() -> Option<Vec<PathBuf>> {
    // Tests stay independent of the startup files on the machine that runs them.
    if cfg!(test) {
        return None;
    }
    let fallback = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    };
    let shell = std::env::var_os("SHELL")
        .filter(|shell| !shell.is_empty())
        .map_or_else(|| PathBuf::from(fallback), PathBuf::from);
    unix::read(&shell, std::time::Duration::from_secs(5))
}

#[cfg(not(unix))]
fn login_shell() -> Option<Vec<PathBuf>> {
    None
}

#[cfg(unix)]
mod unix {
    use std::io::{self, Read};
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    const MARK: &str = "__INTERLINE_PATH__";

    /// Runs `shell` as an interactive login shell, which reads the same startup files as a
    /// new terminal window, and returns the PATH it ends up with. Gives up after `limit`.
    pub fn read(shell: &Path, limit: Duration) -> Option<Vec<PathBuf>> {
        let script = format!("echo {MARK}; printenv PATH; echo {MARK}");
        let mut child = Command::new(shell)
            .args(["-i", "-l", "-c", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut stdout = child.stdout.take()?;
        let (sender, received) = mpsc::channel();
        // Stop reading at the closing mark: a program started by the startup files may keep
        // the pipe open long after the shell is done.
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let mut chunk = [0; 4096];
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        bytes.extend_from_slice(&chunk[..n]);
                        if let Some(dirs) = parse(&bytes) {
                            let _ = sender.send(Some(dirs));
                            return;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            let _ = sender.send(parse(&bytes));
        });
        let found = received.recv_timeout(limit).ok().flatten();
        let _ = child.kill();
        let _ = child.wait();
        found
    }

    /// The PATH printed between the two marks, ignoring whatever the startup files print.
    fn parse(output: &[u8]) -> Option<Vec<PathBuf>> {
        let text = String::from_utf8_lossy(output);
        let (_, rest) = text.split_once(MARK)?;
        let (value, _) = rest.split_once(MARK)?;
        let value = value.trim();
        (!value.is_empty()).then(|| std::env::split_paths(value).collect())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Instant;

        #[test]
        fn ignores_what_startup_files_print() {
            let output =
                format!("Last login: today\nwelcome\n{MARK}\n/a/bin:/b/bin\n{MARK}\nbye\n");
            assert_eq!(
                parse(output.as_bytes()),
                Some(vec![PathBuf::from("/a/bin"), PathBuf::from("/b/bin")])
            );
            assert_eq!(parse(format!("{MARK}\n/a/bin\n").as_bytes()), None);
            assert_eq!(parse(format!("{MARK}\n\n{MARK}").as_bytes()), None);
            assert_eq!(parse(b"no marks"), None);
        }

        /// A stand-in for the user's shell: `$4` is the command after `-i -l -c`.
        fn fake_shell(dir: &Path, body: &str) -> PathBuf {
            let path = dir.join("shell");
            fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        #[test]
        fn reads_the_path_that_startup_files_set() {
            let dir = tempfile::tempdir().unwrap();
            let shell = fake_shell(
                dir.path(),
                "echo 'startup noise'\nexport PATH=\"/from/profile:$PATH\"\neval \"$4\"",
            );
            let dirs = read(&shell, Duration::from_secs(5)).unwrap();
            assert_eq!(dirs[0], PathBuf::from("/from/profile"));
        }

        #[test]
        fn does_not_wait_for_programs_that_keep_running() {
            let dir = tempfile::tempdir().unwrap();
            let lingering = fake_shell(dir.path(), "eval \"$4\"\nsleep 30");
            let started = Instant::now();
            assert!(read(&lingering, Duration::from_secs(5)).is_some());
            assert!(started.elapsed() < Duration::from_secs(3));

            let silent = fake_shell(dir.path(), "sleep 30");
            let started = Instant::now();
            assert_eq!(read(&silent, Duration::from_millis(300)), None);
            assert!(started.elapsed() < Duration::from_secs(3));
        }

        #[test]
        fn fails_quietly_without_a_shell() {
            assert_eq!(
                read(Path::new("/nonexistent/shell"), Duration::from_secs(1)),
                None
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_directories_in_order_without_repeats() {
        let dirs = |list: &[&str]| list.iter().map(PathBuf::from).collect::<Vec<_>>();
        assert_eq!(
            merge(vec![
                dirs(&["/shell/bin", "/usr/bin"]),
                dirs(&["/usr/bin", "", "/bin"]),
                dirs(&["/shell/bin", "/opt/homebrew/bin"]),
            ]),
            dirs(&["/shell/bin", "/usr/bin", "/bin", "/opt/homebrew/bin"])
        );
    }

    #[test]
    fn keeps_the_inherited_path() {
        let path: Vec<PathBuf> = std::env::split_paths(get()).collect();
        let inherited = std::env::var_os("PATH").unwrap_or_default();
        for dir in std::env::split_paths(&inherited).filter(|d| !d.as_os_str().is_empty()) {
            assert!(path.contains(&dir), "{} is missing", dir.display());
        }
        if cfg!(target_os = "macos") {
            assert!(path.contains(&PathBuf::from("/opt/homebrew/bin")));
        }
    }
}
