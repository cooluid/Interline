//! The diff of the selected files, for the model that writes commit messages. It shows what
//! committing them would send; unlike committing, it changes nothing in the working copy.

use super::operations::choose;
use super::status::{read_base, read_status};
use super::Client;
use crate::repository::{condense, PATCH_LIMIT, PATCH_READ_LIMIT};
use crate::text;
use crate::workspace::{self, Contents, Status as Shown};
use std::ffi::OsString;
use std::fs;
use std::path::Path;

pub fn selected_patch(client: &Client, selected: &[String]) -> Result<String, String> {
    let root = client.root();
    let status = read_status(client.wc)?;
    let chosen = choose(&status, selected, false)?;
    let mut patch: Vec<u8> = Vec::new();
    let mut edited: Vec<String> = Vec::new();
    for (path, listed) in &chosen.files {
        if patch.len() > PATCH_READ_LIMIT {
            break;
        }
        match (&listed.change.status, listed.change.old_path.as_deref()) {
            (Shown::Added, _) => patch.extend(added(root, path)?),
            (Shown::Deleted, _) => patch.extend(deleted(root, path)?),
            (Shown::Renamed, Some(old)) => {
                patch.extend(moved(client, path, old, listed.entry.is_some())?)
            }
            _ => edited.push(path.to_string()),
        }
    }
    // Unlike commit, diff has no --targets. Split long selections by command-line size.
    let mut pending = edited.as_slice();
    while !pending.is_empty() && patch.len() <= PATCH_READ_LIMIT {
        let mut args: Vec<OsString> = [
            "diff",
            "--git",
            "--internal-diff",
            "-x",
            "-U2",
            "--depth",
            "empty",
        ]
        .iter()
        .map(OsString::from)
        .collect();
        // `svn diff` reads no revision after an `@` in a working copy path.
        let mut bytes = 0;
        while let Some((path, rest)) = pending.split_first() {
            if bytes != 0 && bytes + path.len() + 5 > super::ARGUMENT_BYTES {
                break;
            }
            bytes += path.len() + 5;
            args.push(plain(path).into());
            pending = rest;
        }
        let out = client.check(tr!("读取所选差异", "Reading the selected diff"), &args)?;
        patch.extend(without_index_lines(&out));
    }
    if patch.len() > PATCH_READ_LIMIT {
        let end = patch[..PATCH_READ_LIMIT]
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(0, |at| at + 1);
        patch.truncate(end);
    }
    if patch.is_empty() {
        return Err(tr!(
            "所选文件没有可生成说明的差异",
            "The selected files have no differences to describe"
        )
        .into());
    }
    if patch.len() > PATCH_LIMIT {
        patch = condense(&numstat(&patch), &patch, PATCH_LIMIT);
    }
    Ok(String::from_utf8_lossy(&patch).into_owned())
}

/// A working copy path for `svn diff`, which takes no `@` after it.
fn plain(path: &str) -> String {
    let path = path.trim_end_matches('/');
    if path.starts_with('-') || path.starts_with("^/") {
        format!("./{path}")
    } else {
        path.to_owned()
    }
}

/// svn's diff without the `Index:` line and the rule under it that start each file.
fn without_index_lines(out: &[u8]) -> Vec<u8> {
    let mut kept = Vec::with_capacity(out.len());
    for line in out.split_inclusive(|b| *b == b'\n') {
        if line.starts_with(b"Index: ") || line.starts_with(b"=====") {
            continue;
        }
        kept.extend_from_slice(line);
    }
    kept
}

/// The lines of a text, each prefixed with `sign`, as a diff hunk shows them.
fn hunk_lines(text: &str, sign: char) -> (usize, String) {
    let mut lines: Vec<&str> = text.split('\n').collect();
    let ends_with_newline = text.ends_with('\n');
    if ends_with_newline {
        lines.pop();
    }
    let mut out = String::new();
    for line in &lines {
        out.push(sign);
        out.push_str(line);
        out.push('\n');
    }
    if !ends_with_newline && !text.is_empty() {
        out.push_str("\\ No newline at end of file\n");
    }
    (lines.len(), out)
}

