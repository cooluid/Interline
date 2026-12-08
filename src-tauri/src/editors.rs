//! Opening a project file in the user's code editor, at the line the cursor is on.
//!
//! Only editors from this list, found where their installers put them, are started: never a
//! program that the project or its configuration names. Arguments go to the program directly,
//! not through a shell.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;

use crate::search_path;
use crate::workspace;

/// How an editor's command line opens a file at a line.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Style {
    /// `code <project> --goto <file>:<line>:<column>`, as VS Code and its forks take it.
    VsCode,
    /// `zed <project> <file>:<line>:<column>`.
    Zed,
    /// `subl <file>:<line>:<column>`: a project folder would open another window.
    Sublime,
    /// `xed --line <line> <file>`.
    Xcode,
}

struct Editor {
    id: &'static str,
    name: &'static str,
    /// The command its installer can put on the PATH; None when that one is not reliable.
    command: Option<&'static str>,
    /// Where the command is inside the macOS app, for when it is not on the PATH.
    in_app: &'static str,
    style: Style,
}

/// In the order the default is picked from, when the user has not chosen.
const EDITORS: &[Editor] = &[
    Editor {
        id: "vscode",
        name: "Visual Studio Code",
        command: Some("code"),
        in_app: "Visual Studio Code.app/Contents/Resources/app/bin/code",
        style: Style::VsCode,
    },
    Editor {
        id: "cursor",
        name: "Cursor",
        command: Some("cursor"),
        in_app: "Cursor.app/Contents/Resources/app/bin/cursor",
        style: Style::VsCode,
    },
    Editor {
        id: "windsurf",
        name: "Windsurf",
        command: Some("windsurf"),
        in_app: "Windsurf.app/Contents/Resources/app/bin/windsurf",
        style: Style::VsCode,
    },
    Editor {
        id: "vscodium",
        name: "VSCodium",
        command: Some("codium"),
        in_app: "VSCodium.app/Contents/Resources/app/bin/codium",
        style: Style::VsCode,
    },
    Editor {
        id: "zed",
        name: "Zed",
        command: Some("zed"),
        in_app: "Zed.app/Contents/MacOS/cli",
        style: Style::Zed,
    },
    Editor {
        id: "sublime",
        name: "Sublime Text",
        command: Some("subl"),
        in_app: "Sublime Text.app/Contents/SharedSupport/bin/subl",
        style: Style::Sublime,
    },
    // `/usr/bin/xed` is there with only the command line tools, and then fails.
    Editor {
        id: "xcode",
        name: "Xcode",
        command: None,
        in_app: "Xcode.app/Contents/Developer/usr/bin/xed",
        style: Style::Xcode,
    },
];

/// An editor found on this machine, as the settings list it.
#[derive(Serialize)]
pub struct Found {
    id: &'static str,
    name: &'static str,
}

/// The editors installed here, in the order of `EDITORS`.
pub fn available() -> Vec<Found> {
    EDITORS
        .iter()
        .filter(|editor| program(editor).is_some())
        .map(|editor| Found {
            id: editor.id,
            name: editor.name,
        })
        .collect()
}

fn program(editor: &Editor) -> Option<PathBuf> {
    let on_path = editor.command.and_then(|command| {
        std::env::split_paths(search_path::get())
            // A relative entry, such as `node_modules/.bin`, would depend on the folder.
            .filter(|dir| dir.is_absolute())
            .flat_map(|dir| file_names(command).map(move |name| dir.join(name)))
            .find(|candidate| candidate.is_file())
    });
    on_path.or_else(|| in_applications(editor.in_app))
}

/// The names a command's file can have: Windows runs `code.cmd` for `code`.
fn file_names(command: &str) -> impl Iterator<Item = String> + '_ {
    let extensions: &[&str] = if cfg!(windows) {
        &[".cmd", ".exe"]
    } else {
        &[""]
    };
    extensions.iter().map(move |ext| format!("{command}{ext}"))
}

