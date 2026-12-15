import { TEXT_LIMIT_MB, type ChangeStatus } from "./api";
import { icon, type IconName } from "./dom";
import { t, type MessageKey } from "./i18n";
import { formatBytes } from "./image-view";

/** Kinds of files that open in other apps, by extension, with their name and icon. */
const KINDS: [RegExp, MessageKey, IconName][] = [
  [/^pdf$/, "kind.pdf", "text"],
  [
    /^(mp3|wav|flac|aac|m4a|ogg|oga|opus|aif|aiff|caf|mid|midi)$/,
    "kind.audio",
    "audio",
  ],
  [/^(mp4|m4v|mov|avi|mkv|webm|wmv|flv|mpg|mpeg|3gp)$/, "kind.video", "video"],
  [/^(ttf|otf|ttc|woff2?|eot)$/, "kind.font", "font"],
  [
    /^(zip|tar|gz|tgz|bz2|xz|zst|7z|rar|jar|war|aar|apk|ipa|dmg|iso|pkg|deb|rpm|whl|nupkg)$/,
    "kind.archive",
    "archive",
  ],
  [/^(docx?|xlsx?|pptx?|pages|numbers|odt|ods|odp)$/, "kind.office", "text"],
  [
    /^(exe|dll|so|dylib|a|lib|o|class|wasm|pyc|pyo|node|bin)$/,
    "kind.program",
    "program",
  ],
  [/^(sqlite3?|db|mdb|accdb|realm)$/, "kind.database", "database"],
  [
    /^(psd|ai|sketch|fig|xd|afdesign|afphoto|blend|kra|xcf|indd)$/,
    "kind.design",
    "image",
  ],
];

/** The kind of a file that opens in another app, judged by its extension. */
export function fileKind(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  const found = KINDS.find(([pattern]) => pattern.test(extension));
  return found && { name: found[1], icon: found[2] };
}

/** A file that is not shown as text or as a picture: what is known about it. */
export interface FileInfo {
  path: string;
  status?: ChangeStatus;
  exists: boolean;
  /** Sizes in bytes on disk and as committed; null where there is no such copy. */
  size: number | null;
  baseSize: number | null;
  /** Text too large to open, rather than a file that is not text. */
  tooLarge: boolean;
  limitMb?: number;
  /** A file as of a past commit: nothing to show in the Finder. */
  inCommit?: boolean;
  /** A copy is kept by Git LFS and not on this machine; its size is as LFS records it. */
  lfs?: boolean;
}

/** "Show in Finder", or what the file manager is called on this system. */
export const revealKey: MessageKey = navigator.platform.includes("Mac")
  ? "reveal.mac"
  : navigator.platform.includes("Win")
    ? "reveal.windows"
    : "reveal.other";

/**
 * The page for files that open in other apps, such as PDFs, audio and archives: their
 * kind and size, the size before the change, and a button that shows them in the Finder.
 */
export class FileInfoView {
  private shown?: string;
  private info?: FileInfo;

  constructor(
    private readonly container: HTMLElement,
    private readonly reveal: (path: string) => void,
  ) {}

  show(info?: FileInfo) {
    const key = JSON.stringify(info ?? null);
    if (key === this.shown) return;
    this.shown = key;
    this.info = info;
    this.container.replaceChildren();
    if (info) this.container.append(this.page(info));
  }

  /** Builds the page again in the current language. */
  localize() {
    this.shown = undefined;
    this.show(this.info);
  }

  private page(info: FileInfo) {
    const name = info.path.slice(info.path.lastIndexOf("/") + 1);
    const kind = fileKind(info.path);
    const inner = document.createElement("div");
    inner.className = "file-info";

    const symbol = document.createElement("div");
    symbol.className = "file-info-icon";
    symbol.append(icon(kind?.icon ?? "file"));
    const title = document.createElement("h2");
    title.textContent = name;
    const kindLine = document.createElement("p");
    kindLine.className = "file-info-kind";
    kindLine.textContent = t(
      kind?.name ?? (info.tooLarge ? "kind.text" : "kind.binary"),
    );
    inner.append(symbol, title, kindLine);

    const sizes = document.createElement("dl");
    sizes.className = "file-info-sizes";
    const row = (label: string, value: string) => {
      const entry = document.createElement("div");
      const term = document.createElement("dt");
      term.textContent = label;
      const detail = document.createElement("dd");
      detail.textContent = value;
      entry.append(term, detail);
      sizes.append(entry);
    };
    const { size, baseSize } = info;
    if (baseSize !== null && size !== null) {
      const growth = size - baseSize;
      row(t("image.before"), formatBytes(baseSize));
      row(
        t("image.after"),
        formatBytes(size) +
          (growth
            ? ` (${growth > 0 ? "+" : "−"}${formatBytes(Math.abs(growth))})`
            : ""),
      );
    } else if (baseSize !== null) row(t("image.before"), formatBytes(baseSize));
    else if (size !== null) row(t("info.size"), formatBytes(size));
    if (sizes.childElementCount) inner.append(sizes);
    if (info.lfs) {
      const lfs = document.createElement("p");
      lfs.className = "file-info-hint";
      lfs.textContent = t("info.lfs");
      inner.append(lfs);
    }

    const reason = document.createElement("p");
    reason.className = "file-info-reason";
    reason.textContent = !info.exists
      ? t(info.inCommit ? "info.inCommit.deleted" : "info.deleted")
      : info.tooLarge
        ? t("info.tooLarge", { size: info.limitMb ?? TEXT_LIMIT_MB })
        : t("info.binary");
    inner.append(reason);

    if (info.exists && !info.inCommit) {
      const show = document.createElement("button");
      show.type = "button";
      show.id = "reveal-file";
      show.className = "quiet";
      show.textContent = t(revealKey);
      show.onclick = () => this.reveal(info.path);
      inner.append(show);
      // A file that is not text by its name may still be text in an unrecognised encoding.
      if (!info.tooLarge && !kind) {
        const hint = document.createElement("p");
        hint.className = "file-info-hint";
        hint.textContent = t("info.encodingHint");
        inner.append(hint);
      }
    }
    return inner;
  }
}