/// The whole of `contents` as one side of a diff: its hunk, or why there is none.
fn whole(contents: Contents, sign: char, path: &str) -> String {
    let (old, new) = if sign == '+' {
        ("/dev/null".to_owned(), format!("b/{path}"))
    } else {
        (format!("a/{path}"), "/dev/null".to_owned())
    };
    match contents {
        Contents::Bytes(bytes) => match text::decode(&bytes, None, None) {
            Some(decoded) if decoded.text.is_empty() => String::new(),
            Some(decoded) => {
                let (count, lines) = hunk_lines(&decoded.text, sign);
                let range = if sign == '+' {
                    format!("-0,0 +1,{count}")
                } else {
                    format!("-1,{count} +0,0")
                };
                format!("--- {old}\n+++ {new}\n@@ {range} @@\n{lines}")
            }
            None => format!("Binary files {old} and {new} differ\n"),
        },
        Contents::TooLarge(size) => format!("Binary files {old} and {new} differ ({size} bytes)\n"),
        _ => String::new(),
    }
}

fn read_disk(root: &Path, path: &str) -> Result<Contents, String> {
    let full = workspace::local_path(root, path)?;
    Ok(match fs::metadata(&full) {
        Ok(meta) if meta.len() > workspace::MAX_TEXT_BYTES => Contents::TooLarge(meta.len()),
        Ok(meta) if meta.is_file() => fs::read(&full).map_or(Contents::Missing, Contents::Bytes),
        _ => Contents::Missing,
    })
}

/// A new file, as a diff that adds every line of it.
fn added(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    let body = whole(read_disk(root, path)?, '+', path);
    Ok(format!("diff --git a/{path} b/{path}\nnew file mode 100644\n{body}").into_bytes())
}

/// A deleted file, as a diff that removes every line of its committed copy.
fn deleted(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    let base = read_base(root, path, workspace::MAX_TEXT_BYTES)?;
    let body = whole(base, '-', path);
    Ok(format!("diff --git a/{path} b/{path}\ndeleted file mode 100644\n{body}").into_bytes())
}

/// A moved file, compared with where it came from. svn's `--git` diffs fail for moved files
/// (1.14 looks for the source below the destination), so the plain diff's hunks get Git's
/// rename header. `edited`: the file has changes of its own, beyond the move.
fn moved(client: &Client, path: &str, old: &str, edited: bool) -> Result<Vec<u8>, String> {
    let mut section =
        format!("diff --git a/{old} b/{path}\nrename from {old}\nrename to {path}\n").into_bytes();
    if !edited {
        return Ok(section);
    }
    let args: Vec<OsString> = ["diff", "--internal-diff", "-x", "-U2"]
        .iter()
        .map(OsString::from)
        .chain([OsString::from(plain(path))])
        .collect();
    let out = client.check(tr!("读取所选差异", "Reading the selected diff"), &args)?;
    let body: Vec<u8> = without_index_lines(&out)
        .split_inclusive(|b| *b == b'\n')
        .filter(|line| !line.starts_with(b"--- ") && !line.starts_with(b"+++ "))
        .flatten()
        .copied()
        .collect();
    if !body.is_empty() {
        section.extend(format!("--- a/{old}\n+++ b/{path}\n").into_bytes());
        section.extend(body);
    }
    Ok(section)
}

/// Lines added and removed per file, as `git diff --numstat` gives them, for `condense`.
fn numstat(patch: &[u8]) -> Vec<u8> {
    /// A file's path, its lines added and removed, whether it is binary, and whether its
    /// hunks have started.
    type Counted = Option<(String, u64, u64, bool, bool)>;
    fn flush(current: &mut Counted, out: &mut Vec<u8>) {
        if let Some((path, plus, minus, binary, _)) = current.take() {
            let line = if binary {
                format!("-\t-\t{path}\n")
            } else {
                format!("{plus}\t{minus}\t{path}\n")
            };
            out.extend(line.into_bytes());
        }
    }
    let mut out = Vec::new();
    let mut current: Counted = None;
    for line in patch.split(|b| *b == b'\n') {
        if let Some(header) = line.strip_prefix(b"diff --git a/") {
            flush(&mut current, &mut out);
            let header = String::from_utf8_lossy(header);
            let path = header
                .rsplit_once(" b/")
                .map_or(header.as_ref(), |(_, new)| new)
                .to_owned();
            current = Some((path, 0, 0, false, false));
            continue;
        }
        let Some((_, plus, minus, binary, in_hunk)) = current.as_mut() else {
            continue;
        };
        if line.starts_with(b"@@") {
            *in_hunk = true;
        } else if line.starts_with(b"Binary files ") || line.starts_with(b"Cannot display") {
            *binary = true;
        } else if *in_hunk && line.starts_with(b"+") && !line.starts_with(b"+++") {
            *plus += 1;
        } else if *in_hunk && line.starts_with(b"-") && !line.starts_with(b"---") {
            *minus += 1;
        }
    }
    flush(&mut current, &mut out);
    out
}
