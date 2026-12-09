import {
  changeLabel,
  FILE_LIST_LIMIT,
  type EditorChoice,
  type Snapshot,
} from "./api";
import { externalEditorKey } from "./external-editor";
import { button, el, icon } from "./dom";
import { preferences } from "./preferences";
import { currentLocale, t } from "./i18n";
import type { DocumentSession } from "./document-session";
import { discardLabel, operationLabels, type Operations } from "./operations";
import { FileTree } from "./tree";
import { ImageView } from "./image-view";
import { FileInfoView, fileKind, type FileInfo } from "./file-info";
import { MarkdownView, type MarkdownHost } from "./markdown-view";
import { canFetch } from "./auto-fetch";
import { relativeTime } from "./time";
import { CommitList } from "./commit-list";
import { HistoryView } from "./history-view";
import { ScopeTabs } from "./scope-tabs";
import type { History } from "./history";
import type { Workspace } from "./workspace";

export interface ViewActions extends MarkdownHost {
  select(path: string): void;
  selectCommit(hash: string): void;
  moreCommits(): void;
  selectCommitFile(path: string): void;
  /** Whether a background fetch is running, and why the last one failed. */
  backgroundFetch(): { running: boolean; failure: string };
  /** Shows a project file in the Finder. */
  reveal(path: string): void;
  /** The code editor that files open in, if one is installed. */
  externalEditor(): EditorChoice | undefined;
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
  return "";
}

/** What the info page shows, for a file that opens neither as text nor as a picture. */
function fileInfo(
  workspace: Workspace,
  doc: DocumentSession,
): FileInfo | undefined {
  const { file } = doc;
  const status = workspace.change(doc.path)?.status;
  if (!file || doc.images || file.directory || status === "N") return;
  if (!file.binary && !file.tooLarge) return;
  return {
    path: doc.path,
    status,
    exists: file.exists,
    size: file.size ?? null,
    baseSize: file.baseSize ?? null,
    tooLarge: file.tooLarge,
    lfs: file.lfs,
  };
}

