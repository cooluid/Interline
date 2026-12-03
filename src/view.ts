import {
  changeLabels,
  FILE_LIST_LIMIT,
  TEXT_LIMIT_MB,
  type Snapshot,
} from "./api";
import { button, el } from "./dom";
import type { DocumentSession } from "./document-session";
import { operationLabels, type Operations } from "./operations";
import { renderTree } from "./tree";
import type { Workspace } from "./workspace";

export interface ViewActions {
  select(path: string): void;
  toggle(path: string): void;
  renderAssistant(): void;
}

const DETACHED = "HEAD (no branch)";
const quickOpenKey = navigator.platform.includes("Mac") ? "⌘P" : "Ctrl+P";

function statusText(
  workspace: Workspace,
  doc: DocumentSession,
  operations: Operations,
) {
  if (operations.running)
    return operations.cancelling
      ? "正在取消…"
      : operationLabels[operations.running];
  if (doc.loading) return "正在读取…";
  if (doc.saving) return "正在保存…";
  if (doc.conflicted) return "磁盘内容已变化";
  if (doc.dirty) return "尚未保存";
  if (doc.file) return doc.file.exists ? "已保存" : "文件已删除";
  if (workspace.project) return "正在监听文件改动";
  return "就绪";
}

/** How the status bar names an encoding, as VS Code does. */
function encodingName(encoding: string, bom: boolean) {
  const name = encoding.replace(/^UTF-16(LE|BE)$/, "UTF-16 $1");
  return encoding === "UTF-8" && bom ? "UTF-8 BOM" : name;
}

function fileNote(workspace: Workspace, doc: DocumentSession) {
  if (workspace.change(doc.path)?.status === "N")
    return "这是另一个 Git 仓库，不会随当前项目提交。需要时请在终端把它加为子模块，或在它自己的仓库里提交。";
  if (doc.file?.directory)
    return "这是一个文件夹（例如子模块），没有可显示的文本。";
  if (doc.file?.tooLarge)
    return `文件超过 ${TEXT_LIMIT_MB} MB，为避免卡顿不在此显示。`;
  if (doc.file?.binary)
    return "此文件是二进制文件，或无法识别它的编码。如果它是文本，可以在右下角的编码菜单里换一种编码打开。";
  return "";
}

function treeMessage(workspace: Workspace) {
  if (workspace.scope === "files" && workspace.filesTruncated)
    return `文件太多，只列出了前 ${FILE_LIST_LIMIT.toLocaleString("zh-CN")} 个。`;
  if (!workspace.project || workspace.paths.length) return "";
  return workspace.scope === "changes"
    ? "没有待查看的改动"
    : "文件夹中没有可浏览的文件";
}

function label(id: string, text: string) {
  const target = button(id);
  target.title = text;
  target.setAttribute("aria-label", text);
}

/** Keep counts inside their corresponding controls. Tooltips retain the exact count. */
function countLabel(count: number) {
  if (!count) return "";
  return count > 999 ? "999+" : String(count);
}

function renderBranchActions(
  snapshot: Snapshot,
  repository: boolean,
  busy: boolean,
) {
  const { branch, upstream, publication, ahead, behind } = snapshot;
  const onBranch = !!branch && branch !== DETACHED;
  const publishing = repository && onBranch && !upstream;
  const remote =
    publication && "remote" in publication ? publication.remote : null;
  const diverged = !!upstream && ahead > 0 && behind > 0;
  const pull = button("pull"),
    push = button("push");
  pull.hidden = push.hidden = !repository;
  el("publish-label").hidden = !publishing;
  el("diverged").hidden = !diverged;
  el("behind").textContent = countLabel(behind);
  el("ahead").textContent = countLabel(ahead);

  pull.disabled = busy || !onBranch || !upstream || diverged;
  push.disabled =
    busy || !onBranch || diverged || (upstream ? !ahead : !remote);

  if (!onBranch) {
    label("pull", "拉取：先检出或创建分支");
    label("push", "推送：先检出或创建分支");
  } else if (diverged) {
    const hint = `与 ${upstream} 已分叉（本地领先 ${ahead}，落后 ${behind}），请先在终端合并或变基`;
    label("pull", "拉取：" + hint);
    label("push", "推送：" + hint);
  } else if (!upstream) {
    label("pull", "拉取：先为当前分支设置上游");
    label(
      "push",
      publication && "blocked" in publication
        ? "发布分支：" + publication.blocked
        : remote
          ? `发布分支 ${branch} 到 ${remote}`
          : "发布分支",
    );
  } else {
    label(
      "pull",
      behind
        ? `从 ${upstream} 拉取（上次获取时有 ${behind} 个新提交）`
        : `从 ${upstream} 拉取`,
    );
    label(
      "push",
      ahead ? `推送 ${ahead} 个提交到 ${upstream}` : "推送：没有需要推送的提交",
    );
  }
}

/** Writes workspace, document and operation state into the page. */
export class View {
  constructor(
    private readonly workspace: Workspace,
    private readonly doc: DocumentSession,
    private readonly operations: Operations,
    private readonly actions: ViewActions,
  ) {}

