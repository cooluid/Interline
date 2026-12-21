import "./style.css";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open, confirm } from "@tauri-apps/plugin-dialog";
import { button, el, iconsInPage } from "./dom";
import { DocumentSession } from "./document-session";
import { CommitAssistant } from "./commit-assistant";
import { ExternalEditors } from "./external-editor";
import { editorSettingsChanged } from "./editor";
import {
  currentLocale,
  resolveLocale,
  setLocale,
  t,
  translatePage,
} from "./i18n";
import { Operations } from "./operations";
import { api, type OpenRequest } from "./api";
import {
  applyAppearance,
  onPreferencesChange,
  preferences,
  updatePreferences,
} from "./preferences";
import {
  ProjectMenu,
  renderWelcomeRecent,
  type ProjectActions,
} from "./project-menu";
import { QuickOpen } from "./quick-open";
import { ProjectSearch } from "./search";
import { imageType } from "./image-view";
import { RemoteCheck } from "./auto-fetch";
import { setUpAppMenus } from "./app-menus";
import { setUpContextMenus } from "./context-menu";
import { inFolder, nameChecker, typedName } from "./new-file";
import { ConflictDialog, PropertyDialog } from "./svn-dialogs";
import { actionFor, combination, keyLabel } from "./shortcuts";
import { TerminalPanel } from "./terminal";
import { History } from "./history";
import { BranchMenu } from "./branch-menu";
import { forgetProject, onRecentChange, rememberProject } from "./recent";
import { SettingsDialog } from "./settings-dialog";
import { describeSidebar, setUpSidebar, toggleSidebar } from "./sidebar";
import { Updates } from "./updates";
import { View } from "./view";
import { Workspace, type Scope } from "./workspace";

const PROJECT_KEY = "interline.project";
const REFRESH_DELAY = 180;

const isMac = navigator.platform.includes("Mac");
const shortcut = (key: string, shift = false) =>
  isMac ? (shift ? "⇧⌘" : "⌘") + key : "Ctrl+" + (shift ? "Shift+" : "") + key;
document.body.classList.toggle("mac", isMac);
applyAppearance();
translatePage();
iconsInPage();

/** Text set from code rather than marked in the page: tooltips that name a shortcut. */
function localizeChrome() {
  el("welcome-open").title = t("open.title", { key: keyLabel("open") });
  el("terminal-toggle").title = t("terminal.toggle", {
    key: keyLabel("terminal"),
  });
  el("save").title = t("save.title", { key: keyLabel("save") });
  el<HTMLTextAreaElement>("commit-message").placeholder = t(
    "commit.placeholder",
    { key: shortcut("↩") },
  );
  button("settings").title = t("settings.buttonTitle", {
    key: shortcut(","),
  });
  describeSidebar(keyLabel("sidebar"));
}
localizeChrome();

const workspace = new Workspace();
const doc = new DocumentSession(workspace, {
  container: el("editor"),
  confirmDiscard: (name) =>
    confirm(t("confirm.discardDraft", { name }), {
      title: "Interline",
      kind: "warning",
      okLabel: t("confirm.discardDraft.ok"),
      cancelLabel: t("confirm.discardDraft.cancel"),
    }),
  status: () => view.status(),
  edited: () => view.documentStatus(),
  tree: () => view.tree(),
  queueRefresh: () => queueRefresh(doc.name === ".gitignore"),
  opened: (path) => quickOpen.remember(path),
});
const operations = new Operations(workspace, doc, {
  render: () => view.tree(),
  refresh,
  confirm: (message, okLabel) =>
    confirm(message, {
      title: "Interline",
      kind: "warning",
      okLabel,
      cancelLabel: t("cancel"),
    }),
  notify: (message) => showError(message),
  trashName: () => t(isMac ? "trash.mac" : "trash.other"),
});
const terminal = new TerminalPanel(showError, () => {
  if (doc.editor && !doc.preview && workspace.scope !== "history")
    doc.editor.focus();
  else button("terminal-toggle").focus();
});
const properties = new PropertyDialog(workspace, operations);
const conflicts = new ConflictDialog(workspace, operations);
const svnPanel = () =>
  [properties, conflicts].find((panel) => panel.dialog.open);
