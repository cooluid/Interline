//! What changed in a working copy, in the interface's terms. `svn status` reports paths; the
//! interface lists files. So a folder deleted, moved or copied as a whole is listed as the
//! files in it, which share its schedule (their `group`), and the files of a folder that
//! isn't versioned yet are found here, since svn does not look inside it.

use super::{read, slashed, target, WorkingCopy};
use crate::workspace::{self, Change, Contents, FileListing, Snapshot, Status as Shown};
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;

/// An item's state, as `svn status --xml` names it in `item`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Item {
    Added,
    Conflicted,
    Deleted,
    External,
    Ignored,
    Incomplete,
    Merged,
    Missing,
    Modified,
    None,
    Normal,
    Obstructed,
    Replaced,
    Unversioned,
}

impl Item {
    fn parse(name: &str) -> Self {
        match name {
            "added" => Self::Added,
            "conflicted" => Self::Conflicted,
            "deleted" => Self::Deleted,
            "external" => Self::External,
            "ignored" => Self::Ignored,
            "incomplete" => Self::Incomplete,
            "merged" => Self::Merged,
            "missing" => Self::Missing,
            "modified" => Self::Modified,
            "none" => Self::None,
            "obstructed" => Self::Obstructed,
            "replaced" => Self::Replaced,
            "unversioned" => Self::Unversioned,
            _ => Self::Normal,
        }
    }
}

/// One path that `svn status` reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Entry {
    /// Relative to the root, with `/` between its parts.
    pub path: String,
    pub item: Item,
    /// Its properties were changed (`props="modified"`).
    pub props_modified: bool,
    pub props_conflicted: bool,
    pub tree_conflicted: bool,
    /// Added with history: copied, or moved.
    pub copied: bool,
    pub moved_from: Option<String>,
    pub moved_to: Option<String>,
}

impl Entry {
    fn conflicted(&self) -> bool {
        self.tree_conflicted
            || self.props_conflicted
            || matches!(
                self.item,
                Item::Conflicted | Item::Obstructed | Item::Incomplete
            )
    }
}

/// A path as `svn status` prints it, relative and with `/`; empty for the root.
fn relative(printed: &str) -> String {
    let path = slashed(printed);
    let path = path.strip_prefix("./").unwrap_or(&path);
    if path == "." {
        String::new()
    } else {
        path.to_owned()
    }
}

fn attribute(element: &BytesStart, name: &str) -> Option<String> {
    element
        .attributes()
        .flatten()
        .find(|attribute| attribute.key.as_ref() == name)
        // svn declares XML 1.0.
        .and_then(|attribute| attribute.normalized_value(XmlVersion::Explicit1_0).ok())
        .map(|value| value.into_owned())
}

fn unreadable(error: impl std::fmt::Display) -> String {
    tr!(
        format!("无法读取 SVN 的输出：{error}"),
        format!("Couldn't read what SVN printed: {error}")
    )
}

