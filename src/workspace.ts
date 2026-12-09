import {
  api,
  emptySnapshot,
  type FileListing,
  type Project,
  type Snapshot,
} from "./api";

function samePaths(a: string[], b: string[]) {
  return a.length === b.length && a.every((path, i) => path === b[i]);
}

/** What the sidebar lists: the changes, all files, the commit history, or search results. */
export type Scope = "changes" | "files" | "history" | "search";

/** The open project and what the sidebar lists for it. */
export class Workspace {
  project?: Project;
  snapshot: Snapshot = emptySnapshot();
  /** What the files scope lists: the tracked files and those `git status` found untracked. */
  files: string[] = [];
  /** Whether `files` stops short of everything in the folder. */
  filesTruncated = false;
  /** Whether the file list is being read for the first time. */
  filesLoading = false;
  /** The backend's list: the tracked files of a repository, or every file of a folder. */
  private listed: string[] = [];
  private listedOnce = false;
  scope: Scope = "changes";
  /** Per scope, directories whose open state differs from that scope's default. */
  readonly toggled: Record<Scope, Set<string>> = {
    changes: new Set(),
    files: new Set(),
    // Folders of the open commit's files.
    history: new Set(),
    // Search results are files, not a tree.
    search: new Set(),
  };
  /** Changed files the user left out of the next commit; new changes start included. */
  readonly excluded = new Set<string>();
  // Bumped whenever earlier requests should be ignored once they return.
  private revision = 0;
  private filesRevision = 0;

  get root() {
    return this.project?.root;
  }
  /** What the file tree lists; the history and search scopes list commits and lines instead. */
  get paths() {
    if (this.scope === "history" || this.scope === "search") return [];
    return this.scope === "changes"
      ? Object.keys(this.snapshot.changes)
      : this.files;
  }
  change(path: string) {
    return path ? this.snapshot.changes[path] : undefined;
  }
  /** Conflicts and nested repositories are changes that never go into a commit. */
  committable(path: string) {
    const status = this.change(path)?.status;
    return !!status && status !== "U" && status !== "N";
  }
  /** Worked out once per snapshot: the status bar asks on every keystroke. */
  get committablePaths() {
    if (this.committableFor !== this.snapshot) {
      this.committableFor = this.snapshot;
      this.committableCache = Object.keys(this.snapshot.changes).filter(
        (path) => this.committable(path),
      );
    }
    return this.committableCache;
  }
  private committableFor?: Snapshot;
  private committableCache: string[] = [];
  get selected() {
    return this.committablePaths.filter((path) => !this.excluded.has(path));
  }
  readonly selection = {
    allows: (path: string) => this.committable(path),
    has: (path: string) => this.committable(path) && !this.excluded.has(path),
    set: (paths: string[], included: boolean) => {
      for (const path of paths) {
        if (!this.committable(path)) continue;
        if (included) this.excluded.delete(path);
        else this.excluded.add(path);
      }
    },
  };

  /** Resolves to null, changing nothing, when another window has the project open. */
  async open(folder: string) {
    const next = await api.openProject(folder);
    if (!next) return null;
    this.project = next;
    ++this.revision;
    ++this.filesRevision;
    this.files = [];
    this.listed = [];
    this.listedOnce = false;
    this.filesTruncated = false;
    this.snapshot = emptySnapshot();
    this.toggled.changes.clear();
    this.toggled.files.clear();
    this.toggled.history.clear();
    this.excluded.clear();
    this.scope = next.git ? "changes" : "files";
    return next;
  }