function treeMessage(workspace: Workspace, commits: History) {
  // The search panel says how the search went.
  if (workspace.scope === "search") return "";
  if (workspace.scope === "history")
    return commits.commits.length
      ? ""
      : commits.loading
        ? t("history.loading")
        : t("history.empty");
  if (workspace.scope === "files" && workspace.filesLoading)
    return t("tree.loading");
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

/** When the repository last fetched, as "last fetched 5 minutes ago". */
function fetchedWhen(at: number | null) {
  return at ? t("fetch.last", { time: relativeTime(at) }) : t("fetch.never");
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
  readonly fileInfo: FileInfoView;
  readonly markdownView: MarkdownView;
  readonly commitList: CommitList;
  readonly historyView: HistoryView;
  readonly scopeTabs = new ScopeTabs();
  private previewKind?: string;

  constructor(
    private readonly workspace: Workspace,
    private readonly doc: DocumentSession,
    private readonly operations: Operations,
    private readonly actions: ViewActions,
    private readonly commits: History,
  ) {
    this.commitList = new CommitList(el("commit-list"), el("tree-area"), {
      select: actions.selectCommit,
      more: actions.moreCommits,
    });
    this.historyView = new HistoryView({
      selectFile: actions.selectCommitFile,
      toggle: (path) => {
        const toggled = workspace.toggled.history;
        if (!toggled.delete(path)) toggled.add(path);
        this.history();
        this.historyView.files.focus(path);
      },
    });
    this.fileInfo = new FileInfoView(el("file-info"), actions.reveal);
    this.markdownView = new MarkdownView(el("markdown-view"), actions);
  }

  status() {
    const { workspace, doc, operations } = this;
    const { editor, file } = doc;
    const dirty = doc.dirty;
    const change = workspace.change(doc.path);

    el("filename").textContent = doc.name;
    el("crumb").textContent = doc.path.split("/").slice(0, -1).join(" / ");
    el("file-location").title = doc.path;
    const pictures = doc.pictures;
    const markdown = doc.markdown;
    const info = pictures ? undefined : fileInfo(workspace, doc);
    const note = pictures || info ? "" : fileNote(workspace, doc);
    el("file-note").textContent = note;
    el("file-note").hidden = !note;
    el("editor").hidden = !!note || !!pictures || !!info || !!markdown;
    el("image-view").hidden = !pictures;
    el("markdown-view").hidden = !markdown;
    el("file-info").hidden = !info;
    this.imageView.show(pictures);
    this.markdownView.show(markdown);
    this.fileInfo.show(info);

    const discardable = operations.discardable;
    const history = workspace.scope === "history";
    const external = this.actions.externalEditor();
    // Text, including text too large to show here; not pictures or other binary files.
    const openable =
      !!external &&
      !!file?.exists &&
      !file.directory &&
      change?.status !== "N" &&
      (!!editor || (file.tooLarge && !file.binary));
    el("file-tools").hidden = history || (!editor && !discardable && !openable);
    button("open-external").hidden = !openable;
    if (external)
      label(
        "open-external",
        t("editor.open", { name: external.name, key: externalEditorKey }),
      );
    el("view-modes").hidden = !editor;
    button("save").hidden = !editor;
    button("save").disabled =
      !dirty || doc.saving || doc.conflicted || !!operations.running;
    button("discard").hidden = !discardable;
    button("discard").disabled = operations.busy;
    label("discard", discardLabel(discardable?.status ?? "M"));
    el("status").textContent =
      history && !operations.running
        ? this.commits.loading
          ? t("history.loading")
          : t("history.status")
        : statusText(workspace, doc, operations);
    el("status").previousElementSibling!.classList.toggle(
      "unsaved",
      dirty || doc.conflicted || !!operations.running,
    );
    el("conflict").hidden = !doc.conflicted;

    const badge = el("change-label");
    badge.textContent = change ? changeLabel(change.status) : "";
    badge.className = change ? "b-" + change.status : "";
    badge.hidden = !change;

    el("diff-mode").hidden =
      (!change && !(workspace.project?.git && dirty)) || !!file?.lfs;
    el("lfs-notice").hidden = !editor || !file?.lfs;
    el("edit-mode").hidden = !!file && !file.exists;
    this.previewButton(editor ? doc.previewKind : undefined);
    for (const mode of ["diff", "edit", "preview"] as const) {
      const active =
        mode === "preview"
          ? doc.preview
          : !doc.preview && editor?.mode === mode;
      button(mode + "-mode").classList.toggle("active", active);
      button(mode + "-mode").setAttribute("aria-pressed", String(active));
    }

    const encoding = el<HTMLSelectElement>("encoding");
    const picker = el("encoding-picker");
    // Pictures and files of a known kind, such as PDFs, are not text in any encoding.
    picker.hidden =
      !file ||
      !file.exists ||
      file.tooLarge ||
      file.directory ||
      !!doc.images ||
      (file.binary && !!fileKind(doc.path));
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

    if (history) picker.hidden = true;
    if (editor && doc.path && !doc.preview && !history) {
      const { line, column, selections } = editor.cursor;
      el("cursor").textContent =
        t("status.cursor", { line, column }) +
        (selections > 1 ? t("status.selections", { count: selections }) : "");
    } else {
      el("cursor").textContent = "";
    }
    this.git();
  }

  /** The third view button: Image for SVG, Preview for Markdown, hidden otherwise. */
  private previewButton(kind?: "pictures" | "markdown") {
    const preview = button("preview-mode");
    preview.hidden = !kind;
    const key = kind && kind + currentLocale();
    if (!kind || key === this.previewKind) return;
    this.previewKind = key;
    const text = t(kind === "pictures" ? "view.image" : "view.preview");
    const caption = document.createElement("span");
    caption.textContent = text;
    preview.replaceChildren(
      icon(kind === "pictures" ? "image" : "preview"),
      caption,
    );
    label("preview-mode", text);
  }

  /** The commit list and the chosen commit, in the history scope. */
  history() {
    const { commits } = this;
    if (this.workspace.scope !== "history") return;
    el("tree-message").textContent = treeMessage(this.workspace, commits);
    this.commitList.render(commits.commits, commits.selected, commits.more);
    el("history-empty-text").textContent = commits.commits.length
      ? t("history.choose")
      : commits.loading
        ? t("history.loading")
        : t("history.empty");
    this.historyView.render(
      commits.commit,
      commits.details,
      commits.file,
      this.workspace.toggled.history,
    );
  }

  /** The fetch button's tooltip, with how long ago the last fetch was. */
  describeFetch() {
    const failure = this.actions.backgroundFetch().failure;
    const when = fetchedWhen(this.workspace.snapshot.fetchedAt);
    label(
      "fetch",
      t("fetch.title", { when }) + (failure ? "\n" + failure : ""),
    );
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
    const discard = button("discard-selected");
    discard.disabled = !chosen || busy;
    label("discard-selected", t("discard.selected", { count: chosen }));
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
    const switcher = button("branch-button");
    switcher.disabled = !repository || busy;
    switcher.title =
      (snapshot.branch === DETACHED ? t("branch.detachedHint") + "\n" : "") +
      t("branches.title", { branch: branch.textContent ?? "" });
    renderBranchActions(snapshot, repository, busy);
    const fetch = button("fetch");
    const background = this.actions.backgroundFetch();
    fetch.hidden = !canFetch(snapshot, repository);
    const fetching = operations.running === "fetch" || background.running;
    fetch.classList.toggle("spinning", fetching);
    fetch.disabled = busy || background.running;
    this.describeFetch();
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
    el("history").classList.toggle("active", scope === "history");
    el("search").classList.toggle("active", scope === "search");
    this.scopeTabs.show(el(scope), project?.root);
    button("changes").disabled = !project?.git;
    button("files").disabled = !project;
    button("history").disabled = !project?.git;
    button("search").disabled = !project;
    el("tree").hidden = scope === "history" || scope === "search";
    el("commit-list").hidden = scope !== "history";
    el("search-panel").hidden = scope !== "search";
    el("search-results").hidden = scope !== "search";
    const listView = preferences().changesView === "list";
    const viewToggle = button("changes-view");
    viewToggle.hidden = !project?.git;
    viewToggle.classList.toggle("unused", scope !== "changes");
    // Like VS Code, the button shows the view it switches to.
    viewToggle.replaceChildren(icon(listView ? "tree" : "list"));
    label(
      "changes-view",
      t(listView ? "changesView.tree" : "changesView.list"),
    );
    el("tree-message").textContent = treeMessage(workspace, this.commits);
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

    const history = scope === "history";
    el("welcome").hidden = !!project;
    el("no-file").hidden = !project || !!doc.path || history;
    el("document").hidden = !doc.path || history;
    el("history-view").hidden = !history;
    el("file-location").hidden = !doc.path || history;
    if (history) this.history();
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
