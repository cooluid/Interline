/** User settings that are not about a project, kept in localStorage. */

export type ThemeMode = "system" | "light" | "dark";
export type Palette = "paper" | "slate" | "contrast";
export type LocaleChoice = "system" | "zh-CN" | "en";

export interface Preferences {
  theme: ThemeMode;
  palette: Palette;
  locale: LocaleChoice;
  /** Editor text size in CSS pixels. */
  fontSize: number;
  /** How many columns a tab takes, and the indent width for files without indentation. */
  tabSize: number;
  wrap: boolean;
}

export const FONT_SIZES = [11, 12, 12.5, 13, 14, 15, 16, 18];
export const TAB_SIZES = [2, 4, 8];

/** Also read by public/boot.js, before the app starts. */
const KEY = "interline.preferences";
/** Where word wrap was kept before there were settings. */
const OLD_WRAP_KEY = "interline.wrap";

const defaults: Preferences = {
  theme: "system",
  palette: "paper",
  locale: "system",
  fontSize: 12.5,
  tabSize: 4,
  wrap: false,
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
}

// Following the system means following it when it changes, too.
darkQuery.addEventListener("change", () => {
  if (current.theme === "system") applyAppearance();
});
