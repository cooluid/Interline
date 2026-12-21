import {
  changeTitle,
  FILE_LIST_LIMIT,
  type EditorChoice,
  type Snapshot,
  type WorkingCopy,
} from "./api";
import { keyLabel } from "./shortcuts";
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
import { LargeDiffView } from "./large-diff";
import { HistoryView } from "./history-view";
import { ScopeTabs } from "./scope-tabs";
import type { History } from "./history";
import type { Workspace } from "./workspace";

export interface ViewActions extends MarkdownHost {
  select(path: string): void;
  selectCommit(hash: string): void;
  moreCommits(): void;
  selectCommitFile(path: string): void;
  remoteCheck(): { running: boolean; changed: boolean; failure: string };
  /** Shows a project file in the Finder. */
  reveal(path: string): void;
  /** The code editor that files open in, if one is installed. */
  externalEditor(): EditorChoice | undefined;
  toggle(path: string): void;
  renderAssistant(): void;
}

const DETACHED = "HEAD (no branch)";

function statusText(
  workspace: Workspace,
  doc: DocumentSession,
  operations: Operations,
) {
  if (operations.running)
    return operations.cancelling
      ? t("status.cancelling")
      : operationLabels(operations.running);
  if (doc.formatting) return t("format.running");
  if (doc.loading) return t("status.loading");
  if (doc.saving) return t("status.saving");
  if (doc.conflicted) return t("status.conflict");
  if (doc.dirty) return t("status.unsaved");
  if (doc.file?.large) return t("large.title");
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
  if (workspace.change(doc.path)?.status === "N")
    return workspace.project?.vcs === "svn"
      ? t("note.nested.svn")
      : t("note.nested");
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
    limitMb: file.limitMb,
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
  if (workspace.snapshot.changesTruncated)
    return t("tree.unversionedTruncated");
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

/**
 * How a Subversion working copy is named in place of a branch: where it is in the repository
 * (such as `trunk`, or the repository's name at its root), and its revision.
 */
function workingCopyName({ url, relativeUrl, revision }: WorkingCopy) {
  const path =
    relativeUrl.replace(/^\^\/?/, "") ||
    url.replace(/\/+$/, "").split("/").pop() ||
    url;
  const name = decodeURIComponent(path);
  return revision === null ? name : `${name} · r${revision}`;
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
  changed: boolean,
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
  el("behind").textContent = changed ? "●" : countLabel(behind);
  el("behind").classList.toggle("remote-changed", changed);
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
      changed
        ? t("pull.from", { upstream }) + "\n" + t("fetch.changed")
        : behind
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
  readonly large = new LargeDiffView(el("working-large"), false);
  get activeLarge() {
    return this.workspace.scope === "history"
      ? this.historyView.large
      : this.large;
  }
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
      root: () => workspace.root,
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
    this.documentStatus();
    this.versionControl();
  }

  documentStatus() {
    const { workspace, doc, operations } = this;
    const { editor, file } = doc;
    const dirty = doc.dirty;
    const change = workspace.change(doc.path);

    el("filename").textContent = doc.name;
    el("filename").draggable =
      !!file?.exists && !file.directory && change?.status !== "N";
    el("crumb").textContent = doc.path.split("/").slice(0, -1).join(" / ");
    el("file-location").title = doc.path;
    const pictures = doc.pictures;
    const markdown = doc.markdown;
    const info = pictures ? undefined : fileInfo(workspace, doc);
    const note = pictures || info ? "" : fileNote(workspace, doc);
    el("file-note").textContent = note;
    el("file-note").hidden = !note;
    this.large.show(workspace.root, file?.large);
    el("editor").hidden =
      !!file?.large || !!note || !!pictures || !!info || !!markdown;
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
      (!!editor || !!file.large || (file.tooLarge && !file.binary));
    el("file-tools").hidden = history || (!editor && !discardable && !openable);
    const format = button("format");
    format.hidden = !doc.canFormat;
    format.disabled = operations.busy;
    if (format.classList.contains("formatting") !== doc.formatting) {
      format.classList.toggle("formatting", doc.formatting);
      format.replaceChildren(icon(doc.formatting ? "close" : "format"));
    }
    format.title = t(doc.formatting ? "format.cancel" : "format.title", {
      key: keyLabel("format"),
    });
    format.setAttribute(
      "aria-label",
      t(doc.formatting ? "format.cancel" : "format.label"),
    );
    button("open-external").hidden = !openable;
    if (external)
      label(
        "open-external",
        t("editor.open", { name: external.name, key: keyLabel("external") }),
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
    el("svn-conflict").hidden =
      !workspace.abilities.resolve || change?.status !== "U";
    button("resolve").disabled = operations.busy;

    const badge = el("change-label");
    badge.textContent = change ? changeTitle(change) : "";
    badge.className = change ? "b-" + change.status : "";
    badge.hidden = !change;

    el("diff-mode").hidden =
      (!change && !(workspace.abilities.changes && dirty)) || !!file?.lfs;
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
      !!file.large ||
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
    const matches = button("selection-count");
    const count = !history && !doc.preview && editor?.matches?.count;
    matches.hidden = !count;
    if (count) {
      matches.textContent = t("matches.count", { count });
      matches.title = t("matches.next");
    }
    if (editor && doc.path && !doc.preview && !history) {
      const { line, column, selections } = editor.cursor;
      el("cursor").textContent =
        t("status.cursor", { line, column }) +
        (selections > 1 ? t("status.selections", { count: selections }) : "");
    } else {
      el("cursor").textContent = "";
    }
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
    const { changed, failure } = this.actions.remoteCheck();
    const when = fetchedWhen(this.workspace.snapshot.fetchedAt);
    label(
      "fetch",
      [t("fetch.title", { when }), changed && t("fetch.changed"), failure]
        .filter(Boolean)
        .join("\n"),
    );
  }

  /** The commit panel and the branch bar. */
  private versionControl() {
    const { workspace, operations } = this;
    const { project, scope, snapshot } = workspace;
    const able = workspace.abilities;
    const busy = operations.busy;
    button("welcome-open").disabled = busy;

    const total = workspace.committablePaths.length;
    const selected = workspace.selected;
    const chosen = selected.length;
    el("commit-panel").hidden = !able.changes || scope !== "changes" || !total;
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
          ? t(
              snapshot.workingCopy
                ? selected.some((path) => path.endsWith("/"))
                  ? "svn.items"
                  : "commit.server"
                : "commit.files",
              {
                count: chosen,
              },
            )
          : t("commit.button");

    const branch = el("branch");
    const copy = snapshot.workingCopy;
    branch.textContent = copy
      ? workingCopyName(copy)
      : snapshot.branch === DETACHED
        ? t("branch.detached")
        : snapshot.branch || (project ? t("branch.folder") : t("branch.local"));
    const switcher = button("branch-button");
    switcher.disabled = !able.branches || busy;
    switcher.title = copy
      ? t("workingCopy.title", {
          url: copy.url,
          revision: copy.revision ?? "?",
        })
      : (snapshot.branch === DETACHED ? t("branch.detachedHint") + "\n" : "") +
        t("branches.title", { branch: branch.textContent ?? "" });
    const check = this.actions.remoteCheck();
    renderBranchActions(snapshot, able.remotes, busy, check.changed);
    button("properties").hidden = !able.properties;
    button("properties").disabled = busy;
    const update = button("update");
    update.hidden = !able.update;
    update.disabled = busy;
    label("update", t("update.title"));
    const fetch = button("fetch");
    fetch.hidden = !canFetch(snapshot, able.remotes);
    const fetching = operations.running === "fetch" || check.running;
    fetch.classList.toggle("spinning", fetching);
    fetch.disabled = busy;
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
    const able = workspace.abilities;
    button("changes").disabled = !able.changes;
    button("files").disabled = !project;
    button("history").disabled = !able.history;
    button("search").disabled = !project;
    el("tree").hidden = scope === "history" || scope === "search";
    el("commit-list").hidden = scope !== "history";
    el("search-panel").hidden = scope !== "search";
    el("search-results").hidden = scope !== "search";
    const listView = preferences().changesView === "list";
    const viewToggle = button("changes-view");
    viewToggle.hidden = !able.changes;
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
      draggable: true,
      changes: snapshot.changes,
      current: doc.path,
      defaultOpen: scope === "changes",
      toggled: workspace.toggled[scope],
      selection:
        scope === "changes" && able.changes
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
      vcs: project?.vcs ?? null,
      svnRoots: workspace.svnRoots,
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
    const props =
      scope === "changes" &&
      paths.length > 0 &&
      paths.every((path) => path.endsWith("/"));
    el("empty-title").textContent = props
      ? t("svn.properties")
      : clean
        ? t("empty.clean")
        : t("empty.choose");
    el("empty-detail").textContent = props
      ? t("svn.note")
      : clean
        ? t("empty.cleanDetail")
        : t("empty.chooseDetail", { key: keyLabel("quick") });
    el("browse").hidden = scope === "files";
    this.status();
  }
}
