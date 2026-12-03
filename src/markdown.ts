/**
 * Markdown to a page fragment, safely. The text is parsed with the editor's own GFM parser
 * and written out as HTML, raw HTML included; that HTML is then parsed into an inert
 * document and rebuilt, element by element, from a short allowlist. Nothing from the file
 * survives that is not in the list: no scripts, event attributes, styles, ids, frames or
 * forms. Links and pictures keep their targets in data attributes for the page to handle.
 */
import { markdownLanguage } from "@codemirror/lang-markdown";
import type { SyntaxNode } from "@lezer/common";

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );

/** Marks that delimit syntax rather than being content. */
const MARKS = new Set([
  "HeaderMark",
  "QuoteMark",
  "ListMark",
  "LinkMark",
  "EmphasisMark",
  "CodeMark",
  "StrikethroughMark",
  "SubscriptMark",
  "SuperscriptMark",
  "TableDelimiter",
  "TaskMarker",
]);

const normalizeLabel = (label: string) =>
  label
    .replace(/^\[|\]$/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

/** A front matter block (`---` … `---`) at the very top, shown as YAML code. */
function frontMatter(source: string) {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(source);
  return match
    ? "```yaml\n" + match[1] + "\n```\n" + source.slice(match[0].length)
    : source;
}

class Writer {
  private readonly references = new Map<
    string,
    { url: string; title: string }
  >();

  constructor(private readonly source: string) {}

  text(from: number, to: number) {
    return this.source.slice(from, to);
  }

  render(top: SyntaxNode) {
    for (let child = top.firstChild; child; child = child.nextSibling)
      if (child.name === "LinkReference") this.reference(child);
    return this.blocks(top);
  }

  private reference(node: SyntaxNode) {
    const label = node.getChild("LinkLabel");
    const url = node.getChild("URL");
    if (!label || !url) return;
    const title = node.getChild("LinkTitle");
    const key = normalizeLabel(this.text(label.from, label.to));
    if (!this.references.has(key))
      this.references.set(key, {
        url: this.url(url),
        title: title ? this.text(title.from + 1, title.to - 1) : "",
      });
  }

  private url(node: SyntaxNode) {
    return this.text(node.from, node.to).replace(/^<|>$/g, "");
  }

  private blocks(parent: SyntaxNode) {
    let html = "";
    for (let child = parent.firstChild; child; child = child.nextSibling)
      html += this.block(child);
    return html;
  }

  private block(node: SyntaxNode): string {
    const name = node.name;
    const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
    if (heading)
      return `<h${heading[1]}>${this.inline(node).trim()}</h${heading[1]}>\n`;
    switch (name) {
      case "Paragraph":
        return `<p>${this.inline(node).trim()}</p>\n`;
      case "Blockquote":
        return `<blockquote>${this.blocks(node)}</blockquote>\n`;
      case "BulletList":
        return `<ul>${this.blocks(node)}</ul>\n`;
      case "OrderedList": {
        const mark = node.firstChild?.getChild("ListMark");
        const start = mark ? parseInt(this.text(mark.from, mark.to), 10) : 1;
        return `<ol${start !== 1 ? ` start="${start}"` : ""}>${this.blocks(node)}</ol>\n`;
      }
      case "ListItem":
        return `<li>${this.listItem(node)}</li>\n`;
      case "Task":
        return this.task(node);
      case "FencedCode":
        return this.fencedCode(node);
      case "CodeBlock":
        return this.indentedCode(node);
      case "HorizontalRule":
        return "<hr>\n";
      case "HTMLBlock":
        return this.text(node.from, node.to) + "\n";
      case "Table":
        return this.table(node);
      case "LinkReference":
      case "CommentBlock":
      case "ProcessingInstructionBlock":
        return "";
      default:
        return MARKS.has(name) ? "" : this.inline(node);
    }
  }

  /** A list item holding one paragraph shows it without its own paragraph spacing. */
  private listItem(node: SyntaxNode) {
    const blocks: SyntaxNode[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling)
      if (!MARKS.has(child.name)) blocks.push(child);
    const tight =
      blocks.filter((b) => b.name === "Paragraph" || b.name === "Task")
        .length <= 1;
    return blocks
      .map((block) =>
        tight && block.name === "Paragraph"
          ? this.inline(block).trim()
          : this.block(block),
      )
      .join("");
  }

  private task(node: SyntaxNode) {
    const marker = node.getChild("TaskMarker");
    const checked = marker && /x/i.test(this.text(marker.from, marker.to));
    return `<input type="checkbox"${checked ? " checked" : ""}> ${this.inline(node).trim()}`;
  }

  /** Code text without the indentation of the list or quote the block sits in. */
  private code(node: SyntaxNode, from: number, to: number, indent: number) {
    let text = "";
    let at = from;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.to <= from || child.from >= to) continue;
      if (child.name === "QuoteMark") {
        text += this.text(at, child.from);
        at = child.to;
      }
    }
    text += this.text(at, to);
    return text
      .split("\n")
      .map((line, i) =>
        i === 0 ? line : line.replace(new RegExp(`^ {0,${indent}}`), ""),
      )
      .join("\n");
  }

  private column(position: number) {
    return position - (this.source.lastIndexOf("\n", position - 1) + 1);
  }

  private fencedCode(node: SyntaxNode) {
    const info = node.getChild("CodeInfo");
    const texts = node.getChildren("CodeText");
    const language = info ? this.text(info.from, info.to).trim() : "";
    const body = texts.length
      ? this.code(
          node,
          texts[0].from,
          texts[texts.length - 1].to,
          this.column(node.from),
        )
      : "";
    const attribute = language
      ? ` data-language="${escapeHtml(language.split(/\s/)[0])}"`
      : "";
    return `<pre><code${attribute}>${escapeHtml(body)}</code></pre>\n`;
  }

  private indentedCode(node: SyntaxNode) {
    const indent = this.column(node.from);
    const body = this.code(node, node.from, node.to, indent);
    return `<pre><code>${escapeHtml(body.replace(/\n+$/, ""))}</code></pre>\n`;
  }

  private table(node: SyntaxNode) {
    // Column alignment comes from the delimiter row, such as `:--|:-:|--:`.
    let alignments: string[] = [];
    let head = "";
    let body = "";
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "TableDelimiter") {
        alignments = this.text(child.from, child.to)
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => {
            const spec = cell.trim();
            return spec.startsWith(":") && spec.endsWith(":")
              ? "center"
              : spec.endsWith(":")
                ? "right"
                : spec.startsWith(":")
                  ? "left"
                  : "";
          });
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "TableHeader")
        head = this.row(child, "th", alignments);
      else if (child.name === "TableRow")
        body += this.row(child, "td", alignments);
    }
    return `<table><thead>${head}</thead><tbody>${body}</tbody></table>\n`;
  }

  /** A table row: cells lie between `|` delimiters, and an empty cell has no node. */
  private row(node: SyntaxNode, tag: string, alignments: string[]) {
    const cells: (SyntaxNode | null)[] = [];
    let current: SyntaxNode | null = null;
    let started = false;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "TableDelimiter") {
        if (started || current) cells.push(current);
        current = null;
        started = true;
      } else if (child.name === "TableCell") current = child;
    }
    if (current) cells.push(current);
    const count = Math.max(cells.length, alignments.length);
    let html = "";
    for (let i = 0; i < count; i++) {
      const align = alignments[i] ? ` align="${alignments[i]}"` : "";
      const cell = cells[i];
      html += `<${tag}${align}>${cell ? this.inline(cell).trim() : ""}</${tag}>`;
    }
    return `<tr>${html}</tr>`;
  }

  /** Inline content: text between child nodes, with the children written out. */
  private inline(node: SyntaxNode, from = node.from, to = node.to): string {
    let html = "";
    let at = from;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.to <= from || child.from >= to) continue;
      html += escapeHtml(this.text(at, child.from));
      html += this.span(child);
      at = child.to;
    }
    return html + escapeHtml(this.text(at, to));
  }

  /** The content of an inline node between its opening and closing marks. */
  private between(node: SyntaxNode, mark: string) {
    const marks = node.getChildren(mark);
    if (marks.length < 2) return this.inline(node);
    return this.inline(node, marks[0].to, marks[marks.length - 1].from);
  }

  private span(node: SyntaxNode): string {
    switch (node.name) {
      case "Emphasis":
        return `<em>${this.between(node, "EmphasisMark")}</em>`;
      case "StrongEmphasis":
        return `<strong>${this.between(node, "EmphasisMark")}</strong>`;
      case "Strikethrough":
        return `<del>${this.between(node, "StrikethroughMark")}</del>`;
      case "Subscript":
        return `<sub>${this.between(node, "SubscriptMark")}</sub>`;
      case "Superscript":
        return `<sup>${this.between(node, "SuperscriptMark")}</sup>`;
      case "InlineCode": {
        const marks = node.getChildren("CodeMark");
        let code =
          marks.length >= 2
            ? this.text(marks[0].to, marks[marks.length - 1].from)
            : this.text(node.from, node.to);
        code = code.replace(/\n/g, " ");
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        return `<code>${escapeHtml(code)}</code>`;
      }
      case "Link":
      case "Image":
        return this.link(node);
      case "Autolink": {
        const url = node.getChild("URL");
        if (!url) return escapeHtml(this.text(node.from, node.to));
        const target = this.url(url);
        const href = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(target)
          ? "mailto:" + target
          : target;
        return `<a href="${escapeHtml(href)}">${escapeHtml(target)}</a>`;
      }
      case "URL": {
        // A bare web address, as GFM links them.
        const target = this.text(node.from, node.to);
        const href = /^www\./i.test(target) ? "http://" + target : target;
        return `<a href="${escapeHtml(href)}">${escapeHtml(target)}</a>`;
      }
      case "Escape":
        return escapeHtml(this.text(node.from + 1, node.to));
      case "Entity":
      case "HTMLTag":
        return this.text(node.from, node.to);
      case "HardBreak":
        return "<br>";
      case "Comment":
      case "ProcessingInstruction":
        return "";
      default:
        return MARKS.has(node.name) ? "" : this.inline(node);
    }
  }

  private link(node: SyntaxNode) {
    const image = node.name === "Image";
    const marks = node.getChildren("LinkMark");
    // `[`, or `![`, then `]`; the content lies between them.
    const open = marks[0];
    const close = marks.find((m) => this.text(m.from, m.to) === "]");
    const content = open && close ? this.inline(node, open.to, close.from) : "";
    const url = node.getChild("URL");
    const titleNode = node.getChild("LinkTitle");
    let href = url ? this.url(url) : "";
    let title = titleNode
      ? this.text(titleNode.from + 1, titleNode.to - 1)
      : "";
    if (!url) {
      // A reference link: `[text][label]`, or `[label]` alone.
      const label = node.getChild("LinkLabel");
      const key = normalizeLabel(
        label
          ? this.text(label.from, label.to)
          : open && close
            ? this.text(open.to, close.from)
            : "",
      );
      const found = this.references.get(key || "");
      if (!found) return escapeHtml(this.text(node.from, node.to));
      href = found.url;
      title ||= found.title;
    }
    const titled = title ? ` title="${escapeHtml(title)}"` : "";
    if (image) {
      const alt = escapeHtml(plain(content));
      return `<img src="${escapeHtml(href)}" alt="${alt}"${titled}>`;
    }
    return `<a href="${escapeHtml(href)}"${titled}>${content}</a>`;
  }
}

