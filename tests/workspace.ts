import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

const root = "/interline-test";
const options = new URLSearchParams(location.search);
const gitMissing = options.has("git-missing");

function lines(count: number) {
  return Array.from(
    { length: count },
    (_, index) => "Line " + (index + 1),
  ).join("\n");
}
const disk = new Map([
  ["example.txt", lines(180)],
  ["short.txt", lines(8)],
  ["large.txt", lines(4096)],
  ["huge.log", ""],
]);
const tooLarge = new Set(["huge.log"]);
const changes = {
  "short.txt": { status: "A", oldPath: null },
  "large.txt": { status: "M", oldPath: null },
};
let confirmAnswer = true;
let prompts = 0;

/** Lets tests change the fake disk and answer dialogs. */
const fixture = {
  disk: (path: string) => disk.get(path),
  setDisk: (path: string, text: string) => void disk.set(path, text),
  /** Reports a file system change the way the Rust watcher does. */
  changed: () => emit("workspace-changed", root),
  answerConfirm: (answer: boolean) => void (confirmAnswer = answer),
  prompts: () => prompts,
};
declare global {
  interface Window {
    fixture: typeof fixture;
  }
}
window.fixture = fixture;

mockWindows("main");
mockIPC(
  (command, args) => {
    const input = args as Record<string, string>;
    switch (command) {
      case "open_project":
        return gitMissing
          ? {
              root,
              name: "Fixture",
              git: false,
              warning: "未找到 Git，已按普通文件夹打开。",
            }
          : { root, name: "Fixture", git: true, warning: null };
      case "read_changes":
        return gitMissing
          ? { branch: null, changes: {} }
          : { branch: "main", changes };
      case "list_files":
        return [...disk.keys()];
      case "read_document": {
        const text = disk.get(input.path);
        if (text === undefined)
          throw new Error("Unknown fixture file: " + input.path);
        if (tooLarge.has(input.path))
          return {
            text: null,
            base: null,
            exists: true,
            binary: false,
            tooLarge: true,
          };
        return {
          text,
          base:
            input.path === "short.txt"
              ? null
              : text.replace("Line 1000\n", "Previous value\n"),
          exists: true,
          binary: false,
          tooLarge: false,
        };
      }
      case "save_document":
        if (disk.get(input.path) !== input.before)
          throw "磁盘上的文件已变化。请先复制需要保留的编辑，再重新载入文件。";
        disk.set(input.path, input.after);
        return null;
      case "plugin:dialog|message":
        prompts++;
        return confirmAnswer ? "放弃编辑" : "继续编辑";
      default:
        throw new Error("Unexpected IPC command: " + command);
    }
  },
  { shouldMockEvents: true },
);
localStorage.setItem("interline.project", root);
await import("../src/main");
