//! Searching the text of every file in a project (⇧⌘F). Git only lists the files: the tracked
//! ones and the untracked ones that `.gitignore` leaves in, as the changes count them; svn
//! lists the versioned ones and those its status shows as new; a plain folder lists the files
//! the "All Files" scope shows. The matching happens here, with the
//! `regex` crate, rather than in `git grep`: Git runs with `LC_ALL=C`, where `.` in a regular
//! expression is one byte of a Chinese character and only ASCII letters fold case; `-P` isn't
//! built into every Git; and the interface needs every match's place in the line to mark it.
//! Files are decoded as the editor decodes them, so a GBK file is searched as text too.

use crate::repository::run_cancellable;
use crate::vcs::Repository;
use crate::{svn, text, workspace};
use encoding_rs::Encoding;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

/// Lines listed at most, over all files: plenty to look through, and quick to send and draw.
/// Keep in sync with `SEARCH_LIMIT` in `src/api.ts`.
pub const MAX_LINES: usize = 2000;
/// Lines listed at most for one file, so that one long file (a lock file, generated code)
/// can't take the whole list; its other matching lines are counted.
pub const MAX_FILE_LINES: usize = 100;
/// Characters of a line shown at most. A longer line is cut around its first match.
const PREVIEW_CHARS: usize = 240;
/// Characters kept before the first match of a line that is cut, so that the match shows in a
/// narrow sidebar; VS Code keeps about as many.
const LEAD_CHARS: usize = 24;
/// Files each worker takes at a time. Every file of a batch taken is searched, so the files
/// before the last batch handed out have all been searched when the search stops early.
const BATCH: usize = 32;
/// How long listing a repository's files may take.
const LIST_LIMIT: Duration = Duration::from_secs(60);

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub pattern: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Results {
    /// Files with matches, by path.
    pub files: Vec<FileMatches>,
    /// Matches in the files listed, counting the lines that aren't listed.
    pub matches: usize,
    /// The search stopped at `MAX_LINES`: other files may match too.
    pub truncated: bool,
    /// A plain folder with more files than the app lists: only those were searched.
    pub files_truncated: bool,
    /// Text files over the size the editor opens, which were not searched.
    pub skipped: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileMatches {
    pub path: String,
    pub lines: Vec<Line>,
    /// Matching lines that aren't listed.
    pub more: usize,
    /// Matches in the whole file.
    pub matches: usize,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    /// Counted from 1, as the editor counts them.
    pub number: usize,
    /// The line without its indentation, cut around the first match when it is long.
    pub text: String,
    /// Where the matches are in `text`, in UTF-16 code units as JavaScript counts.
    pub ranges: Vec<[usize; 2]>,
    /// Whether `text` leaves out some of the line before it, or after it.
    pub cut_start: bool,
    pub cut_end: bool,
    /// The first match in the whole line, in UTF-16 code units: what the editor selects.
    pub from: usize,
    pub to: usize,
}

/// Searches the files of the project at `root`. Resolves to None when `cancel` was set: a
/// newer search took over, or the window closed.
pub fn search(
    root: &Path,
    repository: Option<&Repository>,
    query: &Query,
    cancel: &AtomicBool,
) -> Result<Option<Results>, String> {
    let Some(matcher) = matcher(query)? else {
        return Ok(Some(Results::default()));
    };
    let listing = match files(root, repository, cancel) {
        Ok(listing) => listing,
        Err(_) if cancel.load(Ordering::Relaxed) => return Ok(None),
        Err(error) => return Err(error),
    };
    let results = search_files(root, &listing.paths, &matcher, cancel);
    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }
    Ok(Some(Results {
        files_truncated: listing.truncated,
        ..results
    }))
}

