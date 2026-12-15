import { LargeDiffView } from "./large-diff";
import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Commit, CommitDetails, CommitFile } from "./api";
import { el } from "./dom";
import { comparisonState, fileExtensions } from "./editor";
import { FileInfoView } from "./file-info";
import type { CommitFileData } from "./history";
import { t } from "./i18n";
import { ImageView, rasterPictures } from "./image-view";
import { preferences } from "./preferences";
import { absoluteTime } from "./time";
import { FileTree } from "./tree";

export interface HistoryViewActions {
  root(): string | undefined;
  selectFile(path: string): void;
  toggle(path: string): void;
}

/**
 * The main area in the history scope: the chosen commit's message and details, the files it
 * changed, and the chosen file compared with the parent, read-only.
 */
export class HistoryView {
  readonly large = new LargeDiffView(el("commit-large"), true);
  readonly files = new FileTree(el("commit-files"), el("commit-files-area"));
  private readonly images = new ImageView(el("commit-images"));
  private readonly info = new FileInfoView(el("commit-info"), () => {});
  private editor?: EditorView;
  private shownHeader?: string;
  private listed?: {
    files: CommitFile[];
    paths: string[];
    changes: Record<string, CommitFile>;
  };
  private shownFile?: CommitFileData;
  private shownSettings = "";
  private mountId = 0;

  constructor(private readonly actions: HistoryViewActions) {}

  render(
    commit: Commit | undefined,
    details: { hash: string; data: CommitDetails } | undefined,
    file: CommitFileData | undefined,
    toggled: Set<string>,
  ) {
    const ready = !!commit && details?.hash === commit.hash;
    el("commit-page").hidden = !ready;
    el("history-empty").hidden = ready;
    if (!commit || !ready) {
      this.shownHeader = undefined;
      this.show(undefined);
      return;
    }
    this.header(commit, details.data);
    const files = details.data.files;
    el("commit-count").textContent = t("history.files", {
      count: files.length,
    });
    el("commit-no-files").hidden = files.length > 0;
    // Selecting a file and receiving its contents both redraw the view. The
    // revision's file list can contain thousands of paths and stays the same.
    if (this.listed?.files !== files) {
      this.listed = {
        files,
        paths: files.map((entry) => entry.path),
        changes: Object.fromEntries(files.map((entry) => [entry.path, entry])),
      };
    }
    this.files.render({
      paths: this.listed.paths,
      changes: this.listed.changes,
      current: file?.file.path ?? "",
      defaultOpen: true,
      toggled,
      flat: preferences().changesView === "list",
      select: this.actions.selectFile,
      toggle: this.actions.toggle,
    });
    this.show(file);
  }

  /** Builds the page again in the current language, or with new editor settings. */
  localize() {
    this.shownHeader = undefined;
    this.shownSettings = "";
    this.info.localize();
    this.images.localize();
  }

  private header(commit: Commit, details: CommitDetails) {
    const key = JSON.stringify([
      commit.hash,
      commit.author,
      commit.time,
      details.message,
      details.parent,
    ]);
    if (key === this.shownHeader) return;
    this.shownHeader = key;
    const [, ...rest] = details.message.split("\n");
    el("commit-title").textContent = commit.subject;
    const body = rest.join("\n").trim();
    el("commit-body").textContent = body;
    el("commit-body").hidden = !body;
    const meta = el("commit-meta");
    meta.replaceChildren();
    const author = document.createElement("span");
    author.textContent = commit.author;
    author.title = commit.email;
    const when = document.createElement("time");
    when.dateTime = new Date(commit.time * 1000).toISOString();
    when.textContent = absoluteTime(commit.time * 1000);
    const hash = document.createElement("code");
    hash.textContent = commit.hash.slice(0, 12);
    hash.title = commit.hash;
    meta.append(author, when, hash);
    if (details.parent) {
      const parent = document.createElement("span");
      const code = document.createElement("code");
      code.textContent = details.parent.slice(0, 12);
      code.title = details.parent;
      parent.append(
        t(commit.hash.startsWith("r") ? "history.previous" : "history.parent") +
          " ",
        code,
      );
      meta.append(parent);
    }
    if (commit.parents.length > 1) {
      const merge = document.createElement("span");
      merge.textContent = t("history.merge");
      meta.append(merge);
    }
  }

  private show(data: CommitFileData | undefined) {
    const settings = `${preferences().wrap}${preferences().tabSize}`;
    if (data === this.shownFile && settings === this.shownSettings) return;
    this.shownFile = data;
    this.shownSettings = settings;
    const file = data?.file;
    el("commit-file").textContent = file
      ? file.oldPath
        ? `${file.oldPath} → ${file.path}`
        : file.path
      : "";
    const read = data?.document;
    if (file && !read && !data?.images)
      el("commit-file").append(" · " + t("status.loading"));
    // A version Git LFS does not have here cannot be compared: its info page says so.
    this.large.show(this.actions.root(), read?.large);
    const text =
      !!read && !read.large && !read.binary && !read.tooLarge && !read.lfs;
    const pictures = data?.images
      ? rasterPictures(file!.path, data.images, file!.status)
      : undefined;
    el("commit-editor").hidden = !text;
    el("commit-images").hidden = !pictures;
    el("commit-info").hidden = !read || !!read.large || text;
    this.images.show(pictures);
    this.info.show(
      read && !read.large && !text
        ? {
            path: file!.path,
            status: file!.status,
            exists: read.exists,
            size: read.size ?? null,
            baseSize: read.baseSize ?? null,
            tooLarge: read.tooLarge,
            limitMb: read.limitMb,
            inCommit: true,
            lfs: read.lfs,
          }
        : undefined,
    );
    if (text) void this.mount(file!.path, read.text ?? "", read.base ?? "");
    else this.unmount();
  }

  private unmount() {
    ++this.mountId;
    this.editor?.destroy();
    this.editor = undefined;
  }

  private async mount(path: string, text: string, base: string) {
    this.unmount();
    const id = this.mountId;
    const extensions = await fileExtensions(path);
    if (id !== this.mountId) return;
    // Compared line by line, so both sides need the same line breaks.
    const state = comparisonState(
      Text.of(text.split(/\r\n?|\n/)),
      base.replace(/\r\n?/g, "\n"),
      extensions,
    );
    this.editor = new EditorView({ parent: el("commit-editor"), state });
  }
}
