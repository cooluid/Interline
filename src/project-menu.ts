import { keyLabel } from "./shortcuts";
import { button, el, icon, type IconName } from "./dom";
import { t } from "./i18n";
import { recentProjects, type RecentProject } from "./recent";

/** What the project menu and the welcome page's recent list can do. */
export interface ProjectActions {
  /** The project shown in this window, left out of the recent list. */
  current(): string | null;
  /** Whether a Git operation keeps this window from switching projects. */
  busy(): boolean;
  openHere(root: string): void;
  openInNewWindow(root: string): void;
  chooseHere(): void;
  chooseInNewWindow(): void;
  newWindow(): void;
  /** Shortcut text such as "⌘O" for a key. */
  shortcut(key: string, shift?: boolean): string;
}

/** How many recent projects the menu and the welcome page list. */
const MENU_RECENT = 8;
const WELCOME_RECENT = 5;

function item(
  label: string,
  action: () => void,
  options: { icon?: IconName; hint?: string; disabled?: boolean } = {},
) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "menu-item";
  node.setAttribute("role", "menuitem");
  node.disabled = !!options.disabled;
  if (options.icon) node.append(icon(options.icon));
  const text = document.createElement("span");
  text.className = "menu-label";
  text.textContent = label;
  node.append(text);
  if (options.hint) {
    const hint = document.createElement("kbd");
    hint.textContent = options.hint;
    node.append(hint);
  }
  node.onclick = action;
  return node;
}

/** A recent project's name, with where it is in smaller type. */
function projectLabel(project: RecentProject) {
  const name = document.createElement("span");
  name.className = "menu-label";
  name.textContent = project.name;
  const where = document.createElement("span");
  where.className = "menu-path";
  where.textContent = project.root;
  return [name, where];
}

/** The menu under the project name: recent projects, opening folders and windows. */
export class ProjectMenu {
  private readonly menu = el("project-menu");
  private readonly switcher = button("project-switcher");

  constructor(private readonly actions: ProjectActions) {
    this.switcher.onclick = () => (this.open ? this.hide() : this.show());
    this.switcher.onkeydown = (event) => {
      if (event.key === "ArrowDown" && !this.open) {
        event.preventDefault();
        this.show();
      }
    };
    this.menu.onkeydown = (event) => this.navigate(event);
    this.menu.addEventListener("focusout", (event) => {
      const next = event.relatedTarget as Node | null;
      if (next && !this.menu.contains(next) && next !== this.switcher)
        this.hide(false);
    });
    document.addEventListener("pointerdown", (event) => {
      const target = event.target as Node;
      if (
        this.open &&
        !this.menu.contains(target) &&
        !this.switcher.contains(target)
      )
        this.hide(false);
    });
  }

  get open() {
    return !this.menu.hidden;
  }

  show() {
    this.render();
    this.menu.hidden = false;
    this.switcher.setAttribute("aria-expanded", "true");
    this.items()[0]?.focus();
  }

  hide(refocus = true) {
    if (!this.open) return;
    this.menu.hidden = true;
    this.switcher.setAttribute("aria-expanded", "false");
    if (refocus) this.switcher.focus();
  }

  /** Lists the recent projects again, if the menu is open: one was removed. */
  refresh() {
    if (!this.open) return;
    this.render();
    this.items()[0]?.focus();
  }

  /** Runs a menu action once the menu is out of the way. */
  private choose(action: () => void) {
    return () => {
      this.hide();
      action();
    };
  }

  private render() {
    const { actions } = this;
    const busy = actions.busy();
    const current = actions.current();
    const recent = recentProjects()
      .filter((project) => project.root !== current)
      .slice(0, MENU_RECENT);
    const nodes: HTMLElement[] = [];
    if (recent.length) {
      const heading = document.createElement("div");
      heading.className = "menu-heading";
      heading.id = "project-menu-recent";
      heading.textContent = t("recent.heading");
      const group = document.createElement("div");
      group.setAttribute("role", "group");
      group.setAttribute("aria-labelledby", heading.id);
      for (const project of recent) {
        const row = document.createElement("div");
        row.className = "menu-row";
        const here = item(
          "",
          this.choose(() => actions.openHere(project.root)),
          {
            icon: "folders",
            disabled: busy,
          },
        );
        here.classList.add("recent-item");
        here.title = project.root;
        here.dataset.root = project.root;
        here
          .querySelector(".menu-label")!
          .replaceWith(...projectLabel(project));
        const elsewhere = document.createElement("button");
        elsewhere.type = "button";
        elsewhere.className = "menu-side";
        elsewhere.setAttribute("role", "menuitem");
        const label = t("recent.newWindow", { name: project.name });
        elsewhere.title = label;
        elsewhere.setAttribute("aria-label", label);
        elsewhere.append(icon("window"));
        elsewhere.onclick = this.choose(() =>
          actions.openInNewWindow(project.root),
        );
        row.append(here, elsewhere);
        group.append(row);
      }
      const rule = document.createElement("div");
      rule.className = "menu-rule";
      rule.setAttribute("role", "separator");
      nodes.push(heading, group, rule);
    }
    nodes.push(
      item(t("menu.openFolder"), this.choose(actions.chooseHere), {
        icon: "folder-open",
        hint: keyLabel("open"),
        disabled: busy,
      }),
      item(t("menu.openInNewWindow"), this.choose(actions.chooseInNewWindow), {
        icon: "window",
      }),
      item(t("menu.newWindow"), this.choose(actions.newWindow), {
        icon: "new-window",
        hint: actions.shortcut("N", true),
      }),
    );
    this.menu.replaceChildren(...nodes);
  }

  private items() {
    return [
      ...this.menu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    ];
  }

  private navigate(event: KeyboardEvent) {
    const items = this.items();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    switch (event.key) {
      case "ArrowDown":
        return go(index + 1);
      case "ArrowUp":
        return go(index < 0 ? -1 : index - 1);
      case "Home":
        return go(0);
      case "End":
        return go(-1);
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        return this.hide();
      case "Tab":
        return this.hide(false);
    }
  }
}

/** The welcome page's list of recent projects, opened in this window. */
export function renderWelcomeRecent(actions: ProjectActions) {
  const recent = recentProjects().slice(0, WELCOME_RECENT);
  const list = el("welcome-recent-list");
  list.replaceChildren(
    ...recent.map((project) => {
      const entry = document.createElement("li");
      const open = document.createElement("button");
      open.type = "button";
      open.className = "welcome-project";
      open.title = project.root;
      open.dataset.root = project.root;
      open.disabled = actions.busy();
      open.append(icon("folders"), ...projectLabel(project));
      open.onclick = () => actions.openHere(project.root);
      entry.append(open);
      return entry;
    }),
  );
  el("welcome-recent").hidden = !recent.length;
}
