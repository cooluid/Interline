import type { Change, Commit, EditorChoice } from "./api";
import {
  contextMenu,
  copyText,
  editorEntries,
  editorOf,
  menuText,
  type Command,
  type Entries,
} from "./context-menu";
import { revealKey } from "./file-info";
import { t } from "./i18n";
import { folderOf } from "./new-file";
import { accelerator } from "./shortcuts";
import { discardLabel } from "./operations";

/** What the right-click menus act on and with. */
export interface AppMenuHost {
  root(): string | undefined;
  /** A file's change in the working tree, if it has one. */
  change(path: string): Change | undefined;
  /** A file's change, if it is one that can be discarded. */
  discardable(path: string): Change | undefined;
  /** Whether an operation or a save is under way: discarding waits for it. */
  busy(): boolean;
  /** Whether the file tree lists files, which new ones can join. */
  listsFiles(): boolean;
  /** Asks in the file tree for the name of a new file in `folder`; `from` is the row clicked. */
  newFile(folder: string, from: string): void;
  properties(): boolean;
  showProperties(path: string): void;
  resolve(path: string): void;
  discard(path: string): Promise<unknown>;
  /** The changes in a folder that can be discarded. */
  changedIn(folder: string): string[];
  discardMany(paths: string[]): Promise<unknown>;
  canFormat(): boolean;
  format(): void;
  externalEditor(): EditorChoice | undefined;
  /** Opens a file in the external editor; the open file after saving, at its cursor. */
  openInEditor(path: string): Promise<unknown>;
  reveal(path: string): Promise<unknown>;
  /** The file open in the editor, if one is, and whether it is on disk. */
  current(): { path: string; exists: boolean } | undefined;
  commits(): Commit[];
  /** The commit whose page is shown in the history. */
  shownCommit(): Commit | undefined;
  /** A commit's full message. */
  message(hash: string): Promise<string>;
  openInNewWindow(root: string): void;
  forgetProject(root: string): void;
  /** Runs an action, reporting what went wrong. */
  run(action: () => Promise<unknown>): void;
}

