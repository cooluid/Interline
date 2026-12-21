import {
  api,
  type ChangeStatus,
  type PropertyEdit,
  type Resolution,
  type SwitchTarget,
  type Switched,
} from "./api";
import { t } from "./i18n";
import type { DocumentSession } from "./document-session";
import type { Workspace } from "./workspace";

export type OperationKind =
  | "commit"
  | "push"
  | "pull"
  | "fetch"
  | "update"
  | "switch"
  | "discard"
  | "property"
  | "resolve";

/** What the status bar says while an operation runs. */
export const operationLabels = (kind: OperationKind) => t(`operation.${kind}`);

/** What discarding a change does to the file: restore it, delete it, or undo its edits. */
export const discardLabel = (status: ChangeStatus) =>
  status === "D"
    ? t("discard.restore")
    : status === "A"
      ? t("discard.deleteNew")
      : t("discard.changes");

/** At most this many of the files a switch would overwrite are named when asking. */
const NAMED_FILES = 8;

/** Asks about discarding several changes: names the first few, and says what becomes of them. */
function discardManyQuestion(
  changes: [string, ChangeStatus][],
  trash: string,
  draftLost: boolean,
) {
  const count = changes.length;
  const named = changes.slice(0, NAMED_FILES).map(([path]) => `· ${path}`);
  if (count > NAMED_FILES)
    named.push(t("switch.blocked.more", { count: count - NAMED_FILES }));
  const added = changes.filter(([, status]) => status === "A").length;
  const deleted = changes.filter(([, status]) => status === "D").length;
  // Deleted files are not on disk; the backend trashes the others, several as one folder.
  const properties = changes.filter(([path]) => path.endsWith("/")).length;
  const onDisk = count - deleted - properties;
  const notes = [
    properties ? t("svn.revertMany", { count: properties }) : "",
    added ? t("discard.many.added", { count: added }) : "",
    deleted ? t("discard.many.deleted", { count: deleted }) : "",
    onDisk > 1
      ? t("discard.many.folder", { trash })
      : onDisk
        ? t("discard.many.trash", { trash })
        : "",
    draftLost ? t("discard.draftLost") : "",
  ].join("");
  return `${t("discard.many.question", { count })}\n${named.join("\n")}\n\n${notes}`;
}

/** Asks whether to leave the uncommitted changes on `branch` so that the switch can go on. */
function leaveQuestion(target: SwitchTarget, branch: string, files: string[]) {
  const named = files.slice(0, NAMED_FILES).map((path) => `· ${path}`);
  if (files.length > NAMED_FILES)
    named.push(t("switch.blocked.more", { count: files.length - NAMED_FILES }));
  const blocked = files.length
    ? `${t("switch.blocked.files", { target: target.name })}\n${named.join("\n")}`
    : t("switch.blocked", { target: target.name });
  return `${blocked}\n\n${t("switch.leave.question", { branch })}`;
}

/** Matches `cancelled()` in `src-tauri/src/repository.rs`, in both languages. */
export const CANCELLED = ["操作已取消", "Operation cancelled"];

export interface OperationHost {
  /** Redraws everything. */
  render(): void;
  refresh(dropDraft?: () => boolean): Promise<void>;
  confirm(message: string, okLabel: string): Promise<boolean>;
  /** Shows a message that does not stop the operation, such as a warning after it. */
  notify(message: string): void;
  /** The name of the system's trash, in the interface language. */
  trashName(): string;
}

