import {
  changeLabel,
  FILE_LIST_LIMIT,
  TEXT_LIMIT_MB,
  type Snapshot,
} from "./api";
import { button, el, icon } from "./dom";
import { preferences } from "./preferences";
import { currentLocale, t } from "./i18n";
import type { DocumentSession } from "./document-session";
import { operationLabels, type Operations } from "./operations";
import { FileTree } from "./tree";
import { ImageView, isSvg } from "./image-view";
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
      ? t("status.cancelling")
      : operationLabels(operations.running);
  if (doc.loading) return t("status.loading");
  if (doc.saving) return t("status.saving");
  if (doc.conflicted) return t("status.conflict");
  if (doc.dirty) return t("status.unsaved");
  if (doc.file)
    return doc.file.exists ? t("status.saved") : t("status.deleted");
  if (workspace.project) return t("status.watching");
  return t("status.ready");
}

/** How the status bar names an encoding, as VS Code does. */
function encodingName(encoding: string, bom: boolean) {
  const name = encoding.replace(/^UTF-16(LE|BE)$/, "UTF-16 $1");
  return encoding === "UTF-8" && bom ? "UTF-8 BOM" : name;
}

function fileNote(workspace: Workspace, doc: DocumentSession) {
  if (workspace.change(doc.path)?.status === "N") return t("note.nested");
  if (doc.file?.directory) return t("note.directory");
  if (doc.file?.tooLarge) return t("note.tooLarge", { size: TEXT_LIMIT_MB });
  if (doc.file?.binary) return t("note.binary");
  return "";
}

function treeMessage(workspace: Workspace) {
  if (workspace.scope === "files" && workspace.filesTruncated)
    return t("tree.truncated", {
      count: FILE_LIST_LIMIT.toLocaleString(currentLocale()),
    });
  if (!workspace.project || workspace.paths.length) return "";
  return workspace.scope === "changes"
    ? t("tree.noChanges")
    : t("tree.noFiles");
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
    label("pull", t("pull.needsBranch"));
    label("push", t("push.needsBranch"));
  } else if (diverged) {
    const detail = t("diverged.detail", { upstream, ahead, behind });
    label("pull", t("pull.prefixed", { detail }));
    label("push", t("push.prefixed", { detail }));
  } else if (!upstream) {
    label("pull", t("pull.needsUpstream"));
    label(
      "push",
      publication && "blocked" in publication
        ? t("publish.blocked", { reason: publication.blocked })
        : remote
          ? t("publish.to", { branch: branch ?? "", remote })
          : t("publish"),
    );
  } else {
    label(
      "pull",
      behind
        ? t("pull.fromBehind", { upstream, count: behind })
        : t("pull.from", { upstream }),
    );
    label(
      "push",
      ahead ? t("push.to", { upstream, count: ahead }) : t("push.nothing"),
    );
  }
}

