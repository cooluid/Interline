import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

/** `N` is an untracked folder that is a Git repository of its own. */
export type ChangeStatus = "A" | "M" | "D" | "R" | "U" | "N";
export interface Change {
  status: ChangeStatus;
  oldPath: string | null;
}
export interface Project {
  root: string;
  name: string;
  git: boolean;
  /** Set when the folder looks like a repository but opened as a plain folder. */
  warning: string | null;
}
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
}
export interface FileData {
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

export interface FileListing {
  paths: string[];
  /** Set when a plain folder holds more files than were listed. */
  truncated: boolean;
}
/** Matches `MAX_LISTED_FILES` in `src-tauri/src/workspace.rs`. */
export const FILE_LIST_LIMIT = 50_000;

/** What a change status means, in the interface language. */
export const changeLabel = (status: ChangeStatus) => t(`change.${status}`);

export const emptySnapshot = (): Snapshot => ({
  branch: null,
  upstream: null,
  publication: null,
  ahead: 0,
  behind: 0,
  changes: {},
  fetchedAt: null,
});

export interface ModelSettings {
  provider: "deepSeek" | "custom";
  baseUrl: string;
  model: string;
}

export const api = {
  modelSettings: () => invoke<ModelSettings | null>("get_model_settings"),
  saveModel: (settings: ModelSettings, key: string | null) =>
    invoke<ModelSettings>("save_model_settings", { settings, key }),
  clearModel: () => invoke<void>("clear_model_settings"),
  generateMessage: (root: string, paths: string[], settings: ModelSettings) =>
    invoke<string>("generate_commit_message", { root, paths, settings }),
  /** Resolves to null when another window has the project open: it comes to the front. */
  openProject: (path: string) =>
    invoke<Project | null>("open_project", { path }),
  /** What this window opens first: `open`, or for the main window the last project. */
  windowStart: () =>
    invoke<{ main: boolean; open: string | null }>("window_start"),
  /** Opens another window, empty or on a project; an open project's window comes forward. */
  newWindow: (path: string | null) => invoke<void>("new_window", { path }),
  readChanges: (root: string) => invoke<Snapshot>("read_changes", { root }),
  listFiles: (root: string) => invoke<FileListing>("list_files", { root }),
  /** `encoding` reads the file in that encoding instead of recognising it. */
  readDocument: (
    root: string,
    path: string,
    basePath: string | null,
    encoding: string | null,
  ) => invoke<FileData>("read_document", { root, path, basePath, encoding }),
  /** Both copies of a picture, unless their stamp is still `known`. */
  readImages: (
    root: string,
    path: string,
    basePath: string | null,
    known: string | null,
  ) => invoke<Images>("read_images", { root, path, basePath, known }),
  /** Opens a web or mail address in the system's browser or mail app. */
  openLink: (url: string) => invoke<void>("open_link", { url }),
  /** Shows a project file in the Finder (Explorer, or its folder elsewhere). */
  revealFile: (root: string, path: string) =>
    invoke<void>("reveal_file", { root, path }),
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
  /** Resolves to a warning when the commit was made but something after it failed. */
  commitChanges: (root: string, paths: string[], message: string) =>
    invoke<string | null>("commit_changes", { root, paths, message }),
  pushBranch: (root: string) => invoke<void>("push_branch", { root }),
  pullBranch: (root: string) => invoke<void>("pull_branch", { root }),
  fetchRemote: (root: string) => invoke<void>("fetch_remote", { root }),
  /** Resolves to false when it gave way to another Git operation. */
  fetchInBackground: (root: string) =>
    invoke<boolean>("fetch_in_background", { root }),
  discardChange: (root: string, path: string) =>
    invoke<void>("discard_change", { root, path }),
  cancelOperation: () => invoke<void>("cancel_operation"),
  /** The system's preferred language, such as "zh-Hans-CN". */
  systemLocale: () => invoke<string>("system_locale"),
  /** Sets the language of backend messages and of the menu bar. */
  setLocale: (locale: string) => invoke<void>("set_locale", { locale }),
};
