import { editorKey, type Action } from "./shortcuts";
import {
  Compartment,
  EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  drawSelection,
  highlightActiveLineGutter,
  highlightSpecialChars,
  rectangularSelection,
  type Command,
  type KeyBinding,
} from "@codemirror/view";
import {
  history,
  historyKeymap,
  defaultKeymap,
  indentWithTab,
  selectLine,
  toggleBlockComment,
  toggleComment,
  moveLineUp,
  moveLineDown,
  copyLineUp,
  copyLineDown,
  deleteLine,
} from "@codemirror/commands";
import {
  HighlightStyle,
  syntaxHighlighting,
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
} from "@codemirror/language";
import {
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  selectNextOccurrence,
  selectSelectionMatches,
} from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import { unifiedMergeView } from "@codemirror/merge";
import { changeMarkers, nextChange, previousChange } from "./change-markers";
import { currentLocale, t } from "./i18n";
import { languageSupport } from "./languages";
import { preferences, updatePreferences } from "./preferences";

/** Chinese text for CodeMirror's own panels, gutters and screen reader messages. */
const chinesePhrases = EditorState.phrases.of({
  Find: "查找",
  Replace: "替换",
  next: "下一个",
  previous: "上一个",
  all: "全部选中",
  "match case": "区分大小写",
  regexp: "正则",
  "by word": "全字匹配",
  replace: "替换",
  "replace all": "全部替换",
  close: "关闭",
  "current match": "当前匹配",
  "on line": "位于第",
  "replaced $ matches": "已替换 $ 处",
  "replaced match on line $": "已替换第 $ 行的匹配",
  "Go to line": "跳转到行",
  go: "跳转",
  "Fold line": "折叠",
  "Unfold line": "展开",
  "folded code": "已折叠的代码",
  unfold: "展开",
  to: "至",
  "$ unchanged lines": "$ 行没有改动",
  "$ more lines": "还有 $ 行",
  "Control character": "控制字符",
  "Selection deleted": "已删除选中内容",
});

/**
 * Parts of an editor state that follow the settings: word wrap, tab width and indent, and
 * the language of CodeMirror's own text. Each lives in a compartment so it can change in
 * place, without losing the document's undo history.
 */
const wrapping = new Compartment();
const indentation = new Compartment();
const wording = new Compartment();
const bindings = new Compartment();
let version = 0;

/** Call when word wrap, the tab size or the interface language changed. */
export function editorSettingsChanged() {
  version++;
}
/** Increases with every settings change, so a state can tell that it is out of date. */
export function settingsVersion() {
  return version;
}

function wrapExtension(): Extension {
  return preferences().wrap ? EditorView.lineWrapping : [];
}
function indentExtension(lines: Iterable<string>): Extension {
  const { tabSize } = preferences();
  return [
    EditorState.tabSize.of(tabSize),
    indentUnit.of(detectIndent(lines, tabSize)),
  ];
}
function wordingExtension(): Extension {
  return currentLocale() === "zh-CN" ? chinesePhrases : [];
}

function settingsExtensions(lines: Iterable<string>): Extension {
  return [
    wrapping.of(wrapExtension()),
    indentation.of(indentExtension(lines)),
    wording.of(wordingExtension()),
    bindings.of(editorBindings()),
  ];
}

/** Effects that bring a state's settings up to date. */
export function settingsEffects(doc: Text) {
  return [
    wrapping.reconfigure(wrapExtension()),
    indentation.reconfigure(indentExtension(doc.iterLines())),
    wording.reconfigure(wordingExtension()),
    bindings.reconfigure(editorBindings()),
  ];
}

/**
 * The indent a file already uses, as VS Code detects it: tabs, or two or four spaces. A file
 * without indented lines gets `tabSize` spaces.
 */
export function detectIndent(lines: Iterable<string>, tabSize: number) {
  let tabs = 0;
  let spaced = 0;
  let twos = 0;
  let seen = 0;
  for (const line of lines) {
    if (++seen > 2000) break;
    const lead = /^[ \t]*/.exec(line)![0];
    // Skip lines without indent, blank lines, and the one-space lines of doc comments.
    if (!lead || lead.length === line.length || lead === " ") continue;
    if (lead[0] === "\t") tabs++;
    else {
      spaced++;
      if (lead.length % 4 === 2) twos++;
    }
  }
  if (tabs > spaced) return "\t";
  if (!spaced) return " ".repeat(tabSize);
  return twos * 10 >= spaced ? "  " : "    ";
}

const toggleWordWrap: Command = () => {
  updatePreferences({ wrap: !preferences().wrap });
  return true;
};

/** Opens the search panel at its replace field; a read-only view only searches. */
const openReplace: Command = (view) => {
  openSearchPanel(view);
  const field = view.dom.querySelector<HTMLInputElement>(
    ".cm-search [name=replace]",
  );
  field?.focus();
  field?.select();
  return true;
};

