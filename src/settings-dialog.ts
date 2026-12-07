import { el } from "./dom";
import { t } from "./i18n";
import {
  onPreferencesChange,
  preferences,
  updatePreferences,
  type LocaleChoice,
  type Palette,
  type ThemeMode,
} from "./preferences";

export type Section = "general" | "appearance" | "editor" | "model" | "about";
const SECTIONS: Section[] = [
  "general",
  "appearance",
  "editor",
  "model",
  "about",
];
const isMac = navigator.platform.includes("Mac");

const select = (id: string) => el<HTMLSelectElement>(id);
const radios = (name: string) =>
  document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`);

/**
 * The settings window: sections in a vertical tab list. Changes apply and save at once,
 * except the commit message model, whose form has its own Save button.
 */
export class SettingsDialog {
  readonly dialog = el<HTMLDialogElement>("settings-dialog");
  private section: Section = "general";
  private version = "";

  constructor(version: () => Promise<string>) {
    for (const section of SECTIONS) {
      const tab = this.tab(section);
      tab.onclick = () => this.select(section);
      tab.onkeydown = (event) => this.moveBetweenTabs(event, section);
    }
    el("close-settings").onclick = () => this.dialog.close();

    select("pref-locale").onchange = (event) =>
      updatePreferences({
        locale: (event.target as HTMLSelectElement).value as LocaleChoice,
      });
    for (const radio of radios("pref-theme"))
      radio.onchange = () =>
        updatePreferences({ theme: radio.value as ThemeMode });
    for (const radio of radios("pref-palette"))
      radio.onchange = () =>
        updatePreferences({ palette: radio.value as Palette });
    select("pref-font-size").onchange = (event) =>
      updatePreferences({
        fontSize: Number((event.target as HTMLSelectElement).value),
      });
    select("pref-tab-size").onchange = (event) =>
      updatePreferences({
        tabSize: Number((event.target as HTMLSelectElement).value),
      });
    el<HTMLInputElement>("pref-auto-fetch").onchange = (event) =>
      updatePreferences({
        autoFetch: (event.target as HTMLInputElement).checked,
      });
    el<HTMLInputElement>("pref-auto-update").onchange = (event) =>
      updatePreferences({
        autoUpdate: (event.target as HTMLInputElement).checked,
      });
    el<HTMLInputElement>("pref-wrap").onchange = (event) =>
      updatePreferences({ wrap: (event.target as HTMLInputElement).checked });
    // ⌥Z, say, can change a setting while the window is open.
    onPreferencesChange(() => this.sync());

    version().then(
      (value) => {
        this.version = value;
        this.localize();
      },
      () => {},
    );
  }

  get open() {
    return this.dialog.open;
  }

  /** Opens at `section`, or where the user last was. */
  show(section: Section | "last" = "last") {
    this.sync();
    this.select(section === "last" ? this.section : section);
    if (!this.open) this.dialog.showModal();
    this.tab(this.section).focus();
  }

  /** Rewrites text that is built in code rather than marked in the page. */
  localize() {
    el("wrap-hint").textContent = t("settings.wrap.hint", {
      key: isMac ? "⌥Z" : "Alt+Z",
    });
    el("about-version").textContent = this.version
      ? t("settings.about.version", { version: this.version })
      : "";
  }

  private tab(section: Section) {
    return el<HTMLButtonElement>("tab-" + section);
  }

  private select(section: Section) {
    this.section = section;
    for (const other of SECTIONS) {
      const chosen = other === section;
      const tab = this.tab(other);
      tab.setAttribute("aria-selected", String(chosen));
      tab.tabIndex = chosen ? 0 : -1;
      el("panel-" + other).hidden = !chosen;
    }
  }

  /** Up and Down (and Home, End) move between sections, as in any tab list. */
  private moveBetweenTabs(event: KeyboardEvent, from: Section) {
    const index = SECTIONS.indexOf(from);
    const target =
      event.key === "ArrowDown"
        ? SECTIONS[(index + 1) % SECTIONS.length]
        : event.key === "ArrowUp"
          ? SECTIONS[(index - 1 + SECTIONS.length) % SECTIONS.length]
          : event.key === "Home"
            ? SECTIONS[0]
            : event.key === "End"
              ? SECTIONS[SECTIONS.length - 1]
              : undefined;
    if (!target) return;
    event.preventDefault();
    this.select(target);
    this.tab(target).focus();
  }

  /** Shows the saved settings in the controls. */
  private sync() {
    const settings = preferences();
    select("pref-locale").value = settings.locale;
    for (const radio of radios("pref-theme"))
      radio.checked = radio.value === settings.theme;
    for (const radio of radios("pref-palette"))
      radio.checked = radio.value === settings.palette;
    select("pref-font-size").value = String(settings.fontSize);
    select("pref-tab-size").value = String(settings.tabSize);
    el<HTMLInputElement>("pref-wrap").checked = settings.wrap;
    el<HTMLInputElement>("pref-auto-fetch").checked = settings.autoFetch;
    el<HTMLInputElement>("pref-auto-update").checked = settings.autoUpdate;
  }
}
