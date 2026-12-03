import { api } from "./api";
import type { DocumentSession } from "./document-session";
import type { Workspace } from "./workspace";

export type OperationKind = "commit" | "push" | "pull" | "discard";

export const operationLabels: Record<OperationKind, string> = {
  commit: "正在提交…",
  push: "正在推送…",
  pull: "正在拉取…",
  discard: "正在放弃改动…",
};

/** Matches `CANCELLED` in `src-tauri/src/repository.rs`. */
const CANCELLED = "操作已取消";

export interface OperationHost {
  /** Redraws everything. */
  render(): void;
  /** Re-reads the workspace; `force` drops an unsaved draft of the open file. */
  refresh(force: boolean): Promise<void>;
  confirm(message: string, okLabel: string): Promise<boolean>;
  /** Shows a message that does not stop the operation, such as a warning after it. */
  notify(message: string): void;
  trashName: string;
}

/** Commit, push, pull and discard, one at a time. */
export class Operations {
  running?: OperationKind;
  cancelling = false;

  constructor(
    private readonly workspace: Workspace,
    private readonly doc: DocumentSession,
    private readonly host: OperationHost,
  ) {}

  get busy() {
    return !!this.running || this.doc.saving;
  }

  /** Whether the running operation can be stopped midway; discarding is quick and is not. */
  get cancellable() {
    return !!this.running && this.running !== "discard";
  }

  /** Why the window cannot close right now, if it cannot. */
  get closeBlocker() {
    if (!this.running) return undefined;
    const action = operationLabels[this.running].replace("…", "");
    return this.cancellable
      ? `${action}，完成或取消后才能关闭窗口。`
      : `${action}，完成后才能关闭窗口。`;
  }

  /** The open file's change, if it can be discarded. */
  get discardable() {
    const change = this.workspace.change(this.doc.path);
    return this.workspace.project?.git &&
      change &&
      change.status !== "U" &&
      change.status !== "N"
      ? change
      : undefined;
  }

  private async run(
    kind: OperationKind,
    action: (root: string) => Promise<unknown>,
    dropDraft = false,
  ) {
    const root = this.workspace.root;
    if (!root || this.busy) return false;
    this.running = kind;
    this.cancelling = false;
    this.host.render();
    let failure: { error: unknown } | undefined;
    try {
      await action(root);
    } catch (error) {
      failure = { error };
    }
    this.running = undefined;
    this.cancelling = false;
    this.host.render();
    await this.host.refresh(dropDraft && !failure);
    if (failure && failure.error !== CANCELLED) throw failure.error;
    return !failure;
  }

  async saveSelectedDraft(paths: string[], action: "提交" | "生成说明") {
    if (!this.doc.dirty || !paths.includes(this.doc.path)) return true;
    const save = await this.host.confirm(
      `“${this.doc.name}”有未保存的编辑。先保存，再${action}？`,
      "保存并" + action,
    );
    if (!save) return false;
    await this.doc.save();
    return !this.doc.dirty;
  }

  async commit(message: string) {
    const paths = this.workspace.selected;
    if (!paths.length || !message.trim() || this.busy) return false;
    if (!(await this.saveSelectedDraft(paths, "提交"))) return false;
    return this.run("commit", async (root) => {
      const warning = await api.commitChanges(root, paths, message);
      if (warning) this.host.notify(warning);
    });
  }

  push() {
    return this.run("push", (root) => api.pushBranch(root));
  }

  pull() {
    return this.run("pull", (root) => api.pullBranch(root));
  }

  async discard() {
    const change = this.discardable;
    if (!change || this.busy) return false;
    const { path, name } = this.doc;
    const trash = this.host.trashName;
    const [question, okLabel] =
      change.status === "D"
        ? [`恢复已删除的“${name}”？`, "恢复"]
        : change.status === "A"
          ? [`删除新文件“${name}”？文件会移到${trash}。`, "删除"]
          : [`放弃“${name}”的改动？当前内容会移到${trash}。`, "放弃改动"];
    const draft = this.doc.dirty ? "未保存的编辑也会丢失。" : "";
    if (!(await this.host.confirm(question + draft, okLabel))) return false;
    return this.run("discard", (root) => api.discardChange(root, path), true);
  }

  async cancel() {
    if (!this.running || this.cancelling) return;
    this.cancelling = true;
    this.host.render();
    await api.cancelOperation();
  }
}