/** The text of an HTML snippet without its tags, for an image's alt text. */
function plain(html: string) {
  return (
    new DOMParser().parseFromString(html, "text/html").body.textContent ?? ""
  );
}

/** Markdown written out as HTML. Raw HTML passes through: `sanitize` must follow. */
export function markdownToHtml(source: string) {
  const text = frontMatter(source);
  const tree = markdownLanguage.parser.parse(text);
  return new Writer(text).render(tree.topNode);
}

/** Elements kept, with the attributes each may keep. Anything else is dropped or unwrapped. */
const ALLOWED: Record<string, string[]> = {
  a: ["href", "title"],
  img: ["src", "alt", "title", "width", "height", "align"],
  p: ["align"],
  div: ["align"],
  h1: ["align"],
  h2: ["align"],
  h3: ["align"],
  h4: ["align"],
  h5: ["align"],
  h6: ["align"],
  blockquote: [],
  pre: [],
  code: ["data-language"],
  ul: [],
  ol: ["start"],
  li: [],
  dl: [],
  dt: [],
  dd: [],
  table: [],
  thead: [],
  tbody: [],
  tfoot: [],
  tr: [],
  th: ["align", "colspan", "rowspan"],
  td: ["align", "colspan", "rowspan"],
  hr: [],
  br: [],
  em: [],
  strong: [],
  b: [],
  i: [],
  u: [],
  s: [],
  del: [],
  ins: [],
  sub: [],
  sup: [],
  kbd: [],
  mark: [],
  small: [],
  abbr: ["title"],
  q: [],
  cite: [],
  var: [],
  samp: [],
  span: [],
  details: ["open"],
  summary: [],
  figure: [],
  figcaption: [],
  input: ["type", "checked"],
};

