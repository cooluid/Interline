import type { Commit } from "./api";
import { icon } from "./dom";
import { t } from "./i18n";
import { absoluteTime, relativeTime } from "./time";

/** The height of `.commit-row` in style.css: rows are placed by it. */
const ROW_HEIGHT = 50;
const OVERSCAN = 12;
const FALLBACK_ROWS = 30;
/** Rows left below the view when the next page is read. */
const READ_AHEAD = 6;

export interface CommitListActions {
  select(hash: string): void;
  more(): void;
}

function row(commit: Commit, selected: boolean) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "commit-row";
  item.dataset.hash = commit.hash;
  item.setAttribute("role", "option");
  item.setAttribute("aria-selected", String(selected));
  item.classList.toggle("selected", selected);
  item.title = `${commit.subject}\n${commit.author} · ${absoluteTime(commit.time * 1000)} · ${commit.short}`;

  const subject = document.createElement("span");
  subject.className = "commit-subject";
  subject.textContent = commit.subject;
  const meta = document.createElement("span");
  meta.className = "commit-meta";
  if (commit.unpushed) {
    const mark = icon("push");
    mark.classList.add("commit-unpushed");
    mark.setAttribute("aria-hidden", "false");
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", t("history.unpushed"));
    meta.append(mark);
  }
  const author = document.createElement("span");
  author.className = "commit-author";
  author.textContent = commit.author;
  const when = document.createElement("time");
  when.dateTime = new Date(commit.time * 1000).toISOString();
  when.textContent = relativeTime(commit.time * 1000);
  meta.append(author, when);
  for (const name of commit.refs) {
    const badge = document.createElement("span");
    badge.className = "commit-ref";
    badge.classList.toggle("tag", name.startsWith("tag: "));
    badge.textContent = name.replace(/^tag: /, "");
    meta.append(badge);
  }
  item.append(subject, meta);
  return item;
}

/**
 * The sidebar's list of commits. Like the file tree, only the rows in view are in the page;
 * reaching the end of what was read asks for the next page.
 */
export class CommitList {
  private commits: Commit[] = [];
  private selected?: string;
  private more = false;
  private frame = 0;
  private readonly rows = new Map<string, HTMLElement>();

  constructor(
    private readonly container: HTMLElement,
    private readonly scroller: HTMLElement,
    private readonly actions: CommitListActions,
  ) {
    scroller.addEventListener("scroll", () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(scroller);
    container.addEventListener("click", (event) => {
      const target = (event.target as Element).closest<HTMLElement>(
        ".commit-row",
      );
      if (target) actions.select(target.dataset.hash!);
    });
    container.addEventListener("keydown", (event) => this.navigate(event));
  }

  render(commits: Commit[], selected: string | undefined, more: boolean) {
    const focused = this.focusedHash();
    const grew = commits.length > this.commits.length;
    this.commits = commits;
    this.selected = selected;
    this.more = more;
    this.container.style.height = commits.length * ROW_HEIGHT + "px";
    this.rows.clear();
    this.container.replaceChildren();
    this.paint(focused, grew);
    if (focused) this.focus(focused, true);
  }

  /** Scrolls a commit into view and puts the keyboard focus on it. */
  focus(hash: string, preventScroll = false) {
    const index = this.commits.findIndex((commit) => commit.hash === hash);
    if (index < 0) return;
    if (!preventScroll) {
      const top = this.container.offsetTop + index * ROW_HEIGHT;
      const { scrollTop, clientHeight } = this.scroller;
      if (top < scrollTop) this.scroller.scrollTop = top;
      else if (top + ROW_HEIGHT > scrollTop + clientHeight)
        this.scroller.scrollTop = top + ROW_HEIGHT - clientHeight;
    }
    this.paint(hash);
    this.rows.get(hash)?.focus({ preventScroll: true });
  }

  private focusedHash() {
    const active = document.activeElement;
    return active instanceof HTMLElement && this.container.contains(active)
      ? active.dataset.hash
      : undefined;
  }

  private navigate(event: KeyboardEvent) {
    const hash = this.focusedHash();
    const index = this.commits.findIndex((commit) => commit.hash === hash);
    if (index < 0) return;
    const next =
      event.key === "ArrowDown"
        ? index + 1
        : event.key === "ArrowUp"
          ? index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? this.commits.length - 1
              : -2;
    if (next === -2) return;
    event.preventDefault();
    const commit =
      this.commits[Math.max(0, Math.min(this.commits.length - 1, next))];
    this.focus(commit.hash);
    this.actions.select(commit.hash);
  }

  private schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint(this.focusedHash(), true);
    });
  }

  private paint(keep?: string, canLoad = false) {
    // The scroller is shared with the file tree, which shows in the other scopes.
    if (this.container.hidden) return;
    const { scrollTop, clientHeight } = this.scroller;
    const top = Math.max(0, scrollTop - this.container.offsetTop);
    const firstShown = Math.floor(top / ROW_HEIGHT);
    const shown = clientHeight
      ? Math.ceil(clientHeight / ROW_HEIGHT) + 1
      : FALLBACK_ROWS;
    const first = Math.max(0, firstShown - OVERSCAN);
    const last = Math.min(this.commits.length, firstShown + shown + OVERSCAN);
    const kept =
      keep === undefined
        ? -1
        : this.commits.findIndex((commit) => commit.hash === keep);
    const wanted: number[] = [];
    if (kept >= 0 && kept < first) wanted.push(kept);
    for (let i = first; i < last; i++) wanted.push(i);
    if (kept >= last) wanted.push(kept);
    const hashes = new Set(wanted.map((i) => this.commits[i].hash));
    for (const [hash, element] of this.rows)
      if (!hashes.has(hash)) {
        element.remove();
        this.rows.delete(hash);
      }
    let cursor = this.container.firstElementChild;
    for (const i of wanted) {
      const commit = this.commits[i];
      let element = this.rows.get(commit.hash);
      if (!element) {
        element = row(commit, commit.hash === this.selected);
        element.style.top = i * ROW_HEIGHT + "px";
        this.rows.set(commit.hash, element);
      }
      if (element === cursor) cursor = cursor.nextElementSibling;
      else this.container.insertBefore(element, cursor);
    }
    // Overscan is for drawing, not a request for another network page. A failed
    // request also redraws the list and must not immediately start an endless retry.
    if (
      canLoad &&
      this.more &&
      firstShown + shown >= this.commits.length - READ_AHEAD
    )
      this.actions.more();
  }
}