#[cfg(target_os = "macos")]
fn in_applications(relative: &str) -> Option<PathBuf> {
    let mut folders = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        folders.push(Path::new(&home).join("Applications"));
    }
    folders
        .into_iter()
        .map(|folder| folder.join(relative))
        .find(|candidate| candidate.is_file())
}

#[cfg(not(target_os = "macos"))]
fn in_applications(_relative: &str) -> Option<PathBuf> {
    None
}

/// The command line that opens `file` in a project at `root`, at `place` (line, column).
fn arguments(style: Style, root: &Path, file: &Path, place: Option<(u32, u32)>) -> Vec<OsString> {
    let at = |file: &Path| {
        let mut target = file.as_os_str().to_owned();
        if let Some((line, column)) = place {
            target.push(format!(":{line}:{column}"));
        }
        target
    };
    match style {
        Style::VsCode if place.is_some() => {
            vec![root.into(), "--goto".into(), at(file)]
        }
        Style::VsCode => vec![root.into(), file.into()],
        Style::Zed => vec![root.into(), at(file)],
        Style::Sublime => vec![at(file)],
        Style::Xcode => match place {
            Some((line, _)) => vec!["--line".into(), line.to_string().into(), file.into()],
            None => vec![file.into()],
        },
    }
}

/// Opens `path` of the project at `root` in the editor `id`; `place` is a line and column.
pub fn open(id: &str, root: &Path, path: &str, place: Option<(u32, u32)>) -> Result<(), String> {
    let editor = EDITORS
        .iter()
        .find(|editor| editor.id == id)
        .ok_or_else(|| tr!("没有这个编辑器", "Unknown editor").to_owned())?;
    let file = workspace::local_path(root, path)?;
    if std::fs::symlink_metadata(&file).is_err() {
        return Err(tr!("这个文件已经不在了", "The file is no longer there").into());
    }
    let program = program(editor).ok_or_else(|| {
        tr!(
            format!("找不到 {}，它可能已被移走或卸载", editor.name),
            format!(
                "Couldn't find {}. It may have been moved or uninstalled.",
                editor.name
            )
        )
    })?;
    let place = place.filter(|&(line, column)| line > 0 && column > 0);
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .args(arguments(editor.style, root, &file, place))
        .env("PATH", search_path::get())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(workspace::io_error(tr!(
            "无法启动编辑器",
            "Couldn't start the editor"
        )))?;
    // These commands hand the file to the editor and exit; collect them when they do.
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(args: Vec<OsString>) -> Vec<String> {
        args.into_iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn opens_the_file_at_the_line_in_each_editors_own_way() {
        let root = Path::new("/work/app");
        let file = Path::new("/work/app/src/main.ts");
        let at = Some((12, 5));
        assert_eq!(
            strings(arguments(Style::VsCode, root, file, at)),
            ["/work/app", "--goto", "/work/app/src/main.ts:12:5"]
        );
        assert_eq!(
            strings(arguments(Style::VsCode, root, file, None)),
            ["/work/app", "/work/app/src/main.ts"]
        );
        assert_eq!(
            strings(arguments(Style::Zed, root, file, at)),
            ["/work/app", "/work/app/src/main.ts:12:5"]
        );
        assert_eq!(
            strings(arguments(Style::Sublime, root, file, at)),
            ["/work/app/src/main.ts:12:5"]
        );
        assert_eq!(
            strings(arguments(Style::Xcode, root, file, at)),
            ["--line", "12", "/work/app/src/main.ts"]
        );
        assert_eq!(
            strings(arguments(Style::Xcode, root, file, None)),
            ["/work/app/src/main.ts"]
        );
    }

    #[test]
    fn names_are_unique_and_unknown_editors_are_refused() {
        for (i, editor) in EDITORS.iter().enumerate() {
            assert!(EDITORS[i + 1..].iter().all(|other| other.id != editor.id));
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        assert!(open("notepad", dir.path(), "a.txt", None).is_err());
    }

    #[test]
    fn refuses_files_outside_the_project_or_gone() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open("vscode", dir.path(), "../outside.txt", None).is_err());
        assert!(open("vscode", dir.path(), "missing.txt", None).is_err());
    }
}