async function selectChange(path: string) {
  if (workspace.abilities.resolve && workspace.change(path)?.status === "U")
    return conflicts.show(path);
  if (path.endsWith("/")) return properties.show(path);
  await doc.select(path);
}

const remoteCheck = new RemoteCheck(workspace, operations, () => view.status());
new BranchMenu({
  root: () => workspace.root,
  busy: () => operations.busy || !workspace.abilities.branches,
  switchTo: (target, goneWorktree) =>
    run(() => operations.switchBranch(target, goneWorktree)),
  openWorktree: (folder) => run(() => openInNewWindow(folder)),
  error: (error) => showError(error),
});
const editors = new ExternalEditors(() => view.status());
const settingsDialog = new SettingsDialog(getVersion, editors);
const updates = new Updates(showError);
const assistant = new CommitAssistant(
  workspace,
  operations,
  () => view.status(),
  settingsDialog,
);
const history = new History(workspace, {
  render: () => view.history(),
  error: (error) => showError(error),
});
const view: View = new View(
  workspace,
  doc,
  operations,
  {
    selectCommit: (hash) => run(() => history.select(hash)),
    moreCommits: () => run(() => history.loadMore()),
    selectCommitFile: (path) => run(() => history.selectFile(path)),
    renderAssistant: () => assistant.render(),
    select: (path) => run(() => selectChange(path)),
    remoteCheck: () => remoteCheck,
    reveal: (path) =>
      run(async () => {
        if (workspace.root) await api.revealFile(workspace.root, path);
      }),
    externalEditor: () => editors.current,
    open: (path) => run(() => openLinked(path)),
    openLink: (url) => run(() => api.openLink(url)),
    picture: async (path) => {
      const root = workspace.root;
      if (!root) return null;
      try {
        const copy = (await api.readImages(root, path, null, null)).current;
        return copy?.data
          ? `data:${imageType(path) ?? "image/png"};base64,${copy.data}`
          : null;
      } catch {
        return null;
      }
    },
    toggle: (path) => {
      workspace.toggle(path);
      view.tree();
      view.fileTree.focus(path);
    },
  },
  history,
);

const quickOpen = new QuickOpen({
  root: () => workspace.root,
  list: async (root) => {
    const listing = await api.listFiles(root);
    return {
      paths: workspace.withUntracked(listing.paths),
      truncated: listing.truncated || !!workspace.snapshot.changesTruncated,
    };
  },
  changes: () => workspace.snapshot.changes,
  current: () => doc.path,
  open: (path) => run(() => openFromQuickOpen(path)),
});

const projectSearch = new ProjectSearch({
  root: () => workspace.root,
  open: (path, line, from, to, focus) =>
    openSearchResult(path, line, from, to, focus).catch(showError),
});

/** Opens a file a Markdown link points to, if the project has it. */
async function openLinked(path: string) {
  const root = workspace.root;
  if (!root) return;
  if (!workspace.change(path)) {
    const data = await api.readDocument(root, path, null, null);
    if (!data.exists) throw t("markdown.missingFile", { path });
  }
  await openFromQuickOpen(path);
}

/**
 * Opens a file found by name, then shows it in the file tree and puts the cursor in it.
 * Search results stay in the sidebar, as in VS Code.
 */
async function openFromQuickOpen(path: string) {
  if (path.endsWith("/")) return selectChange(path);
  if (!(await doc.select(path))) return;
  // Another file may have been opened while this one loaded.
  if (doc.path !== path) return;
  if (workspace.scope !== "search") {
    if (workspace.paths.includes(path)) workspace.reveal(path);
    else {
      workspace.setScope("files", path);
      view.tree();
      await workspace.loadFiles();
    }
    view.tree();
    view.fileTree.scrollTo(path);
  }
  doc.editor?.focus();
}