/** The full path of a project file, with the separators of the system the root came from. */
export function fullPath(root: string, path: string) {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(root);
  const separator = windows ? "\\" : "/";
  const base = root.replace(/[\\/]+$/, "");
  return base + separator + (windows ? path.replace(/\//g, "\\") : path);
}

/** Menus for the app's own lists: files, commits, links and recent projects. */
export function setUpAppMenus(host: AppMenuHost) {
  const copy = (label: string, text: () => string | Promise<string>) => ({
    label,
    run: () => host.run(async () => copyText(await text())),
  });

  const copyPaths = (path: string): Entries => {
    const root = host.root();
    return [
      !!root && copy(menuText("context.copyPath"), () => fullPath(root, path)),
      copy(menuText("context.copyRelativePath"), () => path),
    ];
  };

  /** The external editor, for a file on disk; ⇧⌘A names it for the open file. */
  const openIn = (path: string, current: boolean): Command | undefined => {
    const editor = host.externalEditor();
    if (!editor) return;
    return {
      label: t("context.openIn", { name: editor.name }),
      shortcut: current ? accelerator("external") : undefined,
      run: () => host.run(() => host.openInEditor(path)),
    };
  };

  const fileEntries = (path: string, folder: boolean): Entries => {
    const change = host.change(path);
    // A deleted file is not on disk; a nested repository is a folder of its own.
    const onDisk = change?.status !== "D";
    const discardable = !folder && host.discardable(path);
    const changedIn = folder ? host.changedIn(path) : [];
    const current = host.current()?.path === path;
    return [
      !folder &&
        !path.endsWith("/") &&
        onDisk &&
        change?.status !== "N" &&
        openIn(path, current),
      (folder || onDisk) && {
        label: t(revealKey),
        run: () => host.run(() => host.reveal(path)),
      },
      "separator",
      ...copyPaths(path),
      "separator",
      discardable && {
        label: discardLabel(discardable.status) + "…",
        enabled: !host.busy(),
        run: () => host.run(() => host.discard(path)),
      },
      changedIn.length > 0 && {
        label: t("discard.folder"),
        enabled: !host.busy(),
        run: () => host.run(() => host.discardMany(changedIn)),
      },
    ];
  };

  const newFile = (folder: string, from: string): Command => ({
    label: t("context.newFile"),
    run: () => host.newFile(folder, from),
  });

  contextMenu(
    "#tree .tree-row",
    (row) => {
      const folder = row.classList.contains("directory");
      const path = folder
        ? row.dataset.path!.replace(/\/$/, "")
        : row.dataset.path!;
      const root = host.root();
      return [
        !!root &&
          row.dataset.workingCopy === "true" && {
            label: t("svn.openChild"),
            run: () => host.openInNewWindow(fullPath(root, path)),
          },
        host.properties() &&
          (folder || path.endsWith("/")) && {
            label: t("svn.properties") + "…",
            enabled: !host.busy(),
            run: () => host.showProperties(path),
          },
        host.properties() &&
          host.change(path)?.status === "U" && {
            label: t("svn.resolve") + "…",
            enabled: !host.busy(),
            run: () => host.resolve(path),
          },
        !path.endsWith("/") && newFile(folder ? path : folderOf(path), path),
        "separator",
        ...fileEntries(path, folder),
      ];
    },
    { mark: true },
  );
  // Below the rows: a new file at the top of the project.
  contextMenu("#tree-area", () => (host.listsFiles() ? [newFile("", "")] : []));

  // The open file's name in the title bar stands for it, as an editor tab does.
  contextMenu("#file-location", () => {
    const current = host.current();
    return current ? fileEntries(current.path, false) : [];
  });

  contextMenu("#editor .cm-scroller", (scroller) => {
    const view = editorOf(scroller);
    const current = host.current();
    return [
      ...(view ? editorEntries(view) : []),
      "separator",
      host.canFormat() && {
        label: t("format.label"),
        shortcut: accelerator("format"),
        enabled: !host.busy(),
        run: host.format,
      },
      !!current?.exists && openIn(current.path, true),
    ];
  });

  // Search results: the file a row is in.
  contextMenu(
    "#search-results [data-path]",
    (row) => fileEntries(row.dataset.path!, false),
    { mark: true },
  );

  // History: files as they were in a commit, so only their paths.
  contextMenu(
    "#commit-files .tree-row",
    (row) => copyPaths(row.dataset.path!),
    { mark: true },
  );

  const commitEntries = (commit: Commit | undefined): Entries =>
    commit
      ? [
          copy(menuText("context.copyHash"), () => commit.hash),
          copy(menuText("context.copyMessage"), () =>
            host.message(commit.hash),
          ),
        ]
      : [];
  contextMenu(
    "#commit-list .commit-row",
    (row) =>
      commitEntries(
        host.commits().find((commit) => commit.hash === row.dataset.hash),
      ),
    { mark: true },
  );
  contextMenu("#commit-page .commit-header", () =>
    commitEntries(host.shownCommit()),
  );

  // Markdown preview: the address as written, and following it as a click does.
  contextMenu("#markdown-view a", (link) => {
    const href = link.dataset.href;
    if (!href) return [];
    return [
      { label: t("context.openLink"), run: () => link.click() },
      copy(menuText("context.copyLink"), () => href),
    ];
  });

  const recentEntries = (entry: HTMLElement): Entries => {
    const root = entry.dataset.root!;
    return [
      {
        label: t("context.newWindow"),
        run: () => host.openInNewWindow(root),
      },
      copy(menuText("context.copyPath"), () => root),
      "separator",
      {
        label: t("context.forget"),
        run: () => host.forgetProject(root),
      },
    ];
  };
  contextMenu(".welcome-project", recentEntries, { mark: true });
  contextMenu("#project-menu .recent-item", recentEntries, { mark: true });
}