/// Reads `svn status --xml`. Entries may be under `<target>` or, for files in a changelist,
/// under `<changelist>`.
pub(super) fn parse_status(xml: &[u8]) -> Result<Vec<Entry>, String> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut entries = Vec::new();
    let mut path: Option<String> = None;
    loop {
        match reader.read_event().map_err(unreadable)? {
            Event::Start(element) | Event::Empty(element) => match element.name().as_ref() {
                "entry" => path = attribute(&element, "path").map(|p| relative(&p)),
                // `<repos-status>` would follow with `--show-updates`, which is never asked for.
                "wc-status" => {
                    if let Some(path) = path.take() {
                        let flag =
                            |name: &str| attribute(&element, name).as_deref() == Some("true");
                        let props = attribute(&element, "props");
                        entries.push(Entry {
                            path,
                            item: if flag("file-external") {
                                Item::External
                            } else {
                                Item::parse(&attribute(&element, "item").unwrap_or_default())
                            },
                            props_modified: props.as_deref() == Some("modified"),
                            props_conflicted: props.as_deref() == Some("conflicted"),
                            tree_conflicted: flag("tree-conflicted"),
                            copied: flag("copied"),
                            moved_from: attribute(&element, "moved-from").map(|p| relative(&p)),
                            moved_to: attribute(&element, "moved-to").map(|p| relative(&p)),
                        });
                    }
                }
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(entries)
}

/// One `<entry>` of `svn info --xml`: what is read of it.
#[derive(Default, Debug)]
pub(super) struct InfoEntry {
    pub revision: Option<u64>,
    pub url: Option<String>,
    pub relative_url: Option<String>,
    pub checksum: Option<String>,
    pub last_changed: Option<u64>,
}

/// Reads the first entry of `svn info --xml`.
pub(super) fn parse_info(xml: &[u8]) -> Result<Option<InfoEntry>, String> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut found: Option<InfoEntry> = None;
    // The element whose text is being read, and the text so far.
    let mut field: Option<String> = None;
    let mut value = String::new();
    loop {
        match reader.read_event().map_err(unreadable)? {
            Event::Start(element) | Event::Empty(element) => {
                let name = element.name().as_ref().to_owned();
                match name.as_str() {
                    "entry" if found.is_none() => {
                        found = Some(InfoEntry {
                            revision: attribute(&element, "revision").and_then(|r| r.parse().ok()),
                            ..InfoEntry::default()
                        });
                    }
                    "entry" => break,
                    "commit" => {
                        if let Some(entry) = found.as_mut() {
                            entry.last_changed =
                                attribute(&element, "revision").and_then(|r| r.parse().ok());
                        }
                    }
                    "url" | "relative-url" | "checksum" => {
                        field = Some(name);
                        value.clear();
                    }
                    _ => {}
                }
            }
            Event::Text(text) if field.is_some() => value.push_str(&text.xml10_content()),
            Event::GeneralRef(reference) if field.is_some() => {
                let name = reference.xml10_content();
                let resolved = match name.as_ref() {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ => reference.resolve_char_ref().ok().flatten(),
                };
                value.extend(resolved);
            }
            Event::End(end) => {
                if field.as_deref() == Some(end.name().as_ref()) {
                    if let Some(entry) = found.as_mut() {
                        let text = Some(std::mem::take(&mut value));
                        match end.name().as_ref() {
                            "url" => entry.url = text,
                            "relative-url" => entry.relative_url = text,
                            _ => entry.checksum = text,
                        }
                    }
                    field = None;
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(found)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    File,
    Dir,
}

/// Reads a line of `svn info --show-item kind`: the kind, padded to ten characters, a space,
/// then the path.
fn parse_kind(line: &str) -> Option<(Kind, String)> {
    let (kind, word) = if line.starts_with("file ") {
        (Kind::File, "file")
    } else if line.starts_with("dir ") {
        (Kind::Dir, "dir")
    } else {
        return None;
    };
    let rest = &line[word.len()..];
    let padding = 10usize.saturating_sub(word.len()) + 1;
    let path = rest
        .get(padding..)
        .filter(|_| rest[..padding].bytes().all(|b| b == b' '))?;
    Some((kind, relative(path)))
}

#[cfg(test)]
pub(super) fn parse_kinds_for_tests(out: &[u8]) -> BTreeMap<String, Kind> {
    parse_kinds(out)
}

#[cfg(test)]
pub(super) fn configured_ignores_for_tests(config: &str) -> Option<String> {
    configured_ignores(config)
}

fn parse_kinds(out: &[u8]) -> BTreeMap<String, Kind> {
    String::from_utf8_lossy(out)
        .lines()
        .filter_map(parse_kind)
        .filter(|(_, path)| !path.is_empty())
        .map(|(kind, path)| (path, kind))
        .collect()
}

/// Read complete subtrees. A partial listing cannot tell us which files go together.
fn kinds(root: &Path, paths: &[String]) -> Result<BTreeMap<String, Kind>, String> {
    let mut args: Vec<std::ffi::OsString> = ["info", "-R", "--show-item", "kind"]
        .iter()
        .map(Into::into)
        .collect();
    let _file = super::add_targets(&mut args, paths)?;
    let out = super::command(root)?
        .args(&args)
        .stdin(Stdio::null())
        .output()
        .map_err(super::cannot_run)?;
    if !out.status.success() {
        return Err(super::explain(tr!("读取改动", "Reading the changes"), &out));
    }
    Ok(parse_kinds(&out.stdout))
}

/// How a folder's files share its schedule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum GroupKind {
    /// Deleted with `svn delete`.
    Deleted,
    /// Removed without telling svn: committing deletes it, discarding brings it back.
    Missing,
    /// Moved here from `from`.
    Moved {
        from: String,
    },
    Copied,
}

/// A file the interface lists.
#[derive(Clone, Debug)]
pub(super) struct Listed {
    pub change: Change,
    /// What svn reported for this very path, if anything: a file in a moved folder that wasn't
    /// edited has no entry of its own.
    pub entry: Option<Entry>,
    /// For a file that isn't versioned: the outermost folder that isn't either, or the file.
    pub top: Option<String>,
}

#[derive(Default, Debug)]
pub(super) struct Status {
    pub listed: BTreeMap<String, Listed>,
    /// Folders deleted, moved or copied as a whole, by path.
    pub groups: BTreeMap<String, GroupKind>,
    /// Folders scheduled for addition without history.
    pub added_dirs: BTreeSet<String>,
    pub skipped: HashSet<String>,
    pub truncated: bool,
}

impl Status {
    fn list(&mut self, path: &str, change: Change, entry: Option<&Entry>) {
        self.listed.insert(
            path.to_owned(),
            Listed {
                change,
                entry: entry.cloned(),
                top: None,
            },
        );
    }

    /// The nearest folder above `path` whose schedule it shares.
    pub fn group_of<'p>(&self, path: &'p str) -> Option<&'p str> {
        ancestors(path).find(|folder| self.groups.contains_key(*folder))
    }

    /// Recursive revert and directory copies include all nested schedules. The interface
    /// selects their outermost group, while commit also names each nested schedule.
    pub fn outer_group<'p>(&self, path: &'p str) -> Option<&'p str> {
        ancestors(path)
            .filter(|folder| self.groups.contains_key(*folder))
            .last()
    }

    /// The listed files of a group.
    pub fn members<'s>(&'s self, group: &'s str) -> impl Iterator<Item = &'s str> + 's {
        let prefix = format!("{group}/");
        self.listed
            .range(prefix.clone()..)
            .take_while(move |(path, _)| path.starts_with(&prefix))
            .filter(move |(_, listed)| listed.change.group.as_deref() == Some(group))
            .map(|(path, _)| path.as_str())
    }
}