/** Opens a search result: the file's text, at the line, with the match selected. */
async function openSearchResult(
  path: string,
  line: number,
  from: number,
  to: number,
  focus: boolean,
) {
  if (!(await doc.select(path)) || doc.path !== path) return;
  const editor = doc.editor;
  // A picture, or a file too large for the editor, shows as it is.
  if (!editor) return;
  // The comparison folds lines that didn't change, and the preview has no lines.
  if (doc.preview || editor.mode !== "edit") doc.show("edit");
  editor.reveal(line, from, to);
  if (focus) editor.focus();
}

/**
 * ⇧⌘F / Ctrl+Shift+F, and the Search tab: the search box in the sidebar, with the text
 * selected in the editor when `seed` asks for it.
 */
async function findInFiles(seed: boolean) {
  if (!workspace.project) return;
  const selected =
    seed && doc.editor && !doc.preview && workspace.scope !== "history"
      ? doc.editor.searchSeed
      : "";
  if (selected) projectSearch.seed(selected);
  if (preferences().sidebarHidden) updatePreferences({ sidebarHidden: false });
  if (workspace.scope === "search") {
    projectSearch.focus();
    if (selected) await projectSearch.run();
    return;
  }
  // The panel shows as soon as the scope switches, before the search runs.
  const switching = setScope("search");
  projectSearch.focus();
  await switching;
}

/**
 * Asks in the file tree for the name of a new file in `folder`, then makes it and opens it.
 * `from` is the row asked from.
 */
function newFile(folder: string, from: string) {
  const root = workspace.root;
  if (!root || workspace.scope === "history") return;
  if (folder) workspace.expand(folder);
  view.tree();
  const check = nameChecker(workspace.knownFiles());
  let made: string | undefined;
  view.fileTree.startNaming({
    folder,
    from,
    check: (name) => check(folder, typedName(name)),
    make: async (name) => {
      const path = inFolder(folder, typedName(name));
      await api.createFile(root, path);
      made = path;
      // Made all the same: the tree catches up at the next refresh.
      await refresh().catch(showError);
    },
    closed: () => {
      if (made && workspace.root === root) run(() => openFromQuickOpen(made!));
    },
  });
}

setUpSidebar();

function showError(value: unknown) {
  const box = el("error");
  box.querySelector("span")!.textContent =
    value instanceof Error ? value.message : String(value);
  box.hidden = false;
}
function run(action: () => Promise<unknown>) {
  void action().catch(showError);
}

async function refresh(dropDraft?: () => boolean, relist = true) {
  const result = await workspace.refresh(relist);
  if (!result) return;
  void remoteCheck.maybe();
  if (result.changed) view.tree();
  await doc.refresh(() => workspace.isLatest(result.revision), dropDraft);
  // A commit, pull or checkout may have changed the history being shown.
  if (
    relist &&
    workspace.scope === "history" &&
    !workspace.snapshot.workingCopy
  )
    await history.refresh();
}

async function save() {
  if (!operations.running) await doc.save();
}

/**
 * Opens a file in the user's code editor: by default the open one, at the cursor, after
 * saving unsaved edits.
 */
async function openExternally(path = doc.path) {
  const editor = editors.current;
  const root = workspace.root;
  if (!editor || !root || !path) return;
  if (path !== doc.path)
    return api.openInEditor(root, path, editor.id, null, null);
  const { file } = doc;
  if (!file?.exists || workspace.scope === "history") return;
  // The editor reads the file from disk. A draft that conflicts with it stays here.
  if (doc.dirty && !doc.conflicted) await save();
  const cursor = doc.editor && !doc.preview ? doc.editor.cursor : null;
  await api.openInEditor(
    root,
    path,
    editor.id,
    cursor?.line ?? null,
    cursor?.column ?? null,
  );
}

async function commit() {
  const message = el<HTMLTextAreaElement>("commit-message");
  if (await operations.commit(message.value)) {
    assistant.reset();
    message.value = "";
    view.status();
  }
}

