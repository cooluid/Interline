//! Read-only comparisons for generated source with extremely long lines. Keep UTF-8
//! in the backend and send only a bounded page of changes to the web view.
use crate::workspace::{Document, MAX_TEXT_BYTES};
use serde::Serialize;
use std::collections::HashMap;
use std::ops::Range;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const MAX_SOURCE: u64 = 32 * 1024 * 1024;
const LONG_LINE: usize = 1024 * 1024;
const ANCHOR: usize = 24;
const PART: usize = 1536;
const PAGE: usize = 8;

pub fn limit(path: &str) -> u64 {
    let extension = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "json" | "map" | "css" | "xml" | "html"
        | "svg" | "txt" => MAX_SOURCE,
        _ => MAX_TEXT_BYTES,
    }
}

fn needs_pages(text: &str) -> bool {
    text.len() as u64 > MAX_TEXT_BYTES
        || (text.len() > LONG_LINE && text.split('\n').any(|line| line.len() > LONG_LINE))
}

// Sample exact windows by content, not by absolute position: after an insertion
// the same code produces the same anchors. Bound the density even for repeated data.
fn anchors(text: &str) -> impl Iterator<Item = (usize, &[u8])> {
    let bytes = text.as_bytes();
    let mut next = 0;
    std::iter::from_fn(move || {
        while next + ANCHOR <= bytes.len() {
            let i = next;
            next += 1;
            let word = u64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
            if word.wrapping_mul(0x9e3779b97f4a7c15) >> 59 == 0
                && text.is_char_boundary(i)
                && text.is_char_boundary(i + ANCHOR)
            {
                next = i + ANCHOR;
                return Some((i, &bytes[i..i + ANCHOR]));
            }
        }
        None
    })
}

// Longest increasing chain of unambiguous matching windows. Only byte-for-byte
// equal anchors can be omitted. Moved code remains visible as a deletion and insertion.
fn matching(old: &str, new: &str) -> Vec<(usize, usize)> {
    if old.len() < ANCHOR || new.len() < ANCHOR {
        return Vec::new();
    }
    let mut index = HashMap::new();
    for (pos, key) in anchors(old) {
        index
            .entry(key)
            .and_modify(|p| *p = usize::MAX)
            .or_insert(pos);
    }
    let mut links: Vec<(usize, usize, usize)> = Vec::new();
    let mut tails: Vec<usize> = Vec::new();
    for (b, key) in anchors(new) {
        let Some(&a) = index.get(key) else { continue };
        if a == usize::MAX {
            continue;
        }
        let level = tails.partition_point(|i| links[*i].0 < a);
        if level < tails.len() && links[tails[level]].0 == a {
            continue;
        }
        let prev = if level > 0 {
            tails[level - 1]
        } else {
            usize::MAX
        };
        links.push((a, b, prev));
        if level == tails.len() {
            tails.push(links.len() - 1)
        } else {
            tails[level] = links.len() - 1
        }
    }
    drop(index);
    let mut chain = Vec::with_capacity(tails.len());
    if let Some(mut i) = tails.pop() {
        while i != usize::MAX {
            let (a, b, prev) = links[i];
            chain.push((a, b));
            i = prev;
        }
    }
    chain.reverse();
    chain
}

#[derive(Debug)]
struct Change {
    old: Range<usize>,
    new: Range<usize>,
}

