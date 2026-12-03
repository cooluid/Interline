import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const root = "/interline-test";
const file = "example.txt";
const text = Array.from(
  { length: 180 },
  (_, index) => "Line " + (index + 1),
).join("\n");
mockWindows("main");
mockIPC(
  (command) => {
    switch (command) {
      case "open_project":
        return { root, name: "Fixture", git: true };
      case "read_changes":
        return { branch: "main", changes: {} };
      case "list_files":
        return [file];
      case "read_document":
        return { text, base: text, exists: true, binary: false };
      default:
        throw new Error("Unexpected IPC command: " + command);
    }
  },
  { shouldMockEvents: true },
);
localStorage.setItem("interline.project", root);
await import("../src/main");