/// The folders above `path`, nearest first.
pub(super) fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    let mut at = path;
    std::iter::from_fn(move || {
        let slash = at.rfind('/')?;
        at = &at[..slash];
        Some(at)
    })
}

/// Files svn leaves next to a conflicted one: `.mine`, `.working`, `.rN`, `.merge-left.rN`,
/// `.merge-right.rN`, and `.prej` for properties.
fn conflict_copy(path: &str, conflicted: &HashSet<&str>) -> bool {
    let revision = |rest: &str| {
        rest.strip_prefix('r')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    if let Some(dir) = path.strip_suffix("dir_conflicts.prej") {
        if conflicted.contains(dir.trim_end_matches('/')) {
            return true;
        }
    }
    conflicted.iter().any(|file| {
        let Some(rest) = path.strip_prefix(file).and_then(|r| r.strip_prefix('.')) else {
            return false;
        };
        matches!(rest, "mine" | "working" | "prej")
            || revision(rest)
            || rest
                .strip_prefix("merge-left.")
                .or_else(|| rest.strip_prefix("merge-right."))
                .is_some_and(revision)
    })
}

/// Whether a folder that isn't versioned is a repository of its own: a working copy, or a
/// Git repository. Neither is listed file by file, nor committed with this project.
fn repository_inside(folder: &Path) -> bool {
    folder.join(".svn").is_dir() || folder.join(".git").exists()
}

/// What svn ignores in a folder it doesn't version, unless the user's config says otherwise.
const DEFAULT_IGNORES: &str = "*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo \
     __pycache__ *.rej *~ #*# .#* .*.swp .DS_Store [Tt]humbs.db";

/// The `global-ignores` of the user's svn config, which replaces the default list.
fn global_ignores() -> globset::GlobSet {
    let configured = config_file()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| configured_ignores(&text));
    let patterns = configured.unwrap_or_else(|| DEFAULT_IGNORES.to_owned());
    let mut set = globset::GlobSetBuilder::new();
    for pattern in patterns.split_whitespace() {
        if let Ok(glob) = globset::GlobBuilder::new(pattern)
            .literal_separator(true)
            .backslash_escape(!cfg!(windows))
            .build()
        {
            set.add(glob);
        }
    }
    set.build().unwrap_or_else(|_| globset::GlobSet::empty())
}

