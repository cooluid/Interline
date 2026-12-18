/** User settings that are not about a project, kept in localStorage. */

import type { Shortcuts } from "./shortcuts";

export type ThemeMode = "system" | "light" | "dark";
export type Palette = "paper" | "slate" | "contrast";
export type LocaleChoice = "system" | "zh-CN" | "en";
/** How the changes are listed: one row per file, or as a folder tree. */
export type ChangesView = "list" | "tree";

export interface Preferences {
  shortcuts: Shortcuts;
  theme: ThemeMode;
  palette: Palette;
  locale: LocaleChoice;
  /** Editor text size in CSS pixels. */
  fontSize: number;
  /** How many columns a tab takes, and the indent width for files without indentation. */
  tabSize: number;
  wrap: boolean;
  changesView: ChangesView;
  /** Sidebar width in CSS pixels; null keeps the width that follows the window. */
  sidebarWidth: number | null;
  sidebarHidden: boolean;
  /** Fetch the branch's remote in the background. */
  autoFetch: boolean;
  /** Check for new versions of the app, and download them, in the background. */
  autoUpdate: boolean;
  /** The code editor files open in; null takes the first one installed. */
  externalEditor: string | null;
}

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 560;

export const FONT_SIZES = [11, 12, 12.5, 13, 14, 15, 16, 18];
export const TAB_SIZES = [2, 4, 8];

/** Also read by public/boot.js, before the app starts. */
const KEY = "interline.preferences";
/** Where word wrap was kept before there were settings. */
const OLD_WRAP_KEY = "interline.wrap";

const defaults: Preferences = {
  shortcuts: {},
  theme: "system",
  palette: "paper",
  locale: "system",
  fontSize: 12.5,
  tabSize: 4,
  wrap: false,
  changesView: "list",
  sidebarWidth: null,
  sidebarHidden: false,
  autoFetch: true,
  autoUpdate: true,
  externalEditor: null,
};

function load(): Preferences {
  let saved: Partial<Preferences> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    // A damaged entry falls back to the defaults.
  }
  const wrap = saved.wrap ?? localStorage.getItem(OLD_WRAP_KEY) === "on";
  const pick = <T>(value: unknown, allowed: readonly T[], fallback: T) =>
    allowed.includes(value as T) ? (value as T) : fallback;
  return {
    shortcuts: saved.shortcuts ?? {},
    theme: pick(saved.theme, ["system", "light", "dark"], defaults.theme),
    palette: pick(
      saved.palette,
      ["paper", "slate", "contrast"],
      defaults.palette,
    ),
    locale: pick(saved.locale, ["system", "zh-CN", "en"], defaults.locale),
    fontSize: pick(saved.fontSize, FONT_SIZES, defaults.fontSize),
    tabSize: pick(saved.tabSize, TAB_SIZES, defaults.tabSize),
    wrap,
    changesView: pick(
      saved.changesView,
      ["list", "tree"],
      defaults.changesView,
    ),
    sidebarWidth:
      typeof saved.sidebarWidth === "number" &&
      saved.sidebarWidth >= SIDEBAR_MIN &&
      saved.sidebarWidth <= SIDEBAR_MAX
        ? saved.sidebarWidth
        : null,
    sidebarHidden: saved.sidebarHidden === true,
    autoFetch: saved.autoFetch !== false,
    autoUpdate: saved.autoUpdate !== false,
    externalEditor:
      typeof saved.externalEditor === "string" ? saved.externalEditor : null,
  };
}

let current = load();
const listeners = new Set<(next: Preferences, previous: Preferences) => void>();

export function preferences(): Readonly<Preferences> {
  return current;
}

/** Changes some settings, saves them and tells every listener. */
export function updatePreferences(change: Partial<Preferences>) {
  const previous = current;
  current = { ...current, ...change };
  localStorage.setItem(KEY, JSON.stringify(current));
  localStorage.removeItem(OLD_WRAP_KEY);
  for (const listener of listeners) listener(current, previous);
}

export function onPreferencesChange(
  listener: (next: Preferences, previous: Preferences) => void,
) {
  listeners.add(listener);
}

// Another window changed the settings: this one follows.
window.addEventListener("storage", (event) => {
  if (event.key !== KEY && event.key !== null) return;
  const previous = current;
  current = load();
  for (const listener of listeners) listener(current, previous);
});

const darkQuery = matchMedia("(prefers-color-scheme: dark)");

/** Theme, colours and text size, written onto the page. Mirrors public/boot.js. */
export function applyAppearance(settings: Preferences = current) {
  const root = document.documentElement;
  const dark =
    settings.theme === "dark" ||
    (settings.theme === "system" && darkQuery.matches);
  root.dataset.theme = dark ? "dark" : "light";
  root.dataset.palette = settings.palette;
  root.style.setProperty("--editor-font-size", settings.fontSize + "px");
  if (settings.sidebarWidth)
    root.style.setProperty("--sidebar-width", settings.sidebarWidth + "px");
  else root.style.removeProperty("--sidebar-width");
  root.dataset.sidebar = settings.sidebarHidden ? "hidden" : "shown";
}

// Following the system means following it when it changes, too.
darkQuery.addEventListener("change", () => {
  if (current.theme === "system") applyAppearance();
});
