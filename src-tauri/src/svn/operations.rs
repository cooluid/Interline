//! Committing, updating and discarding: the operations the user starts. They run svn as the
//! command line would, so they talk to the server and can take a while; each can be
//! cancelled except discarding, which is quick.

use super::status::{ancestors, read_status, GroupKind, Item, Listed, Status};
use super::Client;
use crate::repository::{trash_failed, trash_together};
use crate::workspace::{self, Status as Shown};
use std::collections::{BTreeSet, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::Path;

/// The selected files that still have changes, and the folders they share a schedule with.
pub(super) struct Chosen<'s> {
    pub files: Vec<(&'s str, &'s Listed)>,
    pub groups: BTreeSet<&'s str>,
}

fn unresolved(path: &str) -> String {
    tr!(
        format!("请在改动列表中选择“{path}”并解决冲突"),
        format!("\"{path}\" has unresolved conflicts. Select it in Changes to resolve them.")
    )
}

/// Picks out the selected files that still have changes. With `whole`, a folder deleted, moved
/// or copied as a whole must have all its files selected: svn commits and reverts it as one.
pub(super) fn choose<'s>(
    status: &'s Status,
    selected: &[String],
    whole: bool,
) -> Result<Chosen<'s>, String> {
    let mut chosen = Chosen {
        files: Vec::new(),
        groups: BTreeSet::new(),
    };
    for path in selected {
        if path != "./" {
            workspace::relative(path)?;
        }
        let Some((path, listed)) = status.listed.get_key_value(path.as_str()) else {
            continue;
        };
        match listed.change.status {
            Shown::Conflicted => return Err(unresolved(path)),
            Shown::Nested => {
                return Err(tr!(
                    format!("“{path}”是另一个工作副本或外部定义（svn:externals），请在它自己的工作副本里处理"),
                    format!("\"{path}\" is another working copy or an external (svn:externals). Handle it in its own working copy.")
                ))
            }
            _ => {}
        }
        if let Some(group) = listed.change.group.as_deref() {
            chosen.groups.insert(group);
        }
        chosen.files.push((path.as_str(), listed));
    }
    if chosen.files.is_empty() {
        return Err(tr!(
            "选中的文件已经没有改动",
            "The selected files no longer have changes"
        )
        .into());
    }
    if whole {
        let picked: HashSet<&str> = chosen.files.iter().map(|(path, _)| *path).collect();
        for group in &chosen.groups {
            let members: Vec<&str> = status.members(group).collect();
            if let Some(conflict) = members
                .iter()
                .find(|path| status.listed[**path].change.status == Shown::Conflicted)
            {
                return Err(unresolved(conflict));
            }
            if members.iter().any(|path| !picked.contains(path)) {
                return Err(whole_group(group, &status.groups[*group], members.len()));
            }
        }
    }
    Ok(chosen)
}

fn whole_group(group: &str, kind: &GroupKind, count: usize) -> String {
    let what = match kind {
        GroupKind::Deleted | GroupKind::Missing => tr!(
            format!("“{group}”整个文件夹被删除了"),
            format!("The whole folder \"{group}\" was deleted")
        ),
        GroupKind::Moved { from } => tr!(
            format!("“{group}”是整个从 {from} 移动过来的文件夹"),
            format!("\"{group}\" is a whole folder moved here from {from}")
        ),
        GroupKind::Copied => tr!(
            format!("“{group}”是整个复制过来的文件夹"),
            format!("\"{group}\" is a whole folder copied here")
        ),
    };
    tr!(
        format!("{what}，SVN 把其中的 {count} 个文件作为一个整体提交或放弃，请把它们全部勾选。"),
        format!(
            "{what}, and SVN commits or discards its {count} files together. Select all of them."
        )
    )
}

