import {
  api,
  FILE_LIST_LIMIT,
  type SearchFile,
  type SearchLine,
  type SearchQuery,
  type SearchResults,
} from "./api";
import { button, el, icon } from "./dom";
import { currentLocale, t, type MessageKey } from "./i18n";
import { fileIcon } from "./tree";

/** How long typing pauses before the search runs, as in VS Code. */
const DEBOUNCE = 300;
const isMac = navigator.platform.includes("Mac");

type Option = "caseSensitive" | "wholeWord" | "regex";
/** The switches beside the box, and the letter that flips each with ⌥⌘ (Alt), as in VS Code. */
const OPTIONS: {
  option: Option;
  id: string;
  letter: string;
  label: MessageKey;
}[] = [
  {
    option: "caseSensitive",
    id: "search-case",
    letter: "C",
    label: "search.case",
  },
  { option: "wholeWord", id: "search-word", letter: "W", label: "search.word" },
  { option: "regex", id: "search-regex", letter: "R", label: "search.regex" },
];

export interface SearchHost {
  root(): string | undefined;
  /**
   * Opens a result: the file's text at `line`, with `from`–`to` of it selected. `focus` moves
   * the focus there; otherwise it comes back to the results.
   */
  open(
    path: string,
    line: number,
    from: number,
    to: number,
    focus: boolean,
  ): Promise<unknown>;
}

/** A row that can be chosen: a file, or one of its lines. */
interface Row {
  file: SearchFile;
  line?: SearchLine;
  element: HTMLElement;
}

/** Text that a regular expression matches as it is. */
function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const count = (n: number) => n.toLocaleString(currentLocale());

/**
 * ⇧⌘F / Ctrl+Shift+F: finds text in every file of the project. The box and its switches
 * sit at the top of the sidebar, the lines found below it, by file.
 */
export class ProjectSearch {
  readonly input = el<HTMLInputElement>("search-input");
  readonly list = el("search-results");
  private readonly summary = el("search-summary");
  private readonly options: Record<Option, boolean> = {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  };
  private results?: SearchResults;
  private failure = "";
  /** The project and query that the results (or the failure) are for. */
  private shown = "";
  private searching = false;
  /** Bumped by each search, so that an older one's results are dropped. */
  private searchId = 0;
  private timer = 0;
  /** Files whose lines are folded away. */
  private readonly collapsed = new Set<string>();
  private rows: Row[] = [];
  /** The chosen row, kept when the list is drawn again: its file, and its line if any. */
  private selected = "";

  constructor(private readonly host: SearchHost) {
    this.input.oninput = (event) => {
      // Not the letters typed to pick a Chinese character; the character chosen.
      if (!(event as InputEvent).isComposing) this.schedule();
    };
    this.input.addEventListener("compositionend", () => this.schedule());
    this.input.onkeydown = (event) => this.inputKey(event);
    for (const { option, id } of OPTIONS)
      button(id).onclick = () => this.flip(option);
    this.list.onkeydown = (event) => this.listKey(event);
    this.list.onclick = (event) => {
      const row = (event.target as Element).closest<HTMLElement>("[data-row]");
      if (row) this.choose(Number(row.dataset.row), true);
    };
    this.localize();
  }

  /** Tooltips that name the shortcut, and the summary, in the interface language. */
  localize() {
    for (const { option, id, letter, label } of OPTIONS) {
      const text = t(label, { key: (isMac ? "⌥⌘" : "Alt+") + letter });
      const toggle = button(id);
      toggle.title = text;
      toggle.setAttribute("aria-label", text);
      toggle.setAttribute("aria-pressed", String(this.options[option]));
    }
    this.render();
  }

  /** Puts text chosen in the editor in the box, as what to look for. */
  seed(text: string) {
    this.input.value = this.options.regex ? escapeRegex(text) : text;
  }

  focus() {
    this.input.focus();
    this.input.select();
  }

  /** Forgets the results, as for another project; the text in the box stays. */
  reset() {
    this.stop();
    this.results = undefined;
    this.failure = "";
    this.shown = "";
    this.selected = "";
    this.collapsed.clear();
    this.render();
  }

  /** Searches again, since files may have changed while the results were out of sight. */
  refresh() {
    return this.run(true);
  }