/** Writes workspace, document and operation state into the page. */
export class View {
  readonly fileTree = new FileTree(el("tree"), el("tree-area"));
  readonly imageView = new ImageView(el("image-view"));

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
    const pictures = doc.pictures;
    const note = pictures ? "" : fileNote(workspace, doc);
    el("file-note").textContent = note;
    el("file-note").hidden = !note;
    el("editor").hidden = !!note || !!pictures;
    el("image-view").hidden = !pictures;
    this.imageView.show(pictures);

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
        ? t("discard.restore")
        : discardable?.status === "A"
          ? t("discard.deleteNew")
          : t("discard.changes"),
    );
    el("status").textContent = statusText(workspace, doc, operations);
    el("status").previousElementSibling!.classList.toggle(
      "unsaved",
      dirty || doc.conflicted || !!operations.running,
    );
    el("conflict").hidden = !doc.conflicted;

    const badge = el("change-label");
    badge.textContent = change ? changeLabel(change.status) : "";
    badge.className = change ? "b-" + change.status : "";
    badge.hidden = !change;

    el("diff-mode").hidden = !change && !(workspace.project?.git && dirty);
    el("edit-mode").hidden = !!file && !file.exists;
    button("image-mode").hidden = !editor || !isSvg(doc.path);
    for (const mode of ["diff", "edit", "image"] as const) {
      const active =
        mode === "image" ? doc.picture : !doc.picture && editor?.mode === mode;
      button(mode + "-mode").classList.toggle("active", active);
      button(mode + "-mode").setAttribute("aria-pressed", String(active));
    }

    const encoding = el<HTMLSelectElement>("encoding");
    const picker = el("encoding-picker");
    picker.hidden =
      !file || !file.exists || file.tooLarge || file.directory || !!doc.images;
    encoding.value = "";
    encoding.disabled = doc.loading || doc.saving || !!operations.running;
    const encodingText = file?.encoding
      ? encodingName(file.encoding, file.bom)
      : t("encoding.unknown");
    el("encoding-current").textContent = encodingText;
    el("encoding-label").textContent = encodingText;
    picker.title = file?.encoding
      ? t("encoding.title")
      : t("encoding.unknownTitle");
    el<HTMLOptGroupElement>("encoding-convert").disabled =
      !editor || !file?.encoding || doc.conflicted;

    if (editor && doc.path && !doc.picture) {
      const { line, column, selections } = editor.cursor;
      el("cursor").textContent =
        t("status.cursor", { line, column }) +
        (selections > 1 ? t("status.selections", { count: selections }) : "");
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
    el("selected-count").textContent = t("commit.selected", { chosen, total });
    this.actions.renderAssistant();
    const message = el<HTMLTextAreaElement>("commit-message");
    message.disabled = !!operations.running;
    // A message in progress keeps the box open; an empty one folds to a single line.
    message.classList.toggle("filled", !!message.value);
    const commit = button("commit");
    commit.disabled = !chosen || !message.value.trim() || busy;
    commit.textContent =
      operations.running === "commit"
        ? operationLabels("commit")
        : chosen
          ? t("commit.files", { count: chosen })
          : t("commit.button");

    const branch = el("branch");
    branch.textContent =
      snapshot.branch === DETACHED
        ? t("branch.detached")
        : snapshot.branch || (project ? t("branch.folder") : t("branch.local"));
    branch.title =
      snapshot.branch === DETACHED
        ? t("branch.detachedHint")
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
    el("project-name").textContent = project?.name ?? t("project.none");
    el("total").textContent = String(Object.keys(snapshot.changes).length);
    el("changes").classList.toggle("active", scope === "changes");
    el("files").classList.toggle("active", scope === "files");
    button("changes").disabled = !project?.git;
    button("files").disabled = !project;
    const listView = preferences().changesView === "list";
    const viewToggle = button("changes-view");
    viewToggle.hidden = scope !== "changes" || !project?.git;
    // Like VS Code, the button shows the view it switches to.
    viewToggle.replaceChildren(icon(listView ? "tree" : "list"));
    label(
      "changes-view",
      t(listView ? "changesView.tree" : "changesView.list"),
    );
    el("tree-message").textContent = treeMessage(workspace);
    this.fileTree.render({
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
      flat: scope === "changes" && listView,
      select: this.actions.select,
      toggle: this.actions.toggle,
    });

    el("welcome").hidden = !!project;
    el("no-file").hidden = !project || !!doc.path;
    el("document").hidden = !doc.path;
    el("file-location").hidden = !doc.path;
    const clean = scope === "changes" && !paths.length;
    el("empty-title").textContent = clean
      ? t("empty.clean")
      : t("empty.choose");
    el("empty-detail").textContent = clean
      ? t("empty.cleanDetail")
      : t("empty.chooseDetail", { key: quickOpenKey });
    el("browse").hidden = scope === "files";
    this.status();
  }
}
