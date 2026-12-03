import { button, el } from "./dom";
import { t } from "./i18n";
import {
  preferences,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  updatePreferences,
} from "./preferences";

/** How far an arrow key moves the sidebar's edge. */
const STEP = 16;
/** Room the document keeps however wide the sidebar is dragged. */
const DOCUMENT_MIN = 360;

function clamp(width: number) {
  const most = Math.min(SIDEBAR_MAX, window.innerWidth - DOCUMENT_MIN);
  return Math.round(Math.min(Math.max(width, SIDEBAR_MIN), most));
}

function currentWidth() {
  return el("workspace").querySelector("aside")!.getBoundingClientRect().width;
}

/** Tells assistive technology how wide the sidebar is now. */
function measure() {
  if (!preferences().sidebarHidden)
    el("sidebar-resizer").setAttribute(
      "aria-valuenow",
      String(Math.round(currentWidth())),
    );
}

export function toggleSidebar() {
  updatePreferences({ sidebarHidden: !preferences().sidebarHidden });
}

/** Dragging the sidebar's edge (or arrow keys on it) sets its width; ⌘B hides it. */
export function setUpSidebar() {
  const handle = el("sidebar-resizer");
  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("dragging");
    const root = document.documentElement;
    const move = (moved: PointerEvent) => {
      root.style.setProperty("--sidebar-width", clamp(moved.clientX) + "px");
      measure();
    };
    const finish = (ended: PointerEvent) => {
      handle.classList.remove("dragging");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
      updatePreferences({ sidebarWidth: clamp(ended.clientX) });
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  };
  handle.ondblclick = () => updatePreferences({ sidebarWidth: null });
  handle.onkeydown = (event) => {
    const delta =
      event.key === "ArrowLeft" ? -STEP : event.key === "ArrowRight" ? STEP : 0;
    if (!delta) return;
    event.preventDefault();
    updatePreferences({ sidebarWidth: clamp(currentWidth() + delta) });
  };
  button("toggle-sidebar").onclick = toggleSidebar;
  // The default width follows the window.
  window.addEventListener("resize", measure);
}

/** Text and state that depend on the language, or on whether and how wide the sidebar is shown. */
export function describeSidebar(shortcut: string) {
  const text = t(
    preferences().sidebarHidden ? "sidebar.show" : "sidebar.hide",
    {
      key: shortcut,
    },
  );
  const toggle = button("toggle-sidebar");
  toggle.title = text;
  toggle.setAttribute("aria-label", text);
  toggle.setAttribute("aria-pressed", String(!preferences().sidebarHidden));
  const handle = el("sidebar-resizer");
  handle.title = t("sidebar.resize");
  handle.setAttribute("aria-valuemin", String(SIDEBAR_MIN));
  handle.setAttribute("aria-valuemax", String(SIDEBAR_MAX));
  measure();
}