fn config_file() -> Option<std::path::PathBuf> {
    if cfg!(windows) {
        let data = std::env::var_os("APPDATA")?;
        Some(Path::new(&data).join("Subversion").join("config"))
    } else {
        let home = std::env::var_os("HOME")?;
        Some(Path::new(&home).join(".subversion").join("config"))
    }
}

/// The `global-ignores` value of the `[miscellany]` section, with its continuation lines.
fn configured_ignores(config: &str) -> Option<String> {
    let mut section = "";
    let mut value: Option<String> = None;
    for line in config.lines() {
        if let Some(open) = value.as_mut() {
            if line.starts_with([' ', '\t']) && !line.trim().is_empty() {
                open.push(' ');
                open.push_str(line.trim());
                continue;
            }
            return value;
        }
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            section = trimmed;
        } else if section.eq_ignore_ascii_case("[miscellany]")
            && !line.starts_with([' ', '\t', '#', ';'])
        {
            if let Some((key, rest)) = trimmed.split_once(['=', ':']) {
                if key.trim() == "global-ignores" {
                    value = Some(rest.trim().to_owned());
                }
            }
        }
    }
    value
}

/// Builds the interface's list from what `svn status` reported. `kinds` gives the kind of
/// each path asked about and of everything versioned below it.
pub(super) fn build(
    root: &Path,
    entries: &[Entry],
    kinds: impl FnOnce(&[String]) -> Result<BTreeMap<String, Kind>, String>,
) -> Result<Status, String> {
    let mut status = Status::default();
    let conflicted: HashSet<&str> = entries
        .iter()
        .filter(|entry| entry.conflicted())
        .map(|entry| entry.path.as_str())
        .collect();
    let by_path: BTreeMap<&str, &Entry> = entries.iter().map(|e| (e.path.as_str(), e)).collect();
    // Deleted or missing: files, or folders whose files go with them.
    let mut unknown: Vec<&Entry> = Vec::new();
    // Folders added with history.
    let mut copies: Vec<&Entry> = Vec::new();
    let mut unversioned_dirs: Vec<String> = Vec::new();

    for entry in entries {
        let path = entry.path.as_str();
        if path.is_empty() {
            if entry.conflicted() || entry.props_modified {
                let shown = if entry.conflicted() {
                    Shown::Conflicted
                } else {
                    Shown::Modified
                };
                status.list("./", Change::new(shown, None), Some(entry));
            }
            continue;
        }
        if Path::new(path)
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(".git"))
        {
            continue;
        }
        let full = root.join(path);
        let is_dir = fs::symlink_metadata(&full).is_ok_and(|meta| meta.is_dir());
        if entry.conflicted() {
            let key = if is_dir {
                format!("{path}/")
            } else {
                path.to_owned()
            };
            status.list(&key, Change::new(Shown::Conflicted, None), Some(entry));
            continue;
        }
        // A trailing slash gives the directory its own selectable row. This includes
        // properties set while a directory is scheduled for addition.
        if is_dir && entry.props_modified {
            status.list(
                &format!("{path}/"),
                Change::new(Shown::Modified, None),
                Some(entry),
            );
        }
        match entry.item {
            Item::Ignored => {
                status.skipped.insert(path.to_owned());
            }
            Item::External => {
                status.skipped.insert(path.to_owned());
                status.list(path, Change::new(Shown::Nested, None), Some(entry));
            }
            Item::Unversioned if conflict_copy(path, &conflicted) => {}
            Item::Unversioned => {
                if is_dir && repository_inside(&full) {
                    status.skipped.insert(path.to_owned());
                    status.list(path, Change::new(Shown::Nested, None), Some(entry));
                } else if is_dir {
                    unversioned_dirs.push(path.to_owned());
                } else {
                    let mut new = Change::new(Shown::Added, None);
                    new.unversioned = true;
                    status.list(path, new, Some(entry));
                    status.listed.get_mut(path).unwrap().top = Some(path.to_owned());
                }
            }
            // The destination lists it.
            Item::Deleted if entry.moved_to.is_some() => {}
            Item::Deleted | Item::Missing => unknown.push(entry),
            Item::Added | Item::Replaced if is_dir => {
                if entry.copied || entry.moved_from.is_some() {
                    copies.push(entry);
                } else {
                    status.added_dirs.insert(path.to_owned());
                }
            }
            Item::Added => match &entry.moved_from {
                Some(from) => status.list(
                    path,
                    Change::new(Shown::Renamed, Some(from.clone())),
                    Some(entry),
                ),
                None => status.list(path, Change::new(Shown::Added, None), Some(entry)),
            },
            Item::Replaced | Item::Modified | Item::Merged if !is_dir => {
                status.list(path, Change::new(Shown::Modified, None), Some(entry))
            }
            Item::Normal | Item::None if entry.props_modified && !is_dir => {
                status.list(path, Change::new(Shown::Modified, None), Some(entry))
            }
            _ => {}
        }
    }

    // Removing a folder on disk marks every descendant missing. Only its outermost
    // entry is an independent target: deleting or reverting it affects the entire tree.
    unknown.retain(|entry| {
        !ancestors(&entry.path).any(|parent| {
            by_path.get(parent).is_some_and(|above| {
                matches!(above.item, Item::Missing | Item::Deleted) && !above.conflicted()
            })
        })
    });
    let asked: Vec<String> = unknown
        .iter()
        .chain(&copies)
        .map(|entry| entry.path.clone())
        .collect();
    let kinds = if asked.is_empty() {
        BTreeMap::new()
    } else {
        kinds(&asked)?
    };
    for entry in &unknown {
        if kinds.get(&entry.path) == Some(&Kind::Dir) {
            let kind = if entry.item == Item::Missing {
                GroupKind::Missing
            } else {
                GroupKind::Deleted
            };
            status.groups.insert(entry.path.clone(), kind);
        }
    }
    for entry in &copies {
        let kind = match &entry.moved_from {
            Some(from) => GroupKind::Moved { from: from.clone() },
            None => GroupKind::Copied,
        };
        status.groups.insert(entry.path.clone(), kind);
    }
    for (path, kind) in &kinds {
        if *kind != Kind::File {
            continue;
        }
        let Some(group) = status.group_of(path).map(str::to_owned) else {
            continue;
        };
        let own = by_path.get(path.as_str()).copied();
        if own.is_some_and(Entry::conflicted) {
            continue;
        }
        // Unversioned or ignored files in a copied folder are listed on their own.
        if own.is_some_and(|e| matches!(e.item, Item::Unversioned | Item::Ignored | Item::External))
        {
            continue;
        }
        let gone = own.is_some_and(|e| matches!(e.item, Item::Deleted | Item::Missing));
        // Added to the copy afterwards, with no history of its own.
        let new = own.is_some_and(|e| e.item == Item::Added && !e.copied);
        let mut shown = match &status.groups[&group] {
            _ if gone => Change::new(Shown::Deleted, None),
            _ if new => Change::new(Shown::Added, None),
            GroupKind::Deleted | GroupKind::Missing => Change::new(Shown::Deleted, None),
            GroupKind::Moved { from } => {
                let old = format!("{from}{}", &path[group.len()..]);
                Change::new(Shown::Renamed, Some(old))
            }
            GroupKind::Copied => Change::new(Shown::Added, None),
        };
        shown.group = status.outer_group(path).map(str::to_owned);
        status.list(path, shown, own);
    }
    for entry in &unknown {
        let path = entry.path.as_str();
        if kinds.get(path) == Some(&Kind::Dir) || status.listed.contains_key(path) {
            continue;
        }
        if status.group_of(path).is_some() {
            continue;
        }
        status.list(path, Change::new(Shown::Deleted, None), Some(entry));
    }

    // A recursive revert would also affect directory properties and conflicts
    // that aren't part of the file listing returned by svn info.
    if !status.groups.is_empty() {
        for (path, listed) in &mut status.listed {
            if path.ends_with('/') || listed.change.status == Shown::Conflicted {
                listed.change.group = ancestors(path)
                    .filter(|p| status.groups.contains_key(*p))
                    .last()
                    .map(str::to_owned);
            }
        }
    }
    walk_unversioned(root, &unversioned_dirs, &mut status);
    Ok(status)
}