// Bursts of file events collapse into one refresh, and at most one runs at a time.
let refreshTimer: number | undefined;
let refreshing = false;
let refreshAgain = false;
let relistQueued = false;
function queueRefresh(relist = true) {
  relistQueued ||= relist;
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => run(queuedRefresh), REFRESH_DELAY);
}
async function queuedRefresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  const relist = relistQueued;
  relistQueued = false;
  try {
    await refresh(undefined, relist);
  } finally {
    refreshing = false;
    if (refreshAgain) {
      refreshAgain = false;
      queueRefresh(false);
    }
  }
}

/** Switches the sidebar at once; the list it shows is brought up to date after. */
async function setScope(next: Scope) {
  if (!workspace.setScope(next, doc.path)) return;
  if (next === "history") doc.cancelFormat();
  view.fileTree.stopNaming(false);
  view.tree();
  if (next === "search") await projectSearch.refresh();
  if (next === "files" && (await workspace.loadFiles())) view.tree();
  if (next === "history") await history.refresh();
}

/** Commit messages being written, by project, so that switching projects keeps each draft. */
const messageDrafts = new Map<string, string>();

/** Opens a project in this window; `file` is shown in it instead of the first change. */
async function activate(folder: string, file: string | null = null) {
  const previous = workspace.root;
  let next;
  try {
    next = await workspace.open(folder);
  } catch (e) {
    // A recent project that was moved or deleted leaves the list.
    forgetProject(folder);
    renderWelcomeRecent(projectActions);
    throw e;
  }
  // Another window has it open, and has come to the front.
  if (!next) return;
  terminal.setProject(next);
  const message = el<HTMLTextAreaElement>("commit-message");
  if (previous) messageDrafts.set(previous, message.value);
  message.value = messageDrafts.get(next.root) ?? "";
  assistant.reset();
  quickOpen.reset();
  projectSearch.reset();
  view.fileTree.stopNaming(false);
  doc.close();
  el("error").hidden = true;
  view.tree();
  localStorage.setItem(PROJECT_KEY, next.root);
  rememberProject(next);
  if (next.warning) showError(next.warning);
  await refresh();
  if (file) await openFromQuickOpen(file);
  const first = Object.keys(workspace.snapshot.changes).find(
    (path) => !path.endsWith("/"),
  );
  if (workspace.scope === "changes" && first && !doc.path)
    await doc.select(first);
}

/** A file or folder from the Finder: its project opens here, unless this one has it open. */
async function openRequested({ root, file }: OpenRequest) {
  if (root !== workspace.root) {
    if (operations.busy || svnPanel() || !(await doc.canLeave())) return;
    await activate(root, file);
  } else if (file) await openFromQuickOpen(file);
}

let choosing = false;
/** Asks for a project folder; null when cancelled or when a dialog is already up. */
async function pickFolder() {
  if (choosing) return null;
  choosing = true;
  try {
    return await open({
      directory: true,
      multiple: false,
      title: t("open.dialogTitle"),
    });
  } finally {
    choosing = false;
  }
}

async function chooseProject() {
  if (operations.busy) return;
  const folder = await pickFolder();
  if (folder) await openHere(folder);
}

async function openHere(folder: string) {
  if (operations.busy || folder === workspace.root) return;
  if (await doc.canLeave()) await activate(folder);
}

async function openInNewWindow(folder: string) {
  try {
    await api.newWindow(folder);
  } catch (e) {
    forgetProject(folder);
    throw e;
  }
}

const projectActions: ProjectActions = {
  current: () => workspace.root ?? null,
  busy: () => operations.busy,
  openHere: (root) => run(() => openHere(root)),
  openInNewWindow: (root) => run(() => openInNewWindow(root)),
  chooseHere: () => run(chooseProject),
  chooseInNewWindow: () =>
    run(async () => {
      const folder = await pickFolder();
      if (folder) await openInNewWindow(folder);
    }),
  newWindow: () => run(() => api.newWindow(null)),
  shortcut,
};
const projectMenu = new ProjectMenu(projectActions);
onRecentChange(() => renderWelcomeRecent(projectActions));

