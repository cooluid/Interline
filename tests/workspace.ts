import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const root = "/interline-test";
function lines(count: number) {
  return Array.from(
    { length: count },
    (_, index) => "Line " + (index + 1),
  ).join("\n");
}
const files = new Map([
  ["example.txt", lines(180)],
  ["short.txt", lines(8)],
  ["large.txt", lines(4096)],
]);
const changes = {
  "short.txt": { status: "A", oldPath: null },
  "large.txt": { status: "M", oldPath: null },
};
mockWindows("main");
mockIPC(
  (command, args) => {
    switch (command) {
      case "open_project":
        return { root, name: "Fixture", git: true };
      case "read_changes":
        return { branch: "main", changes };
      case "list_files":
        return [...files.keys()];
      case "read_document": {
        const path = (args as { path: string }).path;
        const text = files.get(path);
        if (text === undefined)
          throw new Error("Unknown fixture file: " + path);
        return {
          text,
          base:
            path === "short.txt"
              ? null
              : text.replace("Line 1000\n", "Previous value\n"),
          exists: true,
          binary: false,
        };
      }
      default:
        throw new Error("Unexpected IPC command: " + command);
    }
  },
  { shouldMockEvents: true },
);
localStorage.setItem("interline.project", root);
await import("../src/main");