/// The expression for `query`; None when there is nothing to look for.
fn matcher(query: &Query) -> Result<Option<Regex>, String> {
    if query.pattern.is_empty() {
        return Ok(None);
    }
    let pattern = if query.regex {
        query.pattern.clone()
    } else {
        regex::escape(&query.pattern)
    };
    // Line by line: `^` and `$` stand for the ends of each line, also before a CRLF.
    let build = |pattern: &str| {
        RegexBuilder::new(pattern)
            .case_insensitive(!query.case_sensitive)
            .multi_line(true)
            .crlf(true)
            .build()
            .map_err(invalid)
    };
    // Checked alone first, so that what is wrapped below is one whole expression.
    let plain = build(&pattern)?;
    if !query.whole_word {
        return Ok(Some(plain));
    }
    // As VS Code and ripgrep take a whole word: no word character right before the match or
    // right after it. Unlike `\b`, this also finds `.foo` or `foo(` on their own.
    build(&format!(r"\b{{start-half}}(?:{pattern})\b{{end-half}}")).map(Some)
}

fn invalid(error: regex::Error) -> String {
    let detail = match &error {
        // "regex parse error:", the expression with a caret under the place, then the reason.
        regex::Error::Syntax(message) => message
            .lines()
            .rev()
            .find_map(|line| line.trim().strip_prefix("error: "))
            .unwrap_or(message)
            .to_owned(),
        regex::Error::CompiledTooBig(_) => tr!("太复杂", "it's too complex").to_owned(),
        _ => error.to_string(),
    };
    tr!(
        format!("正则表达式有误：{detail}"),
        format!("Invalid regular expression: {detail}")
    )
}

/// The files to search, sorted by path.
fn files(
    root: &Path,
    repository: Option<&Repository>,
    cancel: &AtomicBool,
) -> Result<workspace::FileListing, String> {
    match repository {
        None => return Ok(workspace::plain_files(root)),
        Some(Repository::Svn(wc)) => return svn::search_paths(wc),
        Some(Repository::Git) => {}
    }
    let mut command = workspace::command(root)?;
    // Tracked files, and the untracked ones that aren't ignored. Nested repositories show as
    // folders and submodules as their folder; neither is read as a file below.
    command.args([
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
    ]);
    let out = run_cancellable(command, None, cancel, LIST_LIMIT)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = stderr.trim();
        return Err(tr!(
            format!("无法列出文件：{detail}"),
            format!("Couldn't list the files: {detail}")
        ));
    }
    let mut paths: Vec<String> = out
        .stdout
        .split(|&b| b == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect();
    // A conflicted file is listed once for each side.
    paths.sort_unstable();
    paths.dedup();
    Ok(workspace::FileListing {
        svn_roots: Vec::new(),
        paths,
        truncated: false,
    })
}

/// Searches `paths` on a few threads, and puts the files found back in order.
fn search_files(root: &Path, paths: &[String], matcher: &Regex, cancel: &AtomicBool) -> Results {
    let next = AtomicUsize::new(0);
    let listed = AtomicUsize::new(0);
    let skipped = AtomicUsize::new(0);
    let found = Mutex::new(Vec::new());
    let workers = thread::available_parallelism()
        .map_or(4, |count| count.get())
        .clamp(1, 8);
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut folders = HashMap::new();
                let mut mine = Vec::new();
                while !cancel.load(Ordering::Relaxed) && listed.load(Ordering::Relaxed) < MAX_LINES
                {
                    let start = next.fetch_add(BATCH, Ordering::Relaxed);
                    if start >= paths.len() {
                        break;
                    }
                    for (index, path) in paths.iter().enumerate().skip(start).take(BATCH) {
                        match read(root, path, &mut folders) {
                            Contents::Text(text) => {
                                if let Some(file) = scan(path, &text, matcher) {
                                    listed.fetch_add(file.lines.len(), Ordering::Relaxed);
                                    mine.push((index, file));
                                }
                            }
                            Contents::TooLarge => {
                                skipped.fetch_add(1, Ordering::Relaxed);
                            }
                            Contents::Other => {}
                        }
                    }
                }
                if let Ok(mut found) = found.lock() {
                    found.extend(mine);
                }
            });
        }
    });
    let searched = next.into_inner().min(paths.len());
    let mut found = found.into_inner().unwrap_or_default();
    found.sort_unstable_by_key(|(index, _)| *index);
    let mut results = Results {
        truncated: searched < paths.len(),
        skipped: skipped.into_inner(),
        ..Results::default()
    };
    let mut room = MAX_LINES;
    for (_, mut file) in found {
        if room == 0 {
            results.truncated = true;
            break;
        }
        if file.lines.len() > room {
            file.more += file.lines.len() - room;
            file.lines.truncate(room);
            results.truncated = true;
        }
        room -= file.lines.len();
        results.matches += file.matches;
        results.files.push(file);
    }
    results
}

