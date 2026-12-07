import { api, type Branch, type Branches, type SwitchTarget } from "./api";
import { button, el, icon } from "./dom";
import { t } from "./i18n";
import { relativeTime } from "./time";

export interface BranchMenuHost {
  root(): string | undefined;
  /** Whether switching cannot start now: no repository, or an operation running. */
  busy(): boolean;
  /** `goneWorktree`: Git has to forget that worktree, whose folder is gone, first. */
  switchTo(target: SwitchTarget, goneWorktree?: string): void;
  /** Opens a folder in a window of its own, or brings forward the window that has it. */
  openWorktree(folder: string): void;
  error(error: unknown): void;
}

/** The local name a remote branch would get: `origin/feature/x` gives `feature/x`. */
const localName = (remote: string) => remote.slice(remote.indexOf("/") + 1);

/**
 * The panel above the branch name: the local and remote branches, found by typing, and
 * switched to with a click. Typing a name no branch has offers to create it.
 */
export class BranchMenu {
  private readonly menu = el("branch-menu");
  private readonly trigger = button("branch-button");
  private readonly search = el<HTMLInputElement>("branch-search");
  private readonly list = el("branch-list");
  private branches?: Branches;
  private loading = false;
  private loadId = 0;

  constructor(private readonly host: BranchMenuHost) {
    this.trigger.onclick = () => (this.open ? this.hide() : void this.show());
    this.search.oninput = () => this.render();
    this.search.onkeydown = (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        this.options()[0]?.focus();
      } else if (event.key === "Enter") {
        event.preventDefault();
        this.options()[0]?.click();
      }
    };
    this.menu.onkeydown = (event) => this.navigate(event);
    document.addEventListener("pointerdown", (event) => {
      const target = event.target as Node;
      if (
        this.open &&
        !this.menu.contains(target) &&
        !this.trigger.contains(target)
      )
        this.hide(false);
    });
  }

  get open() {
    return !this.menu.hidden;
  }

  async show() {
    const root = this.host.root();
    if (!root || this.host.busy()) return;
    const id = ++this.loadId;
    this.menu.hidden = false;
    this.trigger.setAttribute("aria-expanded", "true");
    this.search.value = "";
    this.loading = true;
    this.render();
    this.search.focus();
    try {
      const branches = await api.listBranches(root);
      if (id !== this.loadId) return;
      this.branches = branches;
    } catch (error) {
      if (id !== this.loadId) return;
      this.hide();
      this.host.error(error);
      return;
    } finally {
      if (id === this.loadId) this.loading = false;
    }
    if (this.open) this.render();
  }

  hide(refocus = true) {
    if (!this.open) return;
    ++this.loadId;
    this.menu.hidden = true;
    this.trigger.setAttribute("aria-expanded", "false");
    if (refocus) this.trigger.focus();
  }

  private choose(target: SwitchTarget, goneWorktree?: string) {
    this.hide();
    this.host.switchTo(target, goneWorktree);
  }

  private openWorktree(folder: string) {
    this.hide();
    this.host.openWorktree(folder);
  }

  private render() {
    const query = this.search.value.trim();
    const wanted = query.toLowerCase();
    const matches = (name: string) => name.toLowerCase().includes(wanted);
    const nodes: HTMLElement[] = [];
    const heading = (text: string) => {
      const node = document.createElement("div");
      node.className = "menu-heading";
      node.setAttribute("role", "presentation");
      node.textContent = text;
      return node;
    };
    if (this.loading || !this.branches) {
      const note = document.createElement("p");
      note.className = "branch-note";
      note.textContent = t("branches.loading");
      this.list.replaceChildren(note);
      return;
    }
    const { current, local, remote } = this.branches;
    const locals = new Set(local.map((branch) => branch.name));
    // The branch checked out comes first; the rest by their latest commit.
    const shownLocal = local
      .filter((branch) => matches(branch.name))
      .sort((a, b) => Number(b.name === current) - Number(a.name === current));
    // A remote branch with a local one of the same name is reached through that.
    const shownRemote = remote.filter(
      (branch) => !locals.has(localName(branch.name)) && matches(branch.name),
    );
    if (shownLocal.length) {
      nodes.push(heading(t("branches.local")));
      for (const branch of shownLocal) {
        // Git checks a branch out in one worktree at a time: it is used in that folder,
        // unless the folder is gone and Git only has to forget it.
        const elsewhere = branch.worktree;
        const target: SwitchTarget = { kind: "local", name: branch.name };
        nodes.push(
          this.option(branch, branch.name === current, () =>
            branch.name === current
              ? this.hide()
              : elsewhere && !branch.worktreeMissing
                ? this.openWorktree(elsewhere)
                : this.choose(target, elsewhere ?? undefined),
          ),
        );
      }
    }
    if (shownRemote.length) {
      nodes.push(heading(t("branches.remote")));
      for (const branch of shownRemote)
        nodes.push(
          this.option(branch, false, () =>
            this.choose({ kind: "remote", name: branch.name }),
          ),
        );
    }
    // A remote branch of that name is tracked by picking it, not made anew from HEAD.
    const taken =
      locals.has(query) ||
      remote.some(
        (branch) => branch.name === query || localName(branch.name) === query,
      );
    // Last, so that Enter after typing part of a name picks a branch, not a new one.
    if (query && !taken) {
      const create = document.createElement("button");
      create.type = "button";
      create.className = "branch-item branch-create";
      create.setAttribute("role", "option");
      create.append(icon("new-branch"));
      const label = document.createElement("span");
      label.className = "branch-name";
      label.textContent = t("branches.create", { name: query });
      create.append(label);
      create.onclick = () => this.choose({ kind: "new", name: query });
      nodes.push(create);
    }
    const note = (text: string) => {
      const node = document.createElement("p");
      node.className = "branch-note";
      node.textContent = text;
      nodes.push(node);
    };
    if (!nodes.length) note(t("branches.none"));
    // Searching only looks through what was listed, so a branch may be missing from it.
    if (this.branches.truncated) note(t("branches.truncated"));
    this.list.replaceChildren(...nodes);
  }

  private option(branch: Branch, current: boolean, action: () => void) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "branch-item";
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(current));
    item.dataset.branch = branch.name;
    const lines = [branch.name];
    if (branch.subject) lines.push(branch.subject);
    if (branch.worktree)
      lines.push(
        t(
          branch.worktreeMissing
            ? "branches.worktreeGoneTitle"
            : "branches.worktreeTitle",
          { folder: branch.worktree },
        ),
      );
    item.title = lines.join("\n");
    const mark = current ? icon("check") : document.createElement("i");
    mark.classList.add("branch-mark");
    const name = document.createElement("span");
    name.className = "branch-name";
    name.textContent = branch.name;
    const meta = document.createElement("span");
    meta.className = "branch-meta";
    const parts: string[] = [];
    if (branch.worktree)
      parts.push(
        t(
          branch.worktreeMissing
            ? "branches.worktreeGone"
            : "branches.worktree",
        ),
      );
    if (branch.left) parts.push(t("branches.left"));
    if (branch.gone) parts.push(t("branches.gone"));
    else {
      if (branch.ahead) parts.push(`↑${branch.ahead}`);
      if (branch.behind) parts.push(`↓${branch.behind}`);
    }
    if (branch.time) parts.push(relativeTime(branch.time * 1000));
    meta.textContent = parts.join(" · ");
    item.append(mark, name, meta);
    item.onclick = action;
    return item;
  }

  private options() {
    return [
      ...this.list.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
  }

  private navigate(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.hide();
      return;
    }
    const options = this.options();
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const go = (next: number) => {
      event.preventDefault();
      if (next < 0) this.search.focus();
      else options[Math.min(next, options.length - 1)]?.focus();
    };
    if (event.key === "ArrowDown") go(index + 1);
    else if (event.key === "ArrowUp") go(index - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(options.length - 1);
  }
}
