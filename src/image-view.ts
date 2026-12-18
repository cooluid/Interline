import {
  IMAGE_LIMIT_MB,
  type ChangeStatus,
  type ImageCopy,
  type Images,
} from "./api";
import { currentLocale, t } from "./i18n";
import { icon } from "./dom";

/** Picture formats shown as pictures, by file extension. */
const TYPES: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  cur: "image/x-icon",
  // Shown where the web view can decode them (WebKit can); elsewhere the page says so.
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  svg: "image/svg+xml",
};

/** The picture type of a file, judged by its extension. */
export function imageType(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? TYPES[name.slice(dot + 1).toLowerCase()] : undefined;
}

export const isSvg = (path: string) => imageType(path) === "image/svg+xml";

/** A picture read as bytes; SVG is text, and also opens in the editor. */
export function isRaster(path: string) {
  const type = imageType(path);
  return !!type && type !== "image/svg+xml";
}

/** One copy of a picture: where to load it from (null when too large), and its size. */
export interface Picture {
  src: string | null;
  bytes: number;
  /** Not shown because Git LFS does not have it here, rather than for its size. */
  lfs?: boolean;
}

/** What the picture view shows: the committed copy and the current one, either may be missing. */
export interface Pictures {
  name: string;
  before?: Picture;
  after?: Picture;
  status?: ChangeStatus;
}

export function rasterPictures(
  path: string,
  images: Images,
  status?: ChangeStatus,
): Pictures {
  const type = imageType(path) ?? "application/octet-stream";
  const picture = (copy: ImageCopy | null) =>
    copy
      ? {
          src: copy.data === null ? null : `data:${type};base64,${copy.data}`,
          bytes: copy.bytes,
          lfs: copy.lfs,
        }
      : undefined;
  return {
    name: path.slice(path.lastIndexOf("/") + 1),
    before: picture(images.base),
    after: picture(images.current),
    status,
  };
}

/** An SVG's text drawn as a picture; `after` may be an unsaved draft. */
export function svgPictures(
  name: string,
  after: string | null,
  before: string | null,
  status?: ChangeStatus,
): Pictures {
  const picture = (svg: string | null) =>
    svg === null
      ? undefined
      : {
          src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg),
          bytes: new TextEncoder().encode(svg).length,
        };
  return { name, before: picture(before), after: picture(after), status };
}

/** A size in bytes the way the Finder writes it: 118 B, 1.2 KB, 24 MB. */
export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = value < 10 ? 1 : 0;
  return `${value.toLocaleString(currentLocale(), { maximumFractionDigits: digits })} ${units[unit]}`;
}

function sameShown(a?: Pictures, b?: Pictures) {
  if (a === b) return true;
  if (!a || !b) return false;
  const same = (x?: Picture, y?: Picture) =>
    x === y || (!!x && !!y && x.src === y.src && x.bytes === y.bytes);
  return (
    a.name === b.name &&
    a.status === b.status &&
    same(a.before, b.before) &&
    same(a.after, b.after)
  );
}

// Working files and history share the zoom choice for the lifetime of this window.
let manualScale: number | undefined;

/**
 * The picture view: the committed copy and the current one side by side (stacked when the
 * window is narrow), each with its size in pixels and bytes.
 */
export class ImageView {
  private shown?: Pictures;
  private resize?: ResizeObserver;

  constructor(private readonly container: HTMLElement) {}

  show(pictures?: Pictures) {
    if (sameShown(pictures, this.shown)) return;
    this.shown = pictures;
    this.resize?.disconnect();
    this.resize = undefined;
    this.container.replaceChildren();
    if (!pictures) return;
    const { before, after, status } = pictures;
    const unchanged =
      !!before && !!after && before.src !== null && before.src === after.src;
    const grid = document.createElement("div");
    grid.className = "pictures";
    if (unchanged) grid.append(this.side(after, "", t("image.same")));
    else if (before && after)
      grid.append(
        this.side(before, t("image.before")),
        this.side(after, t("image.after"), "", after.bytes - before.bytes),
      );
    else if (after)
      grid.append(this.side(after, status === "A" ? t("image.added") : ""));
    else if (before) grid.append(this.side(before, t("image.deleted")));
    this.container.append(
      this.zoomControls(grid, isRaster(pictures.name)),
      grid,
    );
  }

  private zoomControls(grid: HTMLElement, raster: boolean) {
    const bar = document.createElement("div");
    bar.className = "picture-zoom";
    bar.hidden = true;
    const control = (title: string, content: string | SVGElement) => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = title;
      button.setAttribute("aria-label", title);
      button.append(content);
      return button;
    };
    const fit = control(t("image.fit"), t("image.fit"));
    const actual = control(t("image.actual"), "1:1");
    const minus = control(t("image.zoomOut"), icon("minus"));
    const plus = control(t("image.zoomIn"), icon("plus"));
    const percent = document.createElement("output");
    bar.append(fit, actual, minus, percent, plus);