// The same compartment is reconfigured in the live editor and in its hidden
// comparison state. Remove replaced defaults so the original keys stop firing.
const commands: [Action, Command][] = [
  ["find", openSearchPanel],
  ["replace", openReplace],
  ["goto", gotoLine],
  ["wrap", toggleWordWrap],
  ["next", nextChange],
  ["previous", previousChange],
  ["line", selectLine],
  ["occurrence", selectNextOccurrence],
  ["occurrences", selectSelectionMatches],
  ["comment", toggleComment],
  ["block", toggleBlockComment],
  ["deleteLine", deleteLine],
  ["up", moveLineUp],
  ["down", moveLineDown],
  ["copyUp", copyLineUp],
  ["copyDown", copyLineDown],
];
const managed = new Set(commands.map(([, run]) => run));
const remaining = [
  ...closeBracketsKeymap,
  ...searchKeymap,
  ...foldKeymap,
  ...defaultKeymap,
].filter(
  (b) =>
    !(b.run && managed.has(b.run)) &&
    (navigator.platform.includes("Mac") || b.key !== "Mod-g"),
);
function editorBindings() {
  const keys: KeyBinding[] = [];
  for (const [action, run] of commands) {
    const key = editorKey(action);
    if (key)
      keys.push({
        key,
        run,
        preventDefault: true,
        scope:
          action === "replace" || action === "find"
            ? "editor search-panel"
            : "editor",
      });
  }
  return keymap.of([...keys, ...remaining]);
}

/** Control and invisible characters, without tabs, line ends or a byte order mark. */
const specialChars = new RegExp(
  "[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c" +
    "\u200b\u200e\u200f\u2028\u2029\u202d\u202e\u2066\u2067\u2069\ufff9-\ufffc]",
  "gu",
);

function foldMarker(open: boolean) {
  const marker = document.createElement("span");
  marker.className = open ? "fold-open" : "fold-closed";
  marker.textContent = open ? "⌄" : "›";
  marker.title = open ? t("fold") : t("unfold");
  return marker;
}

export function openSearch(view: EditorView) {
  openSearchPanel(view);
}

/** Moves to the next or previous change, as ⌥F5 and ⇧⌥F5 do in the editor. */
export function goToChange(view: EditorView, direction: 1 | -1) {
  return (direction > 0 ? nextChange : previousChange)(view);
}

/**
 * Syntax colours, from the palette in `style.css`. Rules for a tag also cover the tags
 * derived from it, such as `controlKeyword` from `keyword`.
 */
export const syntaxColors = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.self], color: "var(--syntax-key)" },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: "var(--syntax-str)",
  },
  {
    tag: [
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
      tags.escape,
      tags.attributeName,
    ],
    color: "var(--syntax-num)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.typeName,
      tags.className,
      tags.tagName,
      tags.namespace,
      tags.macroName,
      tags.propertyName,
      tags.labelName,
    ],
    color: "var(--syntax-fn)",
  },
  {
    tag: [tags.comment, tags.meta, tags.annotation, tags.quote],
    color: "var(--muted)",
    fontStyle: "italic",
  },
  { tag: tags.heading, color: "var(--syntax-key)", fontWeight: "650" },
  { tag: tags.strong, fontWeight: "650" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  {
    tag: [tags.link, tags.url],
    color: "var(--syntax-fn)",
    textDecoration: "underline",
  },
  { tag: tags.inserted, color: "var(--green)" },
  { tag: [tags.deleted, tags.invalid], color: "var(--red)" },
  { tag: tags.changed, color: "var(--accent)" },
]);

/** What the editing and the comparison view share, so both keep the same layout and keys. */
export async function fileExtensions(path: string): Promise<Extension> {
  return [
    lineNumbers(),
    foldGutter({ markerDOM: foldMarker }),
    drawSelection(),
    highlightActiveLineGutter(),
    highlightSpecialChars({ specialChars }),
    syntaxHighlighting(syntaxColors),
    await languageSupport(path),
    // Multiple cursors as in VS Code: Alt+click adds one, Shift+Alt+drag selects a column.
    EditorState.allowMultipleSelections.of(true),
    EditorView.clickAddsSelectionRange.of((event) => event.altKey),
    rectangularSelection({
      eventFilter: (event) => event.altKey && event.shiftKey,
    }),
    search({ top: true }),
  ];
}

/** The editing view; `base` is the committed text, whose changed lines get marked. */
export function editableState(
  text: string,
  base: string | null,
  extensions: Extension,
  matches: Extension = highlightSelectionMatches(),
): EditorState {
  // CRLF only when every line ends that way. Not with a lookbehind assertion: WebKit before
  // 16.4 cannot even parse one, which stops the whole app loading (`npm run check:webkit`).
  const separator =
    text.includes("\r\n") && !/(^|[^\r])\n/.test(text) ? "\r\n" : "\n";
  return EditorState.create({
    doc: text,
    extensions: [
      extensions,
      settingsExtensions(text.split("\n", 2001)),
      EditorState.lineSeparator.of(separator),
      history(),
      keymap.of([...historyKeymap, indentWithTab]),
      closeBrackets(),
      indentOnInput(),
      bracketMatching(),
      changeMarkers(base),
      matches,
    ],
  });
}

export function comparisonState(
  doc: Text,
  base: string,
  extensions: Extension,
): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      extensions,
      settingsExtensions(doc.iterLines()),
      highlightSelectionMatches(),
      unifiedMergeView({
        original: base,
        mergeControls: false,
        gutter: true,
        collapseUnchanged: { margin: 4, minSize: 9 },
      }),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      EditorView.contentAttributes.of({ tabindex: "0" }),
    ],
  });
}
