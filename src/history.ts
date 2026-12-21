import {
  api,
  type Commit,
  type CommitDetails,
  type CommitFile,
  type FileData,
  type Images,
} from "./api";
import { isRaster } from "./image-view";
import type { Workspace } from "./workspace";

/** Commits read at a time; more are read as the list scrolls. */
const PAGE = 200;
// SVN walks the remote log. Fetch only a screen or two until the reader scrolls.
const SVN_PAGE = 32;
/** Commit details kept, so stepping back and forth through the list does not re-read. */
const KEPT = 50;

export interface HistoryHost {
  render(): void;
  error(error: unknown): void;
}

/** One file of the open commit, as read: text to compare, or pictures. */
export interface CommitFileData {
  file: CommitFile;
  document?: FileData;
  images?: Images;
}

/**
 * The commit history of the current branch: pages of commits, the one chosen, the files it
 * changed and the one shown. Everything here is read-only.
 */
export class History {
  commits: Commit[] = [];
  more = false;
  loading = false;
  selected?: string;
  details?: { hash: string; data: CommitDetails };
  file?: CommitFileData;
  private project?: string;
  private listId = 0;
  private selectId = 0;
  private readonly kept = new Map<string, CommitDetails>();
  // Scope by revision and path. A project switch clears both history caches.
  private readonly comparisons = new Map<string, CommitFileData>();

  private get pageSize() {
    return this.workspace.snapshot.workingCopy ? SVN_PAGE : PAGE;
  }

  constructor(
    private readonly workspace: Workspace,
    private readonly host: HistoryHost,
  ) {}

  get commit() {
    return this.commits.find((commit) => commit.hash === this.selected);
  }

  private forget() {
    ++this.selectId;
    this.commits = [];
    this.more = false;
    this.selected = undefined;
    this.details = undefined;
    this.file = undefined;
    this.kept.clear();
    this.comparisons.clear();
  }

  /**
   * Reads the newest commits again. Older pages already read stay while the newest commit
   * is the same; the first commit is chosen if none is.
   */
  async refresh() {
    const root = this.workspace.root;
    if (!root) return;
    const project = JSON.stringify([
      root,
      this.workspace.snapshot.workingCopy?.url,
    ]);
    if (project !== this.project) {
      this.project = project;
      this.forget();
    }
    const id = ++this.listId;
    this.loading = true;
    this.host.render();
    try {
      const page = await api.readLog(root, 0, this.pageSize);
      if (id !== this.listId || root !== this.workspace.root) return;
      // A push or a new tag changes decorations without moving HEAD.
      const sameHead = page.commits[0]?.hash === this.commits[0]?.hash;
      if (sameHead && page.more && this.commits.length > page.commits.length) {
        // A remote label may have moved here from an older loaded page. Refresh
        // those pages only when Git decorations changed, preserving the selection.
        const moved =
          !this.workspace.snapshot.workingCopy &&
          page.commits.some((commit, i) => {
            const old = this.commits[i];
            return (
              commit.unpushed !== old.unpushed ||
              commit.refs.join("\0") !== old.refs.join("\0")
            );
          });
        if (moved) {
          while (page.more && page.commits.length < this.commits.length) {
            const next = await api.readLog(
              root,
              page.commits.length,
              this.pageSize,
            );
            if (id !== this.listId || root !== this.workspace.root) return;
            page.commits.push(...next.commits);
            page.more = next.more;
          }
        } else {
          page.commits = page.commits.concat(
            this.commits.slice(page.commits.length),
          );
          page.more = this.more;
        }
      }
      this.commits = page.commits;
      this.more = page.more;
    } finally {
      if (id === this.listId) this.loading = false;
      this.host.render();
    }
    const chosen = this.commit ?? this.commits[0];
    if (chosen && chosen.hash !== this.details?.hash)
      await this.select(chosen.hash);
    else if (!chosen) this.selected = undefined;
  }

  /** Reads the next page of older commits. */
  async loadMore() {
    const root = this.workspace.root;
    if (!root || !this.more || this.loading) return;
    const id = ++this.listId;
    this.loading = true;
    this.host.render();
    try {
      const page = await api.readLog(
        root,
        this.commits.length,
        this.pageSize,
        this.workspace.snapshot.workingCopy
          ? this.commits.at(-1)?.hash
          : undefined,
      );
      if (id !== this.listId || root !== this.workspace.root) return;
      const known = new Set(this.commits.map((commit) => commit.hash));
      this.commits = this.commits.concat(
        page.commits.filter((commit) => !known.has(commit.hash)),
      );
      this.more = page.more;
    } catch (error) {
      this.host.error(error);
    } finally {
      if (id === this.listId) this.loading = false;
      this.host.render();
    }
  }

  /** Chooses a commit and shows its first file. */
  async select(hash: string) {
    const root = this.workspace.root;
    if (!root) return;
    const id = ++this.selectId;
    this.selected = hash;
    this.file = undefined;
    this.host.render();
    let data = this.kept.get(hash);
    if (!data) {
      data = await api.readCommit(root, hash);
      if (id !== this.selectId || root !== this.workspace.root) return;
      if (this.kept.size >= KEPT)
        this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(hash, data);
    }
    if (id !== this.selectId || root !== this.workspace.root) return;
    this.details = { hash, data };
    this.host.render();
    const first = data.files[0];
    if (first) await this.selectFile(first.path);
  }

  /** Shows one file of the chosen commit, compared with the parent. */
  async selectFile(path: string) {
    const root = this.workspace.root;
    const details = this.details;
    const file = details?.data.files.find((entry) => entry.path === path);
    if (!root || !details || !file) return;
    const id = ++this.selectId;
    const key = details.hash + "\0" + file.path;
    const cached = this.comparisons.get(key);
    this.file = cached ?? { file };
    this.host.render();
    if (cached) return;
    const where = {
      hash: details.hash,
      deleted: file.status === "D",
      path: file.path,
      oldPath: file.oldPath,
      // An added file has nothing to compare with.
      parent: file.status === "A" ? null : details.data.parent,
    };
    const loaded: CommitFileData = isRaster(file.path)
      ? { file, images: await api.readCommitImages(root, where) }
      : { file, document: await api.readCommitDocument(root, where) };
    if (id !== this.selectId || root !== this.workspace.root) return;
    const size =
      (loaded.document?.text?.length ?? 0) +
      (loaded.document?.base?.length ?? 0) +
      (loaded.images?.current?.data?.length ?? 0) +
      (loaded.images?.base?.data?.length ?? 0);
    if (
      this.workspace.snapshot.workingCopy &&
      !loaded.document?.large &&
      size <= 512 * 1024
    ) {
      if (this.comparisons.size >= 8)
        this.comparisons.delete(this.comparisons.keys().next().value!);
      this.comparisons.set(key, loaded);
    }
    this.file = loaded;
    this.host.render();
  }
}
