import {
  Chunk,
  goToNextChunk,
  goToPreviousChunk,
  type DiffConfig,
} from "@codemirror/merge";
import {
  EditorSelection,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Text,
  type EditorState,
  type Extension,
  type StateCommand,
} from "@codemirror/state";
import {
  EditorView,
  gutter,
  GutterMarker,
  type Command,
} from "@codemirror/view";

/**
 * Bars beside the lines changed since the last commit, while editing, as VS Code draws them:
 * added, modified, and where lines were deleted. Also the commands that move between changes,
 * in the editing view and in the comparison view.
 */

/** As the comparison view diffs, so that both views find the same changes. */
const diffConfig: DiffConfig = { scanLimit: 500 };

/** Sets the committed text to compare with; null when there is none to compare with. */
export const setBase = StateEffect.define<string | null>();

/** Where a change is in the editing view: the lines it covers, or one point for a deletion. */
interface Region {
  from: number;
  to: number;
}

interface Changes {
  base: Text | null;
  chunks: readonly Chunk[];
  regions: readonly Region[];
  markers: RangeSet<GutterMarker>;
}

class ChangeMarker extends GutterMarker {
  constructor(readonly kind: "added" | "modified" | "deleted" | "deletedEnd") {
    super();
    this.elementClass = "cm-change-" + kind;
  }
  eq(other: GutterMarker) {
    return other instanceof ChangeMarker && other.kind === this.kind;
  }
}
const added = new ChangeMarker("added");
const modified = new ChangeMarker("modified");
/** Lines were deleted above this line. */
const deleted = new ChangeMarker("deleted");
/** Lines were deleted below the last line. */
const deletedEnd = new ChangeMarker("deletedEnd");

/**
 * The lines of a chunk's side, first and last, by number; `last` is `first - 1` when it
 * covers none. A side may start one past the document's end.
 */
function lineSpan(doc: Text, from: number, to: number, end: number) {
  if (from > doc.length) return { first: doc.lines + 1, last: doc.lines };
  const first = doc.lineAt(from).number;
  const last =
    from === to ? first - 1 : doc.lineAt(Math.min(end, doc.length)).number;
  return { first, last };
}

/**
 * The diff works on characters, so a deleted line between lines that start alike ("Line 9",
 * "Line 10", "Line 11") comes out as two lines replaced by one. Lines the same on both sides
 * at a chunk's edges are left out, so that the bars show added, modified and deleted lines
 * as a line diff would.
 */
function regionOf(chunk: Chunk, base: Text, doc: Text) {
  const a = lineSpan(base, chunk.fromA, chunk.toA, chunk.endA);
  const b = lineSpan(doc, chunk.fromB, chunk.toB, chunk.endB);
  const same = (lineA: number, lineB: number) =>
    base.line(lineA).text === doc.line(lineB).text;
  while (a.first <= a.last && b.first <= b.last && same(a.first, b.first)) {
    a.first++;
    b.first++;
  }
  while (a.first <= a.last && b.first <= b.last && same(a.last, b.last)) {
    a.last--;
    b.last--;
  }
  if (b.first <= b.last)
    return {
      first: b.first,
      last: b.last,
      marker: a.first > a.last ? added : modified,
    };
  // Only line breaks differ, as when the last line gained or lost its line break.
  if (a.first > a.last) return undefined;
  return b.first > doc.lines
    ? { first: doc.lines, last: doc.lines, marker: deletedEnd }
    : { first: b.first, last: b.first, marker: deleted };
}

function compare(
  base: Text | null,
  doc: Text,
  chunks?: readonly Chunk[],
): Changes {
  const found = !base ? [] : (chunks ?? Chunk.build(base, doc, diffConfig));
  const builder = new RangeSetBuilder<GutterMarker>();
  const regions: Region[] = [];
  for (const chunk of found) {
    const region = regionOf(chunk, base!, doc);
    if (!region) continue;
    const { first, last, marker } = region;
    for (let n = first; n <= last; n++) {
      const { from } = doc.line(n);
      builder.add(from, from, marker);
    }
    if (marker === deletedEnd)
      regions.push({ from: doc.length, to: doc.length });
    else if (marker === deleted) {
      const { from } = doc.line(first);
      regions.push({ from, to: from });
    } else regions.push({ from: doc.line(first).from, to: doc.line(last).to });
  }
  return { base, chunks: found, regions, markers: builder.finish() };
}

/** Lines split as the comparison view splits the committed text. */
const baseText = (base: string | null) =>
  base === null ? null : Text.of(base.split(/\r?\n/));

const changes = StateField.define<Changes>({
  create: () => compare(null, Text.empty),
  update(value, tr) {
    for (const effect of tr.effects)
      if (effect.is(setBase))
        return compare(baseText(effect.value), tr.state.doc);
    if (!tr.docChanged || !value.base) return value;
    const chunks = Chunk.updateB(
      value.chunks,
      value.base,
      tr.state.doc,
      tr.changes,
      diffConfig,
    );
    return compare(value.base, tr.state.doc, chunks);
  },
});

const changeGutter = gutter({
  class: "cm-changeGutter",
  markers: (view) => view.state.field(changes).markers,
});

/** What the editing view needs to mark changed lines; `base` null marks none. */
export function changeMarkers(base: string | null): Extension {
  return [
    changes.init((state) => compare(baseText(base), state.doc)),
    changeGutter,
  ];
}

/** Moves to the next or previous change in the editing view, wrapping around as VS Code does. */
function moveByChange(direction: 1 | -1): StateCommand {
  return ({ state, dispatch }) => {
    const regions = state.field(changes, false)?.regions;
    if (!regions?.length) return false;
    const target = nextRegion(state, regions, direction);
    if (!target) return false;
    dispatch(
      state.update({
        selection: { anchor: target.from },
        userEvent: "select.byChunk",
        effects: EditorView.scrollIntoView(
          EditorSelection.range(target.to, target.from),
        ),
      }),
    );
    return true;
  };
}

/** As `@codemirror/merge` picks the chunk to go to in the comparison view. */
function nextRegion(
  state: EditorState,
  regions: readonly Region[],
  direction: 1 | -1,
) {
  const { head } = state.selection.main;
  let index = 0;
  for (let i = regions.length - 1; i >= 0; i--) {
    const { from, to } = regions[i];
    if (to < head) {
      index = i + 1;
      break;
    }
    if (from <= head) {
      if (regions.length === 1) return undefined;
      index = i + (direction < 0 ? 0 : 1);
      break;
    }
  }
  return regions[
    (index + (direction < 0 ? regions.length - 1 : 0)) % regions.length
  ];
}

const nextEdit = moveByChange(1);
const previousEdit = moveByChange(-1);

/** Next change, in whichever view the editor shows. */
export const nextChange: Command = (view) =>
  goToNextChunk(view) || nextEdit(view);
export const previousChange: Command = (view) =>
  goToPreviousChunk(view) || previousEdit(view);
