import { api, emptySnapshot, type Project, type Snapshot } from "./api";

export type Scope = "changes" | "files";

/** The open project and what the sidebar lists for it. */
export class Workspace {
  project?: Project;
  snapshot: Snapshot = emptySnapshot();
  files: string[] = [];
  scope: Scope = "changes";
  /** Per scope, directories whose open state differs from that scope's default. */
  readonly toggled: Record<Scope, Set<string>> = {
    changes: new Set(),
    files: new Set(),
  };
  // Bumped whenever earlier requests should be ignored once they return.
  private revision = 0;
  private filesRevision = 0;

  get root() {
    return this.project?.root;
  }
  get paths() {
    return this.scope === "changes"
      ? Object.keys(this.snapshot.changes)
      : this.files;
  }
  change(path: string) {
    return path ? this.snapshot.changes[path] : undefined;
  }

  async open(folder: string) {
    const next = await api.openProject(folder);
    this.project = next;
    ++this.revision;
    ++this.filesRevision;
    this.files = [];
    this.snapshot = emptySnapshot();
    this.toggled.changes.clear();
    this.toggled.files.clear();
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
    if (this.scope === "files") {
      const list = await api.listFiles(root);
      if (stale()) return;
      if (JSON.stringify(this.files) !== JSON.stringify(list)) {
        this.files = list;
        changed = true;
      }
    }
    return { revision: id, changed };
  }

  isLatest(revision: number) {
    return revision === this.revision;
  }

  /** Switches scope, expanding the directories that lead to `reveal`. */
  async setScope(next: Scope, reveal: string) {
    const project = this.project;
    if (!project || (next === "changes" && !project.git)) return false;
    const id = ++this.filesRevision;
    if (next === "files") {
      const files = await api.listFiles(project.root);
      if (id !== this.filesRevision || project.root !== this.root) return false;
      this.files = files;
      const parts = reveal ? reveal.split("/") : [];
      for (let i = 1; i < parts.length; i++)
        this.toggled.files.add(parts.slice(0, i).join("/"));
    }
    this.scope = next;
    return true;
  }

  toggle(directory: string) {
    const set = this.toggled[this.scope];
    if (!set.delete(directory)) set.add(directory);
  }
}