setUpContextMenus(showError);
setUpAppMenus({
  root: () => workspace.root,
  change: (path) => workspace.change(path),
  discardable: (path) => operations.discardableAt(path),
  properties: () => workspace.abilities.properties,
  showProperties: (path) => void properties.show(path),
  resolve: (path) => run(() => conflicts.show(path)),
  busy: () => operations.busy,
  discard: (path) => operations.discard(path),
  changedIn: (folder) =>
    operations.discardableOf(
      Object.keys(workspace.snapshot.changes).filter((path) =>
        path.startsWith(folder + "/"),
      ),
    ),
  discardMany: (paths) => operations.discardMany(paths),
  listsFiles: () =>
    !!workspace.root &&
    workspace.scope !== "history" &&
    workspace.scope !== "search",
  newFile,
  canFormat: () => doc.canFormat && !doc.formatting,
  format: formatDocument,
  externalEditor: () => editors.current,
  openInEditor: (path) => openExternally(path),
  reveal: async (path) => {
    if (workspace.root) await api.revealFile(workspace.root, path);
  },
  current: () =>
    doc.path ? { path: doc.path, exists: !!doc.file?.exists } : undefined,
  commits: () => history.commits,
  shownCommit: () => history.commit,
  message: async (hash) => {
    const root = workspace.root;
    return root ? (await api.readCommit(root, hash)).message.trimEnd() : "";
  },
  openInNewWindow: (root) => {
    projectMenu.hide(false);
    projectActions.openInNewWindow(root);
  },
  forgetProject: (root) => {
    forgetProject(root);
    renderWelcomeRecent(projectActions);
    projectMenu.refresh();
  },
  run,
});

async function reload() {
  if (await doc.reload()) await refresh();
}

el("error").querySelector("button")!.onclick = () => {
  el("error").hidden = true;
};
button("welcome-open").onclick = () => run(chooseProject);
button("settings").onclick = () => run(() => assistant.configure());
button("generate-message").onclick = () => run(() => assistant.generate());
button("changes").onclick = () => run(() => setScope("changes"));
button("history").onclick = () => run(() => setScope("history"));
button("search").onclick = () => run(() => findInFiles(false));
button("changes-view").onclick = () =>
  updatePreferences({
    changesView: preferences().changesView === "list" ? "tree" : "list",
  });
for (const id of ["files", "browse"])
  button(id).onclick = () => run(() => setScope("files"));
function formatDocument() {
  if (!operations.busy) run(() => doc.format());
}
button("format").onclick = formatDocument;
button("save").onclick = () => run(save);
button("selection-count").onclick = (event) =>
  doc.editor?.matches?.next(event.shiftKey ? -1 : 1);
button("discard").onclick = () => run(() => operations.discard());
button("discard-selected").onclick = () =>
  run(() => operations.discardMany(workspace.selected));
button("pull").onclick = () => run(() => operations.pull());
button("update").onclick = () =>
  run(async () => {
    if ((await operations.update()) && workspace.scope === "history")
      await history.refresh();
  });
button("properties").onclick = () => void properties.show();
button("resolve").onclick = () => run(() => conflicts.show(doc.path));
button("fetch").onclick = () => run(() => operations.fetch());
// The tooltip says how long ago the last fetch was, which changes as time passes.
button("fetch").onpointerenter = () => view.describeFetch();
button("push").onclick = () =>
  run(async () => {
    if (await operations.push()) remoteCheck.synced();
  });
