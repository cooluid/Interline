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
} from "@codemirror/commands";
import {
  HighlightStyle,
  syntaxHighlighting,
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
} from "@codemirror/language";
import {
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import { unifiedMergeView } from "@codemirror/merge";
import { languageSupport } from "./languages";

/** Chinese text for CodeMirror's own panels, gutters and screen reader messages. */
const phrases = EditorState.phrases.of({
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

/** Word wrap is one setting for every file, kept between launches. */
const WRAP_KEY = "interline.wrap";
const wrapping = new Compartment();
const wrapped = EditorView.lineWrapping;
const unwrapped: Extension = [];
let wrapLines = localStorage.getItem(WRAP_KEY) === "on";
const currentWrap = () => (wrapLines ? wrapped : unwrapped);

/** Brings a state made before word wrap was last switched up to date. */
export function withCurrentWrap(state: EditorState) {
  return wrapping.get(state) === currentWrap()
    ? state
    : state.update({ effects: wrapping.reconfigure(currentWrap()) }).state;
}

const toggleWordWrap: Command = (view) => {
  wrapLines = !wrapLines;
  localStorage.setItem(WRAP_KEY, wrapLines ? "on" : "off");
  view.dispatch({ effects: wrapping.reconfigure(currentWrap()) });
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

/** Shortcuts as VS Code has them, where CodeMirror's own defaults differ. */
const vscodeKeymap: KeyBinding[] = [
  {
    key: "Ctrl-h",
    mac: "Mod-Alt-f",
    run: openReplace,
    scope: "editor search-panel",
    preventDefault: true,
  },
  // On Windows and Linux this takes Ctrl+G from "find next", which is F3 there.
  { key: "Ctrl-g", run: gotoLine, preventDefault: true },
  { key: "Mod-l", run: selectLine, preventDefault: true },
  { key: "Shift-Alt-a", run: toggleBlockComment },
  { key: "Alt-z", run: toggleWordWrap, preventDefault: true },
];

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
  marker.title = open ? "折叠" : "展开";
  return marker;
}

export function openSearch(view: EditorView) {
  openSearchPanel(view);
}

/**
 * Syntax colours, from the palette in `style.css`. Rules for a tag also cover the tags
 * derived from it, such as `controlKeyword` from `keyword`.
 */
const colors = HighlightStyle.define([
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
    phrases,
    lineNumbers(),
    foldGutter({ markerDOM: foldMarker }),
    drawSelection(),
    highlightActiveLineGutter(),
    highlightSpecialChars({ specialChars }),
    highlightSelectionMatches(),
    syntaxHighlighting(colors),
    await languageSupport(path),
    EditorState.tabSize.of(4),
    // Multiple cursors as in VS Code: Alt+click adds one, Shift+Alt+drag selects a column.
    EditorState.allowMultipleSelections.of(true),
    EditorView.clickAddsSelectionRange.of((event) => event.altKey),
    rectangularSelection({
      eventFilter: (event) => event.altKey && event.shiftKey,
    }),
    search({ top: true }),
    keymap.of([
      ...vscodeKeymap,
      ...closeBracketsKeymap,
      ...searchKeymap,
      ...foldKeymap,
      ...defaultKeymap,
    ]),
  ];
}

export function editableState(
  text: string,
  extensions: Extension,
): EditorState {
  const separator =
    text.includes("\r\n") && !/(?<!\r)\n/.test(text) ? "\r\n" : "\n";
  return EditorState.create({
    doc: text,
    extensions: [
      extensions,
      wrapping.of(currentWrap()),
      EditorState.lineSeparator.of(separator),
      history(),
      keymap.of([...historyKeymap, indentWithTab]),
      closeBrackets(),
      indentOnInput(),
      bracketMatching(),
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
      wrapping.of(currentWrap()),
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
