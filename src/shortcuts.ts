import { t } from "./i18n";
import { preferences } from "./preferences";

const mac = navigator.platform.includes("Mac");
const mod = mac ? "Cmd" : "Ctrl";

// One canonical order for defaults, recording and matching. Physical letter
// codes also work when Option turns a key into a symbol on macOS.
export const defaults = {
  open: mod + "+O",
  quick: mod + "+P",
  search: mod + "+Shift+F",
  sidebar: mod + "+B",
  external: mod + "+Shift+A",
  terminal: "Ctrl+Backquote",
  save: mod + "+S",
  format: "Shift+Alt+F",
  find: mod + "+F",
  replace: mac ? "Cmd+Alt+F" : "Ctrl+H",
  goto: "Ctrl+G",
  wrap: "Alt+Z",
  next: "Alt+F5",
  previous: "Shift+Alt+F5",
  line: mod + "+L",
  occurrence: mod + "+D",
  occurrences: mod + "+Shift+L",
  comment: mod + "+Slash",
  block: "Shift+Alt+A",
  up: "Alt+ArrowUp",
  down: "Alt+ArrowDown",
  copyUp: "Shift+Alt+ArrowUp",
  copyDown: "Shift+Alt+ArrowDown",
  deleteLine: mod + "+Shift+K",
};

export type Action = keyof typeof defaults;
export type Shortcuts = Partial<Record<Action, string>>;
export const actions = Object.keys(defaults) as Action[];

const symbols: Record<string, string> = {
  Backquote: "`",
  Slash: "/",
  Backslash: "\\",
  Period: ".",
  Comma: ",",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
};
const arrows: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "↩",
};
const reserved = new Set([
  ...[
    "C",
    "X",
    "V",
    "A",
    "Z",
    "Shift+Z",
    "Y",
    "W",
    "Comma",
    "Shift+N",
    "Enter",
  ].map((key) => mod + "+" + key),
  ...(mac ? ["Cmd+H", "Cmd+Alt+H", "Cmd+M", "Cmd+Q"] : ["Alt+F4"]),
]);

export function combination(event: KeyboardEvent): string {
  if (event.isComposing || (!mac && event.getModifierState("AltGraph")))
    return "";
  const code = event.code;
  const fn = /^F(?:[1-9]|1[0-2])$/.test(code);
  if (!fn && !event.ctrlKey && !event.metaKey && !event.altKey) return "";
  if (
    !fn &&
    !/^(Key[A-Z]|Digit[0-9])$/.test(code) &&
    !(code in symbols) &&
    !(code in arrows)
  )
    return "";
  const key = code.replace(/^(?:Key|Digit)/, "");
  return [
    event.ctrlKey && "Ctrl",
    event.metaKey && "Cmd",
    event.shiftKey && "Shift",
    event.altKey && "Alt",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

export function binding(action: Action): string {
  return preferences().shortcuts[action] ?? defaults[action];
}

export function actionFor(key: string) {
  return key ? actions.find((action) => binding(action) === key) : undefined;
}

export function labelFor(action: Action) {
  return t(`keys.${action}`);
}

export function display(key: string) {
  if (!key) return t("keys.none");
  const parts = key.split("+");
  const last = parts.pop()!;
  const name = symbols[last] ?? arrows[last] ?? last;
  if (!mac) return [...parts, name].join("+");
  return (
    (parts.includes("Ctrl") ? "⌃" : "") +
    (parts.includes("Shift") ? "⇧" : "") +
    (parts.includes("Alt") ? "⌥" : "") +
    (parts.includes("Cmd") ? "⌘" : "") +
    name
  );
}
export const keyLabel = (action: Action) => display(binding(action));

export function accelerator(action: Action) {
  const key = binding(action);
  if (!key) return undefined;
  return key.replace(new RegExp("^" + mod + "\\+"), "CmdOrCtrl+");
}

export function editorKey(action: Action) {
  const key = binding(action);
  if (!key) return;
  const parts = key.split("+");
  const last = parts.pop()!;
  return [
    ...parts,
    symbols[last] ?? (last.length === 1 ? last.toLowerCase() : last),
  ].join("-");
}

export function conflict(action: Action, key: string) {
  if (!key) return "";
  if (
    reserved.has(key) ||
    (action === "terminal" && ["Ctrl+C", "Ctrl+D"].includes(key))
  )
    return t("keys.reserved", { key: display(key) });
  const other = actionFor(key);
  return other && other !== action
    ? t("keys.conflict", { key: display(key), action: labelFor(other) })
    : "";
}
