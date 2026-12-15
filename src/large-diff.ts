import { api, type DiffPage, type DiffRow, type LargeDiff } from "./api";
import { el, icon } from "./dom";
import { currentLocale, t, translatePage } from "./i18n";
import { formatBytes } from "./image-view";

const number = (n: number) => n.toLocaleString(currentLocale());

/** One page of raw UTF-8 fragments, shared by the working file and history.
 * Neither the editor nor its syntax parser has to process a multi-megabyte line. */
export class LargeDiffView {
  private root?: string;
  private source?: LargeDiff;
  private page?: DiffPage;
  private selected = 0;
  private revision = 0;
  private debounce?: number;
  private locale = "";
  private readonly body: HTMLElement;
  private readonly field: HTMLInputElement;
  private readonly major: HTMLInputElement;
  private readonly expand: HTMLInputElement;
  private readonly slider: HTMLInputElement;
  private readonly jump: HTMLInputElement;
  private readonly prev: HTMLButtonElement;
  private readonly next: HTMLButtonElement;

  constructor(
    private readonly container: HTMLElement,
    private readonly history: boolean,
  ) {
    container.append(
      el<HTMLTemplateElement>("large-template").content.cloneNode(true),
    );
    translatePage(container);
    const input = (selector: string) =>
      container.querySelector<HTMLInputElement>(selector)!;
    this.body = container.querySelector(".ld-body")!;
    this.field = input('[type="search"]');
    this.major = input(".ld-major");
    this.expand = input(".ld-expand");
    this.slider = input('[type="range"]');
    this.jump = input('[type="number"]');
    this.prev = container.querySelector(".ld-prev")!;
    this.next = container.querySelector(".ld-next")!;
    this.prev.append(icon("right"));
    this.next.append(icon("right"));
    this.prev.onclick = () => this.go(-1);
    this.next.onclick = () => this.go(1);
    this.slider.oninput = () => {
      this.jump.value = this.slider.value;
    };
    this.slider.onchange = () => this.goto(this.slider.valueAsNumber);
    this.jump.onchange = () => this.goto(this.jump.valueAsNumber);
    this.jump.onkeydown = (event) => {
      if (event.key === "Enter") this.jump.blur();
    };
    this.field.oninput = () => {
      ++this.revision;
      clearTimeout(this.debounce);
      this.debounce = window.setTimeout(() => void this.load(0), 120);
    };
    this.field.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void this.load(0);
      }
    };
    this.major.onchange = () => void this.load(0);
    this.expand.onchange = () =>
      void this.load(this.field.value ? 0 : (this.page?.start ?? 0));
    this.body.onkeydown = (event) => {
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        this.go(event.key === "ArrowRight" ? 1 : -1);
      }
    };
  }

  get active() {
    return !!this.source;
  }
  private get perPage() {
    return this.source?.page.rows.length || 1;
  }

  show(root?: string, source?: LargeDiff) {
    if (this.source === source && this.locale === currentLocale()) return;
    this.locale = currentLocale();
    if (this.source === source && this.page) {
      this.render(this.page, this.selected);
      return;
    }
    ++this.revision;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.source = source;
    this.root = root;
    this.container.hidden = !source;
    this.container.removeAttribute("aria-busy");
    this.page = undefined;
    this.body.replaceChildren();
    if (!source) return;
    this.field.value = "";
    this.major.checked = this.expand.checked = false;
    this.render(source.page);
  }

  find() {
    this.field.focus();
    this.field.select();
  }

  move(direction: 1 | -1) {
    const page = this.page;
    if (!page?.total) return;
    const index =
      (page.start + this.selected + direction + page.total) % page.total;
    if (index < page.start || index >= page.start + page.rows.length)
      void this.load(index);
    else this.focus(index - page.start);
  }

  private go(direction: 1 | -1) {
    if (!this.page) return;
    const index = this.page.start + direction * this.perPage;
    if (index >= 0 && index < this.page.total) void this.load(index);
  }
  private goto(page: number) {
    const target = Number.isFinite(page)
      ? Math.min(Number(this.jump.max), Math.max(1, Math.trunc(page)))
      : 1;
    void this.load((target - 1) * this.perPage);
  }

  private async load(index: number) {
    const { root, source } = this;
    if (!root || !source) return;
    const revision = ++this.revision;
    if (this.debounce !== undefined) index = 0;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.container.setAttribute("aria-busy", "true");
    const query = this.field.value;
    const major = this.major.checked,
      expanded = this.expand.checked;
    try {
      const page =
        index < this.perPage && !query && !major && !expanded
          ? source.page
          : await api.readDiffPage(root, {
              history: this.history,
              id: source.id,
              start: index,
              query,
              major,
              expanded,
            });
      if (revision === this.revision) this.render(page, index - page.start);
    } catch (error) {
      if (revision === this.revision) this.body.textContent = String(error);
    } finally {
      if (revision === this.revision)
        this.container.removeAttribute("aria-busy");
    }
  }

  private focus(index: number) {
    this.body.children[this.selected]?.classList.remove("active");
    this.selected = index;
    const row = this.body.children[index] as HTMLElement;
    if (!row) return;
    row.classList.add("active");
    this.body.scrollTop = row.offsetTop;
  }

  private render(page: DiffPage, selected = 0) {
    this.page = page;
    const { before, after } = this.source!;
    const size = this.container.querySelector<HTMLElement>(".ld-size")!;
    size.textContent = formatBytes(before) + " → " + formatBytes(after);
    size.title = number(before) + " B → " + number(after) + " B";
    this.container.querySelector(".ld-count")!.textContent = t("large.count", {
      count: number(page.total),
    });
    const pages = Math.max(1, Math.ceil(page.total / this.perPage));
    const current = page.start / this.perPage + 1;
    this.prev.disabled = current <= 1;
    this.next.disabled = current >= pages;
    this.jump.max = this.slider.max = String(pages);
    this.jump.value = this.slider.value = String(current);
    this.jump.disabled = this.slider.disabled = pages === 1;
    this.container.querySelector(".ld-total")!.textContent =
      "/ " + number(pages);
    this.body.replaceChildren(...page.rows.map((row, i) => this.row(row, i)));
    if (!page.total) {
      const message = document.createElement("p");
      message.textContent = t(
        this.source!.page.total ? "large.none" : "large.same",
      );
      this.body.append(message);
      return;
    }
    this.focus(selected);
  }

  private row(row: DiffRow, index: number) {
    const item = document.createElement("article");
    const header = document.createElement("div");
    header.className = "ld-location";
    header.title = t("large.offset");
    const label = document.createElement("strong");
    label.textContent = "#" + number(row.index + 1);
    header.append(label, number(row.oldAt) + " → " + number(row.newAt) + " B");
    item.append(header);
    item.onpointerdown = () => {
      this.body.children[this.selected]?.classList.remove("active");
      this.selected = index;
      item.classList.add("active");
    };
    for (const side of ["old", "new"] as const) {
      if (!row[side]) continue;
      const line = document.createElement("pre");
      line.className = "ld-" + side;
      // Mark the first hit, including matches crossing the context boundary.
      // Raw source stays text, even for a fragment containing HTML.
      const text = row.prefix + row[side] + row.suffix;
      const query = this.field.value;
      const hit = query ? text.indexOf(query) : -1;
      const insert = (parent: HTMLElement, from: number, to: number) => {
        const start = Math.max(from, hit),
          end = Math.min(to, hit + query.length);
        if (hit < 0 || start >= end) {
          parent.append(text.slice(from, to));
          return;
        }
        const mark = document.createElement("mark");
        mark.textContent = text.slice(start, end);
        parent.append(text.slice(from, start), mark, text.slice(end, to));
      };
      const changed = document.createElement("span");
      const end = row.prefix.length + row[side].length;
      insert(line, 0, row.prefix.length);
      insert(changed, row.prefix.length, end);
      line.append(changed);
      insert(line, end, text.length);
      item.append(line);
    }
    return item;
  }
}