  /**
   * Reloads the change list (and file list in the files scope). Returns undefined when the
   * result was superseded by a newer refresh or another project.
   */
  async refresh(): Promise<{ revision: number; changed: boolean } | undefined> {
    const root = this.root;
    if (!root) return;
    const id = ++this.revision;
    const stale = () => id !== this.revision || root !== this.root;
    const state = await api.readChanges(root);
    if (stale()) return;
    let changed = JSON.stringify(state) !== JSON.stringify(this.snapshot);
    this.snapshot = state;
    for (const path of this.excluded)
      if (!state.changes[path]) this.excluded.delete(path);
    if (this.scope === "files") {
      const listing = await api.listFiles(root);
      if (stale()) return;
      changed = this.takeListing(listing) || changed;
    } else if (changed && this.listedOnce) {
      // Untracked files come from the changes, so they may have changed alone.
      this.mergeUntracked();
    }
    return { revision: id, changed };
  }

  /**
   * The backend lists only the tracked files of a repository: finding untracked ones means
   * walking the whole folder, which `git status` has just done for the changes.
   */
  withUntracked(listed: string[]) {
    if (!this.project?.git) return listed;
    const known = new Set(listed);
    const untracked = Object.entries(this.snapshot.changes)
      .filter(
        ([path, change]) =>
          (change.status === "A" || change.status === "N") && !known.has(path),
      )
      .map(([path]) => path);
    return untracked.length ? listed.concat(untracked) : listed;
  }

  /** Brings `files` up to date with the last listing and the changes. */
  private mergeUntracked() {
    const next = this.withUntracked(this.listed);
    if (samePaths(next, this.files)) return false;
    this.files = next;
    return true;
  }

  private takeListing(listing: FileListing) {
    this.listed = listing.paths;
    this.listedOnce = true;
    const truncated = this.filesTruncated !== listing.truncated;
    this.filesTruncated = listing.truncated;
    return this.mergeUntracked() || truncated;
  }

  /**
   * Reads the file list again. Resolves to whether it changed, so that the tree, which
   * showed the last list straight away, is drawn again only then.
   */
  async loadFiles() {
    const root = this.root;
    if (!root) return false;
    const id = ++this.filesRevision;
    this.filesLoading = !this.listedOnce;
    try {
      const listing = await api.listFiles(root);
      if (id !== this.filesRevision || root !== this.root) return false;
      return this.takeListing(listing);
    } finally {
      if (id === this.filesRevision) this.filesLoading = false;
    }
  }

  isLatest(revision: number) {
    return revision === this.revision;
  }

  /**
   * Switches scope at once, expanding the directories that lead to `reveal`. The files
   * scope shows the last list it read; `loadFiles` brings it up to date.
   */
  setScope(next: Scope, reveal: string) {
    const project = this.project;
    if (!project) return false;
    if ((next === "changes" || next === "history") && !project.git)
      return false;
    if (next === "files") {
      this.filesLoading = !this.listedOnce;
      const parts = reveal ? reveal.split("/") : [];
      for (let i = 1; i < parts.length; i++)
        this.toggled.files.add(parts.slice(0, i).join("/"));
    }
    this.scope = next;
    return true;
  }

  /** Opens the directories that lead to `path` in the current scope. */
  reveal(path: string) {
    const slash = path.lastIndexOf("/");
    if (slash > 0) this.expand(path.slice(0, slash));
  }

  /** Opens a directory, and those that lead to it, in the current scope. */
  expand(directory: string) {
    const parts = directory.split("/");
    const toggled = this.toggled[this.scope];
    for (let i = 1; i <= parts.length; i++) {
      const each = parts.slice(0, i).join("/");
      // Directories in the changes scope start open; in the files scope, closed.
      if (this.scope !== "files") toggled.delete(each);
      else toggled.add(each);
    }
  }

  /** Files on disk as far as the app knows: listed, or new, and not deleted. */
  knownFiles() {
    const { changes } = this.snapshot;
    const paths = new Set(this.files);
    for (const path in changes)
      if (changes[path].status === "D") paths.delete(path);
      else paths.add(path);
    return paths;
  }

  toggle(directory: string) {
    const set = this.toggled[this.scope];
    if (!set.delete(directory)) set.add(directory);
  }
}
