import "./style.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, confirm } from "@tauri-apps/plugin-dialog";
import { EditorView } from "@codemirror/view";
import { editorState } from "./editor";
import { el, iconsInPage, labels, renderTree, type Change } from "./ui";

interface Project {
  root: string;
  name: string;
  git: boolean;
}
interface Snapshot {
  branch: string | null;
  changes: Record<string, Change>;
}
interface FileData {
  text: string | null;
  base: string | null;
  exists: boolean;
  binary: boolean;
}
let project: Project | undefined;
let snapshot: Snapshot = { branch: null, changes: {} };
let allFiles: string[] = [];
let scope: "changes" | "files" = "changes";
let mode: "diff" | "edit" = "diff";
let path = "";
let file: FileData | undefined;
let draft = "";
let editor: EditorView | undefined;
let conflicted = false;
let loading = false;
let saving = false;
let openDialog = false;
let loadId = 0,
  paintId = 0,
  refreshId = 0,
  filesId = 0;
let refreshTimer: number | undefined;
const folded = { changes: new Set<string>(), files: new Set<string>() };
const isMac = navigator.platform.includes("Mac");
document.body.classList.toggle("mac", isMac);
el("open-key").textContent = isMac ? "⌘ O" : "Ctrl O";
iconsInPage();

function button(id: string) {
  return el<HTMLButtonElement>(id);
}
function dirty() {
  return !!file?.exists && !file.binary && draft !== file.text;
}
function error(value: unknown) {
  const box = el("error");
  box.querySelector("span")!.textContent = String(value);
  box.hidden = false;
}
function run(action: () => Promise<unknown>) {
  void action().catch(error);
}
el("error").querySelector("button")!.onclick = () => {
  el("error").hidden = true;
};
function status() {
  const change = snapshot.changes[path];
  button("save").disabled = !dirty() || saving || conflicted;
  el("save").title = isMac ? "保存 (⌘S)" : "保存 (Ctrl+S)";
  el("status").textContent = loading
    ? "正在读取…"
    : saving
      ? "正在保存…"
      : conflicted
        ? "磁盘内容已变化"
        : dirty()
          ? "尚未保存"
          : file
            ? "已与磁盘同步"
            : project
              ? "正在监听文件改动"
              : "就绪";
  el("status").previousElementSibling!.classList.toggle(
    "unsaved",
    dirty() || conflicted,
  );
  el("conflict").hidden = !conflicted;
  el("change-label").textContent = change ? labels[change.status] : "";
  el("change-label").className = change ? "b-" + change.status : "";
  el("change-label").hidden = !change;
  el("diff-mode").hidden = !change;
  for (const [id, active] of [
    ["diff-mode", mode === "diff"],
    ["edit-mode", mode === "edit"],
  ] as const) {
    button(id).classList.toggle("active", active);
    button(id).setAttribute("aria-pressed", String(active));
  }
  el("edit-mode").hidden = !!file && !file.exists;
  if (editor && path && !file?.binary) {
    const pos = editor.state.selection.main.head,
      line = editor.state.doc.lineAt(pos);
    el("cursor").textContent =
      "行 " + line.number + "  ·  列 " + (pos - line.from + 1);
  } else {
    el("cursor").textContent = "";
  }
}

function tree() {
  const paths = scope === "changes" ? Object.keys(snapshot.changes) : allFiles;
  el("total").textContent = String(Object.keys(snapshot.changes).length);
  el("changes").classList.toggle("active", scope === "changes");
  el("files").classList.toggle("active", scope === "files");
  button("changes").disabled = !project?.git;
  button("files").disabled = !project;
  el("tree-message").textContent = !project
    ? ""
    : paths.length
      ? ""
      : scope === "changes"
        ? "没有待查看的改动"
        : "文件夹中没有可浏览的文件";
  el("branch").textContent =
    snapshot.branch || (project ? "本地文件夹" : "本地工作区");
  renderTree(
    paths,
    snapshot.changes,
    path,
    folded[scope],
    scope === "changes",
    (p) => run(() => selectFile(p)),
    (p) => {
      const set = folded[scope];
      if (set.has(p)) set.delete(p);
      else set.add(p);
      tree();
      el("tree")
        .querySelector<HTMLButtonElement>('[data-path="' + CSS.escape(p) + '"]')
        ?.focus();
    },
  );
  el("welcome").hidden = !!project;
  el("no-file").hidden = !project || !!path;
  el("document").hidden = !path;
  const clean = scope === "changes" && !paths.length;
  el("empty-title").textContent = clean ? "工作区干净" : "选择一个文件";
  el("empty-detail").textContent = clean
    ? "保存文件后，改动会出现在这里。"
    : "从左侧文件树打开文件。";
  el("browse").hidden = scope === "files";
  status();
}