/// Lists the files of folders that aren't versioned, as svn would if it looked inside: its
/// `global-ignores` apply, and repositories of their own are not entered.
fn walk_unversioned(root: &Path, tops: &[String], status: &mut Status) {
    if tops.is_empty() {
        return;
    }
    let ignores = global_ignores();
    for top in tops {
        let mut folders = vec![top.clone()];
        while let Some(folder) = folders.pop() {
            let Ok(read) = fs::read_dir(root.join(&folder)) else {
                continue;
            };
            let mut children: Vec<_> = read.flatten().collect();
            children.sort_by_key(|child| child.file_name());
            for child in children {
                if status.listed.len() >= workspace::MAX_LISTED_FILES {
                    status.truncated = true;
                    return;
                }
                // Names svn could not name either.
                let Ok(name) = child.file_name().into_string() else {
                    continue;
                };
                let path = format!("{folder}/{name}");
                if ignores.is_match(&name) {
                    status.skipped.insert(path);
                    continue;
                }
                let is_dir = child.file_type().is_ok_and(|kind| kind.is_dir());
                if is_dir && repository_inside(&child.path()) {
                    status.skipped.insert(path.clone());
                    status.list(&path, Change::new(Shown::Nested, None), None);
                } else if is_dir {
                    folders.push(path);
                } else {
                    let mut new = Change::new(Shown::Added, None);
                    new.unversioned = true;
                    status.listed.insert(
                        path,
                        Listed {
                            change: new,
                            entry: None,
                            top: Some(top.clone()),
                        },
                    );
                }
            }
        }
    }
}

