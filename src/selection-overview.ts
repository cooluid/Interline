import { CharCategory, StateEffect } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { t } from "./i18n";

const highlight = Decoration.mark({ class: "cm-selectionMatch" });
export const matchesReady = StateEffect.define<null>();

function lowerBound(offsets: number[], position: number) {
  let lo = 0,
    hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < position) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** One index for the overview, the count and visible highlights. Offsets are
 * CodeMirror positions, so CRLF files and unsaved edits work like any other text. */
class SelectionOverview {
  decorations = Decoration.none;
  private readonly rail = document.createElement("div");
  private readonly resize = new ResizeObserver(() => {
    if (this.count) this.drawRail();
  });
  private timer?: number;
  private query = "";
  private whole = false;
  private offsets: number[] = [];
  private current = -1;

  constructor(private readonly view: EditorView) {
    this.rail.className = "selection-overview";
    this.rail.onmousedown = (event) => event.preventDefault();
    view.dom.append(this.rail);
    this.resize.observe(this.rail);
    this.select();
  }

  destroy() {
    clearTimeout(this.timer);
    this.resize.disconnect();
    this.rail.remove();
  }

  update(update: ViewUpdate) {
    if (update.selectionSet || update.docChanged)
      this.select(update.docChanged);
    if (this.count && update.transactions.some((tr) => tr.reconfigured))
      this.drawRail();
    if (
      update.viewportChanged ||
      update.selectionSet ||
      update.docChanged ||
      update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(matchesReady)),
      )
    ) {
      this.paint();
    }
  }

  private select(changed = false) {
    const { state } = this.view;
    const { main, ranges } = state.selection;
    const text =
      ranges.length === 1 && !main.empty && main.to - main.from <= 200
        ? state.sliceDoc(main.from, main.to)
        : "";
    const query = text.trim() && !/[\r\n]/.test(text) ? text : "";
    const word = query ? state.wordAt(main.from) : null;
    const whole = word?.from === main.from && word.to === main.to;
    if (!changed && query === this.query && whole === this.whole) return;
    clearTimeout(this.timer);
    this.query = query;
    this.whole = whole;
    this.offsets = [];
    this.rail.replaceChildren();
    // Don't scan intermediate selections while dragging.
    if (query) this.timer = window.setTimeout(() => this.scan(), 65);
  }

  private scan() {
    const { state } = this.view;
    const { doc } = state;
    const { query, whole } = this;
    const category = state.charCategorizer(state.selection.main.from);
    const isWord = (c: string) => c && category(c) === CharCategory.Word;
    const offsets: number[] = [];
    const lines = doc.iterLines();
    let start = 0;
    // Yield between batches so a new selection can interrupt a large scan.
    const step = () => {
      const end = start + 256 * 1024;
      while (!lines.next().done) {
        const text = lines.value;
        for (
          let i = text.indexOf(query);
          i >= 0;
          i = text.indexOf(query, i + query.length)
        ) {
          if (whole && (isWord(text[i - 1]) || isWord(text[i + query.length])))
            continue;
          offsets.push(start + i);
        }
        start += text.length + 1;
        if (start >= end) {
          this.timer = window.setTimeout(step);
          return;
        }
      }
      this.offsets = offsets;
      this.drawRail();
      this.view.dispatch({ effects: matchesReady.of(null) });
    };
    step();
  }

  /** Nearby hits share a tick. The counter still navigates every occurrence. */
  private drawRail() {
    const { doc } = this.view.state;
    const ticks = document.createDocumentFragment();
    const height = this.rail.clientHeight;
    if (!height) return;
    const stride = Math.ceil((3 * doc.lines) / height);
    // Adjacent lines must not capture clicks intended for each other.
    this.rail.style.setProperty(
      "--tick-height",
      Math.min(8, (height * stride) / doc.lines) + "px",
    );
    let i = 0;
    while (i < this.offsets.length) {
      const line = doc.lineAt(this.offsets[i]).number;
      const index = i;
      const mark = document.createElement("button");
      mark.type = "button";
      mark.tabIndex = -1;
      mark.title = t("matches.line", { line });
      mark.style.top = ((line - 0.5) / doc.lines) * 100 + "%";
      mark.onclick = () => this.go(index);
      ticks.append(mark);
      const nextLine = line + stride;
      if (nextLine > doc.lines) break;
      i = lowerBound(this.offsets, doc.line(nextLine).from);
    }
    this.rail.replaceChildren(ticks);
  }

  private paint() {
    if (!this.count) {
      this.decorations = Decoration.none;
      return;
    }
    const { from, to } = this.view.state.selection.main;
    const { offsets, query } = this;
    this.current = lowerBound(offsets, from);
    const marks = [];
    for (const range of this.view.visibleRanges) {
      for (
        let i = lowerBound(offsets, range.from);
        offsets[i] < range.to;
        i++
      ) {
        const pos = offsets[i];
        if (pos + query.length <= from || pos >= to)
          marks.push(highlight.range(pos, pos + query.length));
      }
    }
    this.decorations = Decoration.set(marks);
    const line = this.view.state.doc.lineAt(from).number;
    const at = ((line - 0.5) / this.view.state.doc.lines) * 100;
    this.rail.style.setProperty("--current-line", at + "%");
  }

  get count() {
    return this.offsets.length;
  }

  next(direction: 1 | -1) {
    this.go((this.current + direction + this.count) % this.count);
  }

  private go(index: number) {
    const anchor = this.offsets[index];
    const head = anchor + this.query.length;
    this.view.dispatch({
      selection: { anchor, head },
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
    this.view.focus();
  }
}

export const selectionOverview = ViewPlugin.fromClass(SelectionOverview, {
  decorations: (plugin) => plugin.decorations,
});