/// Commits the selected files and nothing else, in one commit. Files that aren't versioned
/// are added first, and files removed without svn are marked deleted; should the commit
/// fail, those stay as they are, and show as the same new and deleted files.
pub fn commit(
    client: &Client,
    selected: &[String],
    message: &str,
) -> Result<Option<String>, String> {
    let message = message.trim().replace("\r\n", "\n").replace('\r', "\n");
    if message.is_empty() {
        return Err(tr!("请填写提交信息", "Enter a commit message").into());
    }
    let status = read_status(client.wc)?;
    let chosen = choose(&status, selected, true)?;
    let mut add: Vec<String> = Vec::new();
    let mut delete: Vec<String> = Vec::new();
    let mut targets: BTreeSet<String> = BTreeSet::new();
    for (path, listed) in &chosen.files {
        if let Some(directory) = path.strip_suffix('/') {
            targets.insert(directory.to_owned());
            continue;
        }
        let own = listed.entry.as_ref().map(|entry| entry.item);
        let group = status.group_of(path).map(|g| &status.groups[g]);
        if listed.change.unversioned {
            add.push(path.to_string());
            targets.insert(path.to_string());
            // The folders that `svn add --parents` adds along with it.
            if let Some(top) = listed.top.as_deref().filter(|top| top != path) {
                for folder in ancestors(path) {
                    targets.insert(folder.to_owned());
                    if folder == top {
                        break;
                    }
                }
            }
            continue;
        }
        match group {
            // The folder's deletion covers its files.
            Some(GroupKind::Deleted | GroupKind::Missing) => {}
            // Changes of their own, inside a folder moved or copied as a whole.
            Some(_) if own.is_some() => {
                targets.insert(path.to_string());
                if own == Some(Item::Missing) {
                    delete.push(path.to_string());
                }
            }
            Some(_) => {}
            None => {
                targets.insert(path.to_string());
                if own == Some(Item::Missing) {
                    delete.push(path.to_string());
                }
                if let Some(old) = listed.change.old_path.as_ref() {
                    targets.insert(old.clone());
                }
            }
        }
    }
    for (group, kind) in &status.groups {
        let outer = status.outer_group(group).unwrap_or(group);
        if !chosen.groups.contains(outer) {
            continue;
        }
        targets.insert(group.clone());
        match kind {
            GroupKind::Moved { from } => {
                targets.insert(from.clone());
            }
            GroupKind::Missing => delete.push(group.to_string()),
            _ => {}
        }
    }
    // A folder scheduled for addition goes in the same commit as what is in it; one moved or
    // copied as a whole has to be committed in full.
    for path in targets.clone() {
        for folder in ancestors(&path) {
            if status.added_dirs.contains(folder) {
                if status.listed.contains_key(&format!("{folder}/")) && !targets.contains(folder) {
                    return Err(tr!(format!("新目录“{folder}”必须连同它的属性提交，请勾选目录属性。"),format!("The new directory “{folder}” must include its properties. Select the directory properties too.")));
                }
                targets.insert(folder.to_owned());
            }
        }
        if let Some(group) = status.outer_group(&path) {
            if !chosen.groups.contains(group) {
                let count = status.members(group).count();
                return Err(whole_group(group, &status.groups[group], count));
            }
        }
    }

    if !add.is_empty() {
        client.check_on(
            tr!("加入版本控制", "Adding to version control"),
            &["add", "--parents", "--depth", "empty"],
            &add,
        )?;
    }
    if !delete.is_empty() {
        client.check_on(tr!("标记删除", "Marking as deleted"), &["delete"], &delete)?;
    }
    let failed = workspace::io_error(tr!(
        "无法准备提交信息",
        "Couldn't prepare the commit message"
    ));
    let mut file = tempfile::NamedTempFile::new().map_err(&failed)?;
    file.write_all(message.as_bytes()).map_err(&failed)?;
    file.flush().map_err(&failed)?;
    let file_path = file.path().to_string_lossy().into_owned();
    // `--depth empty` keeps a folder's other changes out; a folder deleted or copied is still
    // committed whole. `--force-log` lets a message that is also a file's name through. The
    // message goes in a file, read as UTF-8 whatever the system's character set.
    let args = [
        "commit",
        "--depth",
        "empty",
        "--force-log",
        "--encoding",
        "UTF-8",
        "--file",
        &file_path,
    ];
    let targets: Vec<String> = targets.into_iter().collect();
    match client.check_on(tr!("提交", "Commit"), &args, &targets) {
        Ok(_) => Ok(None),
        Err(error) if !add.is_empty() => Err(tr!(
            format!("{error}\n新文件已经加入版本控制（svn add），下次提交时会一并提交。"),
            format!("{error}\nThe new files have been added to version control (svn add) and go in the next commit.")
        )),
        Err(error) => Err(error),
    }
}

/// Brings the working copy up to date with the server. svn merges what changed there into
/// what changed here; files it cannot merge are left conflicted, to resolve in a terminal.
pub fn update(client: &Client) -> Result<Option<String>, String> {
    let args: Vec<OsString> = ["update", "--accept", "postpone", "."]
        .iter()
        .map(OsString::from)
        .collect();
    client.check(tr!("更新", "Update"), &args)?;
    let status = read_status(client.wc)?;
    let conflicts = status
        .listed
        .values()
        .filter(|listed| listed.change.status == Shown::Conflicted)
        .count();
    Ok((conflicts > 0).then(|| {
        tr!(
            format!("更新完成，但有 {conflicts} 项冲突。在改动列表中选择冲突项即可处理。"),
            format!("The update finished, but {conflicts} conflicts remain. Select a conflicted item in Changes to resolve it.")
        )
    }))
}

