import { changeLabels, TEXT_LIMIT_MB } from "./api";
import { button, el } from "./dom";
import type { DocumentSession } from "./document-session";
import { renderTree } from "./tree";
import type { Workspace } from "./workspace";

export interface ViewActions {
  select(path: string): void;
  toggle(path: string): void;
}

function statusText(workspace: Workspace, doc: DocumentSession) {
  if (doc.loading) return "正在读取…";
  if (doc.saving) return "正在保存…";
  if (doc.conflicted) return "磁盘内容已变化";
  if (doc.dirty) return "尚未保存";
  if (doc.file) return "已与磁盘同步";
  if (workspace.project) return "正在监听文件改动";
  return "就绪";
}

function fileNote(doc: DocumentSession) {
  if (doc.file?.tooLarge)
    return `文件超过 ${TEXT_LIMIT_MB} MB，为避免卡顿不在此显示。`;
  if (doc.file?.binary) return "此文件为二进制或非 UTF-8 编码，无法显示文本。";
  return "";
}

function treeMessage(workspace: Workspace) {
  if (!workspace.project || workspace.paths.length) return "";
  return workspace.scope === "changes"
    ? "没有待查看的改动"
    : "文件夹中没有可浏览的文件";
}

/** Writes workspace and document state into the page. */
export class View {
  constructor(
    private readonly workspace: Workspace,
    private readonly doc: DocumentSession,
    private readonly actions: ViewActions,
  ) {}

  status() {
    const { workspace, doc } = this;
    const { editor, file } = doc;
    const dirty = doc.dirty;
    const change = workspace.change(doc.path);

    el("filename").textContent = doc.name;
    el("crumb").textContent = doc.path.split("/").slice(0, -1).join(" / ");
    el("file-location").title = doc.path;
    const note = fileNote(doc);
    el("file-note").textContent = note;
    el("file-note").hidden = !note;
    el("editor").hidden = !!note;

    el("file-tools").hidden = !editor;
    button("save").disabled = !dirty || doc.saving || doc.conflicted;
    el("status").textContent = statusText(workspace, doc);
    el("status").previousElementSibling!.classList.toggle(
      "unsaved",
      dirty || doc.conflicted,
    );
    el("conflict").hidden = !doc.conflicted;

    const label = el("change-label");
    label.textContent = change ? changeLabels[change.status] : "";
    label.className = change ? "b-" + change.status : "";
    label.hidden = !change;

    el("diff-mode").hidden = !change && !(workspace.project?.git && dirty);
    el("edit-mode").hidden = !!file && !file.exists;
    for (const mode of ["diff", "edit"] as const) {
      const active = editor?.mode === mode;
      button(mode + "-mode").classList.toggle("active", active);
      button(mode + "-mode").setAttribute("aria-pressed", String(active));
    }

    if (editor && doc.path) {
      const { line, column } = editor.cursor;
      el("cursor").textContent = "行 " + line + "  ·  列 " + column;
    } else {
      el("cursor").textContent = "";
    }
  }

  tree() {
    const { workspace, doc } = this;
    const { project, scope, snapshot } = workspace;
    const paths = workspace.paths;
    el("project-name").textContent = project?.name ?? "未打开项目";
    el("total").textContent = String(Object.keys(snapshot.changes).length);
    el("changes").classList.toggle("active", scope === "changes");
    el("files").classList.toggle("active", scope === "files");
    button("changes").disabled = !project?.git;
    button("files").disabled = !project;
    el("tree-message").textContent = treeMessage(workspace);
    el("branch").textContent =
      snapshot.branch || (project ? "本地文件夹" : "本地工作区");
    renderTree(el("tree"), {
      paths,
      changes: snapshot.changes,
      current: doc.path,
      defaultOpen: scope === "changes",
      toggled: workspace.toggled[scope],
      select: this.actions.select,
      toggle: this.actions.toggle,
    });

    el("welcome").hidden = !!project;
    el("no-file").hidden = !project || !!doc.path;
    el("document").hidden = !doc.path;
    el("file-location").hidden = !doc.path;
    const clean = scope === "changes" && !paths.length;
    el("empty-title").textContent = clean ? "工作区干净" : "选择一个文件";
    el("empty-detail").textContent = clean
      ? "保存文件后，改动会出现在这里。"
      : "从左侧文件树打开文件。";
    el("browse").hidden = scope === "files";
    this.status();
  }
}
