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
  withCurrentWrap,
} from "./editor";

export type DocumentMode = "edit" | "diff";
type Page = {
  state: EditorState;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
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
    this.content = { state: editableState(text, this.extensions) };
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
        state: comparisonState(this.content.state.doc, base, this.extensions),
      };
    }
    return this.comparison;
  }

  show(mode: DocumentMode, base: string) {
    const next = this.page(mode, base);
    if (next === this.active) return;
    // Word wrap may have been switched while this page was hidden.
    next.state = withCurrentWrap(next.state);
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
    this.content = { state: editableState(text, this.extensions) };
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
