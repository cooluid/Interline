import type { Change, Vcs } from "./api";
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
  /** The project's version control, which says what a nested repository is. */
  vcs?: Vcs | null;
  svnRoots?: string[];
  /** One row per file, with its folder beside the name, instead of a tree. */
  flat?: boolean;
  draggable?: boolean;
  select(path: string): void;
  toggle(path: string): void;
}

/**
 * A name being typed for a new file, in a row of its own: under the folder it goes in, or
 * in the flat list, which has no folders, under the row it was asked for from.
 */
export interface NameEntry {
  /** The folder the file goes in: "" for the top of the project. */
  folder: string;
  /** The row it was asked for from, if any: the flat list shows it there, and Escape goes back. */
  from: string;
  /** Why the name can't be used, if it can't. */
  check(name: string): string | undefined;
  /** Makes the file; a failure's message shows under the name, left to be put right. */
  make(name: string): Promise<void>;
  /** The row is gone, after the file was made or the naming given up. */
  closed(made: boolean): void;
}

/** The name row as shown, while one is. */
interface Naming {
  entry: NameEntry;
  node: Node;
  element: HTMLElement;
  input: HTMLInputElement;
  message: HTMLElement;
  /** The folder, for when the row is not under it. */
  hint: HTMLElement;
  making: boolean;
}

