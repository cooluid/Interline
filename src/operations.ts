import { api, type SwitchTarget } from "./api";
import { t } from "./i18n";
import type { DocumentSession } from "./document-session";
import type { Workspace } from "./workspace";

export type OperationKind =
  "commit" | "push" | "pull" | "fetch" | "switch" | "discard";

/** What the status bar says while an operation runs. */
export const operationLabels = (kind: OperationKind) => t(`operation.${kind}`);

/** Matches `cancelled()` in `src-tauri/src/repository.rs`, in both languages. */
export const CANCELLED = ["操作已取消", "Operation cancelled"];

export interface OperationHost {
  /** Redraws everything. */
  render(): void;
  /** Re-reads the workspace; `force` drops an unsaved draft of the open file. */
  refresh(force: boolean): Promise<void>;
  confirm(message: string, okLabel: string): Promise<boolean>;
  /** Shows a message that does not stop the operation, such as a warning after it. */
  notify(message: string): void;
  /** The name of the system's trash, in the interface language. */
  trashName(): string;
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
  /** Discarding and switching branches are quick, and stopping them midway is not safe. */
  get cancellable() {
    return (
      !!this.running && this.running !== "discard" && this.running !== "switch"
    );
  }

  /** Why the window cannot close right now, if it cannot. */
  get closeBlocker() {
    // A fetch only updates what the remote has; stopping it midway is harmless.
    return this.running && this.running !== "fetch"
      ? t(`closeBlocked.${this.running}`)
      : undefined;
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
    if (failure && !CANCELLED.includes(String(failure.error)))
      throw failure.error;
    return !failure;
  }

  /** Saves the open file's draft first, after asking, if it is among `paths`. */
  async saveSelectedDraft(paths: string[], next: "commit" | "generate") {
    if (!this.doc.dirty || !paths.includes(this.doc.path)) return true;
    const save = await this.host.confirm(
      t(`draft.${next}.question`, { name: this.doc.name }),
      t(`draft.${next}.ok`),
    );
    if (!save) return false;
    await this.doc.save();
    return !this.doc.dirty;
  }

  async commit(message: string) {
    const paths = this.workspace.selected;
    if (!paths.length || !message.trim() || this.busy) return false;
    if (!(await this.saveSelectedDraft(paths, "commit"))) return false;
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

  fetch() {
    return this.run("fetch", (root) => api.fetchRemote(root));
  }

  /**
   * Switches branches. The open file may change on disk, so its unsaved edits are dealt
   * with first, and it is read again afterwards.
   */
  async switchBranch(target: SwitchTarget) {
    if (this.busy || !(await this.doc.canLeave())) return false;
    return this.run("switch", (root) => api.switchBranch(root, target), true);
  }

  async discard() {
    const change = this.discardable;
    if (!change || this.busy) return false;
    const { path, name } = this.doc;
    const trash = this.host.trashName();
    const [question, okLabel] =
      change.status === "D"
        ? [t("discard.restore.question", { name }), t("discard.restore.ok")]
        : change.status === "A"
          ? [
              t("discard.deleteNew.question", { name, trash }),
              t("discard.deleteNew.ok"),
            ]
          : [
              t("discard.changes.question", { name, trash }),
              t("discard.changes"),
            ];
    const draft = this.doc.dirty ? t("discard.draftLost") : "";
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