/// Reads the status of the working copy, and keeps what the file watcher leaves out.
pub(super) fn read_status(wc: &WorkingCopy) -> Result<Status, String> {
    let root = wc.root();
    let xml = read(
        root,
        tr!("读取改动", "Reading the changes"),
        &["status", "--xml", "--ignore-externals", "--no-ignore"],
    )?;
    let entries = parse_status(&xml)?;
    let mut status = build(root, &entries, |paths| kinds(root, paths))?;
    wc.set_skipped(std::mem::take(&mut status.skipped));
    Ok(status)
}

/// Where the working copy points: what the interface shows in place of a branch.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub url: String,
    /// Such as `^/trunk`.
    pub relative_url: String,
    /// The root's revision; files may be at others (a mixed-revision working copy).
    pub revision: Option<u64>,
}

impl WorkingCopy {
    pub(super) fn info(&self) -> Result<Info, String> {
        let stamp = self.stamp();
        if let Ok(kept) = self.info.lock() {
            if let Some((at, info)) = kept.as_ref() {
                if Some(*at) == stamp {
                    return Ok(info.clone());
                }
            }
        }
        let xml = read(
            self.root(),
            tr!("读取工作副本", "Reading the working copy"),
            &["info", "--xml", "."],
        )?;
        let entry = parse_info(&xml)?.unwrap_or_default();
        let info = Info {
            url: entry.url.unwrap_or_default(),
            relative_url: entry.relative_url.unwrap_or_default(),
            revision: entry.revision,
        };
        if let (Some(stamp), Ok(mut kept)) = (stamp, self.info.lock()) {
            *kept = Some((stamp, info.clone()));
        }
        Ok(info)
    }

    /// The versioned files, read again only when svn has changed what is versioned.
    pub(super) fn versioned(&self) -> Result<Arc<Vec<String>>, String> {
        let stamp = self.stamp();
        if let Ok(kept) = self.files.lock() {
            if let Some((at, files)) = kept.as_ref() {
                if Some(*at) == stamp {
                    return Ok(files.clone());
                }
            }
        }
        let out = read(
            self.root(),
            tr!("列出文件", "Listing the files"),
            &["info", "-R", "--show-item", "kind"],
        )?;
        // A single recursive root has no duplicate targets. Avoid building a second
        // ordered index of all files and folders only to throw it away.
        let mut paths: Vec<String> = String::from_utf8_lossy(&out)
            .lines()
            .filter_map(parse_kind)
            .filter(|(kind, path)| *kind == Kind::File && !path.is_empty())
            .map(|(_, path)| path)
            .collect();
        paths.sort_unstable();
        let files = Arc::new(paths);
        if let (Some(stamp), Ok(mut kept)) = (stamp, self.files.lock()) {
            *kept = Some((stamp, files.clone()));
        }
        Ok(files)
    }
}

