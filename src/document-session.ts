import { api, type FileData } from "./api";
import { DocumentEditor, type DocumentMode } from "./document-editor";
import { fileExtensions } from "./editor";
import type { Workspace } from "./workspace";

export interface DocumentHost {
  container: HTMLElement;
  confirmDiscard(name: string): Promise<boolean>;
  /** Updates the toolbar and status line. */
  status(): void;
  /** Updates everything, including the file tree. */
  tree(): void;
  queueRefresh(): void;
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
      (this.file.binary || this.file.tooLarge || this.file.directory)
    );
  }
  get dirty() {
    return (
      !!this.editor &&
      !!this.file?.exists &&
      this.editor.text !== this.file.text
    );
  }

  async canLeave() {
    return !this.dirty || this.host.confirmDiscard(this.name);
  }

  close() {
    ++this.loadId;
    this.unmount();
    this.path = "";
    this.file = undefined;
    this.conflicted = false;
    this.loading = false;
  }

  private read(path: string) {
    const project = this.workspace.project!;
    const change = this.workspace.change(path);
    const basePath =
      project.git && change?.status !== "A" && change?.status !== "N"
        ? change?.oldPath || path
        : null;
    return api.readDocument(project.root, path, basePath);
  }

  /**
   * Opens `path`. Resolves to whether it became the open file, which stays true even if
   * another file was opened before this one finished loading.
   */
  async select(path: string) {
    if (path === this.path) return true;
    if (this.saving || !(await this.canLeave())) return false;
    const id = ++this.loadId;
    const root = this.workspace.root;
    this.loading = true;
    this.host.status();
    try {
      const data = await this.read(path);
      if (id !== this.loadId || this.workspace.root !== root) return false;
      this.path = path;
      this.file = data;
      this.conflicted = false;
      const reviewing =
        this.workspace.scope === "changes" && this.workspace.change(path);
      this.host.tree();
      await this.mount(!data.exists || reviewing ? "diff" : "edit");
      return true;
    } finally {
      if (id === this.loadId) {
        this.loading = false;
        this.host.status();
      }
    }
  }

  private unmount() {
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
      data.base ?? "",
      () => this.host.status(),
    );
    this.host.status();
  }

  /** Makes `data` the new disk snapshot and editor contents, dropping any draft. */
  private async acceptDisk(data: FileData) {
    const mode = !data.exists
      ? "diff"
      : this.workspace.change(this.path)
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
    const base = data.base ?? "";
    if (existenceChanged || text !== this.editor.text)
      this.editor.replaceFromDisk(text, mode, base);
    else this.editor.show(mode, base);
    this.host.status();
  }

  /**
   * Re-reads the open file after a workspace change; `isCurrent` reports staleness.
   * `dropDraft` accepts the disk contents even over unsaved edits.
   */
  async refresh(isCurrent: () => boolean, dropDraft = false) {
    if (!this.path || !this.file || this.saving || this.loading) return;
    const path = this.path;
    const id = this.loadId;
    const data = await this.read(path);
    if (
      !isCurrent() ||
      path !== this.path ||
      id !== this.loadId ||
      !this.file ||
      this.saving
    )
      return;
    if (this.dirty && !dropDraft) {
      // Keep the draft. Only a new Git base is taken over; a changed disk text is a conflict.
      this.conflicted =
        data.text !== this.file.text || data.exists !== this.file.exists;
      this.file.base = data.base;
      this.editor?.show(this.editor.mode, this.file.base ?? "");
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

  async save() {
    const { project } = this.workspace;
    const { editor, file: target } = this;
    if (!this.dirty || !editor || !project || !target) return;
    if (this.saving || this.conflicted) return;
    const text = editor.text;
    this.saving = true;
    this.host.status();
    try {
      await api.saveDocument(project.root, this.path, target.text ?? "", text);
      target.text = text;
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
    if (!(await this.canLeave()) || id !== this.loadId) return false;
    const data = await this.read(path);
    if (id !== this.loadId) return false;
    await this.acceptDisk(data);
    return true;
  }

  show(mode: DocumentMode) {
    if (!this.editor || !this.file) return;
    this.editor.show(mode, this.file.base ?? "");
    this.editor.focus();
    this.host.status();
  }
}