button("cancel-operation").onclick = () => run(() => operations.cancel());
el("commit-panel").onsubmit = (event) => {
  event.preventDefault();
  run(commit);
};
el("commit-message").oninput = () => view.status();
el("commit-message").onkeydown = (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    run(commit);
  }
};
el<HTMLInputElement>("select-all").onchange = (event) => {
  const included = (event.target as HTMLInputElement).checked;
  workspace.selection.set(Object.keys(workspace.snapshot.changes), included);
  view.tree();
};
button("reload").onclick = () => run(reload);
el<HTMLSelectElement>("encoding").onchange = (event) => {
  const select = event.target as HTMLSelectElement;
  const [action, encoding] = select.value.split(":");
  select.value = "";
  if (action === "reopen") run(() => doc.reopen(encoding));
  else if (action === "save") run(() => doc.convert(encoding));
};
button("diff-mode").onclick = () => doc.show("diff");
button("edit-mode").onclick = () => doc.show("edit");
button("preview-mode").onclick = () => doc.showPreview();
button("open-external").onclick = () => run(openExternally);

// Global actions take precedence over editor shortcuts. A terminal owns its
// keystrokes except for the single binding that hides it.
window.addEventListener(
  "keydown",
  (event) => {
    if (settingsDialog.open || svnPanel() || event.isComposing) return;
    const key = combination(event);
    if (!key) return;
    const action = actionFor(key);
    if (quickOpen.open && action !== "quick") return;
    if (
      el("terminal-panel").contains(event.target as Node) &&
      action !== "terminal"
    )
      return;
    const use = (callback: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) callback();
    };
    if (!isMac && key === "Ctrl+Shift+N") return use(projectActions.newWindow);
    if (key === (isMac ? "Cmd+Comma" : "Ctrl+Comma"))
      return use(() => run(() => assistant.configure()));
    switch (action) {
      case "terminal":
        if (workspace.project) use(() => terminal.toggle());
        break;
      case "format":
        if (!typingInField(event.target) && doc.canFormat) use(formatDocument);
        break;
      case "external":
        use(() => run(openExternally));
        break;
      case "search":
        use(() => run(() => findInFiles(true)));
        break;
      case "quick":
        use(() => quickOpen.show());
        break;
      case "sidebar":
        use(toggleSidebar);
        break;
      case "open":
      case "save":
        use(() => {
          projectMenu.hide(false);
          run(action === "open" ? chooseProject : save);
        });
        break;
    }
  },
  true,
);

// The receiving app needs a native file, not the web view's text or image data URL.
document.addEventListener("dragstart", (event) => {
  const source = (event.target as Element).closest<HTMLElement>(
    "#tree .tree-row, .search-file, #filename, #image-view img",
  );
  if (!source) return;
  event.preventDefault();
  const root = workspace.root!;
  const path = source.dataset.path ?? doc.path;
  run(() => api.dragFile(root, path));
});

el("tree").onkeydown = (event) =>
  view.fileTree.navigate(event, (path) => {
    if (!doc.dirty && !path.endsWith("/")) run(() => doc.select(path));
  });

// CodeMirror handles its own bindings first. The file tree and the paged
// comparison also offer find and change navigation.
window.addEventListener("keydown", (event) => {
  if (
    event.defaultPrevented ||
    document.querySelector("dialog[open]") ||
    el("terminal-panel").contains(event.target as Node)
  )
    return;
  const action = actionFor(combination(event));
  if (action !== "find" && action !== "next" && action !== "previous") return;
  const direction = action === "previous" ? -1 : 1;
  if (view.activeLarge.active) {
    event.preventDefault();
    if (action === "find") view.activeLarge.find();
    else view.activeLarge.move(direction);
  } else if (
    !typingInField(event.target) &&
    doc.editor &&
    !doc.preview &&
    workspace.scope !== "history"
  ) {
    event.preventDefault();
    if (action === "find") doc.editor.find();
    else {
      doc.editor.focus();
      doc.editor.goToChange(direction);
    }
  }
});

/** Text fields of the page itself; the editor handles its own shortcuts first. */
function typingInField(target: EventTarget | null) {
  return (
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
  );
}

/** The system's language, as the backend reports it; the web view cannot tell. */
let systemLocale = "";

