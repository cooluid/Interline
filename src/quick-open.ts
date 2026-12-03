import {
  changeLabel,
  FILE_LIST_LIMIT,
  type Change,
  type FileListing,
} from "./api";
import { el, icon } from "./dom";
import { currentLocale, t } from "./i18n";
import { rank, type FuzzyMatch } from "./fuzzy";
import { fileIcon } from "./tree";

/** Rows shown at most; VS Code shows a similar handful. */
const LIMIT = 50;

export interface QuickOpenHost {
  root(): string | undefined;
  /** Every file in the project. */
  list(root: string): Promise<FileListing>;
  changes(): Record<string, Change>;
  /** The file open now, left out of the suggestions. */
  current(): string;
  open(path: string): void;
}

/** ⌘P / Ctrl+P: find a file by name and open it, as in VS Code. */
export class QuickOpen {
  private readonly dialog = el<HTMLDialogElement>("quick-open");
  private readonly input = el<HTMLInputElement>("quick-open-input");
  private readonly list = el("quick-open-list");
  private readonly note = el("quick-open-note");
  /** The last file list read, shown at once while a fresh one loads. */
  private listing?: { root: string; files: FileListing; known: Set<string> };
  private loading = false;
  private results: FuzzyMatch[] = [];
  private active = 0;
  private recent: string[] = [];
  private loadId = 0;
  private frame = 0;

  constructor(private readonly host: QuickOpenHost) {
    this.input.oninput = () => {
      this.active = 0;
      // Coalesce fast typing: ranking a very large project takes a moment.
      cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.render();
      });
    };
    this.input.onkeydown = (event) => this.navigate(event);
    // A click on the backdrop lands on the dialog element itself.
    this.dialog.onclick = (event) => {
      if (event.target === this.dialog) this.dialog.close();
    };
    // Keep the focus in the search field while rows are clicked.
    this.list.onmousedown = (event) => event.preventDefault();
  }

  get open() {
    return this.dialog.open;
  }

  /** Forgets the previous project's files and history. */
  reset() {
    this.listing = undefined;
    this.recent = [];
  }

  /** Records a file the user opened, for the suggestions shown before typing. */
  remember(path: string) {
    this.recent = [path, ...this.recent.filter((p) => p !== path)].slice(0, 20);
  }

  show() {
    const root = this.host.root();
    if (!root) return;
    if (this.open) {
      this.move(1);
      return;
    }
    if (this.listing?.root !== root) this.listing = undefined;
    this.input.value = "";
    this.active = 0;
    this.loading = true;
    this.dialog.showModal();
    this.input.focus();
    this.render();
    const id = ++this.loadId;
    this.host.list(root).then(
      (files) => {
        if (id !== this.loadId || this.host.root() !== root) return;
        this.loading = false;
        this.listing = { root, files, known: new Set(files.paths) };
        if (this.open) this.render(true);
      },
      (error) => {
        if (id !== this.loadId) return;
        this.loading = false;
        if (this.open)
          this.render(true, t("quickOpen.failed", { error: String(error) }));
      },
    );
  }

  /** Moves the highlight, wrapping around at either end. */
  move(step: number) {
    if (!this.results.length) return;
    const count = this.results.length;
    this.active = (this.active + step + count) % count;
    this.highlight();
  }

  /** Ranks what was typed right away, so a quick Enter opens the right file. */
  private flush() {
    if (!this.frame) return;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.render();
  }

  private navigate(event: KeyboardEvent) {
    this.flush();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      this.choose(this.active);
    }
  }

  private choose(index: number) {
    const path = this.results[index]?.path;
    if (!path) return;
    this.dialog.close();
    this.host.open(path);
  }

  /** Before typing: recently opened files, then changed ones. */
  private suggestions(): FuzzyMatch[] {
    const current = this.host.current();
    const known = this.listing?.known;
    const seen = new Set<string>();
    const changes = this.host.changes();
    const picks: FuzzyMatch[] = [];
    for (const path of [...this.recent, ...Object.keys(changes)]) {
      if (path === current || seen.has(path)) continue;
      if (known && !known.has(path) && !changes[path]) continue;
      seen.add(path);
      picks.push({ path, score: 0, positions: [] });
    }
    return picks.slice(0, LIMIT);
  }

  /** `keep` holds on to the highlighted file when the list underneath changes. */
  private render(keep = false, failure?: string) {
    const previous = this.results[this.active]?.path;
    const query = this.input.value.trim();
    this.results = query
      ? rank(query, this.listing?.files.paths ?? [], LIMIT)
      : this.suggestions();
    const kept =
      keep && previous
        ? this.results.findIndex((r) => r.path === previous)
        : -1;
    this.active =
      kept >= 0
        ? kept
        : Math.min(this.active, Math.max(0, this.results.length - 1));

    const changes = this.host.changes();
    const rows = this.results.map((match, index) =>
      this.row(match, index, changes[match.path]),
    );
    this.list.replaceChildren(...rows);
    this.note.textContent =
      failure ??
      (this.loading && !this.listing
        ? t("quickOpen.loading")
        : query && !this.results.length
          ? t("quickOpen.none")
          : !query && !this.results.length
            ? t("quickOpen.hint")
            : this.listing?.files.truncated
              ? t("quickOpen.truncated", {
                  count: FILE_LIST_LIMIT.toLocaleString(currentLocale()),
                })
              : "");
    this.note.hidden = !this.note.textContent;
    this.highlight();
  }

  private row(match: FuzzyMatch, index: number, change?: Change) {
    const { path, positions } = match;
    const nameStart = path.lastIndexOf("/") + 1;
    const row = document.createElement("div");
    row.id = "quick-open-" + index;
    row.className = "quick-row";
    row.setAttribute("role", "option");
    row.title = path;
    const name = document.createElement("span");
    name.className = "quick-name";
    name.append(marked(path, nameStart, path.length, positions));
    const folder = document.createElement("span");
    folder.className = "quick-folder";
    folder.append(marked(path, 0, Math.max(0, nameStart - 1), positions));
    row.append(icon(fileIcon(path.slice(nameStart))), name, folder);
    if (change) {
      const badge = document.createElement("span");
      badge.className = "tree-badge b-" + change.status;
      badge.textContent = change.status;
      badge.title = changeLabel(change.status);
      row.append(badge);
    }
    row.onmousemove = () => {
      if (this.active === index) return;
      this.active = index;
      this.highlight(false);
    };
    row.onclick = () => this.choose(index);
    return row;
  }

  private highlight(scroll = true) {
    const rows = this.list.children;
    for (let i = 0; i < rows.length; i++)
      rows[i].setAttribute("aria-selected", String(i === this.active));
    const active = rows[this.active];
    if (active) {
      this.input.setAttribute("aria-activedescendant", active.id);
      if (scroll) active.scrollIntoView({ block: "nearest" });
    } else this.input.removeAttribute("aria-activedescendant");
  }
}

/** `text[from, to)` with the matched characters wrapped in <mark>. */
function marked(text: string, from: number, to: number, positions: number[]) {
  const fragment = document.createDocumentFragment();
  const hits = new Set(positions);
  let plain = "";
  for (let i = from; i < to; i++) {
    if (!hits.has(i)) {
      plain += text[i];
      continue;
    }
    if (plain) fragment.append(plain);
    plain = "";
    const mark = document.createElement("mark");
    mark.textContent = text[i];
    fragment.append(mark);
  }
  if (plain) fragment.append(plain);
  return fragment;
}
