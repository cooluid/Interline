import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

/**
 * `N` is a repository of its own inside the project: an untracked Git repository, or an
 * external or nested working copy in Subversion.
 */
export type ChangeStatus = "A" | "M" | "D" | "R" | "U" | "N";
export interface Change {
  status: ChangeStatus;
  oldPath: string | null;
  /** Not under Subversion's version control yet: it starts out of the next commit. */
  unversioned?: boolean;
  /**
   * In a Subversion working copy, the folder deleted, moved or copied as a whole that this
   * file goes with: its files are committed and discarded together.
   */
  group?: string;
}
/** The version control a project uses. */
export type Vcs = "git" | "svn";
export interface Project {
  root: string;
  name: string;
  /** Null for a plain folder. */
  vcs: Vcs | null;
  /** Set when the folder looks like a repository but opened as a plain folder. */
  warning: string | null;
}
/** Where a Subversion working copy points, shown in place of a branch. */
export interface WorkingCopy {
  url: string;
  /** Such as `^/trunk`. */
  relativeUrl: string;
  /** The root's revision. */
  revision: number | null;
}
/** Where the app's own update stands; the same in every window. */
export type UpdateStatus =
  | { state: "idle" }
  /** A development build, which does not update. */
  | { state: "unsupported" }
  | { state: "checking" }
  | { state: "upToDate"; checkedAt: number }
  | {
      state: "downloading";
      version: string;
      received: number;
      total: number | null;
    }
  /** Installed: it runs after a restart. */
  | { state: "ready"; version: string }
  | { state: "failed"; message: string };
export interface Snapshot {
  branch: string | null;
  /** The tracked remote branch, such as `origin/main`. */
  upstream: string | null;
  publication: { remote: string } | { blocked: string } | null;
  /** Commits not pushed and not pulled yet, as of the last fetch. */
  ahead: number;
  behind: number;
  changes: Record<string, Change>;
  /** When the repository last fetched (by the app or not), in ms since 1970. */
  fetchedAt: number | null;
  /** Set for a Subversion working copy. */
  workingCopy?: WorkingCopy;
  changesTruncated?: boolean;
}
export interface DiffRow {
  index: number;
  oldAt: number;
  newAt: number;
  prefix: string;
  old: string;
  new: string;
  suffix: string;
}
export interface DiffPage {
  start: number;
  total: number;
  rows: DiffRow[];
}
export interface LargeDiff {
  id: number;
  before: number;
  after: number;
  page: DiffPage;
}
export interface FileData {
  /** Read-only comparison, kept in the current project's backend. */
  large?: LargeDiff;
  limitMb?: number;
  text: string | null;
  base: string | null;
  exists: boolean;
  binary: boolean;
  tooLarge: boolean;
  /** A folder, such as a submodule or a nested repository. */
  directory: boolean;
  /** The file's encoding as `encoding_rs` names it, such as "UTF-8" or "GBK"; null if not text. */
  encoding: string | null;
  /** Whether the file starts with a byte order mark, which `text` leaves out. */
  bom: boolean;
  /** Sizes in bytes on disk and as committed, where there are such copies. */
  size?: number | null;
  baseSize?: number | null;
  /** Changes whenever the file or its committed copy does. */
  stamp?: string;
  /** The stamp passed in still holds: nothing else in this result is meaningful. */
  unchanged?: boolean;
  /** A copy is kept by Git LFS, which does not have it on this machine. */
  lfs?: boolean;
}
/** How a file's text is stored on disk. */
export interface Stored {
  encoding: string;
  bom: boolean;
}

/** Matches `MAX_TEXT_BYTES` in `src-tauri/src/workspace.rs`. */
export const TEXT_LIMIT_MB = 10;
/** Matches `MAX_IMAGE_BYTES` in `src-tauri/src/workspace.rs`. */
export const IMAGE_LIMIT_MB = 20;

/** One copy of a picture: its bytes in base64, or null when over the size limit. */
export interface ImageCopy {
  data: string | null;
  bytes: number;
  /** Kept by Git LFS and not on this machine, rather than too large. */
  lfs?: boolean;
}
/** A picture on disk and its committed copy. */
export interface Images {
  /** Changes whenever either copy does. */
  stamp: string;
  /** The stamp matched the one passed in: the copies are left out, as nothing changed. */
  unchanged: boolean;
  current: ImageCopy | null;
  base: ImageCopy | null;
}

