import { el } from "./dom";

/** How the tabs can show, from the most to the least room: icons and words, words, icons. */
const FITS = ["full", "words", "icons"] as const;

/**
 * The changes, all files and history tabs. They show as much as their row has room for,
 * which changes with the sidebar's width, the count of changes and the language; and a
 * highlight under the chosen tab slides to the next one.
 */
export class ScopeTabs {
  private readonly tabs = el("scope-tabs");
  private readonly buttons = [...this.tabs.querySelectorAll("button")];
  private chosen?: HTMLElement;
  private project?: string;

  constructor() {
    // A wider or narrower row; the content changes only through `show`.
    new ResizeObserver(() => this.fit(false)).observe(this.tabs);
    void document.fonts.ready.then(() => this.fit(false));
  }

  /** Marks the chosen tab. The highlight slides to it between the tabs of one project. */
  show(chosen: HTMLElement, project: string | undefined) {
    const slide =
      !!this.chosen && chosen !== this.chosen && project === this.project;
    this.chosen = chosen;
    this.project = project;
    this.fit(slide);
  }

  private fit(slide: boolean) {
    const { tabs, buttons } = this;
    const end =
      tabs.clientWidth - parseFloat(getComputedStyle(tabs).paddingRight);
    const last = buttons[buttons.length - 1];
    for (const fit of FITS) {
      tabs.dataset.fit = fit;
      if (last.offsetLeft + last.offsetWidth <= end) break;
    }
    // With the words out of sight, they show on hover.
    for (const button of buttons) {
      const words = button.querySelector("[data-i18n]")?.textContent ?? "";
      if (tabs.dataset.fit === "icons") button.title = words;
      else button.removeAttribute("title");
    }
    if (!this.chosen) return;
    const x = this.chosen.offsetLeft + "px";
    const width = this.chosen.offsetWidth + "px";
    const style = tabs.style;
    // Drawn again in place, a slide under way carries on.
    if (
      style.getPropertyValue("--x") === x &&
      style.getPropertyValue("--w") === width
    )
      return;
    tabs.classList.toggle("instant", !slide);
    style.setProperty("--x", x);
    style.setProperty("--w", width);
  }
}