/// The changes, and where the working copy points.
pub fn snapshot(wc: &WorkingCopy) -> Result<Snapshot, String> {
    let status = read_status(wc)?;
    Ok(Snapshot {
        changes: status
            .listed
            .into_iter()
            .map(|(path, listed)| (path, listed.change))
            .collect(),
        changes_truncated: status.truncated,
        working_copy: Some(wc.info()?),
        ..Snapshot::default()
    })
}

/// The versioned files. Files that aren't versioned come from the changes, as for Git.
pub fn files(wc: &WorkingCopy) -> Result<FileListing, String> {
    Ok(FileListing {
        svn_roots: Vec::new(),
        paths: wc.versioned()?.as_ref().clone(),
        truncated: false,
    })
}

/// The files to search: the versioned ones still on disk, and those not versioned that svn
/// doesn't ignore.
pub fn search_paths(wc: &WorkingCopy) -> Result<FileListing, String> {
    let status = read_status(wc)?;
    let mut deleted = HashSet::new();
    for (path, listed) in &status.listed {
        if matches!(listed.change.status, Shown::Deleted | Shown::Nested) {
            deleted.insert(path.as_str());
        }
        if let Some(old) = listed.change.old_path.as_deref() {
            deleted.insert(old);
        }
    }
    let versioned = wc.versioned()?;
    let mut paths: Vec<String> = versioned
        .iter()
        .filter(|path| !deleted.contains(path.as_str()))
        .cloned()
        .chain(
            status
                .listed
                .iter()
                .filter(|(_, listed)| listed.change.unversioned)
                .map(|(path, _)| path.clone()),
        )
        .collect();
    paths.sort_unstable();
    paths.dedup();
    Ok(FileListing {
        svn_roots: Vec::new(),
        paths,
        truncated: status.truncated,
    })
}

/// The committed copy of `path`, from the working copy's own pristine copy: nothing is read
/// from the server. Keywords and line endings are expanded as in the working file, so they
/// don't show as changes. A copy over `limit` is not read past it.
pub(crate) fn read_base(root: &Path, path: &str, limit: u64) -> Result<Contents, String> {
    let failed = workspace::io_error(tr!("无法读取 SVN 原文", "Couldn't read the committed copy"));
    let mut child = super::command(root)?
        .args(["cat", "-r", "BASE", &target(path)])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(super::cannot_run)?;
    let mut bytes = Vec::new();
    let read = match child.stdout.take() {
        Some(out) => out.take(limit + 1).read_to_end(&mut bytes),
        None => Ok(0),
    };
    let over = bytes.len() as u64 > limit;
    if over {
        let _ = child.kill();
    }
    let status = child.wait().map_err(&failed)?;
    read.map_err(&failed)?;
    if over {
        return Ok(Contents::TooLarge(
            pristine_size(root, path).unwrap_or(limit + 1),
        ));
    }
    // Not versioned, or a folder.
    if !status.success() {
        return Ok(Contents::Missing);
    }
    Ok(Contents::Bytes(bytes))
}

/// The size of the pristine copy that svn keeps of `path` by its SHA-1: the committed text
/// before keywords and line endings are expanded.
fn pristine_size(root: &Path, path: &str) -> Option<u64> {
    let checksum = base_entry(root, path)?.checksum?;
    let file = root
        .join(".svn")
        .join("pristine")
        .join(checksum.get(..2)?)
        .join(format!("{checksum}.svn-base"));
    Some(fs::metadata(file).ok()?.len())
}

fn base_entry(root: &Path, path: &str) -> Option<InfoEntry> {
    let out = super::command(root)
        .ok()?
        .args(["info", "--xml", "--depth", "empty", &target(path)])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_info(&out.stdout).ok().flatten()
}

/// What changes whenever the committed copy of `path` does: its pristine copy's checksum, and
/// the revision that last changed it (keywords such as `$Rev$` expand from it).
pub(crate) fn base_stamp(root: &Path, path: &str) -> Result<String, String> {
    Ok(match base_entry(root, path) {
        Some(InfoEntry {
            checksum: Some(checksum),
            last_changed,
            ..
        }) => format!("{checksum}:{}", last_changed.unwrap_or(0)),
        _ => "-".to_owned(),
    })
}