enum Contents {
    Text(String),
    /// Text, but larger than the editor opens.
    TooLarge,
    /// Missing, binary, a folder or a symbolic link.
    Other,
}

/// Reads a file of the project as the editor would, never through a symbolic link: a
/// repository could otherwise show the contents of files elsewhere on the disk.
fn read(root: &Path, path: &str, folders: &mut HashMap<String, bool>) -> Contents {
    let Ok(relative) = workspace::relative(path) else {
        return Contents::Other;
    };
    if !real_folders(root, path, folders) {
        return Contents::Other;
    }
    let full = root.join(relative);
    let Ok(metadata) = fs::symlink_metadata(&full) else {
        return Contents::Other;
    };
    if !metadata.is_file() {
        return Contents::Other;
    }
    if metadata.len() > workspace::MAX_TEXT_BYTES {
        return if starts_as_text(&full) {
            Contents::TooLarge
        } else {
            Contents::Other
        };
    }
    match fs::read(&full) {
        Ok(bytes) => decode(bytes),
        Err(_) => Contents::Other,
    }
}

/// The text of a file as `text::decode` reads it, without copying the usual kind: UTF-8
/// with no byte order mark and no NUL.
fn decode(bytes: Vec<u8>) -> Contents {
    let marked = Encoding::for_bom(&bytes).is_some();
    if !marked && !bytes.contains(&0) {
        match String::from_utf8(bytes) {
            Ok(text) => return Contents::Text(text),
            Err(error) => return decode_other(&error.into_bytes()),
        }
    }
    decode_other(&bytes)
}

fn decode_other(bytes: &[u8]) -> Contents {
    match text::decode(bytes, None, None) {
        Some(decoded) => Contents::Text(decoded.text),
        None => Contents::Other,
    }
}

/// Whether the folders that lead to `path` are folders, not links to somewhere else. Each
/// folder is looked at once.
fn real_folders(root: &Path, path: &str, known: &mut HashMap<String, bool>) -> bool {
    let mut end = 0;
    while let Some(slash) = path[end..].find('/') {
        end += slash;
        let folder = &path[..end];
        let real = match known.get(folder) {
            Some(&real) => real,
            None => {
                let real = fs::symlink_metadata(root.join(folder)).is_ok_and(|m| m.is_dir());
                known.insert(folder.to_owned(), real);
                real
            }
        };
        if !real {
            return false;
        }
        end += 1;
    }
    true
}

/// Whether a file's first bytes look like text, as Git decides: no NUL among them.
fn starts_as_text(path: &Path) -> bool {
    let mut start = Vec::with_capacity(8000);
    fs::File::open(path)
        .and_then(|file| file.take(8000).read_to_end(&mut start))
        .is_ok_and(|_| !start.contains(&0))
}

