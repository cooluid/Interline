import type { Change } from "./api";
import { changeLabel } from "./api";
import { t, type MessageKey } from "./i18n";
import { icon, type IconName } from "./dom";
import { describe } from "./languages";

interface Node {
  name: string;
  path: string;
  children?: Map<string, Node>;
  /** Every file at or below this node. */
  files: string[];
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

function build(paths: string[]) {
  const root = new Map<string, Node>();
  for (const path of paths) {
    const parts = path.split("/");
    let parent = root;
    parts.forEach((name, index) => {
      if (!parent.has(name))
        parent.set(name, {
          name,
          path: parts.slice(0, index + 1).join("/"),
          children: index < parts.length - 1 ? new Map() : undefined,
          files: [],
        });
      const node = parent.get(name)!;
      node.files.push(path);
      if (node.children) parent = node.children;
    });
  }
  return root;
}

const CONFIG = /^(YAML|TOML|Properties files|XML|Dockerfile|Nginx|CMake)$/;

/** An icon for the file's kind, judged by the same language lookup as highlighting. */
export function fileIcon(name: string): IconName {
  const language = describe(name)?.name;
  if (!language || language === "Markdown") return "text";
  if (language === "JSON") return "json";
  if (/^(CSS|SCSS|Sass|LESS)$/.test(language)) return "braces";
  if (CONFIG.test(language)) return "config";
  return "script";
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

function row(node: Node, depth: number, open: boolean, options: TreeOptions) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "tree-row";
  item.dataset.path = node.path;
  item.title = node.path;
  item.style.setProperty("--depth", String(depth));
  item.setAttribute("role", "treeitem");
  item.setAttribute("aria-level", String(depth + 1));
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

export function focusPath(
  container: HTMLElement,
  path: string,
  preventScroll = false,
) {
  container
    .querySelector<HTMLButtonElement>('[data-path="' + CSS.escape(path) + '"]')
    ?.focus({ preventScroll });
}

export function renderTree(container: HTMLElement, options: TreeOptions) {
  const fragment = document.createDocumentFragment();
  function append(nodes: Map<string, Node>, depth: number) {
    const ordered = [...nodes.values()].sort(
      (a, b) =>
        Number(!!b.children) - Number(!!a.children) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
    for (const node of ordered) {
      const open = options.defaultOpen !== options.toggled.has(node.path);
      fragment.append(row(node, depth, open, options));
      if (node.children && open) append(node.children, depth + 1);
    }
  }
  if (options.flat) {
    const sorted = [...options.paths].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    );
    for (const path of sorted) {
      const name = path.slice(path.lastIndexOf("/") + 1);
      fragment.append(row({ name, path, files: [path] }, 0, false, options));
    }
  } else append(build(options.paths), 0);
  const focused = container.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset.path
    : undefined;
  container.replaceChildren(fragment);
  if (focused) focusPath(container, focused, true);
}

/** Arrow-key navigation; `preview` is called for files reached with Up/Down. */
export function navigateTree(
  event: KeyboardEvent,
  container: HTMLElement,
  preview: (path: string) => void,
) {
  const current = (event.target as HTMLElement).closest<HTMLButtonElement>(
    ".tree-row",
  );
  if (!current) return;
  const rows = [...container.querySelectorAll<HTMLButtonElement>(".tree-row")];
  const index = rows.indexOf(current);
  const expanded = current.getAttribute("aria-expanded");
  const check = current.parentElement?.querySelector<HTMLInputElement>(
    ":scope > .tree-check",
  );
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = rows[Math.max(0, Math.min(rows.length - 1, index + step))];
    next?.focus();
    if (next && !next.classList.contains("directory"))
      preview(next.dataset.path!);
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
