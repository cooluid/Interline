import { button, el, icon } from "./dom";
import { t } from "./i18n";
import { preferences, updatePreferences } from "./preferences";
import {
  actions,
  combination,
  conflict,
  defaults,
  keyLabel,
  labelFor,
  type Action,
} from "./shortcuts";

export class ShortcutSettings {
  private readonly list = el("shortcut-list");
  private readonly notice = el("shortcut-notice");
  private readonly search = el<HTMLInputElement>("shortcut-filter");
  private recording?: Action;

  constructor() {
    this.search.oninput = () => this.render();
    button("shortcut-reset-all").onclick = () =>
      updatePreferences({ shortcuts: {} });
    this.list.addEventListener("keydown", (event) => this.record(event));
    this.list.addEventListener("focusout", () => this.cancel());
    el("settings-dialog").addEventListener("close", () => this.cancel());
  }

  render() {
    this.recording = undefined;
    this.message();
    const query = this.search.value.trim().toLowerCase();
    const rows = [];
    for (const action of actions) {
      const name = labelFor(action);
      const key = keyLabel(action);
      if (
        ![name, key, action].some((value) =>
          value.toLowerCase().includes(query),
        )
      )
        continue;
      const row = document.createElement("div");
      row.className = "shortcut-row";
      const text = document.createElement("span");
      text.textContent = name;
      const bind = document.createElement("button");
      bind.className = "shortcut-bind";
      bind.dataset.action = action;
      bind.textContent = key;
      bind.title = t("keys.change", { name });
      bind.setAttribute("aria-label", bind.title + " · " + key);
      bind.onclick = () => {
        this.cancel();
        bind.focus();
        this.recording = action;
        bind.classList.add("recording");
        bind.textContent = t("keys.press");
        this.message();
      };
      const reset = document.createElement("button");
      reset.className = "icon-button";
      reset.title = t("keys.restore", { name });
      reset.setAttribute("aria-label", reset.title);
      reset.disabled = preferences().shortcuts[action] === undefined;
      reset.append(icon("discard"));
      reset.onclick = () => this.assign(action, defaults[action]);
      row.append(text, bind, reset);
      rows.push(row);
    }
    this.list.replaceChildren(...rows);
    if (!rows.length) this.list.textContent = t("keys.empty");
    button("shortcut-reset-all").disabled = !Object.keys(
      preferences().shortcuts,
    ).length;
  }

  private message(error = "") {
    this.notice.textContent = error || t("keys.help");
    this.notice.classList.toggle("problem", !!error);
  }

  private cancel() {
    if (!this.recording) return;
    const bind = this.list.querySelector(".recording");
    if (bind) {
      bind.textContent = keyLabel(this.recording);
      bind.classList.remove("recording");
    }
    this.recording = undefined;
    this.message();
  }

  private assign(action: Action, key: string) {
    const problem = conflict(action, key);
    if (problem) {
      this.message(problem);
      return;
    }
    const shortcuts = { ...preferences().shortcuts };
    if (key === defaults[action]) delete shortcuts[action];
    else shortcuts[action] = key;
    updatePreferences({ shortcuts });
    this.list
      .querySelector<HTMLButtonElement>(`[data-action="${action}"]`)
      ?.focus({ preventScroll: true });
  }

  private record(event: KeyboardEvent) {
    if (!this.recording || event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || ["Alt", "Control", "Shift", "Meta"].includes(event.key))
      return;
    if (event.key === "Escape") {
      this.cancel();
      return;
    }
    if (event.key === "Backspace") {
      this.assign(this.recording, "");
      return;
    }
    const key = combination(event);
    if (!key) {
      this.message(t("keys.invalid"));
      return;
    }
    this.assign(this.recording, key);
  }
}
