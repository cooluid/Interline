import { EditorState, type Extension, type Text } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  drawSelection,
  highlightActiveLineGutter,
} from "@codemirror/view";
import {
  history,
  historyKeymap,
  defaultKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  HighlightStyle,
  syntaxHighlighting,
  indentOnInput,
  bracketMatching,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { unifiedMergeView } from "@codemirror/merge";

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier], color: "var(--syntax-key)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--syntax-str)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-num)" },
  {
    tag: [tags.function(tags.variableName), tags.typeName, tags.tagName],
    color: "var(--syntax-fn)",
  },
  {
    tag: [tags.comment, tags.meta],
    color: "var(--muted)",
    fontStyle: "italic",
  },
]);
async function language(name: string): Promise<Extension> {
  const ext = name.toLowerCase().split(".").pop();
  switch (ext) {
    case "js":
    case "ts":
    case "jsx":
    case "tsx":
    case "mjs":
    case "cjs":
      return (await import("@codemirror/lang-javascript")).javascript({
        typescript: ext.startsWith("ts"),
        jsx: ext.endsWith("x"),
      });
    case "rs":
      return (await import("@codemirror/lang-rust")).rust();
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "html":
    case "htm":
      return (await import("@codemirror/lang-html")).html();
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "md":
    case "markdown":
      return (await import("@codemirror/lang-markdown")).markdown();
    case "py":
      return (await import("@codemirror/lang-python")).python();
    default:
      return [];
  }
}

export async function fileExtensions(path: string): Promise<Extension> {
  return [
    lineNumbers(),
    drawSelection(),
    highlightActiveLineGutter(),
    syntaxHighlighting(colors),
    await language(path),
    EditorState.tabSize.of(4),
    keymap.of(defaultKeymap),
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
      EditorState.lineSeparator.of(separator),
      history(),
      keymap.of([...historyKeymap, indentWithTab]),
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