/** The key of the name row, which no file can have. */
const NAMING = "\0naming";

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
      // A diff may contain both a file and the old directory it replaced.
      // Keep both rows addressable, whichever path arrives first.
      const key = last ? name : name + "/";
      const siblings = parent.children!;
      let node = siblings.get(key);
      if (!node) {
        node = {
          name,
          path: last ? path : path.slice(0, slash),
          children: last ? undefined : new Map(),
          files: [],
        };
        siblings.set(key, node);
        const directory = last ? siblings.get(name + "/") : node;
        if (directory && siblings.has(name)) directory.path += "/";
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

export function fileIcon(name: string): IconName {
  let kind = kinds.get(name);
  if (kind) return kind;
  const language = describe(name)?.name;
  const binary = fileKind(name);
  if (imageType(name)) kind = "image";
  else if (binary) kind = binary.icon;
  else if (/\.(tres|res)$/i.test(name)) kind = "resource";
  else if (/\.(tscn|scn)$/i.test(name)) kind = "scene";
  else if (/\.(gd|gdshader)$/i.test(name)) kind = "script";
  else if (/\.(import|godot|uid)$/i.test(name)) kind = "config";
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
  const change = options.changes[node.path];
  if (!eligible.length) {
    const refusal =
      change?.status === "N" && options.vcs === "svn"
        ? "tree.refuse.nested.svn"
        : change?.group
          ? "tree.refuse.conflict"
          : change?.status === "U" && options.vcs === "svn"
            ? "svn.conflict"
            : change && refused[change.status];
    box.title = t(refusal || "tree.refuse.none");
  } else if (change?.group) {
    box.title = t("tree.group", { folder: change.group });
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
    item.append(
      spacer,
      icon(
        nested
          ? "folder"
          : node.path.endsWith("/")
            ? "config"
            : fileIcon(node.name),
      ),
    );
    const selected = node.path === options.current;
    item.classList.toggle("selected", selected);
    item.setAttribute("aria-selected", String(selected));
  }
  const name = document.createElement("span");
  name.className = "row-name";
  name.textContent =
    !node.children && node.path.endsWith("/") ? t("svn.properties") : node.name;
  item.append(name);
  const folder = node.path.slice(0, Math.max(node.path.lastIndexOf("/"), 0));
  if (options.flat && folder) {
    const hint = document.createElement("span");
    hint.className = "row-folder";
    const path = document.createElement("bdi");
    path.dir = "ltr";
    path.textContent = folder;
    hint.append(path);
    item.append(hint);
  }
  if (node.children && depth === 0 && options.svnRoots?.includes(node.path)) {
    const badge = document.createElement("span");
    badge.className = "tree-badge b-A";
    badge.textContent = "SVN";
    item.dataset.workingCopy = "true";
    item.title = node.path + "\n" + t("svn.folderHint");
    item.append(badge);
  }
  const change = options.changes[node.path];
  if (
    options.draggable &&
    !node.children &&
    !node.path.endsWith("/") &&
    change?.status !== "D" &&
    change?.status !== "N"
  )
    item.draggable = true;
  if (!node.children && change) {
    const badge = document.createElement("span");
    badge.className = "tree-badge b-" + change.status;
    badge.textContent = change.unversioned ? "?" : change.status;
    badge.title = change.unversioned
      ? t("change.unversionedHint")
      : changeLabel(change.status);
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
  private naming?: Naming;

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
    this.container.classList.toggle("flat", !!options.flat);
    this.entries = this.list(options);
    this.index = new Map(
      this.entries.map((entry, index) => [entry.node.path, index]),
    );
    this.container.style.height = this.entries.length * ROW_HEIGHT + "px";
    // The name row stays in the page, so a name being typed, in an input method too, goes on.
    const kept = this.naming?.element;
    for (const element of this.rows.values())
      if (element !== kept) element.remove();
    this.rows.clear();
    if (kept?.isConnected) this.rows.set(NAMING, kept);
    this.paint(focused);
    if (focused) this.focus(focused, true);
  }

  /** Shows a row to type a new file's name in, in place of any such row already shown. */
  startNaming(entry: NameEntry) {
    this.stopNaming(false);
    const element = document.createElement("div");
    element.className = "tree-naming";
    element.dataset.path = NAMING;
    element.setAttribute("role", "none");
    const spacer = document.createElement("i");
    spacer.className = "indent-spacer";
    const input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.setAttribute("autocorrect", "off");
    input.setAttribute("aria-label", t("tree.newFile"));
    const hint = document.createElement("span");
    hint.className = "row-folder";
    const message = document.createElement("div");
    message.className = "tree-naming-message";
    message.id = "tree-naming-message";
    message.setAttribute("role", "alert");
    message.hidden = true;
    input.setAttribute("aria-describedby", message.id);
    element.append(spacer, icon(fileIcon("")), input, hint, message);
    const naming: Naming = {
      entry,
      node: { name: "", path: NAMING, files: [] },
      element,
      input,
      message,
      hint,
      making: false,
    };
    this.naming = naming;

    const show = (problem: string | undefined) => {
      message.textContent = problem ?? "";
      message.hidden = !problem;
      input.setAttribute("aria-invalid", String(!!problem));
    };
    input.oninput = () => {
      const name = input.value.trim();
      element.querySelector("svg")!.replaceWith(icon(fileIcon(name)));
      show(name ? entry.check(name) : undefined);
    };
    input.onkeydown = (event) => {
      // Enter and Escape belong to an input method while it composes.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.stopNaming(false);
        if (this.index.has(entry.from)) this.focus(entry.from);
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        void submit();
      }
    };
    const submit = async () => {
      if (naming.making) return;
      const name = input.value.trim();
      if (!name) return this.stopNaming(false);
      const problem = entry.check(name);
      if (problem) return show(problem);
      naming.making = true;
      // Read-only rather than disabled, so that it keeps focus.
      input.readOnly = true;
      try {
        await entry.make(name);
      } catch (error) {
        if (this.naming !== naming) return;
        naming.making = false;
        input.readOnly = false;
        show(error instanceof Error ? error.message : String(error));
        input.focus();
        return;
      }
      if (this.naming === naming) this.stopNaming(true);
    };
    // Clicking elsewhere gives the name up. Drawing the tree again takes focus away only
    // for a moment, and the window losing focus leaves it where it is.
    input.onblur = () =>
      setTimeout(() => {
        if (
          this.naming === naming &&
          !naming.making &&
          document.activeElement !== input
        )
          this.stopNaming(false);
      });

    if (this.options) this.render(this.options);
    this.focus(NAMING);
  }

  /** Takes the name row away, if one is shown. */
  stopNaming(made: boolean) {
    const naming = this.naming;
    if (!naming) return;
    this.naming = undefined;
    naming.element.remove();
    this.rows.delete(NAMING);
    if (this.options) this.render(this.options);
    naming.entry.closed(made);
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
      const at = (i: number) =>
        this.entries[Math.max(0, Math.min(this.entries.length - 1, i))].node;
      let next = at(index + step);
      // The name row is no file: the keys pass over it.
      if (next === this.naming?.node) next = at(index + 2 * step);
      if (next !== this.naming?.node) {
        this.focus(next.path);
        if (!next.children) preview(next.path);
      }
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
    if (path === NAMING) return this.naming?.input;
    const element = this.rows.get(path);
    return element?.classList.contains("tree-row")
      ? element
      : element?.querySelector<HTMLElement>(".tree-row");
  }

  private focusedPath() {
    const active = document.activeElement;
    return active instanceof HTMLElement && this.container.contains(active)
      ? active.closest<HTMLElement>(".tree-row, .tree-naming")?.dataset.path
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
      return this.withNaming(
        nodes.map((node, index) => ({
          node,
          depth: 0,
          open: false,
          position: index + 1,
          siblings: nodes.length,
        })),
        options,
      );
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
    return this.withNaming(entries, options);
  }

  /**
   * Puts the name row in: first in its folder, or in the flat list under the row it was
   * asked for from. A row away from its folder names the folder, as the flat list does.
   */
  private withNaming(entries: Entry[], options: TreeOptions) {
    const naming = this.naming;
    if (!naming) return entries;
    const flat = !!options.flat;
    const { folder, from } = naming.entry;
    let index = 0;
    let depth = 0;
    let under = !folder;
    if (flat) {
      index = entries.findIndex((entry) => entry.node.path === from) + 1;
    } else if (folder) {
      const parent = entries.findIndex(
        (entry) => entry.node.path === folder && entry.node.children,
      );
      if (parent >= 0) {
        index = parent + 1;
        depth = entries[parent].depth + 1;
        under = true;
      }
    }
    naming.hint.textContent = under ? "" : folder;
    naming.hint.hidden = under;
    naming.element.style.setProperty("--depth", String(depth));
    // In line with the rows beside checkboxes.
    naming.element.classList.toggle("beside-checks", !!options.selection);
    entries.splice(index, 0, {
      node: naming.node,
      depth,
      open: false,
      position: 0,
      siblings: 0,
    });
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
        element =
          entry.node === this.naming?.node
            ? this.naming.element
            : row(entry, options);
        element.style.top = i * ROW_HEIGHT + "px";
        this.rows.set(entry.node.path, element);
      } else if (element === this.naming?.element) {
        // Kept when the tree is drawn again, so it may have moved.
        element.style.top = i * ROW_HEIGHT + "px";
      }
      if (element === cursor) cursor = cursor.nextElementSibling;
      else this.container.insertBefore(element, cursor);
    }
  }
}
