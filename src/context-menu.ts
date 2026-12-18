/// <reference types="vite/client" />
import { accelerator } from "./shortcuts";
import { Menu } from "@tauri-apps/api/menu";
import type {
  MenuItemOptions,
  PredefinedMenuItemOptions,
} from "@tauri-apps/api/menu";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { selectAll } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { t, type MessageKey, type Params } from "./i18n";

/** A command of the app's own. */
export interface Command {
  label: string;
  run(): void;
  enabled?: boolean;
  /** The shortcut that does the same, shown beside the label, such as `CmdOrCtrl+F`. */
  shortcut?: string;
}
/** Commands the system carries out on the focused text, as the Edit menu's do. */
type TextCommand = "undo" | "redo" | "cut" | "copy" | "paste";
export type MenuEntry = Command | TextCommand | "separator";
/** What a menu lists; `false` and `undefined` leave an entry out. */
export type Entries = (MenuEntry | false | null | undefined)[];

interface Source {
  selector: string;
  build(element: HTMLElement): Entries;
  /** Outline the element while its menu is open, as the Finder does a file. */
  mark: boolean;
}
const sources: Source[] = [];

const isMac = navigator.platform.includes("Mac");

/**
 * Gives elements matching `selector` a menu of their own. The element nearest the pointer
 * wins; elsewhere text fields and editors get the usual editing commands, selected text
 * gets Copy, and the rest of the window no menu at all.
 */
export function contextMenu(
  selector: string,
  build: (element: HTMLElement) => Entries,
  options: { mark?: boolean } = {},
) {
  sources.push({ selector, build, mark: !!options.mark });
}

/** Menu text that names copying: macOS says 拷贝 and other systems 复制, in Chinese. */
export function menuText(key: MessageKey, params: Params = {}) {
  return t(key, { copy: copyWord(), ...params });
}
const copyWord = () => t(isMac ? "edit.copy" : "edit.copy.other");

/** Puts text on the clipboard: the web view may not, outside a key press or click of its own. */
export const copyText = (text: string) => writeText(text);

const textCommands = {
  undo: ["Undo", "edit.undo"],
  redo: ["Redo", "edit.redo"],
  cut: ["Cut", "edit.cut"],
  copy: ["Copy", ""],
  paste: ["Paste", "edit.paste"],
} as const;

function menuItem(
  entry: MenuEntry,
): MenuItemOptions | PredefinedMenuItemOptions {
  if (entry === "separator") return { item: "Separator" };
  if (typeof entry === "string") {
    const [item, key] = textCommands[entry];
    return { item, text: key ? t(key) : copyWord() };
  }
  return {
    text: entry.label,
    enabled: entry.enabled ?? true,
    accelerator: entry.shortcut,
    action: () => entry.run(),
  };
}

/** The entries left in, without separators at either end or two in a row. */
function tidy(entries: Entries) {
  const kept: MenuEntry[] = [];
  // Not `at(-1)`: WebKit before 15.4 lacks it.
  const last = () => kept[kept.length - 1];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "separator" && (!kept.length || last() === "separator"))
      continue;
    kept.push(entry);
  }
  if (last() === "separator") kept.pop();
  return kept;
}

/** The menu last shown, kept until the next one: on Linux an item is chosen after `popup` returns. */
let shown: Menu | undefined;

async function popUp(entries: MenuEntry[], marked?: HTMLElement) {
  const menu = await Menu.new({ items: entries.map(menuItem) });
  void shown?.close().catch(() => {});
  shown = menu;
  marked?.classList.add("context-target");
  try {
    await menu.popup();
  } finally {
    marked?.classList.remove("context-target");
  }
}

const TEXT_INPUT = /^(text|search|url|email|tel|password|number)$/;

function textField(node: Element) {
  if (node instanceof HTMLTextAreaElement) return node;
  if (node instanceof HTMLInputElement && TEXT_INPUT.test(node.type))
    return node;
}

/** Undo, the clipboard and Select All for a text field, as in any text field of the system. */
function fieldEntries(field: HTMLInputElement | HTMLTextAreaElement): Entries {
  if (field.disabled) return [];
  // The commands act on the focused field, which a right-click may not have moved.
  if (document.activeElement !== field) field.focus({ preventScroll: true });
  const selectAll: Command = {
    label: t("edit.selectAll"),
    shortcut: "CmdOrCtrl+A",
    run: () => field.select(),
  };
  if (field.readOnly) return ["copy", "separator", selectAll];
  return [
    "undo",
    "redo",
    "separator",
    "cut",
    "copy",
    "paste",
    "separator",
    selectAll,
  ];
}

/** The CodeMirror editor that `element` is part of. */
export function editorOf(element: Element) {
  const root = element.closest<HTMLElement>(".cm-editor");
  return root ? EditorView.findFromDOM(root) : null;
}

/**
 * The clipboard, Select All and Find for an editor; read-only ones only copy. Select All
 * goes through the editor: the page holds only the lines in view.
 */
export function editorEntries(view: EditorView): Entries {
  if (!view.hasFocus) view.focus();
  const editable = !view.state.readOnly;
  return [
    editable && "cut",
    "copy",
    editable && "paste",
    "separator",
    {
      label: t("edit.selectAll"),
      shortcut: "CmdOrCtrl+A",
      run: () => {
        view.focus();
        selectAll(view);
      },
    },
    {
      label: t("edit.find"),
      shortcut: accelerator("find"),
      run: () => openSearchPanel(view),
    },
  ];
}

/** Whether text outside the fields and editors is selected, and `node` is part of it. */
function selected(node: Node) {
  const selection = getSelection();
  return (
    !!selection &&
    !selection.isCollapsed &&
    !!selection.toString().trim() &&
    selection.containsNode(node, true)
  );
}

/** The menu for a right-click on `target`, and the element to outline while it is open. */
function menuFor(target: Element): { entries: Entries; marked?: HTMLElement } {
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    const source = sources.find((each) => node.matches(each.selector));
    if (source) {
      const entries = source.build(node);
      // Text selected in the element comes first, as in other apps, unless the menu
      // already copies it, as an editor's does.
      const copy: Entries =
        !entries.includes("copy") && selected(target)
          ? ["copy", "separator"]
          : [];
      return {
        entries: [...copy, ...entries],
        marked: source.mark ? node : undefined,
      };
    }
    const field = textField(node);
    if (field) return { entries: fieldEntries(field) };
    if (node.classList.contains("cm-scroller")) {
      const view = editorOf(node);
      if (view) return { entries: editorEntries(view) };
    }
  }
  return { entries: selected(target) ? ["copy"] : [] };
}

/**
 * Replaces the web view's own menu, whose Reload would throw away unsaved edits and whose
 * links open new windows, with the app's menus.
 */
export function setUpContextMenus(error: (reason: unknown) => void) {
  document.addEventListener("contextmenu", (event) => {
    // In development, Shift keeps the web view's menu, which can inspect the page.
    if (import.meta.env.DEV && event.shiftKey) return;
    event.preventDefault();
    if (!(event.target instanceof Element)) return;
    const { entries, marked } = menuFor(event.target);
    const kept = tidy(entries);
    if (kept.length) popUp(kept, marked).catch(error);
  });
}