    const steps = [
      0.0625, 0.125, 0.25, 0.5, 0.75, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32,
    ];
    const max = steps[steps.length - 1];
    let scale = 1;
    const update = () => {
      const images = [...grid.querySelectorAll("img")].filter(
        (image) => image.naturalWidth,
      );
      if (!images.length) return;
      bar.hidden = false;
      // A shared scale keeps changes in dimensions visible across the two copies.
      const available = Math.min(
        ...images.map((image) => {
          const frame = image.parentElement!;
          return Math.min(
            (frame.clientWidth - 32) / image.naturalWidth,
            (frame.clientHeight - 32) / image.naturalHeight,
          );
        }),
      );
      if (available <= 0) return;
      const fitted =
        raster && available >= 2 ? Math.floor(available) : available;
      scale = manualScale ?? Math.min(fitted, max);
      for (const image of images) {
        const frame = image.parentElement!;
        const x =
          (frame.scrollLeft + frame.clientWidth / 2) / frame.scrollWidth;
        const y =
          (frame.scrollTop + frame.clientHeight / 2) / frame.scrollHeight;
        image.style.width = image.naturalWidth * scale + "px";
        image.style.height = image.naturalHeight * scale + "px";
        image.classList.toggle("pixelated", raster && scale > 1);
        frame.scrollLeft = x * frame.scrollWidth - frame.clientWidth / 2;
        frame.scrollTop = y * frame.scrollHeight - frame.clientHeight / 2;
      }
      percent.value =
        scale < 0.1
          ? (scale * 100).toFixed(1) + "%"
          : Math.round(scale * 100) + "%";
      fit.setAttribute("aria-pressed", String(manualScale === undefined));
      actual.setAttribute("aria-pressed", String(manualScale === 1));
      minus.disabled = scale <= steps[0];
      plus.disabled = scale >= max;
    };
    const zoom = (value?: number) => {
      manualScale = value;
      update();
    };
    fit.onclick = () => zoom();
    actual.onclick = () => zoom(1);
    minus.onclick = () =>
      zoom([...steps].reverse().find((step) => step < scale));
    plus.onclick = () => zoom(steps.find((step) => step > scale));
    grid.addEventListener("load", update, true);
    this.resize = new ResizeObserver(update);
    for (const frame of grid.querySelectorAll(".picture-frame"))
      this.resize.observe(frame);
    return bar;
  }

  /** Builds the view again in the current language. */
  localize() {
    const shown = this.shown;
    this.shown = undefined;
    this.show(shown);
  }

  private side(picture: Picture, label: string, remark = "", growth = 0) {
    const figure = document.createElement("figure");
    figure.className = "picture";
    const frame = document.createElement("div");
    frame.className = "picture-frame";
    const caption = document.createElement("figcaption");
    if (label) {
      const title = document.createElement("strong");
      title.textContent = label;
      caption.append(title);
    }
    const size = document.createElement("span");
    size.className = "picture-size";
    let bytes = formatBytes(picture.bytes);
    if (growth)
      bytes += ` (${growth > 0 ? "+" : "−"}${formatBytes(Math.abs(growth))})`;
    size.textContent = bytes;
    caption.append(size);
    if (remark) {
      const note = document.createElement("span");
      note.className = "picture-remark";
      note.textContent = remark;
      caption.append(note);
    }
    const message = (text: string) => {
      const note = document.createElement("p");
      note.className = "picture-note";
      note.textContent = text;
      frame.replaceChildren(note);
    };
    if (picture.src === null) {
      message(
        picture.lfs
          ? t("image.lfs")
          : t("image.tooLarge", { size: IMAGE_LIMIT_MB }),
      );
    } else {
      const image = document.createElement("img");
      image.alt = label ? `${this.shown!.name} · ${label}` : this.shown!.name;
      image.decoding = "async";
      image.draggable =
        this.container.id === "image-view" && picture === this.shown!.after;
      image.onload = () => {
        if (!image.naturalWidth) return;
        // A width × height in pixels, before the byte size.
        const pixels = document.createElement("span");
        pixels.className = "picture-pixels";
        pixels.textContent = `${image.naturalWidth} × ${image.naturalHeight}`;
        size.before(pixels);
      };
      image.onerror = () => message(t("image.broken"));
      image.src = picture.src;
      frame.append(image);
    }
    figure.append(frame, caption);
    return figure;
  }
}
