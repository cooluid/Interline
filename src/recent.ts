/** Projects opened lately, newest first, shared by every window through localStorage. */

export interface RecentProject {
  root: string;
  name: string;
}

const KEY = "interline.recent";
const LIMIT = 12;

export function recentProjects(): RecentProject[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .filter(
        (entry): entry is RecentProject =>
          typeof entry?.root === "string" && typeof entry?.name === "string",
      )
      .slice(0, LIMIT);
  } catch {
    // A damaged list starts over.
    return [];
  }
}

function save(projects: RecentProject[]) {
  localStorage.setItem(KEY, JSON.stringify(projects.slice(0, LIMIT)));
}

/** Moves a project to the top of the list. */
export function rememberProject(project: RecentProject) {
  save([
    { root: project.root, name: project.name },
    ...recentProjects().filter((entry) => entry.root !== project.root),
  ]);
}

/** Drops a project that can no longer be opened. */
export function forgetProject(root: string) {
  save(recentProjects().filter((entry) => entry.root !== root));
}

/** Calls `listener` when another window changes the list. */
export function onRecentChange(listener: () => void) {
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) listener();
  });
}