async function paint(preserve = false) {
  const id = ++paintId;
  const data = file;
  const parent = el("editor");
  el("filename").textContent = path.split("/").pop() ?? "";
  el("crumb").textContent = [
    project?.name,
    ...path.split("/").slice(0, -1),
  ].join("  /  ");
  const scroll =
    preserve && editor
      ? {
          top: editor.scrollDOM.scrollTop,
          left: editor.scrollDOM.scrollLeft,
          pos: editor.state.selection.main.head,
          focused: editor.hasFocus,
        }
      : null;
  editor?.destroy();
  editor = undefined;
  parent.replaceChildren();
  const note = data?.binary
    ? "此文件为二进制或非 UTF-8 编码，无法显示文本。"
    : "";
  el("file-note").textContent = note;
  el("file-note").hidden = !note;
  parent.hidden = !!note;
  status();
  if (!data || note) return;
  const state = await editorState(
    path,
    draft,
    data.base || "",
    mode === "diff",
    (changed) => {
      if (!editor) return;
      if (changed) draft = editor.state.sliceDoc();
      status();
    },
  );
  if (id !== paintId) return;
  editor = new EditorView({ state, parent });
  if (scroll) {
    editor.dispatch({
      selection: { anchor: Math.min(scroll.pos, state.doc.length) },
    });
    editor.scrollDOM.scrollTop = scroll.top;
    editor.scrollDOM.scrollLeft = scroll.left;
    if (scroll.focused) editor.focus();
  }
  status();
}

async function canLeave() {
  return (
    !dirty() ||
    (await confirm("放弃“" + path.split("/").pop() + "”尚未保存的编辑？", {
      title: "Interline",
      kind: "warning",
      okLabel: "放弃编辑",
      cancelLabel: "继续编辑",
    }))
  );
}

function read(p: string) {
  const change = snapshot.changes[p];
  return invoke<FileData>("read_document", {
    root: project!.root,
    path: p,
    basePath: change && change.status !== "A" ? change.oldPath || p : null,
  });
}

async function selectFile(p: string) {
  if (p === path || saving || !(await canLeave())) return;
  const id = ++loadId;
  const root = project?.root;
  loading = true;
  status();
  try {
    const data = await read(p);
    if (id !== loadId || project?.root !== root) return;
    path = p;
    file = data;
    draft = data.text || "";
    conflicted = false;
    mode =
      !data.exists || (scope === "changes" && snapshot.changes[p])
        ? "diff"
        : "edit";
    tree();
    await paint();
  } finally {
    if (id === loadId) {
      loading = false;
      status();
    }
  }
}

async function refreshFile(revision: number) {
  if (!path || !file || saving || loading) return;
  const p = path,
    id = loadId;
  const data = await read(p);
  if (revision !== refreshId || p !== path || id !== loadId || !file || saving) return;
  if (dirty()) {
    conflicted = data.text !== file.text || data.exists !== file.exists;
    status();
    return;
  }
  if (!data.exists && !snapshot.changes[p]) {
    path = "";
    file = undefined;
    draft = "";
    conflicted = false;
    ++loadId;
    tree();
    await paint();
    return;
  }
  const different =
    data.text !== file.text ||
    data.base !== file.base ||
    data.exists !== file.exists ||
    data.binary !== file.binary;
  const previousMode = mode;
  if (!data.exists) mode = "diff";
  else if (!snapshot.changes[p]) mode = "edit";
  if (!different && previousMode === mode) {
    status();
    return;
  }
  file = data;
  draft = data.text || "";
  conflicted = false;
  await paint(true);
}

async function refresh() {
  if (!project) return;
  const root = project.root,
    id = ++refreshId;
  const state = await invoke<Snapshot>("read_changes", { root });
  if (id !== refreshId || root !== project.root) return;
  const changed = JSON.stringify(state) !== JSON.stringify(snapshot);
  snapshot = state;
  if (scope === "files") {
    const list = await invoke<string[]>("list_files", { root });
    if (id !== refreshId || root !== project.root) return;
    if (JSON.stringify(allFiles) !== JSON.stringify(list)) {
      allFiles = list;
      tree();
    }
  }
  if (changed) tree();
  await refreshFile(id);
}
function queueRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => run(refresh), 180);
}

