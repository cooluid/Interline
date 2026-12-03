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
export const PAGE = 200;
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
  private root?: string;
  private listId = 0;
  private selectId = 0;
  private readonly kept = new Map<string, CommitDetails>();

  constructor(
    private readonly workspace: Workspace,
    private readonly host: HistoryHost,
  ) {}

  get commit() {
    return this.commits.find((commit) => commit.hash === this.selected);
  }

  private forget() {
    this.commits = [];
    this.more = false;
    this.selected = undefined;
    this.details = undefined;
    this.file = undefined;
    this.kept.clear();
  }

  /**
   * Reads the newest commits again. Older pages already read stay while the newest commit
   * is the same; the first commit is chosen if none is.
   */
  async refresh() {
    const root = this.workspace.root;
    if (!root) return;
    if (root !== this.root) {
      this.root = root;
      this.forget();
    }
    const id = ++this.listId;
    this.loading = true;
    this.host.render();
    try {
      const page = await api.readLog(root, 0, PAGE);
      if (id !== this.listId || root !== this.workspace.root) return;
      if (page.commits[0]?.hash !== this.commits[0]?.hash) {
        this.commits = page.commits;
        this.more = page.more;
      }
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
      const page = await api.readLog(root, this.commits.length, PAGE);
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
      if (this.kept.size >= KEPT)
        this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(hash, data);
    }
    if (id !== this.selectId) return;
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
    this.file = { file };
    this.host.render();
    const where = {
      hash: details.hash,
      path: file.path,
      oldPath: file.oldPath,
      // An added file has nothing to compare with.
      parent: file.status === "A" ? null : details.data.parent,
    };
    const loaded: CommitFileData = isRaster(file.path)
      ? { file, images: await api.readCommitImages(root, where) }
      : { file, document: await api.readCommitDocument(root, where) };
    if (id !== this.selectId) return;
    this.file = loaded;
    this.host.render();
  }
}
