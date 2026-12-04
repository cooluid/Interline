import type { Change } from "./api";
import { changeLabel } from "./api";
import { t, type MessageKey } from "./i18n";
import { icon, type IconName } from "./dom";
import { describe } from "./languages";
import { imageType } from "./image-view";
import { fileKind } from "./file-info";

interface Node {
  name: string;
  path: string;
  children?: Map<string, Node>;
  /** The children in display order, folders first: sorted when first shown. */
  sorted?: Node[];
  /** Every file at or below this node; collected only where checkboxes need it. */
  files: string[];
}

/** A row as shown: a node at a depth, and its place among its siblings. */
interface Entry {
  node: Node;
  depth: number;
  open: boolean;
  position: number;
  siblings: number;
}

/** Which files are included in the next commit. */
export interface Selection {
  /** Whether the file can be committed at all. */
  allows(path: string): boolean;
  has(path: string): boolean;
  set(paths: string[], included: boolean): void;
}

const refused: Partial<Record<Change["status"], MessageKey>> = {
  U: "tree.refuse.conflict",
  N: "tree.refuse.nested",
};

export interface TreeOptions {
  paths: string[];
  changes: Record<string, Change>;
  current: string;
  /** Whether directories start expanded. */
  defaultOpen: boolean;
  /** Directories whose open state is the opposite of `defaultOpen`. */
  toggled: Set<string>;
  /** Shows a checkbox per row when set. */
  selection?: Selection;
  /** Shows the checkboxes without letting them change. */
  locked?: boolean;
  /** One row per file, with its folder beside the name, instead of a tree. */
  flat?: boolean;
  select(path: string): void;
  toggle(path: string): void;
}

/** The height of `.tree-row` in style.css: rows are placed by it. */
const ROW_HEIGHT = 29;
/** Rows kept above and below the visible ones, so scrolling rarely shows a gap. */
const OVERSCAN = 20;
/** Trees kept for reuse, one or two per scope. */
const MODELS_KEPT = 4;
/** Rows drawn while the list has no height yet. */
const FALLBACK_ROWS = 60;

const collator = new Intl.Collator(undefined, { numeric: true });

function build(paths: string[], collectFiles: boolean) {
  const root: Node = { name: "", path: "", children: new Map(), files: [] };
  for (const path of paths) {
    let parent = root;
    let start = 0;
    for (;;) {
      const slash = path.indexOf("/", start);
      const last = slash < 0;
      const name = last ? path.slice(start) : path.slice(start, slash);
      let node = parent.children!.get(name);
      if (!node) {
        node = {
          name,
          path: last ? path : path.slice(0, slash),
          children: last ? undefined : new Map(),
          files: [],
        };
        parent.children!.set(name, node);
      }
      if (collectFiles || last) node.files.push(path);
      if (last) break;
      parent = node;
      start = slash + 1;
    }
  }
  return root;
}

function sortedChildren(node: Node) {
  return (node.sorted ??= [...node.children!.values()].sort(
    (a, b) =>
      Number(!!b.children) - Number(!!a.children) ||
      collator.compare(a.name, b.name),
  ));
}

const CONFIG = /^(YAML|TOML|Properties files|XML|Dockerfile|Nginx|CMake)$/;
const kinds = new Map<string, IconName>();

/** An icon for the file's kind, judged by the same language lookup as highlighting. */
export function fileIcon(name: string): IconName {
  let kind = kinds.get(name);
  if (kind) return kind;
  const language = describe(name)?.name;
  if (imageType(name)) kind = "image";
  else if (fileKind(name)) kind = fileKind(name)!.icon;
  else if (!language || language === "Markdown") kind = "text";
  else if (language === "JSON") kind = "json";
  else if (/^(CSS|SCSS|Sass|LESS)$/.test(language)) kind = "braces";
  else if (CONFIG.test(language)) kind = "config";
  else kind = "script";
  kinds.set(name, kind);
  return kind;
}

function checkbox(node: Node, options: TreeOptions, selection: Selection) {
  const box = document.createElement("input");
  box.type = "checkbox";
  box.className = "tree-check";
  // Rows stay the only tab stop; Space on a row toggles its checkbox.
  box.tabIndex = -1;
  const eligible = node.files.filter((path) => selection.allows(path));
  const included = eligible.filter((path) => selection.has(path)).length;
  box.checked = eligible.length > 0 && included === eligible.length;
  box.indeterminate = included > 0 && !box.checked;
  box.disabled = !!options.locked || !eligible.length;
  if (!eligible.length) {
    const status = options.changes[node.path]?.status;
    box.title = t((status && refused[status]) || "tree.refuse.none");
  }
  box.setAttribute("aria-label", t("tree.include", { path: node.path }));
  box.onchange = () => selection.set(eligible, box.checked);
  return box;
}