/** The backend's file list: a repository's tracked files, or every file of a plain folder. */
export interface FileListing {
  svnRoots?: string[];
  paths: string[];
  /** Set when a plain folder holds more files than were listed. */
  truncated: boolean;
}
/** Matches `MAX_LISTED_FILES` in `src-tauri/src/workspace.rs`. */
export const FILE_LIST_LIMIT = 50_000;

/** What to look for in the project's files, as the three switches beside the box set it. */
export interface SearchQuery {
  pattern: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}
/** A line that matches; offsets are in UTF-16 code units, as JavaScript strings count. */
export interface SearchLine {
  /** Counted from 1. */
  number: number;
  /** The line without its indentation, cut around the first match when it is long. */
  text: string;
  /** Where the matches are in `text`. */
  ranges: [number, number][];
  /** Whether `text` leaves out part of the line before it, or after it. */
  cutStart: boolean;
  cutEnd: boolean;
  /** The first match in the whole line: what the editor selects. */
  from: number;
  to: number;
}
export interface SearchFile {
  path: string;
  lines: SearchLine[];
  /** Matching lines that aren't listed. */
  more: number;
  /** Matches in the whole file. */
  matches: number;
}
export interface SearchResults {
  files: SearchFile[];
  /** Matches in the files listed, counting the lines that aren't listed. */
  matches: number;
  /** The search stopped at `SEARCH_LIMIT` lines: other files may match too. */
  truncated: boolean;
  /** A plain folder with more files than are listed: only those were searched. */
  filesTruncated: boolean;
  /** Text files over 10 MB, which were not searched. */
  skipped: number;
}
/** Matches `MAX_LINES` in `src-tauri/src/search.rs`. */
export const SEARCH_LIMIT = 2000;

/** What a change status means, in the interface language. */
export const changeLabel = (status: ChangeStatus) => t(`change.${status}`);

/** What a change means, as its badge says it: a file not versioned yet says so. */
export const changeTitle = (change: Change) =>
  change.unversioned ? t("change.unversioned") : changeLabel(change.status);

export const emptySnapshot = (): Snapshot => ({
  branch: null,
  upstream: null,
  publication: null,
  ahead: 0,
  behind: 0,
  changes: {},
  fetchedAt: null,
});

/** A commit in the history list. */
export interface Commit {
  hash: string;
  short: string;
  parents: string[];
  author: string;
  email: string;
  /** Seconds since 1970. */
  time: number;
  subject: string;
  /** Branches and tags pointing at it, such as `main` or `tag: v1`. */
  refs: string[];
  /** Made here and on no remote yet. */
  unpushed: boolean;
}
export interface LogPage {
  commits: Commit[];
  more: boolean;
}
export interface CommitFile {
  path: string;
  oldPath: string | null;
  status: "A" | "M" | "D" | "R";
}
export interface CommitDetails {
  message: string;
  /** The parent the files are compared with: the first, for a merge. */
  parent: string | null;
  files: CommitFile[];
}
/** One file of a commit: its path then, its path in the parent, and that parent. */
export interface PropertyValue {
  value: string;
  binary: boolean;
}
export interface Properties {
  base: Record<string, PropertyValue>;
  current: Record<string, PropertyValue>;
}
export interface PropertyEdit {
  name: string;
  before: string | null;
  value: string | null;
}
export interface Conflict {
  stamp: string;
  tree: { reason: string; action: string; operation: string } | null;
  property: boolean;
  text: boolean;
  report: string | null;
  base: string | null;
  mine: string | null;
  theirs: string | null;
  working: string | null;
}
export type Resolution =
  | { choice: "mine" | "theirs" | "working" }
  | { choice: "merge"; result: string };
export interface CommitPath {
  deleted?: boolean;
  hash: string;
  path: string;
  oldPath: string | null;
  parent: string | null;
}

export interface Branch {
  /** `main`, or `origin/main` for a remote branch. */
  name: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Its upstream was deleted on the remote. */
  gone: boolean;
  /** When its last commit was made, in seconds since 1970. */
  time: number;
  subject: string;
  /** Uncommitted changes were left on it when switching away, and are stashed till it's back. */
  left: boolean;
  /** The folder of another worktree that has it checked out, so it can't be switched to here. */
  worktree: string | null;
  /** That folder is gone: Git counts the branch as checked out there till it prunes worktrees. */
  worktreeMissing: boolean;
}
export interface Branches {
  /** The branch checked out; null when HEAD is detached. */
  current: string | null;
  local: Branch[];
  remote: Branch[];
  truncated: boolean;
}
/** A local branch, a remote one to track with a new local branch, or a new branch. */
export interface SwitchTarget {
  kind: "local" | "remote" | "new";
  name: string;
}
/**
 * What came of switching: done, with why changes left on that branch earlier stay stashed,
 * if they do; or nothing changed, because it would overwrite the uncommitted changes to
 * `files`, which can be left on `branch`, the one checked out.
 */
