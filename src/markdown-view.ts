import { highlightCode } from "@lezer/highlight";
import { syntaxColors } from "./editor";
import { t } from "./i18n";
import { languageNamed } from "./languages";
import { isRelative, renderMarkdown } from "./markdown";

/** What the Markdown preview needs from the app. */
export interface MarkdownHost {
  /** A picture in the project as a data URL, or null when it cannot be shown. */
  picture(path: string): Promise<string | null>;
  /** Opens a file of the project, by its path. */
  open(path: string): void;
  /** Opens a web or mail address in the system's browser or mail app. */
  openLink(url: string): void;
}

/** A path relative to `folder`, or to the project when it starts with `/`; null if outside. */
export function resolvePath(folder: string, target: string) {
  let raw = target.split(/[?#]/)[0];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded after all.
  }
  const parts = raw.startsWith("/") || !folder ? [] : folder.split("/");
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

/** A heading's anchor, the way GitHub makes them: `## Getting Started` is `getting-started`. */
function slug(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * The Markdown preview: the open file's text, draft included, drawn as a page. Links to
 * other files open them here, web links open in the browser, and pictures in the project
 * show; pictures on the web are not fetched.
 */
export class MarkdownView {
  private shown?: { path: string; text: string };
  /** Bumped on every render, so that late pictures and highlighting are dropped. */
  private renderId = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly host: MarkdownHost,
  ) {
    container.addEventListener("click", (event) => this.follow(event));
    // A middle click would otherwise try to open the link somewhere.
    container.addEventListener("auxclick", (event) => {
      if ((event.target as Element).closest("a")) event.preventDefault();
    });
    container.addEventListener("dragstart", (event) => event.preventDefault());
  }

  show(source?: { path: string; text: string }) {
    const shown = this.shown;
    if (shown?.path === source?.path && shown?.text === source?.text) return;
    this.shown = source;
    const id = ++this.renderId;
    if (!source) {
      this.container.replaceChildren();
      return;
    }
    const article = document.createElement("article");
    article.className = "markdown-body";
    article.append(renderMarkdown(source.text));
    this.anchors(article);
    this.pictures(article, id);
    this.container.replaceChildren(article);
    if (shown?.path !== source.path) this.container.scrollTop = 0;
    void this.highlight(article, id);
  }

  /** Builds the page again in the current language. */
  localize() {
    const shown = this.shown;
    this.shown = undefined;
    this.show(shown);
  }

  private get folder() {
    const path = this.shown?.path ?? "";
    return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
  }

  private anchors(article: HTMLElement) {
    const used = new Map<string, number>();
    for (const heading of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const base = slug(heading.textContent ?? "");
      const count = used.get(base) ?? 0;
      used.set(base, count + 1);
      heading.setAttribute("data-anchor", count ? `${base}-${count}` : base);
    }
  }

  private placeholder(image: HTMLImageElement, note: string) {
    const stand = document.createElement("span");
    stand.className = "markdown-placeholder";
    stand.textContent = image.alt ? `${image.alt} · ${note}` : note;
    stand.title = image.getAttribute("data-src") ?? "";
    image.replaceWith(stand);
  }

  private pictures(article: HTMLElement, id: number) {
    for (const image of article.querySelectorAll<HTMLImageElement>(
      "img[data-src]",
    )) {
      const source = image.getAttribute("data-src")!;
      image.loading = "lazy";
      if (/^data:image\//i.test(source)) {
        image.src = source;
      } else if (/^https?:/i.test(source)) {
        this.placeholder(image, t("markdown.remoteImage"));
      } else {
        const target = isRelative(source)
          ? resolvePath(this.folder, source)
          : null;
        if (!target) {
          this.placeholder(image, t("markdown.missingImage"));
          continue;
        }
        void this.host.picture(target).then((url) => {
          if (id !== this.renderId) return;
          if (url) image.src = url;
          else this.placeholder(image, t("markdown.missingImage"));
        });
      }
    }
  }

  /** Colours fenced code in its language, once that language has loaded. */
  private async highlight(article: HTMLElement, id: number) {
    for (const code of article.querySelectorAll<HTMLElement>(
      "pre > code[data-language]",
    )) {
      const description = languageNamed(code.dataset.language!);
      if (!description) continue;
      let support;
      try {
        support = await description.load();
      } catch {
        continue;
      }
      if (id !== this.renderId) return;
      const text = code.textContent ?? "";
      const tree = support.language.parser.parse(text);
      const fragment = document.createDocumentFragment();
      highlightCode(
        text,
        tree,
        syntaxColors,
        (part, classes) => {
          if (!classes) fragment.append(part);
          else {
            const span = document.createElement("span");
            span.className = classes;
            span.textContent = part;
            fragment.append(span);
          }
        },
        () => fragment.append("\n"),
      );
      code.replaceChildren(fragment);
    }
  }

  private follow(event: MouseEvent) {
    const link = (event.target as Element).closest<HTMLElement>("a");
    if (!link || !this.container.contains(link)) return;
    event.preventDefault();
    const href = link.dataset.href;
    if (!href) return;
    if (href.startsWith("#")) this.scrollTo(href.slice(1));
    else if (/^(https?|mailto):/i.test(href)) this.host.openLink(href);
    else if (isRelative(href)) {
      const [file, fragment] = href.split("#");
      if (!file.split("?")[0]) {
        this.scrollTo(fragment ?? "");
        return;
      }
      const target = resolvePath(this.folder, file);
      if (target) this.host.open(target);
    }
  }

  private scrollTo(fragment: string) {
    let anchor = fragment;
    try {
      anchor = decodeURIComponent(fragment);
    } catch {
      // Used as written.
    }
    this.container
      .querySelector(`[data-anchor="${CSS.escape(anchor.toLowerCase())}"]`)
      ?.scrollIntoView({ block: "start" });
  }
}
