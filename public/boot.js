// Runs before the page is first drawn, so the saved theme and font size apply without a
// flash. Kept in step with `applyAppearance` in src/preferences.ts.
try {
  const saved = JSON.parse(
    localStorage.getItem("interline.preferences") || "{}",
  );
  const root = document.documentElement;
  const dark =
    saved.theme === "dark" ||
    (saved.theme !== "light" &&
      matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  root.dataset.palette = saved.palette || "paper";
  if (saved.fontSize)
    root.style.setProperty("--editor-font-size", saved.fontSize + "px");
  if (saved.sidebarWidth)
    root.style.setProperty("--sidebar-width", saved.sidebarWidth + "px");
  root.dataset.sidebar = saved.sidebarHidden ? "hidden" : "shown";
  const locale = localStorage.getItem("interline.locale");
  if (locale) root.lang = locale;
} catch {
  // Defaults apply; the app sets everything again once it starts.
}