  /**
   * Searches for what the box and switches say, unless that is what the results show.
   * Each search stops the one before, in the backend too.
   */
  async run(again = false) {
    clearTimeout(this.timer);
    this.timer = 0;
    const root = this.host.root();
    const query: SearchQuery = { pattern: this.input.value, ...this.options };
    if (!root || !query.pattern) {
      this.reset();
      return;
    }
    const key = JSON.stringify([root, query]);
    if (!again && key === this.shown) return;
    const id = ++this.searchId;
    this.searching = true;
    this.renderSummary();
    let found: SearchResults | null = null;
    let failure = "";
    try {
      found = await api.searchFiles(root, query);
    } catch (error) {
      failure = String(error);
    }
    if (id !== this.searchId) return;
    this.searching = false;
    if (key !== this.shown) this.collapsed.clear();
    this.shown = key;
    this.results = found ?? undefined;
    this.failure = failure;
    this.render();
  }

  /** Ends a search that is waiting or running; its results won't be shown. */
  private stop() {
    clearTimeout(this.timer);
    this.timer = 0;
    ++this.searchId;
    if (!this.searching) return;
    this.searching = false;
    void api.cancelSearch().catch(() => {});
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(
      () => void this.run(),
      this.input.value ? DEBOUNCE : 0,
    );
  }

  private flip(option: Option) {
    this.options[option] = !this.options[option];
    button(OPTIONS.find((each) => each.option === option)!.id).setAttribute(
      "aria-pressed",
      String(this.options[option]),
    );
    void this.run();
  }

  /** ⌥⌘C, ⌥⌘W, ⌥⌘R (Alt+C, W, R): the switches, from the box or the results. */
  private optionKey(event: KeyboardEvent) {
    const chord = isMac
      ? event.metaKey && event.altKey && !event.ctrlKey
      : event.altKey && !event.ctrlKey && !event.metaKey;
    if (!chord || event.shiftKey) return false;
    // By the key, not the character: ⌥ makes "ç" of C on a Mac.
    const found = OPTIONS.find(({ letter }) => event.code === "Key" + letter);
    if (!found) return false;
    event.preventDefault();
    this.flip(found.option);
    return true;
  }

