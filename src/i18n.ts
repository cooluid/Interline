import { en } from "./locales/en";
import { zh, type Message } from "./locales/zh-CN";

export type Locale = "zh-CN" | "en";
export type MessageKey = keyof typeof zh;
export type Params = Record<string, string | number>;

const catalogs: Record<Locale, Record<MessageKey, Message>> = {
  "zh-CN": zh,
  en,
};
/** Remembered for public/boot.js, so the next launch starts in the right language. */
const SAVED_KEY = "interline.locale";

let locale: Locale = readSaved();

function readSaved(): Locale {
  return localStorage.getItem(SAVED_KEY) === "en" ? "en" : "zh-CN";
}

/** The text for `key` in the interface language, with `{name}` placeholders filled in. */
export function t(key: MessageKey, params: Params = {}): string {
  const message = catalogs[locale][key];
  return typeof message === "function"
    ? message(params)
    : message.replace(/\{(\w+)\}/g, (_, name: string) =>
        String(params[name] ?? `{${name}}`),
      );
}

export function currentLocale() {
  return locale;
}

/** The interface language for a setting: Chinese for any Chinese system locale. */
export function resolveLocale(choice: string, system: string): Locale {
  if (choice === "zh-CN" || choice === "en") return choice;
  return /^zh/i.test(system) ? "zh-CN" : "en";
}

/** Switches the language and rewrites the page's fixed text. */
export function setLocale(next: Locale) {
  locale = next;
  localStorage.setItem(SAVED_KEY, next);
  document.documentElement.lang = next;
  translatePage();
}

/**
 * Fills in elements that name their text in data attributes: `data-i18n` for the text,
 * and `data-i18n-title`, `-placeholder`, `-label` (aria-label) and `-group` (an optgroup's label).
 */
export function translatePage(root: ParentNode = document) {
  const attributes: [string, string][] = [
    ["i18nTitle", "title"],
    ["i18nPlaceholder", "placeholder"],
    ["i18nLabel", "aria-label"],
    ["i18nGroup", "label"],
  ];
  root
    .querySelectorAll<HTMLElement>(
      "[data-i18n], [data-i18n-title], [data-i18n-placeholder], [data-i18n-label], [data-i18n-group]",
    )
    .forEach((node) => {
      const { i18n } = node.dataset;
      if (i18n) node.textContent = t(i18n as MessageKey);
      for (const [data, attribute] of attributes) {
        const key = node.dataset[data];
        if (key) node.setAttribute(attribute, t(key as MessageKey));
      }
    });
}
