import {
  createElement,
  FolderOpen,
  Folders,
  GitBranch,
  ListTree,
  FileDiff,
  CodeXml,
  Save,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  FileText,
  Braces,
  FileCode,
  FileJson,
  type IconNode,
} from "lucide";

const icons: Record<string, IconNode> = {
  "folder-open": FolderOpen,
  folders: Folders,
  branch: GitBranch,
  tree: ListTree,
  diff: FileDiff,
  code: CodeXml,
  save: Save,
  "arrow-right": ArrowRight,
  down: ChevronDown,
  right: ChevronRight,
  folder: FolderClosed,
  text: FileText,
  braces: Braces,
  script: FileCode,
  json: FileJson,
};
export function icon(name: string) {
  return createElement(icons[name], {
    width: "16",
    height: "16",
    "stroke-width": "1.65",
    "aria-hidden": "true",
  });
}
export function iconsInPage() {
  document
    .querySelectorAll<HTMLElement>("[data-icon]")
    .forEach((el) => el.replaceWith(icon(el.dataset.icon!)));
}
export function el<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}
export const labels: Record<string, string> = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  U: "冲突",
};
export interface Change {
  status: string;
  oldPath: string | null;
}
interface Node {
  name: string;
  path: string;
  children?: Map<string, Node>;
}
export function renderTree(
  paths: string[],
  changes: Record<string, Change>,
  current: string,
  folded: Set<string>,
  defaultOpen: boolean,
  select: (p: string) => void,
  toggle: (p: string) => void,
) {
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
        });
      const children = parent.get(name)!.children;
      if (children) parent = children;
    });
  }
  const fragment = document.createDocumentFragment();
  function append(nodes: Map<string, Node>, depth: number) {
    const ordered = [...nodes.values()].sort(
      (a, b) =>
        Number(!!b.children) - Number(!!a.children) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
    for (const node of ordered) {
      const open = defaultOpen !== folded.has(node.path);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-row";
      row.dataset.path = node.path;
      row.title = node.path;
      row.style.setProperty("--depth", String(depth));
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-level", String(depth + 1));
      if (node.children) {
        row.classList.add("directory");
        row.setAttribute("aria-expanded", String(open));
        row.append(
          icon(open ? "down" : "right"),
          icon(open ? "folder-open" : "folder"),
        );
      } else {
        const spacer = document.createElement("i");
        spacer.className = "indent-spacer";
        const ext = node.name.split(".").pop() || "";
        row.append(
          spacer,
          icon(
            /^(js|ts|tsx|jsx|rs|py)$/.test(ext)
              ? "script"
              : ext === "json"
                ? "json"
                : ext === "css"
                  ? "braces"
                  : "text",
          ),
        );
        row.classList.toggle("selected", node.path === current);
        row.setAttribute("aria-selected", String(node.path === current));
      }
      const name = document.createElement("span");
      name.className = "row-name";
      name.textContent = node.name;
      row.append(name);
      const change = changes[node.path];
      if (!node.children && change) {
        const badge = document.createElement("span");
        badge.className = "tree-badge b-" + change.status;
        badge.textContent = change.status;
        badge.title = labels[change.status];
        row.append(badge);
      }
      row.onclick = () =>
        node.children ? toggle(node.path) : select(node.path);
      fragment.append(row);
      if (node.children && open) append(node.children, depth + 1);
    }
  }
  append(root, 0);
  const tree = el("tree");
  const focused = tree.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset.path
    : undefined;
  tree.replaceChildren(fragment);
  if (focused)
    tree
      .querySelector<HTMLButtonElement>(
        '[data-path="' + CSS.escape(focused) + '"]',
      )
      ?.focus({ preventScroll: true });
}
