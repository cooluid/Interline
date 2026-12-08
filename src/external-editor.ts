import { api, type EditorChoice } from "./api";
import { preferences } from "./preferences";

/** ⇧⌘A, as GitHub Desktop opens a repository in its external editor. */
export const externalEditorKey = navigator.platform.includes("Mac")
  ? "⇧⌘A"
  : "Ctrl+Shift+A";

/** The code editors installed on this machine, and the one that files open in. */
export class ExternalEditors {
  list: EditorChoice[] = [];

  constructor(private readonly changed: () => void) {}

  /** Looks for the installed editors (again, after one was installed or removed). */
  async load() {
    try {
      this.list = await api.listEditors();
    } catch {
      this.list = [];
    }
    this.changed();
  }

  /** The editor chosen in the settings; the first one found if none is, or it is gone. */
  get current(): EditorChoice | undefined {
    const chosen = preferences().externalEditor;
    return this.list.find((editor) => editor.id === chosen) ?? this.list[0];
  }
}