function row(entry: Entry, options: TreeOptions) {
  const { node, depth, open } = entry;
  const item = document.createElement("button");
  item.type = "button";
  item.className = "tree-row";
  item.dataset.path = node.path;
  item.title = node.path;
  item.style.setProperty("--depth", String(depth));
  item.setAttribute("role", "treeitem");
  item.setAttribute("aria-level", String(depth + 1));
  // Only the rows in view exist, so each says where it stands among its siblings.
  item.setAttribute("aria-posinset", String(entry.position));
  item.setAttribute("aria-setsize", String(entry.siblings));
  if (node.children) {
    item.classList.add("directory");
    item.setAttribute("aria-expanded", String(open));
    item.append(
      icon(open ? "down" : "right"),
      icon(open ? "folder-open" : "folder"),
    );
  } else {
    const spacer = document.createElement("i");
    spacer.className = "indent-spacer";
    const nested = options.changes[node.path]?.status === "N";
    item.append(spacer, icon(nested ? "folder" : fileIcon(node.name)));
    const selected = node.path === options.current;
    item.classList.toggle("selected", selected);
    item.setAttribute("aria-selected", String(selected));
  }
  const name = document.createElement("span");
  name.className = "row-name";
  name.textContent = node.name;
  item.append(name);
  const folder = node.path.slice(0, Math.max(node.path.lastIndexOf("/"), 0));
  if (options.flat && folder) {
    const hint = document.createElement("span");
    hint.className = "row-folder";
    hint.textContent = folder;
    item.append(hint);
  }
  const change = options.changes[node.path];
  if (!node.children && change) {
    const badge = document.createElement("span");
    badge.className = "tree-badge b-" + change.status;
    badge.textContent = change.status;
    badge.title = changeLabel(change.status);
    item.append(badge);
  }
  item.onclick = () =>
    node.children ? options.toggle(node.path) : options.select(node.path);
  if (!options.selection) return item;
  const wrapper = document.createElement("div");
  wrapper.className = "tree-item";
  wrapper.setAttribute("role", "none");
  wrapper.append(checkbox(node, options, options.selection), item);
  return wrapper;
}

