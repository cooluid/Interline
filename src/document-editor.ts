import { isolateHistory } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { formatSource } from "./format";
import { EditorView } from "@codemirror/view";
import {
  EditorSelection,
  Text,
  Transaction,
  type EditorState,
  type Extension,
} from "@codemirror/state";
import { selectionOverview, matchesReady } from "./selection-overview";
import { setBase } from "./change-markers";
import {
  comparisonState,
  editableState,
  goToChange,
  openSearch,
  settingsEffects,
  settingsVersion,
} from "./editor";

export type DocumentMode = "edit" | "diff";

/** Replaces the view's state without running measure requests left by the previous state. */
function replaceState(view: EditorView, state: EditorState) {
  // @codemirror/view 6.44.2 keeps those requests, which can restart measurement forever on
  // WebKit. This is the one-line fix upstream released in 6.44.3.
  (view as unknown as { measureRequests: unknown[] }).measureRequests = [];
  view.setState(state);
}

type Page = {
  state: EditorState;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
  /** The `settingsVersion` the state was last brought up to date with. */
  version: number;
};

export class DocumentEditor {
  private readonly view: EditorView;
  private readonly extensions: Extension;
  private content: Page;
  private comparison?: Page & { base: string | null };
  private active: Page;
  private serialized?: string;
  private saved: Text;
  dirty = false;
  /** The committed text; null where there is none, as in a folder that isn't a repository. */
  private base: string | null;
  /** The match a search result selected, while it stays selected. */
  private revealed?: { anchor: number; head: number };

  constructor(
    parent: HTMLElement,
    languageExtensions: Extension,
    text: string,
    mode: DocumentMode,
    base: string | null,
    onUpdate: () => void,
  ) {
    this.extensions = [
      languageExtensions,
      EditorView.updateListener.of((update) => {
        this.active.state = update.state;
        if (update.docChanged) {
          this.dirty = !update.state.doc.eq(this.saved);
          this.serialized = undefined;
          this.comparison = undefined;
        }
        if (
          update.docChanged ||
          update.selectionSet ||
          update.transactions.some((tr) =>
            tr.effects.some((e) => e.is(matchesReady)),
          )
        )
          onUpdate();
      }),
    ];
    this.serialized = text;
    this.base = base;
    this.content = {
      state: editableState(text, base, this.extensions, selectionOverview),
      version: settingsVersion(),
    };
    this.saved = this.content.state.doc;
    this.active = this.page(mode);
    this.view = new EditorView({ parent, state: this.active.state });
  }

  get mode(): DocumentMode {
    return this.active === this.content ? "edit" : "diff";
  }
  get document() {
    return this.content.state.doc;
  }
  /** Saving is asynchronous. Input since the save started is still a draft. */
  markSaved(document: Text) {
    this.saved = document;
    this.dirty = !this.document.eq(document);
  }
  get text(): string {
    return (this.serialized ??= this.content.state.sliceDoc());
  }
  get matches() {
    return this.view.plugin(selectionOverview);
  }
  get cursor() {
    const { doc, selection } = this.active.state;
    const line = doc.lineAt(selection.main.head);
    return {
      line: line.number,
      column: selection.main.head - line.from + 1,
      selections: selection.ranges.length,
    };
  }

  private page(mode: DocumentMode): Page {
    if (mode === "edit") return this.content;
    const { base } = this;
    if (!this.comparison || this.comparison.base !== base) {
      this.comparison = {
        base,
        version: settingsVersion(),
        state: comparisonState(
          this.content.state.doc,
          base ?? "",
          this.extensions,
        ),
      };
    }
    return this.comparison;
  }

  /** A new committed text: the editing view marks the lines that differ from it instead. */
  private setBase(base: string | null) {
    if (base === this.base) return;
    this.base = base;
    const effects = setBase.of(base);
    if (this.active === this.content) this.view.dispatch({ effects });
    else this.content.state = this.content.state.update({ effects }).state;
  }

  show(mode: DocumentMode, base: string | null) {
    this.setBase(base);
    const next = this.page(mode);
    if (next === this.active) return;
    // Settings may have changed while this page was hidden.
    this.refresh(next);
    this.active.scroll = this.view.scrollSnapshot();
    const scroll = next.scroll ?? this.active.scroll;
    // First visit follows the current line. Later visits resume that page's own selection.
    if (!next.scroll) {
      next.state = next.state.update({
        selection: this.active.state.selection,
        annotations: Transaction.addToHistory.of(false),
      }).state;
    }
    this.active = next;
    replaceState(this.view, next.state);
    this.view.dispatch({ effects: scroll });
  }