  private inputKey(event: KeyboardEvent) {
    if (this.optionKey(event)) return;
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      void this.run(true);
    } else if (event.key === "ArrowDown" && this.rows.length) {
      event.preventDefault();
      if (this.index < 0) this.selected = rowKey(this.rows[0]);
      this.mark(true);
      this.list.focus();
    }
  }

  private listKey(event: KeyboardEvent) {
    if (this.optionKey(event)) return;
    const index = this.index;
    const row = this.rows[index];
    const go = (to: number) => {
      const next = this.rows[Math.min(Math.max(to, 0), this.rows.length - 1)];
      if (!next) return;
      this.selected = rowKey(next);
      this.mark(true);
    };
    switch (event.key) {
      case "ArrowDown":
        go(index + 1);
        break;
      case "ArrowUp":
        if (index <= 0) this.input.focus();
        else go(index - 1);
        break;
      case "Home":
        go(0);
        break;
      case "End":
        go(this.rows.length - 1);
        break;
      case "ArrowRight":
        if (row && !row.line) {
          if (this.collapsed.has(row.file.path)) this.toggle(row.file.path);
          else go(index + 1);
        }
        break;
      case "ArrowLeft":
        if (row?.line) go(this.rows.findIndex((r) => r.file === row.file));
        else if (row && !this.collapsed.has(row.file.path))
          this.toggle(row.file.path);
        break;
      case "Enter":
        this.choose(index, true);
        break;
      case " ":
        this.choose(index, false);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  /** The chosen row's place in the list, -1 if none is. */
  private get index() {
    return this.rows.findIndex((row) => rowKey(row) === this.selected);
  }

  /** A file row folds or unfolds; a line opens there. */
  private choose(index: number, focus: boolean) {
    const row = this.rows[index];
    if (!row) return;
    this.selected = rowKey(row);
    if (!row.line) {
      this.toggle(row.file.path);
      return;
    }
    this.mark(false);
    const { number, from, to } = row.line;
    void this.host.open(row.file.path, number, from, to, focus).then(() => {
      if (!focus) this.list.focus();
    });
  }

  private toggle(path: string) {
    if (!this.collapsed.delete(path)) this.collapsed.add(path);
    this.renderList();
  }

  private render() {
    this.renderSummary();
    this.renderList();
  }

  private renderSummary() {
    const { results, failure, searching } = this;
    const lines: string[] = [];
    if (!this.input.value) lines.push(t("search.hint"));
    else if (searching) lines.push(t("search.searching"));
    else if (failure) lines.push(failure);
    else if (results && !results.files.length) lines.push(t("search.none"));
    else if (results)
      lines.push(
        t("search.found", {
          count: count(results.matches),
          files: count(results.files.length),
        }),
      );
    if (results && !failure && !searching && this.input.value) {
      if (results.truncated) lines.push(t("search.truncated"));
      if (results.filesTruncated)
        lines.push(
          t("search.filesTruncated", { count: count(FILE_LIST_LIMIT) }),
        );
      if (results.skipped)
        lines.push(t("search.skipped", { count: count(results.skipped) }));
    }
    this.summary.textContent = lines.join("\n");
    this.summary.classList.toggle("failed", !!failure && !searching);
    // The results stay while the next ones are found, faded.
    this.list.classList.toggle("stale", searching);
    this.list.setAttribute("aria-busy", String(searching));
  }

  private renderList() {
    const files = (!this.failure && this.results?.files) || [];
    const rows: Row[] = [];
    const fragment = document.createDocumentFragment();
    for (const file of files) {
      const open = !this.collapsed.has(file.path);
      const header = fileRow(file, open, rows.length);
      rows.push({ file, element: header });
      fragment.append(header);
      if (!open) continue;
      for (const line of file.lines) {
        const element = lineRow(file.path, line, rows.length);
        rows.push({ file, line, element });
        fragment.append(element);
      }
      if (file.more) fragment.append(moreRow(file.more));
    }
    this.rows = rows;
    this.list.replaceChildren(fragment);
    this.mark(false);
  }

  private mark(scroll: boolean) {
    const index = this.index;
    this.rows.forEach((row, i) => {
      row.element.classList.toggle("selected", i === index);
      row.element.setAttribute("aria-selected", String(i === index));
    });
    const row = this.rows[index];
    if (!row) {
      this.list.removeAttribute("aria-activedescendant");
      return;
    }
    this.list.setAttribute("aria-activedescendant", row.element.id);
    if (scroll) row.element.scrollIntoView({ block: "nearest" });
  }
}

function rowKey(row: Row) {
  return row.line ? row.file.path + "\n" + row.line.number : row.file.path;
}

function item(className: string, index: number, path: string) {
  const row = document.createElement("div");
  row.id = "search-row-" + index;
  row.className = className;
  row.dataset.row = String(index);
  row.dataset.path = path;
  row.setAttribute("role", "treeitem");
  return row;
}

function span(className: string, text: string) {
  const node = document.createElement("span");
  node.className = className;
  node.textContent = text;
  return node;
}

/** A file's name, its folder and how many matches it has. */
function fileRow(file: SearchFile, open: boolean, index: number) {
  const row = item("search-file", index, file.path);
  row.draggable = true;
  row.setAttribute("aria-level", "1");
  row.setAttribute("aria-expanded", String(open));
  row.title = file.path;
  const slash = file.path.lastIndexOf("/");
  const name = file.path.slice(slash + 1);
  const matches = span("search-count", count(file.matches));
  matches.setAttribute(
    "aria-label",
    t("search.fileCount", { count: file.matches }),
  );
  row.append(
    icon(open ? "down" : "right"),
    icon(fileIcon(name)),
    span("row-name", name),
    span("row-folder", slash > 0 ? file.path.slice(0, slash) : ""),
    matches,
  );
  return row;
}

/** A line's number and text, with the matches marked. */
function lineRow(path: string, line: SearchLine, index: number) {
  const row = item("search-line", index, path);
  row.setAttribute("aria-level", "2");
  const text = document.createElement("span");
  text.className = "search-text";
  if (line.cutStart) text.append("…");
  let at = 0;
  for (const [from, to] of line.ranges) {
    text.append(line.text.slice(at, from));
    const mark = document.createElement("mark");
    mark.textContent = line.text.slice(from, to);
    text.append(mark);
    at = to;
  }
  text.append(line.text.slice(at));
  if (line.cutEnd) text.append("…");
  row.title = line.text;
  row.append(span("search-number", String(line.number)), text);
  return row;
}

function moreRow(more: number) {
  const row = span("search-more", t("search.more", { count: count(more) }));
  row.setAttribute("role", "none");
  return row;
}
