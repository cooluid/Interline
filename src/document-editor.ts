import { EditorView } from "@codemirror/view";
import {
  EditorSelection,
  Transaction,
  type EditorState,
  type Extension,
} from "@codemirror/state";
import {
  comparisonState,
  editableState,
  openSearch,
  settingsEffects,
  settingsVersion,
} from "./editor";

export type DocumentMode = "edit" | "diff";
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
  private comparison?: Page & { base: string };
  private active: Page;
  private serialized?: string;

  constructor(
    parent: HTMLElement,
    languageExtensions: Extension,
    text: string,
    mode: DocumentMode,
    base: string,
    onUpdate: () => void,
  ) {
    this.extensions = [
      languageExtensions,
      EditorView.updateListener.of((update) => {
        this.active.state = update.state;
        if (update.docChanged) {
          this.serialized = undefined;
          this.comparison = undefined;
        }
        if (update.docChanged || update.selectionSet) onUpdate();
      }),
    ];
    this.serialized = text;
    this.content = {
      state: editableState(text, this.extensions),
      version: settingsVersion(),
    };
    this.active = this.page(mode, base);
    this.view = new EditorView({ parent, state: this.active.state });
  }

  get mode(): DocumentMode {
    return this.active === this.content ? "edit" : "diff";
  }
  get text(): string {
    return (this.serialized ??= this.content.state.sliceDoc());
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

  private page(mode: DocumentMode, base: string): Page {
    if (mode === "edit") return this.content;
    if (!this.comparison || this.comparison.base !== base) {
      this.comparison = {
        base,
        version: settingsVersion(),
        state: comparisonState(this.content.state.doc, base, this.extensions),
      };
    }
    return this.comparison;
  }

  show(mode: DocumentMode, base: string) {
    const next = this.page(mode, base);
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
    this.view.setState(next.state);
    this.view.dispatch({ effects: scroll });
  }

  replaceFromDisk(text: string, mode: DocumentMode, base: string) {
    const { anchor, head } = this.active.state.selection.main;
    const { scrollLeft, scrollTop } = this.view.scrollDOM;
    this.comparison = undefined;
    this.serialized = text;
    this.content = {
      state: editableState(text, this.extensions),
      version: settingsVersion(),
    };
    this.active = this.page(mode, base);
    const length = this.active.state.doc.length;
    this.active.state = this.active.state.update({
      selection: EditorSelection.range(
        Math.min(anchor, length),
        Math.min(head, length),
      ),
      annotations: Transaction.addToHistory.of(false),
    }).state;
    this.view.setState(this.active.state);
    this.view.scrollDOM.scrollTo(scrollLeft, scrollTop);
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

  focus() {
    this.view.focus();
  }
  /** Opens the search panel, as Ctrl+F or ⌘F in the editor would. */
  find() {
    openSearch(this.view);
  }
  destroy() {
    this.view.destroy();
  }
}
