import { api, type FileData, type Images, type Stored } from "./api";
import { DocumentEditor, type DocumentMode } from "./document-editor";
import { parserFor } from "./format";
import { t } from "./i18n";
import { fileExtensions } from "./editor";
import { isMarkdown } from "./markdown";
import {
  isRaster,
  isSvg,
  rasterPictures,
  svgPictures,
  type Pictures,
} from "./image-view";
import type { Workspace } from "./workspace";

export interface DocumentHost {
  container: HTMLElement;
  confirmDiscard(name: string): Promise<boolean>;
  /** Updates the toolbar and status line. */
  status(): void;
  edited(): void;
  /** Updates everything, including the file tree. */
  tree(): void;
  queueRefresh(): void;
  /** A file just became the open one. */
  opened(path: string): void;
}

/** The file shown in the main area: its disk snapshot, editor and save state. */
export class DocumentSession {
  path = "";
  /** The most recent disk contents that the editor is based on. */
  file?: FileData;
  editor?: DocumentEditor;
  conflicted = false;
  loading = false;
  saving = false;
  private formatRequest?: AbortController;
  /** For a picture other than SVG: both copies as last read. Such files have no editor. */
  images?: Images;
  /** Whether an SVG shows as a picture, or Markdown as a page, rather than as text. */
  preview = false;
  private pictureCache?: { key: unknown[]; value: Pictures };
  /** The encoding the user picked for this file; unset means it is recognised. */
  private encoding: string | null = null;
  // Bumped to make in-flight reads for an earlier file or mount ignore their result.
  private loadId = 0;
  private mountId = 0;

  constructor(
    private readonly workspace: Workspace,
    private readonly host: DocumentHost,
  ) {}

  get name() {
    return this.path.split("/").pop() ?? "";
  }
  get unreadable() {
    return (
      !!this.file &&
      (!!this.file.large ||
        this.file.binary ||
        this.file.tooLarge ||
        this.file.directory)
    );
  }
  get dirty() {
    return !!this.file?.exists && !!this.editor?.dirty;
  }

  /** Permission to discard applies only to the exact draft the user saw. */
  captureDraft() {
    const editor = this.editor;
    if (!editor || !this.dirty) return;
    const document = editor.document;
    return () => this.editor === editor && editor.document === document;
  }

  get canFormat() {
    return (
      !!this.file?.exists &&
      this.editor?.mode === "edit" &&
      !this.preview &&
      this.workspace.scope !== "history" &&
      !this.conflicted &&
      !this.loading &&
      !!parserFor(this.path)
    );
  }
  get formatting() {
    return !!this.formatRequest;
  }
  cancelFormat() {
    this.formatRequest?.abort();
  }