/// The lines of `text` that match. Lines end at `\n`, as in the editor, and a CR before it
/// is left out.
fn scan(path: &str, text: &str, matcher: &Regex) -> Option<FileMatches> {
    let mut file = FileMatches {
        path: path.to_owned(),
        lines: Vec::new(),
        more: 0,
        matches: 0,
    };
    // Matching the whole text first skips quickly to the lines that may match. A match there
    // can run over a line break (`\s` takes one), so each line is matched again on its own.
    let mut at = 0;
    let mut counted = 0;
    let mut number = 1;
    while at <= text.len() {
        let Some(found) = matcher.find_at(text, at) else {
            break;
        };
        let start = text[..found.start()].rfind('\n').map_or(0, |i| i + 1);
        let end = text[found.start()..]
            .find('\n')
            .map_or(text.len(), |i| found.start() + i);
        number += text.as_bytes()[counted..start]
            .iter()
            .filter(|&&b| b == b'\n')
            .count();
        counted = start;
        let line = &text[start..end];
        let line = line.strip_suffix('\r').unwrap_or(line);
        // An empty match marks nothing, so it doesn't count.
        let spans: Vec<(usize, usize)> = matcher
            .find_iter(line)
            .filter(|m| !m.is_empty())
            .map(|m| (m.start(), m.end()))
            .collect();
        if !spans.is_empty() {
            file.matches += spans.len();
            if file.lines.len() < MAX_FILE_LINES {
                file.lines.push(preview(line, number, &spans));
            } else {
                file.more += 1;
            }
        }
        at = end + 1;
    }
    (file.matches > 0).then_some(file)
}