  replaceFromDisk(text: string, mode: DocumentMode, base: string | null) {
    const { anchor, head } = this.active.state.selection.main;
    const { scrollLeft, scrollTop } = this.view.scrollDOM;
    this.comparison = undefined;
    this.serialized = text;
    this.base = base;
    this.content = {
      state: editableState(text, base, this.extensions, selectionOverview),
      version: settingsVersion(),
    };
    this.markSaved(this.content.state.doc);
    this.active = this.page(mode);
    const length = this.active.state.doc.length;
    this.active.state = this.active.state.update({
      selection: EditorSelection.range(
        Math.min(anchor, length),
        Math.min(head, length),
      ),
      annotations: Transaction.addToHistory.of(false),
    }).state;
    replaceState(this.view, this.active.state);
    this.view.scrollDOM.scrollTo(scrollLeft, scrollTop);
  }

  /** Work in CodeMirror offsets (one unit per newline). The editor's existing
   * line separator and the session's encoding are applied only when saving. */
  async format(filepath: string, parser: string, signal: AbortSignal) {
    this.view.focus();
    const state = this.content.state;
    const indent = state.facet(indentUnit);
    const source = state.doc.toString();
    const result = await formatSource(
      {
        filepath,
        parser,
        source,
        cursorOffset: state.selection.main.head,
        useTabs: indent === "\t",
        tabWidth: indent === "\t" ? state.tabSize : indent.length,
      },
      signal,
    );
    if (
      !result ||
      signal.aborted ||
      this.mode !== "edit" ||
      this.content.state.doc !== state.doc
    )
      return;
    if (result.formatted !== source) {
      this.view.dispatch({
        changes: {
          from: 0,
          to: state.doc.length,
          insert: Text.of(result.formatted.split("\n")),
        },
        selection: EditorSelection.cursor(result.cursorOffset),
        annotations: isolateHistory.of("full"),
        userEvent: "input.format",
        scrollIntoView: true,
      });
    }
  }

  /** Applies changed settings to what is on screen; hidden pages follow when shown. */
  applySettings() {
    if (this.active.version !== settingsVersion()) {
      this.view.dispatch({ effects: settingsEffects(this.active.state.doc) });
      this.active.version = settingsVersion();
    }
    // A new font size changes line heights and character widths.
    this.view.requestMeasure();
  }

  private refresh(page: Page) {
    if (page.version === settingsVersion()) return;
    page.state = page.state.update({
      effects: settingsEffects(page.state.doc),
    }).state;
    page.version = settingsVersion();
  }

  /**
   * Selects `from`–`to` (UTF-16 code units) on line `number`, counted from 1, and scrolls it
   * to the middle. The file may have changed since it was searched, so both are kept inside it.
   */
  reveal(number: number, from: number, to: number) {
    const { doc } = this.view.state;
    const line = doc.line(Math.min(Math.max(number, 1), doc.lines));
    const anchor = line.from + Math.min(from, line.length);
    const head = line.from + Math.min(Math.max(to, from), line.length);
    this.revealed = { anchor, head };
    this.view.dispatch({
      selection: EditorSelection.range(anchor, head),
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
  }

  /**
   * What ⇧⌘F looks for: the selected text, when it is part of one line. Not the match that a
   * search result selected, which would replace an expression with what it found.
   */
  get searchSeed() {
    const { main } = this.active.state.selection;
    const revealed = this.revealed;
    if (
      main.empty ||
      (revealed?.anchor === main.anchor && revealed.head === main.head)
    )
      return "";
    const text = this.active.state.sliceDoc(main.from, main.to);
    return text.includes("\n") || text.length > 200 ? "" : text;
  }

  focus() {
    this.view.focus();
  }
  /** Opens the search panel, as Ctrl+F or ⌘F in the editor would. */
  find() {
    openSearch(this.view);
  }
  /** Moves to the next or previous change, as ⌥F5 and ⇧⌥F5 in the editor would. */
  goToChange(direction: 1 | -1) {
    return goToChange(this.view, direction);
  }
  destroy() {
    this.view.destroy();
  }
}