async function setScope(next: typeof scope) {
  if (!project || (next === "changes" && !project.git)) return;
  const id = ++filesId,
    root = project.root;
  if (next === "files") {
    const files = await invoke<string[]>("list_files", { root });
    if (id !== filesId || root !== project?.root) return;
    allFiles = files;
    if (path) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++)
        folded.files.add(parts.slice(0, i).join("/"));
    }
  }
  scope = next;
  tree();
}

async function activate(folder: string) {
  const next = await invoke<Project>("open_project", { path: folder });
  project = next;
  ++loadId;
  ++filesId;
  ++refreshId;
  ++paintId;
  editor?.destroy();
  editor = undefined;
  file = undefined;
  path = "";
  draft = "";
  conflicted = false;
  loading = false;
  allFiles = [];
  snapshot = { branch: null, changes: {} };
  folded.files.clear();
  folded.changes.clear();
  scope = next.git ? "changes" : "files";
  el("project-name").textContent = next.name;
  el("header-project").textContent = next.name;
  el("error").hidden = true;
  tree();
  localStorage.setItem("interline.project", next.root);
  await refresh();
  const first = Object.keys(snapshot.changes)[0];
  if (scope === "changes" && first && !path) await selectFile(first);
}
async function chooseProject() {
  if (openDialog || saving) return;
  openDialog = true;
  try {
    const folder = await open({
      directory: true,
      multiple: false,
      title: "打开项目文件夹",
    });
    if (folder && (await canLeave())) await activate(folder);
  } finally {
    openDialog = false;
  }
}
async function save() {
  if (!dirty() || !project || !file || saving || conflicted) return;
  const text = draft;
  saving = true;
  status();
  try {
    await invoke("save_document", {
      root: project.root,
      path,
      before: file.text,
      after: text,
    });
    file.text = text;
  } finally {
    saving = false;
    status();
    queueRefresh();
  }
}
async function switchMode(next: typeof mode) {
  if (next === mode || !file) return;
  mode = next;
  await paint();
}
async function reload() {
  if (!(await canLeave())) return;
  const data = await read(path);
  file = data;
  draft = data.text || "";
  conflicted = false;
  if (!data.exists) mode = "diff";
  await paint(true);
  await refresh();
}
for (const id of ["open", "welcome-open"])
  button(id).onclick = () => run(chooseProject);
button("changes").onclick = () => run(() => setScope("changes"));
for (const id of ["files", "browse"])
  button(id).onclick = () => run(() => setScope("files"));
button("save").onclick = () => run(save);
button("reload").onclick = () => run(reload);
button("diff-mode").onclick = () => run(() => switchMode("diff"));
button("edit-mode").onclick = () => run(() => switchMode("edit"));

el("tree").onkeydown = (e) => {
  const row = (e.target as HTMLElement).closest<HTMLButtonElement>(".tree-row");
  if (!row) return;
  const rows = [...el("tree").querySelectorAll<HTMLButtonElement>(".tree-row")],
    index = rows.indexOf(row);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const next =
      rows[
        Math.max(
          0,
          Math.min(rows.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)),
        )
      ];
    next?.focus();
    if (next && !next.classList.contains("directory") && !dirty())
      run(() => selectFile(next.dataset.path!));
  } else if (
    e.key === "ArrowRight" &&
    row.getAttribute("aria-expanded") === "false"
  )
    row.click();
  else if (
    e.key === "ArrowLeft" &&
    row.getAttribute("aria-expanded") === "true"
  )
    row.click();
  else return;
  e.preventDefault();
};
window.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (key === "o" || key === "s") {
    e.preventDefault();
    run(key === "o" ? chooseProject : save);
  }
});
tree();
async function start() {
  await listen<string>("workspace-changed", (e) => {
    if (e.payload === project?.root) queueRefresh();
  });
  await getCurrentWindow().onCloseRequested(async (event) => {
    if (saving || dirty()) {
      event.preventDefault();
      if (!saving && (await canLeave())) await getCurrentWindow().destroy();
    }
  });
  window.addEventListener("focus", () => {
    if (project) queueRefresh();
  });
  const previous = localStorage.getItem("interline.project");
  if (previous) {
    try {
      await activate(previous);
    } catch (e) {
      localStorage.removeItem("interline.project");
      throw e;
    }
  }
}
run(start);