/// Restores the selected files to their committed state, and removes new ones. What is on
/// disk goes to `trash` first, so a mistaken discard can be undone from there.
pub fn discard(
    client: &Client,
    selected: &[String],
    trash: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<(), String> {
    let action = tr!("放弃", "Discard");
    let root = client.root();
    let status = read_status(client.wc)?;
    if let [path] = selected {
        if !status.listed.contains_key(path) {
            return Err(tr!(
                "放弃失败：这个文件已经没有改动",
                "Discard failed: this file no longer has changes"
            )
            .into());
        }
    }
    let chosen = choose(&status, selected, true)?;
    let mut present = Vec::new();
    for (path, _) in &chosen.files {
        if path.ends_with('/') {
            continue;
        }
        let full = workspace::local_path(root, path)?;
        match fs::symlink_metadata(&full) {
            Ok(meta) if meta.is_dir() => {
                return Err(tr!(
                    "放弃失败：不支持文件夹",
                    "Discard failed: folders aren't supported"
                )
                .into())
            }
            Ok(_) => present.push((*path, full)),
            Err(_) => {}
        }
    }
    match present.as_slice() {
        [] => {}
        [(_, full)] => trash(full).map_err(trash_failed)?,
        _ => trash_together(root, &present, trash)?,
    }

    let mut files: Vec<String> = Vec::new();
    for (path, listed) in &chosen.files {
        if listed.change.unversioned || listed.change.group.is_some() {
            continue;
        }
        if path
            .strip_suffix('/')
            .is_some_and(|p| status.added_dirs.contains(p))
        {
            // Reverting the node would undo svn add and could affect child additions.
            super::properties::clear_added(client, path)?;
            continue;
        }
        files.push(path.to_string());
        if let Some(old) = listed.change.old_path.as_ref() {
            files.push(old.clone());
        }
    }
    let mut whole: Vec<String> = Vec::new();
    for group in &chosen.groups {
        whole.push(group.to_string());
        if let GroupKind::Moved { from } = &status.groups[*group] {
            whole.push(from.clone());
        }
    }
    if !files.is_empty() {
        client.check_on(action, &["revert", "--depth", "empty"], &files)?;
    }
    if !whole.is_empty() {
        client.check_on(action, &["revert", "--depth", "infinity"], &whole)?;
    }
    let emptied = emptied_additions(root, &status, &chosen);
    if !emptied.is_empty() {
        let outermost: Vec<String> = emptied
            .iter()
            .filter(|folder| !ancestors(folder).any(|above| emptied.contains(above)))
            .cloned()
            .collect();
        client.check_on(action, &["revert", "--depth", "infinity"], &outermost)?;
    }
    let mut leftovers: Vec<String> = emptied.into_iter().collect();
    for (path, listed) in &chosen.files {
        if let Some(top) = listed.top.as_deref().filter(|top| top != path) {
            for folder in ancestors(path) {
                leftovers.push(folder.to_owned());
                if folder == top {
                    break;
                }
            }
        }
    }
    // Copies that were reverted leave their folders behind, unversioned.
    for group in &chosen.groups {
        if matches!(
            status.groups[*group],
            GroupKind::Moved { .. } | GroupKind::Copied
        ) {
            leftovers.extend(folders_below(root, group));
        }
    }
    remove_empty(root, leftovers);
    Ok(())
}

/// Folders scheduled for addition that discarding the chosen files leaves empty on disk.
/// They are reverted too: an added folder missing from disk would block later commits.
fn emptied_additions(root: &Path, status: &Status, chosen: &Chosen) -> BTreeSet<String> {
    let mut candidates: Vec<&str> = chosen
        .files
        .iter()
        .filter(|(path, _)| !path.ends_with('/'))
        .flat_map(|(path, _)| ancestors(path))
        .filter(|folder| {
            status.added_dirs.contains(*folder)
                && !status.listed.contains_key(&format!("{folder}/"))
        })
        .collect();
    // Deepest first, so that a folder holding only emptied folders counts as empty too.
    candidates.sort_by_key(|folder| std::cmp::Reverse(folder.matches('/').count()));
    candidates.dedup();
    let mut emptied = BTreeSet::new();
    for folder in candidates {
        let Ok(children) = fs::read_dir(root.join(folder)) else {
            continue;
        };
        let empty = children.flatten().all(|child| {
            child
                .file_name()
                .to_str()
                .is_some_and(|name| emptied.contains(&format!("{folder}/{name}")))
        });
        if empty {
            emptied.insert(folder.to_owned());
        }
    }
    emptied
}

/// `folder` and every folder below it.
fn folders_below(root: &Path, folder: &str) -> Vec<String> {
    let mut found = vec![folder.to_owned()];
    let mut next = 0;
    while next < found.len() {
        let current = found[next].clone();
        next += 1;
        if let Ok(children) = fs::read_dir(root.join(&current)) {
            for child in children.flatten() {
                let is_dir = child.file_type().is_ok_and(|kind| kind.is_dir());
                if let (true, Ok(name)) = (is_dir, child.file_name().into_string()) {
                    found.push(format!("{current}/{name}"));
                }
            }
        }
    }
    found
}

/// Removes those of `folders` that are empty, deepest first. Only folders svn no longer
/// versions are passed: removing a versioned one would make it missing.
fn remove_empty(root: &Path, mut folders: Vec<String>) {
    folders.sort_by_key(|folder| std::cmp::Reverse(folder.matches('/').count()));
    folders.dedup();
    for folder in folders {
        // Fails, leaving it, unless it is empty.
        let _ = fs::remove_dir(root.join(folder));
    }
}