function samePaths(a: string[], b: string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The sidebar's file list. Only the rows in view, and a margin around them, are in the
 * page, so tens of thousands of files, or a folder of thousands, list as fast as a few.
 * The tree is built again only when the paths change.
 */
export class FileTree {
  private options?: TreeOptions;
  /** Trees built lately, newest first: switching between the changes and all files reuses them. */
  private models: {
    paths: string[];
    flat: boolean;
    collectFiles: boolean;
    root?: Node;
    flatNodes?: Node[];
  }[] = [];
  private entries: Entry[] = [];
  private index = new Map<string, number>();
  /** The rows in the page, by path. All of them are replaced when the options change. */
  private readonly rows = new Map<string, HTMLElement>();
  private frame = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly scroller: HTMLElement,
  ) {
    scroller.addEventListener("scroll", () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(scroller);
  }

  render(options: TreeOptions) {
    const focused = this.focusedPath();
    this.options = options;
    this.entries = this.list(options);
    this.index = new Map(
      this.entries.map((entry, index) => [entry.node.path, index]),
    );
    this.container.style.height = this.entries.length * ROW_HEIGHT + "px";
    this.rows.clear();
    this.container.replaceChildren();
    this.paint(focused);
    if (focused) this.focus(focused, true);
  }

  /** Moves keyboard focus to a row, scrolling it into view unless `preventScroll`. */
  focus(path: string, preventScroll = false) {
    if (!preventScroll) this.scrollTo(path);
    this.paint(path);
    this.button(path)?.focus({ preventScroll: true });
  }

  /** Scrolls the list just enough to show a row. */
  scrollTo(path: string) {
    const index = this.index.get(path);
    if (index === undefined) return;
    const top = this.container.offsetTop + index * ROW_HEIGHT;
    const { scrollTop, clientHeight } = this.scroller;
    if (top < scrollTop) this.scroller.scrollTop = top;
    else if (top + ROW_HEIGHT > scrollTop + clientHeight)
      this.scroller.scrollTop = top + ROW_HEIGHT - clientHeight;
    this.paint(path);
  }

  /** Arrow-key navigation; `preview` is called for files reached with Up/Down. */
  navigate(event: KeyboardEvent, preview: (path: string) => void) {
    const current = (event.target as HTMLElement).closest<HTMLButtonElement>(
      ".tree-row",
    );
    if (!current) return;
    const index = this.index.get(current.dataset.path!);
    if (index === undefined) return;
    const expanded = current.getAttribute("aria-expanded");
    const check = current.parentElement?.querySelector<HTMLInputElement>(
      ":scope > .tree-check",
    );
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        this.entries[
          Math.max(0, Math.min(this.entries.length - 1, index + step))
        ].node;
      this.focus(next.path);
      if (!next.children) preview(next.path);
    } else if (
      (event.key === "ArrowRight" && expanded === "false") ||
      (event.key === "ArrowLeft" && expanded === "true")
    ) {
      current.click();
    } else if (event.key === " " && check && !check.disabled) {
      check.click();
    } else {
      return;
    }
    event.preventDefault();
  }

  private button(path: string) {
    const element = this.rows.get(path);
    return element?.classList.contains("tree-row")
      ? element
      : element?.querySelector<HTMLElement>(".tree-row");
  }

  private focusedPath() {
    const active = document.activeElement;
    return active instanceof HTMLElement && this.container.contains(active)
      ? active.closest<HTMLElement>(".tree-row")?.dataset.path
      : undefined;
  }

  /** The rows in display order: the flat list, or the folders open per the options. */
  private list(options: TreeOptions): Entry[] {
    const flat = !!options.flat;
    const collectFiles = !!options.selection;
    let model = this.models.find(
      (kept) =>
        kept.flat === flat &&
        kept.collectFiles === collectFiles &&
        samePaths(kept.paths, options.paths),
    );
    if (!model) {
      model = { paths: options.paths, flat, collectFiles };
      this.models = [model, ...this.models].slice(0, MODELS_KEPT);
    }
    if (flat) {
      const nodes = (model.flatNodes ??= [...options.paths]
        .sort(collator.compare)
        .map((path) => ({
          name: path.slice(path.lastIndexOf("/") + 1),
          path,
          files: [path],
        })));
      return nodes.map((node, index) => ({
        node,
        depth: 0,
        open: false,
        position: index + 1,
        siblings: nodes.length,
      }));
    }
    const entries: Entry[] = [];
    const walk = (parent: Node, depth: number) => {
      const children = sortedChildren(parent);
      children.forEach((node, index) => {
        const open =
          !!node.children &&
          options.defaultOpen !== options.toggled.has(node.path);
        entries.push({
          node,
          depth,
          open,
          position: index + 1,
          siblings: children.length,
        });
        if (open) walk(node, depth + 1);
      });
    };
    walk((model.root ??= build(options.paths, collectFiles)), 0);
    return entries;
  }

  private schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint(this.focusedPath());
    });
  }

  /** The rows to have in the page at the current scroll position. */
  private range() {
    const { scrollTop, clientHeight } = this.scroller;
    const top = Math.max(0, scrollTop - this.container.offsetTop);
    const firstShown = Math.floor(top / ROW_HEIGHT);
    const shown = clientHeight
      ? Math.ceil(clientHeight / ROW_HEIGHT) + 1
      : FALLBACK_ROWS;
    return {
      first: Math.max(0, firstShown - OVERSCAN),
      last: Math.min(this.entries.length, firstShown + shown + OVERSCAN),
    };
  }

  /**
   * Puts the rows in range into the page, reusing those already there. The row at `keep`
   * stays wherever it is, so the focused row keeps focus while scrolled away.
   */
  private paint(keep?: string) {
    const options = this.options;
    if (!options) return;
    const { first, last } = this.range();
    const kept = keep === undefined ? undefined : this.index.get(keep);
    const wanted: number[] = [];
    if (kept !== undefined && kept < first) wanted.push(kept);
    for (let i = first; i < last; i++) wanted.push(i);
    if (kept !== undefined && kept >= last) wanted.push(kept);
    const paths = new Set(wanted.map((i) => this.entries[i].node.path));
    for (const [path, element] of this.rows)
      if (!paths.has(path)) {
        element.remove();
        this.rows.delete(path);
      }
    // The rows left are in order, so new rows only go in between them; the focused row
    // never moves, and keeps focus.
    let cursor = this.container.firstElementChild;
    for (const i of wanted) {
      const entry = this.entries[i];
      let element = this.rows.get(entry.node.path);
      if (!element) {
        element = row(entry, options);
        element.style.top = i * ROW_HEIGHT + "px";
        this.rows.set(entry.node.path, element);
      }
      if (element === cursor) cursor = cursor.nextElementSibling;
      else this.container.insertBefore(element, cursor);
    }
  }
}