/** Puts the interface, the backend's messages and the menu bar in the chosen language. */
async function applyLocale() {
  const locale = resolveLocale(preferences().locale, systemLocale);
  if (locale !== currentLocale()) {
    setLocale(locale);
    localizeChrome();
    settingsDialog.localize();
    updates.render();
    view.imageView.localize();
    view.fileInfo.localize();
    view.markdownView.localize();
    view.historyView.localize();
    projectSearch.localize();
    editorSettingsChanged();
    doc.editor?.applySettings();
    view.tree();
  }
  await api.setLocale(locale);
  // Text that came from the backend, such as why a branch cannot be published.
  if (workspace.project) queueRefresh();
}

onPreferencesChange((next, previous) => {
  applyAppearance(next);
  const rebound = next.shortcuts !== previous.shortcuts;
  if (
    rebound ||
    next.wrap !== previous.wrap ||
    next.tabSize !== previous.tabSize
  )
    editorSettingsChanged();
  if (rebound) {
    localizeChrome();
    settingsDialog.localize();
    view.historyView.localize();
    projectMenu.refresh();
    view.tree();
  }
  if (next.changesView !== previous.changesView) view.tree();
  if (next.externalEditor !== previous.externalEditor) view.status();
  if (
    next.wrap !== previous.wrap ||
    next.tabSize !== previous.tabSize ||
    next.changesView !== previous.changesView
  )
    view.history();
  if (next.autoFetch !== previous.autoFetch) void remoteCheck.maybe();
  if (next.autoUpdate && !previous.autoUpdate) updates.maybe();
  if (
    next.sidebarHidden !== previous.sidebarHidden ||
    next.sidebarWidth !== previous.sidebarWidth
  )
    describeSidebar(keyLabel("sidebar"));
  doc.editor?.applySettings();
  if (next.locale !== previous.locale) run(applyLocale);
});

async function start() {
  systemLocale = await api.systemLocale();
  await applyLocale();
  // Events for this window only: each window has its own project. Listened for before the
  // window asks what to open first: from then on, files from the Finder come as events.
  const current = getCurrentWebviewWindow();
  await current.listen("open-settings", () => run(() => assistant.configure()));
  // After the project this window starts on, so that the two don't open at once.
  await current.listen<OpenRequest>("open-file", (e) =>
    run(async () => {
      await starting.catch(() => {});
      await openRequested(e.payload);
    }),
  );
  await current.listen("check-updates", () => {
    settingsDialog.show("about");
    updates.check();
  });
  await current.listen<[string, boolean]>(
    "workspace-changed",
    ({ payload: [root, relist] }) => {
      if (root === workspace.root) queueRefresh(relist);
    },
  );
  await getCurrentWindow().onCloseRequested(async (event) => {
    // Quitting midway could leave a commit without its index update, or a pull half done.
    // A window that stays open also stops a restart into an update.
    const blocker = operations.closeBlocker;
    if (blocker) {
      event.preventDefault();
      showError(blocker);
      void api.cancelRestart();
      return;
    }
    const panel = svnPanel();
    if (panel) {
      event.preventDefault();
      await panel.close();
      void api.cancelRestart();
      return;
    }
    if (doc.saving || doc.dirty) {
      event.preventDefault();
      if (!doc.saving && (await doc.canLeave()))
        await getCurrentWindow().destroy();
      else void api.cancelRestart();
    }
  });
  // When the app starts for a file from the Finder, this waits for that file's project.
  const role = await api.windowStart();
  window.addEventListener("focus", () => {
    if (!workspace.project) return;
    queueRefresh();
  });
  void editors.load();
  // Updates are a convenience: when they cannot start, the app works on without them.
  updates.start().catch(() => {});
  renderWelcomeRecent(projectActions);
  // The main window reopens the last project; other windows open theirs, or start empty.
  if (role.open) await activate(role.open, role.file);
  else if (role.main) {
    const previous = localStorage.getItem(PROJECT_KEY);
    if (!previous) return;
    try {
      await activate(previous);
    } catch (e) {
      localStorage.removeItem(PROJECT_KEY);
      throw e;
    }
  }
}

view.tree();
const starting = start();
starting.catch(showError);
