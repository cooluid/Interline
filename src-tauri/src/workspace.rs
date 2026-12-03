use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub status: String,
    pub old_path: Option<String>,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub branch: Option<String>,
    pub changes: BTreeMap<String, Change>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub text: Option<String>,
    pub base: Option<String>,
    pub exists: bool,
    pub binary: bool,
}

pub fn git(root: &Path, args: &[&str]) -> Result<Output, String> {
    let mut command = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
        .env("LC_ALL", "C")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .map_err(|e| e.to_string())
}

pub fn project(path: &str) -> Result<(PathBuf, bool), String> {
    let folder = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !folder.is_dir() {
        return Err("请选择项目文件夹".into());
    }
    if let Ok(out) = git(&folder, &["rev-parse", "--show-toplevel"]) {
        if out.status.success() {
            let root = String::from_utf8(out.stdout).map_err(|e| e.to_string())?;
            return Ok((PathBuf::from(root.trim_end_matches(['\r', '\n'])), true));
        }
    }
    Ok((folder, false))
}

fn checked_git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = git(root, args)?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_owned())
    }
}

pub fn snapshot(root: &Path, is_git: bool) -> Result<Snapshot, String> {
    let mut result = Snapshot {
        branch: None,
        changes: BTreeMap::new(),
    };
    if !is_git {
        return Ok(result);
    }
    let raw = checked_git(
        root,
        &["status", "--porcelain=v1", "-z", "--branch", "-uall"],
    )?;
    let mut rows = raw.split(|&byte| byte == 0).filter(|row| !row.is_empty());
    while let Some(row) = rows.next() {
        if row.starts_with(b"## ") {
            let header = String::from_utf8_lossy(&row[3..]);
            let label = header
                .strip_prefix("No commits yet on ")
                .or_else(|| header.strip_prefix("Initial commit on "))
                .unwrap_or(&header);
            result.branch = Some(label.split("...").next().unwrap_or(label).to_owned());
            continue;
        }
        if row.len() < 4 {
            continue;
        }
        let xy = &row[..2];
        let old_path = if xy.contains(&b'R') || xy.contains(&b'C') {
            rows.next().map(|s| String::from_utf8_lossy(s).into_owned())
        } else {
            None
        };
        let status = if xy.contains(&b'U') || xy == b"AA" || xy == b"DD" {
            "U"
        } else if xy.contains(&b'D') {
            "D"
        } else if xy.contains(&b'R') {
            "R"
        } else if xy == b"??" || xy.contains(&b'A') || xy.contains(&b'C') {
            "A"
        } else {
            "M"
        };
        result.changes.insert(
            String::from_utf8_lossy(&row[3..]).into_owned(),
            Change {
                status: status.into(),
                old_path,
            },
        );
    }
    Ok(result)
}

pub fn files(root: &Path, is_git: bool) -> Result<Vec<String>, String> {
    if is_git {
        let out = checked_git(
            root,
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
        )?;
        return Ok(out
            .split(|&b| b == 0)
            .filter(|r| !r.is_empty())
            .map(|r| String::from_utf8_lossy(r).into_owned())
            .collect());
    }
    let mut paths = Vec::new();
    for item in ignore::WalkBuilder::new(root)
        .require_git(false)
        .build()
        .filter_map(Result::ok)
    {
        if item.file_type().is_some_and(|t| t.is_file()) {
            if let Ok(path) = item.path().strip_prefix(root) {
                paths.push(
                    path.to_string_lossy()
                        .replace(std::path::MAIN_SEPARATOR, "/"),
                );
            }
        }
    }
    Ok(paths)
}

fn local_path(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if relative.is_empty()
        || path
            .components()
            .any(|p| !matches!(p, Component::Normal(_)))
    {
        return Err("文件路径无效".into());
    }
    let full = root.join(path);
    // Refuse links here so edits never follow a path outside the chosen project.
    let mut ancestor = Some(full.as_path());
    while let Some(p) = ancestor {
        if p == root {
            break;
        }
        if p.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
            || fs::symlink_metadata(p).is_ok_and(|m| m.is_symlink())
        {
            return Err("此路径不支持文本编辑".into());
        }
        ancestor = p.parent();
    }
    Ok(full)
}

fn decode(bytes: Vec<u8>) -> Option<String> {
    if bytes.contains(&0) {
        None
    } else {
        String::from_utf8(bytes).ok()
    }
}

pub fn document(root: &Path, path: &str, base_path: Option<&str>) -> Result<Document, String> {
    let target = local_path(root, path)?;
    let data = match fs::read(target) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let exists = data.is_some();
    let text = data.and_then(decode);
    let mut binary = exists && text.is_none();
    let base = if let Some(old) = base_path {
        local_path(root, old)?;
        let out = git(root, &["show", &format!("HEAD:{old}")])?;
        if out.status.success() {
            let decoded = decode(out.stdout);
            binary |= decoded.is_none();
            decoded
        } else {
            None
        }
    } else {
        None
    };
    Ok(Document {
        text,
        base,
        exists,
        binary,
    })
}

pub fn save(root: &Path, path: &str, before: &str, after: &str) -> Result<(), String> {
    let target = local_path(root, path)?;
    if fs::read(&target).map_err(|e| e.to_string())? != before.as_bytes() {
        return Err("磁盘上的文件已变化。请先复制需要保留的编辑，再重新载入文件。".into());
    }
    let permissions = fs::metadata(&target)
        .map_err(|e| e.to_string())?
        .permissions();
    let mut temp =
        tempfile::NamedTempFile::new_in(target.parent().unwrap()).map_err(|e| e.to_string())?;
    temp.write_all(after.as_bytes())
        .map_err(|e| e.to_string())?;
    temp.as_file()
        .set_permissions(permissions)
        .map_err(|e| e.to_string())?;
    temp.persist(target).map_err(|e| e.to_string())?;
    Ok(())
}