fn trim(a: &str, b: &str) -> (usize, usize) {
    let common = a
        .as_bytes()
        .iter()
        .zip(b.as_bytes())
        .take_while(|(x, y)| x == y)
        .count();
    let start = a.floor_char_boundary(common);
    let end = a.as_bytes()[start..]
        .iter()
        .rev()
        .zip(b.as_bytes()[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    (start, a.len() - a.ceil_char_boundary(a.len() - end))
}

#[derive(Debug)]
struct Diff {
    old: String,
    new: String,
    parts: Vec<Change>,
}

impl Diff {
    fn build(old: String, new: String) -> Self {
        let mut out = Self {
            old,
            new,
            parts: Vec::new(),
        };
        let (head, tail) = trim(&out.old, &out.new);
        let (a, b) = (
            &out.old[head..out.old.len() - tail],
            &out.new[head..out.new.len() - tail],
        );
        let (mut i, mut j) = (0, 0);
        for (x, y) in matching(a, b).into_iter().chain([(a.len(), b.len())]) {
            let (left, right) = (&a[i..x], &b[j..y]);
            if left != right {
                let (prefix, suffix) = trim(left, right);
                let (mut from, mut to) = (i + prefix, j + prefix);
                let (end_a, end_b) = (x - suffix, y - suffix);
                while from < end_a || to < end_b {
                    let stop_a = a.floor_char_boundary((from + PART).min(end_a));
                    let stop_b = b.floor_char_boundary((to + PART).min(end_b));
                    out.parts.push(Change {
                        old: head + from..head + stop_a,
                        new: head + to..head + stop_b,
                    });
                    from = stop_a;
                    to = stop_b;
                }
            }
            i = x + ANCHOR;
            j = y + ANCHOR;
        }
        out
    }
}

// API: each response contains at most PAGE rows. Positions are UTF-8 byte offsets.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: usize,
    pub before: usize,
    pub after: usize,
    pub page: Page,
}

#[derive(Serialize, Debug)]
pub struct Page {
    pub start: usize,
    pub total: usize,
    pub rows: Vec<Row>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub index: usize,
    pub old_at: usize,
    pub new_at: usize,
    pub prefix: String,
    pub old: String,
    pub new: String,
    pub suffix: String,
}

impl Diff {
    fn context(&self, i: usize, width: usize) -> (&str, &str) {
        let change = &self.parts[i];
        let prev = if i == 0 { 0 } else { self.parts[i - 1].old.end };
        let next = self
            .parts
            .get(i + 1)
            .map_or(self.old.len(), |part| part.old.start);
        let start = self
            .old
            .ceil_char_boundary(prev.max(change.old.start.saturating_sub(width)));
        let end = self
            .old
            .floor_char_boundary(next.min(change.old.end + width));
        (
            &self.old[start..change.old.start],
            &self.old[change.old.end..end],
        )
    }

    fn page(&self, start: usize, query: &str, major: bool, expanded: bool) -> Page {
        let mut rows = Vec::with_capacity(PAGE);
        let mut total = 0;
        let filtered = major || !query.is_empty();
        let start = start / PAGE * PAGE;
        let first = if filtered { 0 } else { start };
        for (i, change) in self.parts.iter().enumerate().skip(first) {
            if major && change.old.len().max(change.new.len()) < 128 {
                continue;
            }
            let (old_at, new_at) = (change.old.start, change.new.start);
            let (prefix, suffix) = self.context(i, if expanded { 512 } else { 96 });
            if !query.is_empty() {
                let matches = |text: &str, range: &Range<usize>| {
                    text[range.start - prefix.len()..range.end + suffix.len()].contains(query)
                };
                if !matches(&self.old, &change.old) && !matches(&self.new, &change.new) {
                    continue;
                }
            }
            total += 1;
            if filtered && total <= start {
                continue;
            }
            if rows.len() < PAGE {
                rows.push(Row {
                    index: i,
                    old_at,
                    new_at,
                    prefix: prefix.into(),
                    suffix: suffix.into(),
                    old: self.old[change.old.clone()].into(),
                    new: self.new[change.new.clone()].into(),
                });
            }
            if !filtered && rows.len() == PAGE {
                break;
            }
        }
        Page {
            start,
            total: if filtered { total } else { self.parts.len() },
            rows,
        }
    }
}

// One immutable pair per view of the open project. An old, slower download may
// finish after a new one; it must not invalidate the newer page handle.
#[derive(Default)]
pub struct Slot(Mutex<Option<(usize, Arc<Diff>)>>);

pub fn request_id() -> usize {
    static NEXT: AtomicUsize = AtomicUsize::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

impl Slot {
    pub fn present(&self, id: usize, mut doc: Document) -> Result<Document, String> {
        if doc.binary {
            // A binary comparison is a size summary even if the other copy is text.
            doc.text = None;
            doc.base = None;
        }
        if doc.unchanged
            || doc.lfs
            || doc.too_large
            || !(doc.text.as_deref().is_some_and(needs_pages)
                || doc.base.as_deref().is_some_and(needs_pages))
        {
            return Ok(doc);
        }
        let diff = Arc::new(Diff::build(
            doc.base.take().unwrap_or_default(),
            doc.text.take().unwrap_or_default(),
        ));
        doc.large = Some(Summary {
            id,
            before: diff.old.len(),
            after: diff.new.len(),
            page: diff.page(0, "", false, false),
        });
        let mut saved = self.0.lock().map_err(|_| crate::broken_state())?;
        if saved.as_ref().is_none_or(|(newest, _)| *newest < id) {
            *saved = Some((id, diff));
        }
        Ok(doc)
    }

    pub fn page(
        &self,
        id: usize,
        start: usize,
        query: &str,
        major: bool,
        expanded: bool,
    ) -> Result<Page, String> {
        let diff = self
            .0
            .lock()
            .map_err(|_| crate::broken_state())?
            .as_ref()
            .filter(|(kept, _)| *kept == id)
            .map(|(_, d)| d.clone())
            .ok_or_else(|| {
                tr!(
                    "文件已切换，请重新打开对照。",
                    "Reopen the comparison for the current file."
                )
            })?;
        Ok(diff.page(start, query, major, expanded))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::{decode_copies, Contents};

    fn verify(diff: &Diff) {
        let (mut old, mut new) = (0, 0);
        let mut count = 0;
        for start in (0..diff.parts.len()).step_by(PAGE) {
            let page = diff.page(start, "", false, true);
            assert!(page.rows.len() <= PAGE);
            for row in page.rows {
                assert_eq!(row.index, count);
                assert!(diff.old[old..row.old_at] == diff.new[new..row.new_at]);
                old = row.old_at + row.old.len();
                new = row.new_at + row.new.len();
                assert!(diff.old[row.old_at..old] == row.old);
                assert!(diff.new[row.new_at..new] == row.new);
                assert!(row.old.len() <= PART && row.new.len() <= PART);
                count += 1;
            }
        }
        assert_eq!(count, diff.parts.len());
        assert!(diff.old[old..] == diff.new[new..]);
    }

    #[test]
    fn omissions_match_exactly_across_unicode_insertions_and_reorders() {
        let body: String = (0..5000)
            .map(|n| format!("let v{n}='😀 中文 {n}';"))
            .collect();
        let old = format!("a界{body}你!");
        let new = format!(
            "a畔{}{}他!",
            body.replace("v88", "换"),
            "ß".repeat(PART * PAGE)
        );
        let changes = Diff::build(old, new);
        verify(&changes);
        assert!(changes.parts.len() > PAGE);
        for (a, b) in [
            ("", "é".repeat(50000)),
            ("长文本", "".to_string()),
            ("😀", "😁".to_owned()),
            ("same", "same".to_owned()),
        ] {
            verify(&Diff::build(a.into(), b));
        }
        let first = body.find("let v2600=").unwrap();
        verify(&Diff::build(
            body.clone(),
            format!("{}{}", &body[first..], &body[..first]),
        ));
    }

    #[test]
    fn a_small_edit_in_a_giant_line_keeps_its_exact_position() {
        let prefix = "变量=0;".repeat(140000);
        let before = format!("{prefix}红{}", "a".repeat(20000));
        let after = format!("{prefix}绿{}", "a".repeat(20000));
        let doc = decode_copies(
            Contents::Bytes(after.into_bytes()),
            Some(Contents::Bytes(before.into_bytes())),
            None,
        )
        .unwrap();
        let slot = Slot::default();
        let page = slot.present(1, doc).unwrap().large.unwrap().page;
        assert_eq!(page.total, 1);
        let row = &page.rows[0];
        assert_eq!(row.old_at, prefix.len());
        assert_eq!(row.old, "红");
        assert_eq!(row.new, "绿");
        assert_eq!(slot.page(1, 0, "绿", false, false).unwrap().total, 1);
        assert_eq!(slot.page(1, 0, "", true, false).unwrap().total, 0);
        assert!(
            slot.page(1, 0, "", false, true).unwrap().rows[0]
                .prefix
                .len()
                > row.prefix.len()
        );
    }

    #[test]
    fn generated_sources_are_paged_and_old_requests_cannot_replace_them() {
        assert_eq!(limit("main.min.js"), MAX_SOURCE);
        assert_eq!(limit("image.png"), MAX_TEXT_BYTES);
        let slot = Slot::default();
        let doc = || {
            decode_copies(
                Contents::Bytes(vec![b'a'; MAX_TEXT_BYTES as usize + 1]),
                Some(Contents::Bytes(b"old".to_vec())),
                None,
            )
            .unwrap()
        };
        let large = slot.present(3, doc()).unwrap();
        assert!(large.text.is_none() && large.base.is_none());
        assert!(serde_json::to_vec(&large).unwrap().len() < 32768);
        let page = slot.page(3, 0, "old", true, false).unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.rows[0].old, "old");
        let last = large.large.unwrap().page.total - 1;
        assert_eq!(
            slot.page(3, last, "", false, false)
                .unwrap()
                .rows
                .last()
                .unwrap()
                .index,
            last
        );
        slot.present(2, doc()).unwrap();
        assert!(slot.page(2, 0, "", false, false).is_err());
        assert!(slot.page(3, 0, "", false, false).is_ok());
    }
}