/// How a matching line is shown: without its indentation, and around the first match when it
/// is too long to show whole. `spans` are the matches' byte ranges, in order.
fn preview(line: &str, number: usize, spans: &[(usize, usize)]) -> Line {
    let (first, first_end) = spans[0];
    let indent = line.len() - line.trim_start().len();
    let mut start = indent.min(first);
    if let Some((lead, _)) = line[..first].char_indices().rev().nth(LEAD_CHARS - 1) {
        start = start.max(lead);
    }
    let end = line[start..]
        .char_indices()
        .nth(PREVIEW_CHARS)
        .map_or(line.len(), |(i, _)| start + i);
    let units = |text: &str| text.encode_utf16().count();
    let mut cursor = (start, 0);
    let mut ranges = Vec::new();
    for &(from, to) in spans {
        let (from, to) = (from.max(start), to.min(end));
        if from >= to {
            continue;
        }
        let a = cursor.1 + units(&line[cursor.0..from]);
        let b = a + units(&line[from..to]);
        cursor = (to, b);
        ranges.push([a, b]);
    }
    let from = units(&line[..first]);
    Line {
        number,
        text: line[start..end].to_owned(),
        ranges,
        cut_start: start > indent,
        cut_end: end < line.len(),
        from,
        to: from + units(&line[first..first_end]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::in_english;
    use std::path::PathBuf;

    fn query(pattern: &str) -> Query {
        Query {
            pattern: pattern.into(),
            ..Query::default()
        }
    }

    fn temp() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = workspace::real_path(dir.path());
        (dir, root)
    }

    fn write(root: &Path, path: &str, contents: impl AsRef<[u8]>) {
        let full = root.join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, contents).unwrap();
    }

    /// A repository at `root`, or None (the test is skipped) where Git isn't installed.
    fn repository(root: &Path) -> Option<()> {
        let Ok(out) = workspace::git(root, &["init", "-q"]) else {
            eprintln!("git not found, skipping");
            return None;
        };
        assert!(out.status.success());
        Some(())
    }

    fn git(root: &Path, args: &[&str]) {
        let out = workspace::git(root, args).unwrap();
        assert!(out.status.success(), "git {args:?}");
    }

    fn run(root: &Path, is_git: bool, query: &Query) -> Results {
        let repository = is_git.then_some(Repository::Git);
        search(root, repository.as_ref(), query, &AtomicBool::new(false))
            .unwrap()
            .expect("not cancelled")
    }

    /// Each line found: its file, number and text.
    fn found(results: &Results) -> Vec<(&str, usize, &str)> {
        results
            .files
            .iter()
            .flat_map(|file| {
                file.lines
                    .iter()
                    .map(|line| (file.path.as_str(), line.number, line.text.as_str()))
            })
            .collect()
    }

    fn paths(results: &Results) -> Vec<&str> {
        results.files.iter().map(|f| f.path.as_str()).collect()
    }

    #[test]
    fn searches_tracked_and_untracked_files_but_not_ignored_or_binary_ones() {
        let (_dir, root) = temp();
        if repository(&root).is_none() {
            return;
        }
        write(&root, ".gitignore", "*.log\n");
        write(&root, "tracked.txt", "one needle\n");
        write(
            &root,
            "kept.log",
            "a needle that was added before it was ignored\n",
        );
        write(&root, "gone.txt", "needle\n");
        git(&root, &["add", "-f", "tracked.txt", "kept.log", "gone.txt"]);
        fs::remove_file(root.join("gone.txt")).unwrap();
        write(&root, "untracked.txt", "needle two\n");
        write(&root, ".hidden", "needle\n");
        write(&root, "sub/deep.txt", "x\nneedle\n");
        write(&root, "ignored.log", "needle\n");
        write(&root, "binary.dat", b"needle\0\x01\x02");
        let results = run(&root, true, &query("needle"));
        assert_eq!(
            found(&results),
            [
                (".hidden", 1, "needle"),
                (
                    "kept.log",
                    1,
                    "a needle that was added before it was ignored"
                ),
                ("sub/deep.txt", 2, "needle"),
                ("tracked.txt", 1, "one needle"),
                ("untracked.txt", 1, "needle two"),
            ]
        );
        assert_eq!(results.matches, 5);
        assert!(!results.truncated && !results.files_truncated);
    }

    #[test]
    fn searches_plain_folders_as_they_are_listed() {
        let (_dir, root) = temp();
        write(&root, ".gitignore", "build/\n");
        write(&root, "build/out.txt", "needle\n");
        write(&root, ".git/config", "needle\n");
        write(&root, ".env", "needle=1\n");
        write(&root, "src/main.rs", "// needle\n");
        let results = run(&root, false, &query("needle"));
        assert_eq!(paths(&results), [".env", "src/main.rs"]);
    }

    #[test]
    fn matches_as_the_options_say() {
        let (_dir, root) = temp();
        write(
            &root,
            "a.txt",
            "Needle needle needles\nNEEDLE\nneed.le\nsee .le(\n",
        );
        let ranges = |q: Query| -> Vec<(usize, Vec<[usize; 2]>)> {
            run(&root, false, &q).files[0]
                .lines
                .iter()
                .map(|line| (line.number, line.ranges.clone()))
                .collect()
        };
        assert_eq!(
            ranges(query("needle")),
            [(1, vec![[0, 6], [7, 13], [14, 20]]), (2, vec![[0, 6]])]
        );
        let sensitive = Query {
            case_sensitive: true,
            ..query("needle")
        };
        assert_eq!(ranges(sensitive), [(1, vec![[7, 13], [14, 20]])]);
        let word = Query {
            whole_word: true,
            ..query("needle")
        };
        assert_eq!(
            ranges(word),
            [(1, vec![[0, 6], [7, 13]]), (2, vec![[0, 6]])]
        );
        let regex = Query {
            regex: true,
            ..query(r"need(le)?s|^need\.")
        };
        assert_eq!(ranges(regex), [(1, vec![[14, 21]]), (3, vec![[0, 5]])]);
        // Without the regex option, the dot is only a dot.
        assert_eq!(ranges(query("need.le")), [(3, vec![[0, 7]])]);
        // A whole word may start or end with other characters than letters; then it is
        // the characters beyond those that must not be letters.
        let call = Query {
            whole_word: true,
            ..query(".le")
        };
        assert_eq!(ranges(call), [(4, vec![[4, 7]])]);
    }

    #[test]
    fn matches_unicode_text_and_counts_as_javascript_does() {
        let (_dir, root) = temp();
        write(
            &root,
            "a.md",
            "中间的文字 ÉCOLE\n😀 needle école\n\u{1F600}\u{1F600}x\n",
        );
        let regex = Query {
            regex: true,
            ..query("中.{2}文")
        };
        let results = run(&root, false, &regex);
        let line = &results.files[0].lines[0];
        assert_eq!((line.number, line.ranges.clone()), (1, vec![[0, 4]]));
        // Case folds beyond ASCII.
        assert_eq!(
            found(&run(&root, false, &query("école"))),
            [
                ("a.md", 1, "中间的文字 ÉCOLE"),
                ("a.md", 2, "😀 needle école")
            ]
        );
        // The emoji takes two UTF-16 code units.
        let line = &run(&root, false, &query("needle")).files[0].lines[0];
        assert_eq!(
            (line.ranges.clone(), line.from, line.to),
            (vec![[3, 9]], 3, 9)
        );
        let regex = Query {
            regex: true,
            ..query(r"^\p{Emoji_Presentation}+x$")
        };
        assert_eq!(run(&root, false, &regex).files[0].lines[0].ranges, [[0, 5]]);
    }

    #[test]
    fn numbers_lines_as_the_editor_does() {
        let (_dir, root) = temp();
        write(&root, "crlf.txt", "a\r\nb needle\r\n\r\nneedle$\r\n");
        write(&root, "bom.txt", "\u{feff}needle first\n");
        write(&root, "indented.py", "x = 1\n    \tif needle:\n");
        let results = run(&root, false, &query("needle"));
        assert_eq!(
            found(&results),
            [
                ("bom.txt", 1, "needle first"),
                ("crlf.txt", 2, "b needle"),
                ("crlf.txt", 4, "needle$"),
                ("indented.py", 2, "if needle:"),
            ]
        );
        let bom = &results.files[0].lines[0];
        assert_eq!((bom.from, bom.to), (0, 6));
        let indented = &results.files[2].lines[0];
        assert_eq!(indented.ranges, [[3, 9]]);
        assert_eq!((indented.from, indented.to), (8, 14));
        assert!(!indented.cut_start && !indented.cut_end);
        // `$` is the end of the line, before the CR.
        let end = Query {
            regex: true,
            ..query(r"le\$?$")
        };
        assert_eq!(
            found(&run(&root, false, &end)),
            [("crlf.txt", 2, "b needle"), ("crlf.txt", 4, "needle$")]
        );
        // A match across a line break is not a match on either line.
        let across = Query {
            regex: true,
            ..query(r"a\s+b")
        };
        assert!(run(&root, false, &across).files.is_empty());
    }

    #[test]
    fn cuts_long_lines_around_the_first_match() {
        let (_dir, root) = temp();
        let line = format!("{}needle{}needle", "x".repeat(1000), "y".repeat(1000));
        write(&root, "min.js", &line);
        let results = run(&root, false, &query("needle"));
        let shown = &results.files[0].lines[0];
        assert!(shown.cut_start && shown.cut_end);
        assert_eq!(shown.text.chars().count(), PREVIEW_CHARS);
        assert!(shown.text.starts_with(&"x".repeat(LEAD_CHARS)));
        // The second match is past the end of what is shown.
        assert_eq!(shown.ranges, [[LEAD_CHARS, LEAD_CHARS + 6]]);
        assert_eq!((shown.from, shown.to), (1000, 1006));
        assert_eq!(results.files[0].matches, 2);
    }

    #[test]
    fn decodes_files_in_other_encodings() {
        let (_dir, root) = temp();
        let text = "这是一段简体中文说明，用来检查编码识别。\n第二行也有中文。\n";
        write(
            &root,
            "gbk.txt",
            text::encode(text, encoding_rs::GBK, false).unwrap(),
        );
        let utf16 = text::encode("needle\n第二行在这里\n", encoding_rs::UTF_16LE, true).unwrap();
        write(&root, "utf16.txt", utf16);
        assert_eq!(
            found(&run(&root, false, &query("第二行"))),
            [
                ("gbk.txt", 2, "第二行也有中文。"),
                ("utf16.txt", 2, "第二行在这里")
            ]
        );
    }

    #[test]
    fn lists_a_limited_number_of_lines() {
        let (_dir, root) = temp();
        write(&root, "long.txt", "needle\n".repeat(MAX_FILE_LINES + 50));
        let results = run(&root, false, &query("needle"));
        let file = &results.files[0];
        assert_eq!((file.lines.len(), file.more), (MAX_FILE_LINES, 50));
        assert_eq!(file.matches, MAX_FILE_LINES + 50);
        assert!(!results.truncated);

        let (_dir, root) = temp();
        let files = MAX_LINES / MAX_FILE_LINES + 10;
        for i in 0..files {
            write(
                &root,
                &format!("f{i:03}.txt"),
                "needle\n".repeat(MAX_FILE_LINES),
            );
        }
        let results = run(&root, false, &query("needle"));
        assert!(results.truncated);
        assert_eq!(found(&results).len(), MAX_LINES);
        // The files listed are the first ones, in order.
        let expected: Vec<String> = (0..MAX_LINES / MAX_FILE_LINES)
            .map(|i| format!("f{i:03}.txt"))
            .collect();
        assert_eq!(paths(&results), expected);
    }

    #[test]
    fn skips_files_too_large_to_open() {
        let (_dir, root) = temp();
        let lines = workspace::MAX_TEXT_BYTES as usize / 7 + 1;
        write(&root, "huge.log", "needle\n".repeat(lines));
        let mut picture = vec![0u8; workspace::MAX_TEXT_BYTES as usize + 1];
        picture[100..106].copy_from_slice(b"needle");
        write(&root, "huge.bin", picture);
        write(&root, "small.txt", "needle\n");
        let results = run(&root, false, &query("needle"));
        assert_eq!(paths(&results), ["small.txt"]);
        assert_eq!(results.skipped, 1);
    }

    #[test]
    fn explains_invalid_regular_expressions() {
        let bad = Query {
            regex: true,
            ..query("(needle")
        };
        let error = in_english(|| matcher(&bad)).unwrap_err();
        assert_eq!(error, "Invalid regular expression: unclosed group");
        let error = matcher(&bad).unwrap_err();
        assert_eq!(error, "正则表达式有误：unclosed group");
        // Unbalanced on its own, it isn't made whole by the word boundaries around it.
        let sneaky = Query {
            regex: true,
            whole_word: true,
            ..query("a)|(b")
        };
        assert!(matcher(&sneaky).is_err());
    }

    #[test]
    fn finds_nothing_for_nothing_and_stops_when_cancelled() {
        let (_dir, root) = temp();
        write(&root, "a.txt", "needle\n");
        let results = run(&root, false, &query(""));
        assert!(results.files.is_empty());
        let cancelled = AtomicBool::new(true);
        assert!(search(&root, None, &query("needle"), &cancelled)
            .unwrap()
            .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn never_reads_through_symbolic_links() {
        use std::os::unix::fs::symlink;
        let (_outside, elsewhere) = temp();
        write(&elsewhere, "secret.txt", "needle\n");
        write(&elsewhere, "a.txt", "needle\n");

        let (_dir, root) = temp();
        symlink(elsewhere.join("secret.txt"), root.join("link.txt")).unwrap();
        symlink(&elsewhere, root.join("linked")).unwrap();
        write(&root, "own.txt", "needle\n");
        assert_eq!(paths(&run(&root, false, &query("needle"))), ["own.txt"]);

        // A tracked file whose folder was swapped for a link to another folder.
        let (_dir, root) = temp();
        if repository(&root).is_none() {
            return;
        }
        write(&root, "dir/a.txt", "needle\n");
        git(&root, &["add", "dir/a.txt"]);
        fs::remove_dir_all(root.join("dir")).unwrap();
        symlink(&elsewhere, root.join("dir")).unwrap();
        assert!(run(&root, true, &query("needle")).files.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_run_programs_the_repository_names() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, root) = temp();
        if repository(&root).is_none() {
            return;
        }
        write(&root, "a.txt", "needle\n");
        git(&root, &["add", "a.txt"]);
        let script = root.join("fsmonitor.sh");
        let marker = root.join("FSMONITOR_RAN");
        fs::write(
            &script,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        git(
            &root,
            &["config", "core.fsmonitor", script.to_str().unwrap()],
        );
        assert_eq!(paths(&run(&root, true, &query("needle"))), ["a.txt"]);
        assert!(!marker.exists(), "core.fsmonitor ran");
    }
}