/** Commit, push, pull, update and discard, one at a time. */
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

  /** Discarding and switching branches are quick, and stopping them midway is not safe. */
  get cancellable() {
    return (
      !!this.running &&
      !["discard", "switch", "property", "resolve"].includes(this.running)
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
    return this.discardableAt(this.doc.path);
  }

  /** A file's change, if it can be discarded. */
  discardableAt(path: string) {
    return this.workspace.abilities.changes && this.workspace.committable(path)
      ? this.workspace.change(path)
      : undefined;
  }

  private async run(
    kind: OperationKind,
    action: (root: string) => Promise<unknown>,
    dropDraft?: () => boolean,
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
    await this.host.refresh(failure ? undefined : dropDraft);
    if (failure && !CANCELLED.includes(String(failure.error)))
      throw failure.error;
    return !failure;
  }

  /** Saves the open file's draft first, after asking, if it is among `paths`. */
  async saveSelectedDraft(paths: string[], next: "commit" | "generate") {
    return !paths.includes(this.doc.path) || this.saveDraft(next);
  }

  private async saveDraft(next: "commit" | "generate" | "update" | "resolve") {
    if (!this.doc.dirty) return true;
    const save = await this.host.confirm(
      t(`draft.${next}.question`, { name: this.doc.name }),
      t(`draft.${next}.ok`),
    );
    if (!save) return false;
    await this.doc.save();
    return !this.doc.dirty;
  }

  async prepareConflict(path: string) {
    return !this.busy && (this.doc.path !== path || this.saveDraft("resolve"));
  }
  resolve(path: string, stamp: string, resolution: Resolution) {
    return this.run("resolve", (root) =>
      api.resolveConflict(root, path, stamp, resolution),
    );
  }
  setProperty(path: string, edit: PropertyEdit) {
    return this.run("property", (root) => api.setProperty(root, path, edit));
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

  /** Updates a Subversion working copy from its server; files it leaves conflicted are named. */
  async update() {
    if (this.busy || !(await this.saveDraft("update"))) return false;
    return this.run("update", async (root) => {
      const warning = await api.updateWorkingCopy(root);
      if (warning) this.host.notify(warning);
    });
  }

  /**
   * Switches branches. The open file may change on disk, so its unsaved edits are dealt
   * with first, and it is read again afterwards. When the switch would overwrite changes
   * not committed yet, offers to leave them all on the branch checked out, stashed until
   * it is switched to again. `goneWorktree` is the folder, no longer there, of a worktree
   * that Git still counts the branch as checked out in: Git has to forget it first.
   */
  async switchBranch(target: SwitchTarget, goneWorktree?: string) {
    if (this.busy) return false;
    if (
      goneWorktree &&
      !(await this.host.confirm(
        t("switch.prune.question", {
          branch: target.name,
          folder: goneWorktree,
        }),
        t("switch.prune.ok"),
      ))
    )
      return false;
    const draft = this.doc.captureDraft();
    if (!(await this.doc.canLeave())) return false;
    let result = await this.switchOnce(target, false, draft, !!goneWorktree);
    if (result?.kind === "blocked") {
      const leave = await this.host.confirm(
        leaveQuestion(target, result.branch, result.files),
        t("switch.leave.ok"),
      );
      if (!leave) return false;
      result = await this.switchOnce(target, true, draft);
    }
    if (result?.kind !== "done") return false;
    if (result.kept) this.host.notify(result.kept);
    return true;
  }

  private async switchOnce(
    target: SwitchTarget,
    leave: boolean,
    draft: (() => boolean) | undefined,
    prune = false,
  ) {
    let result: Switched | undefined;
    await this.run(
      "switch",
      async (root) => {
        if (prune) await api.pruneWorktrees(root);
        result = await api.switchBranch(root, target, leave);
      },
      () => result?.kind === "done" && !!draft?.(),
    );
    return result;
  }

  /** Discards a file's change, after asking; by default the open file's. */
  discard(path = this.doc.path) {
    return this.discardMany([path]);
  }

  private async discardOne(path: string) {
    const change = this.workspace.change(path)!;
    if (path.endsWith("/")) {
      if (
        !(await this.host.confirm(
          t("svn.revertQuestion", { path }),
          t("discard.changes"),
        ))
      )
        return false;
      return this.run("discard", (root) => api.discardChanges(root, [path]));
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    const approved =
      path === this.doc.path ? this.doc.captureDraft() : undefined;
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
    const draft = approved ? t("discard.draftLost") : "";
    if (!(await this.host.confirm(question + draft, okLabel))) return false;
    // Only the open file's draft goes with it; another file's leaves the editor alone.
    return this.run(
      "discard",
      (root) => api.discardChanges(root, [path]),
      approved,
    );
  }

  /** Those of `paths` whose changes can be discarded. */
  discardableOf(paths: string[]) {
    return paths.filter((path) => this.discardableAt(path));
  }

  /** Discards the changes of several files at once, after asking; one is asked as `discard`. */
  async discardMany(paths: string[]): Promise<boolean> {
    const chosen = this.discardableOf(this.workspace.withGroups(paths));
    if (this.busy || !chosen.length) return false;
    if (chosen.length === 1) return this.discardOne(chosen[0]);
    const approved = chosen.includes(this.doc.path)
      ? this.doc.captureDraft()
      : undefined;
    const question = discardManyQuestion(
      chosen.map((path) => [path, this.workspace.change(path)!.status]),
      this.host.trashName(),
      !!approved,
    );
    const okLabel = t("discard.many.ok", { count: chosen.length });
    if (!(await this.host.confirm(question, okLabel))) return false;
    return this.run(
      "discard",
      (root) => api.discardChanges(root, chosen),
      approved,
    );
  }

  async cancel() {
    if (!this.running || this.cancelling) return;
    this.cancelling = true;
    this.host.render();
    await api.cancelOperation();
  }
}