/** Elements dropped with everything inside them. */
const DROPPED = new Set([
  "script",
  "style",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "template",
  "noscript",
  "svg",
  "math",
  "form",
  "textarea",
  "select",
  "button",
  "link",
  "meta",
  "base",
  "title",
  "head",
  "audio",
  "video",
  "canvas",
  "portal",
]);

const ALIGNMENTS = new Set(["left", "center", "right", "justify"]);

/** A path with no scheme and no host, such as `docs/guide.md` or `../logo.png`. */
export function isRelative(value: string) {
  return !!value && !/^[a-z][\w+.-]*:/i.test(value) && !value.startsWith("//");
}

/** Whether a file is Markdown, by its extension. */
export function isMarkdown(path: string) {
  return /\.(md|markdown|mdown|mkd|mkdn)$/i.test(path);
}

/** Whether an attribute value is safe to keep as it is. */
function acceptable(name: string, value: string) {
  switch (name) {
    case "align":
      return ALIGNMENTS.has(value.toLowerCase());
    case "width":
    case "height":
      return /^\d{1,5}%?$/.test(value.trim());
    case "start":
    case "colspan":
    case "rowspan":
      return /^\d{1,4}$/.test(value.trim());
    case "type":
      return value === "checkbox";
    case "data-language":
      return /^[\w#+.-]{1,40}$/.test(value);
    case "href":
      // Web and mail addresses, places in the page, and paths within the project.
      return /^(https?:|mailto:|#)/i.test(value) || isRelative(value);
    case "src":
      return /^(https?:|data:image\/)/i.test(value) || isRelative(value);
    default:
      return true;
  }
}

/**
 * Rebuilds parsed HTML from the allowlist into `target` (the app's document). Link targets
 * go to `data-href` and picture sources to `data-src`, for the page to resolve; the
 * elements themselves never get a live `href` or `src` from the file.
 */
function rebuild(from: Node, into: Node) {
  for (const node of from.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      into.appendChild(document.createTextNode(node.textContent ?? ""));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const source = node as Element;
    let tag = source.localName;
    if (DROPPED.has(tag)) continue;
    if (tag === "center") tag = "div";
    const allowed = ALLOWED[tag];
    if (
      !allowed ||
      (tag === "input" && source.getAttribute("type") !== "checkbox")
    ) {
      // Unknown elements are unwrapped: their content stays.
      rebuild(source, into);
      continue;
    }
    const element = document.createElement(tag);
    if (source.localName === "center") element.setAttribute("align", "center");
    for (const name of allowed) {
      const value = source.getAttribute(name);
      if (value === null || !acceptable(name, value)) continue;
      if (name === "href") element.setAttribute("data-href", value);
      else if (name === "src") element.setAttribute("data-src", value);
      else element.setAttribute(name, value);
    }
    if (tag === "a" && element.hasAttribute("data-href")) {
      // Focusable and announced as a link; the page handles the click.
      element.setAttribute("href", "#");
      element.title ||= element.getAttribute("data-href")!;
    }
    if (tag === "input") (element as HTMLInputElement).disabled = true;
    into.appendChild(element);
    rebuild(source, element);
  }
}

/** Parses HTML into an inert document and rebuilds what the allowlist keeps. */
export function sanitize(html: string) {
  const parsed = new DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  );
  const fragment = document.createDocumentFragment();
  rebuild(parsed.body, fragment);
  return fragment;
}

/** Markdown as a safe page fragment; links and pictures are left for the page to resolve. */
export function renderMarkdown(source: string) {
  return sanitize(markdownToHtml(source));
}