export type Switched =
  | { kind: "done"; kept: string | null }
  | { kind: "blocked"; branch: string; files: string[] };

/** Whether Interline opens text and code files from the Finder by default. */
export interface DefaultAppStatus {
  /** The app opens files from the file manager on this system (macOS). */
  supported: boolean;
  /** This copy can become the default: an installed app, not a development build. */
  available: boolean;
  extensions: string[];
  /** The extensions that open in Interline now. */
  defaults: string[];
  /** Some had other apps before, which can be given back. */
  restorable: boolean;
}
/** A project to show, and maybe a file in it by its path there: what the Finder opened. */
export interface OpenRequest {
  root: string;
  file: string | null;
}

/** A code editor installed on this machine, that files can be opened in. */
export interface EditorChoice {
  id: string;
  name: string;
}

export interface ModelSettings {
  provider: "deepSeek" | "custom";
  baseUrl: string;
  model: string;
}

export const api = {
  openTerminal: (root: string, cols: number, rows: number) =>
    invoke<{ id: number; shell: string }>("open_terminal", {
      root,
      cols,
      rows,
    }),
  readTerminal: (root: string, id: number) =>
    invoke<ArrayBuffer>("read_terminal", { root, id }),
  writeTerminal: (root: string, id: number, data: string) =>
    invoke<void>("write_terminal", { root, id, data }),
  resizeTerminal: (root: string, id: number, cols: number, rows: number) =>
    invoke<void>("resize_terminal", { root, id, cols, rows }),
  closeTerminal: (root: string, id: number) =>
    invoke<void>("close_terminal", { root, id }),
  modelSettings: () => invoke<ModelSettings | null>("get_model_settings"),
  saveModel: (settings: ModelSettings, key: string | null) =>
    invoke<ModelSettings>("save_model_settings", { settings, key }),
  clearModel: () => invoke<void>("clear_model_settings"),
  generateMessage: (root: string, paths: string[], settings: ModelSettings) =>
    invoke<string>("generate_commit_message", { root, paths, settings }),
  /** Resolves to null when another window has the project open: it comes to the front. */
  openProject: (path: string) =>
    invoke<Project | null>("open_project", { path }),
  /**
   * What this window opens first: `open`, showing `file` in it, or for the main window the
   * last project.
   */
  windowStart: () =>
    invoke<{ main: boolean; open: string | null; file: string | null }>(
      "window_start",
    ),
  /** Opens another window, empty or on a project; an open project's window comes forward. */
  newWindow: (path: string | null) => invoke<void>("new_window", { path }),
  readChanges: (root: string) => invoke<Snapshot>("read_changes", { root }),
  listFiles: (root: string) => invoke<FileListing>("list_files", { root }),
  /** Resolves to null when a newer search, or `cancelSearch`, stopped this one. */
  searchFiles: (root: string, query: SearchQuery) =>
    invoke<SearchResults | null>("search_files", { root, query }),
  cancelSearch: () => invoke<void>("cancel_search"),
  readDiffPage: (
    root: string,
    request: {
      history: boolean;
      id: number;
      start: number;
      query: string;
      major: boolean;
      expanded: boolean;
    },
  ) => invoke<DiffPage>("read_diff_page", { root, request }),
  /** `encoding` reads the file in that encoding instead of recognising it. */
  readDocument: (
    root: string,
    path: string,
    basePath: string | null,
    encoding: string | null,
    known: string | null = null,
  ) =>
    invoke<FileData>("read_document", {
      root,
      path,
      basePath,
      encoding,
      known,
    }),
  /** Both copies of a picture, unless their stamp is still `known`. */
  readImages: (
    root: string,
    path: string,
    basePath: string | null,
    known: string | null,
  ) => invoke<Images>("read_images", { root, path, basePath, known }),
  listBranches: (root: string) => invoke<Branches>("list_branches", { root }),
  /** `leave` stashes every uncommitted change as left on the branch checked out, first. */
  switchBranch: (root: string, target: SwitchTarget, leave: boolean) =>
    invoke<Switched>("switch_branch", { root, target, leave }),
  /** Forgets worktrees whose folders are gone, as `git worktree prune` does. */
  pruneWorktrees: (root: string) => invoke<void>("prune_worktrees", { root }),
  readLog: (root: string, skip: number, limit: number, before?: string) =>
    invoke<LogPage>("read_log", { root, skip, limit, before }),
  readProperties: (root: string, path: string) =>
    invoke<Properties>("read_properties", { root, path }),
  setProperty: (root: string, path: string, edit: PropertyEdit) =>
    invoke<void>("set_property", { root, path, edit }),
  readConflict: (root: string, path: string) =>
    invoke<Conflict>("read_conflict", { root, path }),
  resolveConflict: (
    root: string,
    path: string,
    stamp: string,
    resolution: Resolution,
  ) => invoke<void>("resolve_conflict", { root, path, stamp, resolution }),
  readCommit: (root: string, hash: string) =>
    invoke<CommitDetails>("read_commit", { root, hash }),
  readCommitDocument: (root: string, file: CommitPath) =>
    invoke<FileData>("read_commit_document", { root, file }),
  readCommitImages: (root: string, file: CommitPath) =>
    invoke<Images>("read_commit_images", { root, file }),
  /** Opens a web or mail address in the system's browser or mail app. */
  openLink: (url: string) => invoke<void>("open_link", { url }),
  defaultAppStatus: () => invoke<DefaultAppStatus>("default_app_status"),
  /** Makes Interline the default app for text and code files in the Finder. */
  makeDefaultApp: () => invoke<DefaultAppStatus>("make_default_app"),
  /** Gives those files back to the apps that opened them before. */
  restoreDefaultApps: () => invoke<DefaultAppStatus>("restore_default_apps"),
  /** The code editors installed here, in the order the default is picked from. */
  listEditors: () => invoke<EditorChoice[]>("list_editors"),
  /** Opens a project file in a code editor, at a line and column when given. */
  openInEditor: (
    root: string,
    path: string,
    editor: string,
    line: number | null,
    column: number | null,
  ) => invoke<void>("open_in_editor", { root, path, editor, line, column }),
  /** Shows a project file in the Finder (Explorer, or its folder elsewhere). */
  revealFile: (root: string, path: string) =>
    invoke<void>("reveal_file", { root, path }),
  dragFile: (root: string, path: string) =>
    invoke<void>("drag_file", { root, path }),
  /** Writes `after` over a file that still holds `before`; `saveAs` changes its encoding. */
  saveDocument: (
    root: string,
    path: string,
    before: string,
    after: string,
    stored: Stored,
    saveAs: Stored | null = null,
  ) =>
    invoke<void>("save_document", {
      root,
      path,
      before,
      after,
      stored,
      saveAs,
    }),
  /** Makes an empty file, and the folders it goes in; never replaces one. */
  createFile: (root: string, path: string) =>
    invoke<void>("create_file", { root, path }),
  /** Resolves to a warning when the commit was made but something after it failed. */
  commitChanges: (root: string, paths: string[], message: string) =>
    invoke<string | null>("commit_changes", { root, paths, message }),
  pushBranch: (root: string) => invoke<void>("push_branch", { root }),
  pullBranch: (root: string) => invoke<void>("pull_branch", { root }),
  /** `svn update`; resolves to a warning when files were left conflicted. */
  updateWorkingCopy: (root: string) =>
    invoke<string | null>("update_working_copy", { root }),
  fetchRemote: (root: string) => invoke<void>("fetch_remote", { root }),
  /** Whether the upstream changed since the last fetch. Null if another operation won. */
  checkUpstream: (root: string) =>
    invoke<boolean | null>("check_upstream", { root }),
  /** Restores files to the last commit; their current copies go to the trash. */
  discardChanges: (root: string, paths: string[]) =>
    invoke<void>("discard_changes", { root, paths }),
  cancelOperation: () => invoke<void>("cancel_operation"),
  /** The system's preferred language, such as "zh-Hans-CN". */
  systemLocale: () => invoke<string>("system_locale"),
  /** Sets the language of backend messages and of the menu bar. */
  setLocale: (locale: string) => invoke<void>("set_locale", { locale }),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  /**
   * Starts a check, and a download if there is a newer version; progress arrives as
   * `update-status`. Background checks (`manual` false) are spaced out by the backend.
   */
  checkForUpdates: (manual: boolean) =>
    invoke<void>("check_for_updates", { manual }),
  /** Closes the windows as quitting does, then starts the downloaded version. */
  restartToUpdate: () => invoke<void>("restart_to_update"),
  /** A window stayed open, so the app is not restarting after all. */
  cancelRestart: () => invoke<void>("cancel_restart"),
};
