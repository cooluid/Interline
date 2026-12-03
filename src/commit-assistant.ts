import { api } from "./api";
import { el, button } from "./dom";
import { t } from "./i18n";
import type { Workspace } from "./workspace";
import type { Operations } from "./operations";
import { ModelSettingsDialog } from "./model-settings";
import type { SettingsDialog } from "./settings-dialog";

export class CommitAssistant {
  readonly settings: ModelSettingsDialog;
  private readonly message = el<HTMLTextAreaElement>("commit-message");
  private context = "";
  private request?: symbol;
  private candidate = "";
  private filled = "";
  private opening = false;

  constructor(
    private workspace: Workspace,
    private operations: Operations,
    private refresh: () => void,
    dialog: SettingsDialog,
  ) {
    this.settings = new ModelSettingsDialog(dialog);
    button("apply-suggestion").onclick = () => this.fill(this.candidate);
    button("dismiss-suggestion").onclick = () => {
      this.candidate = "";
      this.render();
    };
  }

  reset() {
    this.request = undefined;
    this.candidate = "";
    if (this.filled && this.message.value === this.filled)
      this.message.value = "";
    this.filled = "";
  }

  render() {
    const paths = this.workspace.selected;
    const context =
      this.request || this.filled || this.candidate
        ? JSON.stringify([
            this.workspace.root,
            this.workspace.snapshot.branch,
            paths,
          ])
        : "";
    if (context !== this.context) {
      this.context = context;
      this.reset();
    }
    if (this.operations.running === "commit") {
      this.request = undefined;
      this.candidate = "";
    }
    if (this.filled !== this.message.value) this.filled = "";
    button("generate-message").disabled =
      !!this.request || !paths.length || this.operations.busy;
    el("generate-label").textContent =
      this.request && !this.settings.open
        ? t("assistant.generating")
        : t("assistant.generate");
    el("suggestion").hidden = !this.candidate;
    el("suggested-text").textContent = this.candidate;
  }

  async configure() {
    if (this.settings.open || this.opening) return;
    // Only the read below needs guarding: once the window is open, `settings.open` says so,
    // and the window can be opened again as soon as it closes.
    this.opening = true;
    let current;
    try {
      current = await api.modelSettings();
    } finally {
      this.opening = false;
    }
    // A request started with the previous profile must not update this composer.
    this.request = undefined;
    this.render();
    await this.settings.edit(current, false, "last");
  }

  private fill(text: string) {
    this.candidate = "";
    this.filled = text;
    this.message.value = text;
    this.refresh();
    this.message.focus();
  }

  async generate() {
    if (
      this.request ||
      this.opening ||
      this.settings.open ||
      this.operations.busy
    )
      return;
    const paths = this.workspace.selected,
      root = this.workspace.root;
    if (!paths.length || !root) return;
    this.context = JSON.stringify([
      root,
      this.workspace.snapshot.branch,
      paths,
    ]);
    const id = Symbol();
    this.request = id;
    const original = this.message.value;
    this.candidate = "";
    this.render();
    try {
      let settings = await api.modelSettings();
      if (this.request !== id) return;
      if (!settings) {
        const configured = this.settings.edit(null, true);
        this.render();
        settings = await configured;
        this.render();
      }
      if (!settings || this.request !== id) return;
      if (
        !(await this.operations.saveSelectedDraft(paths, "generate")) ||
        this.request !== id
      )
        return;
      const text = await api.generateMessage(root, paths, settings);
      if (this.request !== id) return;
      if (original.trim() || this.message.value.trim()) this.candidate = text;
      else this.fill(text);
    } catch (error) {
      if (this.request === id) throw error;
    } finally {
      if (this.request === id) this.request = undefined;
      this.render();
    }
  }
}
