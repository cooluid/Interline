import "./style.css";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, confirm } from "@tauri-apps/plugin-dialog";
import { button, el, iconsInPage } from "./dom";
import { DocumentSession } from "./document-session";
import { CommitAssistant } from "./commit-assistant";
import { editorSettingsChanged } from "./editor";
import {
  currentLocale,
  resolveLocale,
  setLocale,
  t,
  translatePage,
} from "./i18n";
import { Operations } from "./operations";
import { api } from "./api";
import {
  applyAppearance,
  onPreferencesChange,
  preferences,
} from "./preferences";
import { QuickOpen } from "./quick-open";
import { SettingsDialog } from "./settings-dialog";
import { focusPath, navigateTree } from "./tree";
import { View } from "./view";
import { Workspace, type Scope } from "./workspace";

const PROJECT_KEY = "interline.project";
const REFRESH_DELAY = 180;

const isMac = navigator.platform.includes("Mac");
const shortcut = (key: string) => (isMac ? "⌘" : "Ctrl+") + key;
document.body.classList.toggle("mac", isMac);
applyAppearance();
translatePage();
iconsInPage();

/** Text set from code rather than marked in the page: tooltips that name a shortcut. */
function localizeChrome() {
  el("open").title = t("open.title", { key: shortcut("O") });
  el("save").title = t("save.title", { key: shortcut("S") });
  el<HTMLTextAreaElement>("commit-message").placeholder = t(
    "commit.placeholder",
    { key: shortcut("↩") },
  );
  button("settings").title = t("settings.buttonTitle", {
    key: shortcut(","),
  });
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
  tree: () => view.tree(),
  queueRefresh,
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
const settingsDialog = new SettingsDialog(getVersion);
const assistant = new CommitAssistant(
  workspace,
  operations,
  () => view.status(),
  settingsDialog,
);
const view: View = new View(workspace, doc, operations, {
  renderAssistant: () => assistant.render(),
  select: (path) => run(() => doc.select(path)),
  toggle: (path) => {
    workspace.toggle(path);
    view.tree();
    focusPath(el("tree"), path);
  },
});

const quickOpen = new QuickOpen({
  root: () => workspace.root,
  list: (root) => api.listFiles(root),
  changes: () => workspace.snapshot.changes,
  current: () => doc.path,
  open: (path) => run(() => openFromQuickOpen(path)),
});

/** Opens a file found by name, then shows it in the file tree and puts the cursor in it. */
async function openFromQuickOpen(path: string) {
  if (!(await doc.select(path))) return;
  // Another file may have been opened while this one loaded.
  if (doc.path !== path) return;
  if (workspace.paths.includes(path)) workspace.reveal(path);
  else await workspace.setScope("files", path);
  view.tree();
  el("tree")
    .querySelector('[data-path="' + CSS.escape(path) + '"]')
    ?.scrollIntoView({ block: "nearest" });
  doc.editor?.focus();
}

function showError(value: unknown) {
  const box = el("error");
  box.querySelector("span")!.textContent =
    value instanceof Error ? value.message : String(value);
  box.hidden = false;
}
function run(action: () => Promise<unknown>) {
  void action().catch(showError);
}

async function refresh(dropDraft = false) {
  const result = await workspace.refresh();
  if (!result) return;
  if (result.changed) view.tree();
  await doc.refresh(() => workspace.isLatest(result.revision), dropDraft);
}

async function save() {
  if (!operations.running) await doc.save();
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
function queueRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => run(queuedRefresh), REFRESH_DELAY);
}
async function queuedRefresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    await refresh();
  } finally {
    refreshing = false;
    if (refreshAgain) {
      refreshAgain = false;
      queueRefresh();
    }
  }
}

async function setScope(next: Scope) {
  if (await workspace.setScope(next, doc.path)) view.tree();
}

async function activate(folder: string) {
  const next = await workspace.open(folder);
  assistant.reset();
  quickOpen.reset();
  doc.close();
  el("error").hidden = true;
  view.tree();
  localStorage.setItem(PROJECT_KEY, next.root);
  if (next.warning) showError(next.warning);
  await refresh();
  const first = Object.keys(workspace.snapshot.changes)[0];
  if (workspace.scope === "changes" && first && !doc.path)
    await doc.select(first);
}

let choosing = false;
async function chooseProject() {
  if (choosing || operations.busy) return;
  choosing = true;
  try {
    const folder = await open({
      directory: true,
      multiple: false,
      title: t("open.dialogTitle"),
    });
    if (folder && (await doc.canLeave())) await activate(folder);
  } finally {
    choosing = false;
  }
}

async function reload() {
  if (await doc.reload()) await refresh();
}

el("error").querySelector("button")!.onclick = () => {
  el("error").hidden = true;
};
for (const id of ["open", "welcome-open"])
  button(id).onclick = () => run(chooseProject);
button("settings").onclick = () => run(() => assistant.configure());
button("generate-message").onclick = () => run(() => assistant.generate());
button("changes").onclick = () => run(() => setScope("changes"));
for (const id of ["files", "browse"])
  button(id).onclick = () => run(() => setScope("files"));
button("save").onclick = () => run(save);
button("discard").onclick = () => run(() => operations.discard());
button("pull").onclick = () => run(() => operations.pull());
button("push").onclick = () => run(() => operations.push());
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

el("tree").onkeydown = (event) =>
  navigateTree(event, el("tree"), (path) => {
    if (!doc.dirty) run(() => doc.select(path));
  });
window.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (assistant.settings.open) return;
  if (key === "p" && (isMac ? e.metaKey : e.ctrlKey)) {
    // Also keeps the webview from opening its print dialog.
    e.preventDefault();
    quickOpen.show();
    return;
  }
  if (quickOpen.open) return;
  if (key === ",") {
    e.preventDefault();
    run(() => assistant.configure());
    return;
  }
  if (key === "o" || key === "s") {
    e.preventDefault();
    run(key === "o" ? chooseProject : save);
  } else if (
    key === "f" &&
    (isMac ? e.metaKey : e.ctrlKey) &&
    !e.defaultPrevented &&
    !typingInField(e.target) &&
    doc.editor
  ) {
    // Find also works from the file tree, as in VS Code's editor area.
    e.preventDefault();
    doc.editor.find();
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
  if (next.wrap !== previous.wrap || next.tabSize !== previous.tabSize)
    editorSettingsChanged();
  doc.editor?.applySettings();
  if (next.locale !== previous.locale) run(applyLocale);
});

async function start() {
  systemLocale = await api.systemLocale();
  await applyLocale();
  await listen("open-settings", () => run(() => assistant.configure()));
  await listen<string>("workspace-changed", (e) => {
    if (e.payload === workspace.root) queueRefresh();
  });
  await getCurrentWindow().onCloseRequested(async (event) => {
    // Quitting midway could leave a commit without its index update, or a pull half done.
    const blocker = operations.closeBlocker;
    if (blocker) {
      event.preventDefault();
      showError(blocker);
      return;
    }
    if (doc.saving || doc.dirty) {
      event.preventDefault();
      if (!doc.saving && (await doc.canLeave()))
        await getCurrentWindow().destroy();
    }
  });
  window.addEventListener("focus", () => {
    if (workspace.project) queueRefresh();
  });
  const previous = localStorage.getItem(PROJECT_KEY);
  if (previous) {
    try {
      await activate(previous);
    } catch (e) {
      localStorage.removeItem(PROJECT_KEY);
      throw e;
    }
  }
}

view.tree();
run(start);
