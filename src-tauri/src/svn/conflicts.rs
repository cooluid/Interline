//! Read the exact conflict artifacts named by SVN. Only a single victim is resolved.
use super::{node, read, target, xml, Client, WorkingCopy};
use crate::{text, workspace};
use serde::{Deserialize, Serialize};
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

#[derive(Deserialize)]
struct Info {
    entry: Entry,
}
#[derive(Deserialize)]
struct Entry {
    #[serde(default, rename = "conflict")]
    conflicts: Vec<Part>,
    #[serde(rename = "tree-conflict")]
    tree: Option<Tree>,
}
#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Part {
    #[serde(rename = "@type")]
    kind: String,
    prev_base_file: Option<String>,
    prev_wc_file: Option<String>,
    cur_base_file: Option<String>,
    prop_file: Option<String>,
}
#[derive(Serialize, Deserialize, Hash)]
pub struct Tree {
    #[serde(rename(deserialize = "@reason"))]
    reason: String,
    #[serde(rename(deserialize = "@action"))]
    action: String,
    #[serde(rename(deserialize = "@operation"))]
    operation: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub stamp: String,
    pub tree: Option<Tree>,
    pub property: bool,
    pub text: bool,
    pub report: Option<String>,
    pub base: Option<String>,
    pub mine: Option<String>,
    pub theirs: Option<String>,
    pub working: Option<String>,
    #[serde(skip)]
    stored: Option<workspace::Stored>,
}

fn artifact(root: &Path, name: Option<&str>) -> Result<Option<String>, String> {
    let Some(name) = name else { return Ok(None) };
    let file = super::local(Path::new(name));
    let relative = file.strip_prefix(root).unwrap_or(&file);
    let path = workspace::local_path(root, &relative.to_string_lossy())?;
    Ok(load(&path)?.map(|v| v.text))
}

fn load(path: &Path) -> Result<Option<text::Decoded>, String> {
    let failed = workspace::io_error(tr!("读取冲突文件", "Reading conflict file"));
    if fs::metadata(path).map_err(&failed)?.len() > workspace::MAX_TEXT_BYTES {
        return Ok(None);
    }
    Ok(text::decode(&fs::read(path).map_err(failed)?, None, None))
}

pub fn conflict(wc: &WorkingCopy, path: &str) -> Result<Conflict, String> {
    let root = wc.root();
    let full = node(root, path)?;
    let raw = read(
        root,
        tr!("读取冲突", "Reading conflict"),
        &["info", "--xml", "--depth", "empty", &target(path)],
    )?;
    let Info { entry } = xml(&raw)?;
    if entry.tree.is_none() && entry.conflicts.is_empty() {
        return Err(tr!("该冲突已经处理", "This conflict has already been resolved").into());
    }
    let text = entry.conflicts.iter().find(|part| part.kind == "text");
    let property = entry.conflicts.iter().find(|part| part.kind == "property");
    let working = if text.is_some() { load(&full)? } else { None };
    let stored = working.as_ref().map(|data| workspace::Stored {
        encoding: data.encoding.name().into(),
        bom: data.bom,
    });
    // XML attribute order varies across invocations. Compare the actual victim and artifacts.
    let mut stamp = DefaultHasher::new();
    path.hash(&mut stamp);
    entry.tree.hash(&mut stamp);
    working.as_ref().map(|w| &w.text).hash(&mut stamp);
    if property.is_some() {
        read(
            root,
            tr!("读取冲突属性", "Reading conflicted properties"),
            &["proplist", "--xml", "-v", &target(path)],
        )?
        .hash(&mut stamp);
    }
    if let Ok(meta) = fs::metadata(&full) {
        meta.modified().ok().hash(&mut stamp);
        meta.len().hash(&mut stamp);
    }
    for part in &entry.conflicts {
        part.kind.hash(&mut stamp);
        part.prev_wc_file.hash(&mut stamp);
        part.cur_base_file.hash(&mut stamp);
        part.prop_file.hash(&mut stamp);
    }
    let report = artifact(root, property.and_then(|p| p.prop_file.as_deref()))?;
    let mine = artifact(root, text.and_then(|p| p.prev_wc_file.as_deref()))?;
    let base = artifact(root, text.and_then(|p| p.prev_base_file.as_deref()))?;
    let theirs = artifact(root, text.and_then(|p| p.cur_base_file.as_deref()))?;
    (&mine, &base, &theirs, &report).hash(&mut stamp);
    Ok(Conflict {
        stamp: stamp.finish().to_string(),
        tree: entry.tree,
        property: property.is_some(),
        text: text.is_some(),
        report,
        base,
        mine,
        theirs,
        working: working.map(|c| c.text),
        stored,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "choice")]
pub enum Resolution {
    Mine,
    Theirs,
    Working,
    Merge { result: String },
}

fn markers(s: &str) -> bool {
    s.lines().any(|line| {
        line.starts_with("<<<<<<< ") || line.starts_with(">>>>>>> ") || line.starts_with("||||||| ")
    })
}

pub fn resolve(client: &Client, path: &str, stamp: &str, choice: Resolution) -> Result<(), String> {
    let current = conflict(client.wc, path)?;
    if current.stamp != stamp {
        return Err(tr!(
            "冲突文件已变化，请重新打开。",
            "The conflict changed. Reopen it first."
        )
        .into());
    }
    if current.tree.is_some() && !matches!(choice, Resolution::Working) {
        return Err(tr!(
            "请先处理目录结构，再确认工作副本。",
            "Resolve the tree structure first, then accept the working copy."
        )
        .into());
    }
    let accept = match choice {
        Resolution::Mine => "mine-full",
        Resolution::Theirs => "theirs-full",
        Resolution::Working | Resolution::Merge { .. } => {
            let result = match &choice {
                Resolution::Merge { result } => Some(result.as_str()),
                _ => current.working.as_deref(),
            };
            if result.is_some_and(markers) {
                return Err(tr!(
                    "合并结果仍含冲突标记。",
                    "The merge result still contains conflict markers."
                )
                .into());
            }
            if let Resolution::Merge { result } = choice {
                let (Some(before), Some(stored)) = (current.working, current.stored) else {
                    return Err(tr!("无法合并此文件", "This file cannot be merged").into());
                };
                workspace::save(client.root(), path, &before, &result, &stored, None)?;
            }
            "working"
        }
    };
    client.check_on(
        tr!("解决冲突", "Resolving conflict"),
        &["resolve", "--accept", accept, "--depth", "empty"],
        &[path.to_owned()],
    )?;
    Ok(())
}