  async format() {
    if (this.formatting) {
      this.cancelFormat();
      return;
    }
    if (!this.canFormat || this.saving || !this.editor) return;
    const request = new AbortController();
    this.formatRequest = request;
    this.host.status();
    try {
      await this.editor.format(
        this.path,
        parserFor(this.path)!,
        request.signal,
      );
    } catch (error) {
      throw new Error(
        t("format.failed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      if (this.formatRequest === request) this.formatRequest = undefined;
      this.host.status();
    }
  }

  /** What the picture view shows, when the open file is shown as a picture. */
  get pictures(): Pictures | undefined {
    const { file, images, path } = this;
    const status = this.workspace.change(path)?.status;
    if (images)
      return this.cached([images, status], () =>
        rasterPictures(path, images, status),
      );
    if (!this.preview || !file || !isSvg(path)) return undefined;
    // The editor's text, so that unsaved edits show too.
    const text = file.exists ? (this.editor?.text ?? file.text) : null;
    return this.cached([text, file.base, status], () =>
      svgPictures(this.name, text, file.base, status),
    );
  }

  /** The pictures for `key`, made again only when the key changes: data URLs are large. */
  private cached(key: unknown[], make: () => Pictures) {
    const cache = this.pictureCache;
    if (
      !cache ||
      cache.key.length !== key.length ||
      cache.key.some((part, i) => part !== key[i])
    )
      this.pictureCache = { key, value: make() };
    return this.pictureCache!.value;
  }

  async canLeave() {
    return !this.dirty || this.host.confirmDiscard(this.name);
  }

  close() {
    ++this.loadId;
    this.unmount();
    this.path = "";
    this.file = undefined;
    this.encoding = null;
    this.conflicted = false;
    this.loading = false;
    this.images = undefined;
    this.preview = false;
    this.pictureCache = undefined;
  }

  /** Where the committed copy is, for a file in a project under version control. */
  private basePath(path: string) {
    const change = this.workspace.change(path);
    return this.workspace.abilities.changes &&
      change?.status !== "A" &&
      change?.status !== "N"
      ? change?.oldPath || path
      : null;
  }

  /** Reads the file and its committed copy; with `known`, only if either changed since. */
  private read(
    path: string,
    encoding = this.encoding,
    known: string | null = null,
  ) {
    const project = this.workspace.project!;
    return api.readDocument(
      project.root,
      path,
      this.basePath(path),
      encoding,
      known,
    );
  }

  private readImages(path: string, known: string | null) {
    const project = this.workspace.project!;
    return api.readImages(project.root, path, this.basePath(path), known);
  }

  /**
   * Opens `path`. Resolves to whether it became the open file, which stays true even if
   * another file was opened before this one finished loading.
   */
  async select(path: string) {
    if (path === this.path) return true;
    const draft = this.captureDraft();
    if (this.saving || !(await this.canLeave())) return false;
    const id = ++this.loadId;
    const root = this.workspace.root;
    this.loading = true;
    this.host.status();
    try {
      const images = isRaster(path)
        ? await this.readImages(path, null)
        : undefined;
      const data = images ? pictureFile(images) : await this.read(path, null);
      if (id !== this.loadId || this.workspace.root !== root) return false;
      // A slow read leaves the previous document editable. Keep new input in place.
      if (this.dirty && !draft?.()) return false;
      this.path = path;
      this.file = data;
      this.images = images;
      this.preview = false;
      this.pictureCache = undefined;
      this.encoding = null;
      this.host.opened(path);
      this.conflicted = false;
      const reviewing =
        this.workspace.scope === "changes" && this.workspace.change(path);
      this.host.tree();
      // Without the committed copy (kept by Git LFS elsewhere) there is nothing to compare.
      const compare = !data.exists || (reviewing && !data.lfs);
      await this.mount(compare ? "diff" : "edit");
      return true;
    } finally {
      if (id === this.loadId) {
        this.loading = false;
        this.host.status();
      }
    }
  }

  private unmount() {
    this.cancelFormat();
    ++this.mountId;
    this.editor?.destroy();
    this.editor = undefined;
  }

  private async mount(mode: DocumentMode) {
    this.unmount();
    const id = this.mountId;
    const data = this.file;
    this.host.status();
    if (!data || this.unreadable) return;
    const extensions = await fileExtensions(this.path);
    if (id !== this.mountId) return;
    this.editor = new DocumentEditor(
      this.host.container,
      extensions,
      data.text ?? "",
      mode,
      comparedWith(data),
      () => this.host.edited(),
    );
    this.host.status();
  }

  /** Makes `data` the new disk snapshot and editor contents, dropping any draft. */
  private async acceptDisk(data: FileData) {
    const mode = !data.exists
      ? "diff"
      : this.workspace.change(this.path) && !data.lfs
        ? (this.editor?.mode ?? "diff")
        : "edit";
    const existenceChanged = data.exists !== this.file?.exists;
    this.file = data;
    this.conflicted = false;
    if (this.unreadable || !this.editor) {
      await this.mount(mode);
      return;
    }
    const text = data.text ?? "";
    const base = comparedWith(data);
    if (existenceChanged || text !== this.editor.text)
      this.editor.replaceFromDisk(text, mode, base);
    else {
      this.editor.markSaved(this.editor.document);
      this.editor.show(mode, base);
    }
    this.host.status();
  }

  /**
   * Re-reads the open file after a workspace change; `isCurrent` reports staleness.
   * Recheck the approved draft after the read, in case the user kept typing.
   */
  async refresh(isCurrent: () => boolean, dropDraft?: () => boolean) {
    if (!this.path || !this.file || this.saving || this.loading) return;
    const path = this.path;
    const id = this.loadId;
    if (this.images) {
      await this.refreshImages(isCurrent, this.images.stamp);
      return;
    }
    // Refreshes come often (a file event, the window coming back): an unchanged file is
    // not read again. Dropping a draft needs the disk copy, read or not.
    const data = await this.read(
      path,
      this.encoding,
      dropDraft?.() ? null : (this.file.stamp ?? null),
    );
    if (
      !isCurrent() ||
      path !== this.path ||
      id !== this.loadId ||
      !this.file ||
      this.saving
    )
      return;
    if (data.unchanged) return;
    this.cancelFormat();
    if (this.dirty && !dropDraft?.()) {
      // Keep the draft. Only a new Git base is taken over; a changed disk text is a conflict.
      this.conflicted =
        data.text !== this.file.text || data.exists !== this.file.exists;
      this.file.base = data.base;
      this.editor?.show(this.editor.mode, comparedWith(this.file));
      this.host.status();
      return;
    }
    if (!data.exists && !this.workspace.change(path)) {
      this.close();
      this.host.tree();
      return;
    }
    await this.acceptDisk(data);
  }

  /** Reads a picture's copies again, unless their stamp is still `known`. */
  private async refreshImages(isCurrent: () => boolean, known: string | null) {
    const path = this.path;
    const id = this.loadId;
    const images = await this.readImages(path, known);
    if (!isCurrent() || path !== this.path || id !== this.loadId) return;
    if (!images.unchanged) {
      this.images = images;
      this.file = pictureFile(images);
    }
    if (!this.file?.exists && !this.workspace.change(path)) {
      this.close();
      this.host.tree();
      return;
    }
    this.host.status();
  }

  async save() {
    this.cancelFormat();
    const { project } = this.workspace;
    const { editor, file: target } = this;
    if (!this.dirty || !editor || !project || !target) return;
    if (this.saving || this.conflicted) return;
    const document = editor.document;
    const text = editor.text;
    this.saving = true;
    this.host.status();
    try {
      await api.saveDocument(
        project.root,
        this.path,
        target.text ?? "",
        text,
        stored(target),
      );
      target.text = text;
      editor.markSaved(document);
    } finally {
      this.saving = false;
      this.host.status();
      this.host.queueRefresh();
    }
  }

  /**
   * Reads the file again in `encoding`, dropping the draft after confirmation. Fails, and
   * leaves the file as it is, when the file is not valid text in that encoding.
   */
  async reopen(encoding: string) {
    const id = this.loadId;
    const path = this.path;
    const draft = this.captureDraft();
    if (!path || this.saving || !(await this.canLeave())) return;
    const data = await this.read(path, encoding);
    if (id !== this.loadId || path !== this.path) return;
    if (this.dirty && !draft?.()) return;
    this.encoding = encoding;
    await this.acceptDisk(data);
  }

  /** Saves the current text, draft included, in another encoding. */
  async convert(encoding: string) {
    this.cancelFormat();
    const { project } = this.workspace;
    const { editor, file } = this;
    if (!project || !editor || !file?.encoding) return;
    if (this.saving || this.conflicted) return;
    const target: Stored = { encoding, bom: encoding.startsWith("UTF-16") };
    const document = editor.document;
    const text = editor.text;
    this.saving = true;
    this.host.status();
    try {
      await api.saveDocument(
        project.root,
        this.path,
        file.text ?? "",
        text,
        stored(file),
        target,
      );
      Object.assign(file, { text, ...target });
      editor.markSaved(document);
      // Read it back the same way: a short file may not be recognised as what it now is.
      this.encoding = encoding;
    } finally {
      this.saving = false;
      this.host.status();
      this.host.queueRefresh();
    }
  }

  /** Discards the draft (after confirmation) and loads the disk version. */
  async reload() {
    const id = this.loadId;
    const path = this.path;
    if (this.images) {
      await this.refreshImages(() => id === this.loadId, null);
      return true;
    }
    const draft = this.captureDraft();
    if (!(await this.canLeave()) || id !== this.loadId) return false;
    const data = await this.read(path);
    if (id !== this.loadId || (this.dirty && !draft?.())) return false;
    await this.acceptDisk(data);
    return true;
  }

  show(mode: DocumentMode) {
    this.cancelFormat();
    if (!this.editor || !this.file) return;
    this.preview = false;
    this.editor.show(mode, comparedWith(this.file));
    this.editor.focus();
    this.host.status();
  }

  /** What a preview of the open file is: SVG as pictures, Markdown as a page. */
  get previewKind(): "pictures" | "markdown" | undefined {
    if (isSvg(this.path)) return "pictures";
    if (isMarkdown(this.path)) return "markdown";
    return undefined;
  }

  /** The Markdown preview's source: the current text, draft included. */
  get markdown() {
    if (!this.preview || !this.file || !isMarkdown(this.path)) return undefined;
    return { path: this.path, text: this.editor?.text ?? this.file.text ?? "" };
  }

  /** Shows the file as a preview: an SVG beside its committed copy, Markdown as a page. */
  showPreview() {
    this.cancelFormat();
    if (!this.editor || !this.previewKind) return;
    this.preview = true;
    this.host.status();
  }
}

/**
 * The committed text the editor compares with. None without a committed copy, or when Git LFS
 * keeps it elsewhere: the editing view then marks no lines as changed.
 */
function comparedWith(file: FileData) {
  return file.lfs ? null : file.base;
}

/** The file state of a picture, which is never read as text. */
function pictureFile(images: Images): FileData {
  return {
    text: null,
    base: null,
    exists: !!images.current,
    binary: true,
    tooLarge: false,
    directory: false,
    encoding: null,
    bom: false,
  };
}

/** How a file that was read as text is stored. */
function stored(file: FileData): Stored {
  return { encoding: file.encoding ?? "UTF-8", bom: file.bom };
}