  status() {
    const { workspace, doc, operations } = this;
    const { editor, file } = doc;
    const dirty = doc.dirty;
    const change = workspace.change(doc.path);

    el("filename").textContent = doc.name;
    el("crumb").textContent = doc.path.split("/").slice(0, -1).join(" / ");
    el("file-location").title = doc.path;
    const note = fileNote(workspace, doc);
    el("file-note").textContent = note;
    el("file-note").hidden = !note;
    el("editor").hidden = !!note;

    const discardable = operations.discardable;
    el("file-tools").hidden = !editor && !discardable;
    el("view-modes").hidden = !editor;
    button("save").hidden = !editor;
    button("save").disabled =
      !dirty || doc.saving || doc.conflicted || !!operations.running;
    button("discard").hidden = !discardable;
    button("discard").disabled = operations.busy;
    label(
      "discard",
      discardable?.status === "D"
        ? "恢复文件"
        : discardable?.status === "A"
          ? "删除新文件"
          : "放弃改动",
    );
    el("status").textContent = statusText(workspace, doc, operations);
    el("status").previousElementSibling!.classList.toggle(
      "unsaved",
      dirty || doc.conflicted || !!operations.running,
    );
    el("conflict").hidden = !doc.conflicted;

    const badge = el("change-label");
    badge.textContent = change ? changeLabels[change.status] : "";
    badge.className = change ? "b-" + change.status : "";
    badge.hidden = !change;

    el("diff-mode").hidden = !change && !(workspace.project?.git && dirty);
    el("edit-mode").hidden = !!file && !file.exists;
    for (const mode of ["diff", "edit"] as const) {
      const active = editor?.mode === mode;
      button(mode + "-mode").classList.toggle("active", active);
      button(mode + "-mode").setAttribute("aria-pressed", String(active));
    }

    const encoding = el<HTMLSelectElement>("encoding");
    const picker = el("encoding-picker");
    picker.hidden = !file || !file.exists || file.tooLarge || file.directory;
    encoding.value = "";
    encoding.disabled = doc.loading || doc.saving || !!operations.running;
    const encodingText = file?.encoding
      ? encodingName(file.encoding, file.bom)
      : "编码未知";
    el("encoding-current").textContent = encodingText;
    el("encoding-label").textContent = encodingText;
    picker.title = file?.encoding
      ? "文件编码。可以换一种编码重新打开，或转换编码后保存"
      : "无法识别编码。可以换一种编码重新打开";
    el<HTMLOptGroupElement>("encoding-convert").disabled =
      !editor || !file?.encoding || doc.conflicted;

    if (editor && doc.path) {
      const { line, column, selections } = editor.cursor;
      el("cursor").textContent =
        "行 " +
        line +
        "  ·  列 " +
        column +
        (selections > 1 ? `  ·  ${selections} 处选择` : "");
    } else {
      el("cursor").textContent = "";
    }
    this.git();
  }

  /** The commit panel and the branch bar. */
  private git() {
    const { workspace, operations } = this;
    const { project, scope, snapshot } = workspace;
    const repository = !!project?.git;
    const busy = operations.busy;
    button("open").disabled = busy;
    button("welcome-open").disabled = busy;

    const total = workspace.committablePaths.length;
    const chosen = workspace.selected.length;
    el("commit-panel").hidden = !repository || scope !== "changes" || !total;
    const all = el<HTMLInputElement>("select-all");
    all.checked = total > 0 && chosen === total;
    all.indeterminate = chosen > 0 && chosen < total;
    all.disabled = !!operations.running;
    el("selected-count").textContent = `已选 ${chosen} / ${total}`;
    this.actions.renderAssistant();
    const message = el<HTMLTextAreaElement>("commit-message");
    message.disabled = !!operations.running;
    const commit = button("commit");
    commit.disabled = !chosen || !message.value.trim() || busy;
    commit.textContent =
      operations.running === "commit"
        ? operationLabels.commit
        : chosen
          ? `提交 ${chosen} 个文件`
          : "提交";

    const branch = el("branch");
    branch.textContent =
      snapshot.branch === DETACHED
        ? "未在分支上"
        : snapshot.branch || (project ? "本地文件夹" : "本地工作区");
    branch.title =
      snapshot.branch === DETACHED
        ? "先检出或创建分支，再拉取或推送"
        : branch.textContent;
    renderBranchActions(snapshot, repository, busy);
    const cancel = button("cancel-operation");
    cancel.hidden = !operations.cancellable;
    cancel.disabled = operations.cancelling;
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
    renderTree(el("tree"), {
      paths,
      changes: snapshot.changes,
      current: doc.path,
      defaultOpen: scope === "changes",
      toggled: workspace.toggled[scope],
      selection:
        scope === "changes" && project?.git
          ? {
              allows: workspace.selection.allows,
              has: workspace.selection.has,
              set: (paths, included) => {
                workspace.selection.set(paths, included);
                this.tree();
              },
            }
          : undefined,
      locked: !!this.operations.running,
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
      : `从左侧文件树打开文件，或按 ${quickOpenKey} 按名称查找。`;
    el("browse").hidden = scope === "files";
    this.status();
  }
}
