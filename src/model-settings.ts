import { api, type ModelSettings } from "./api";
import { button, el } from "./dom";
import { t } from "./i18n";
import type { Section, SettingsDialog } from "./settings-dialog";

const deepSeek = {
  provider: "deepSeek",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
} as const;
const input = (id: string) => el<HTMLInputElement>(id);
const cleanBase = (url: string) => url.trim().replace(/\/+$/, "");

/** The commit message model section of the settings window. */
export class ModelSettingsDialog {
  private readonly dialog: HTMLDialogElement;
  private readonly provider = el<HTMLSelectElement>("model-provider");
  private current: ModelSettings | null = null;
  private result: ModelSettings | null = null;
  private saving = false;
  // Bumped when the window opens, so a slow read meant for an earlier opening is dropped.
  private loadId = 0;

  constructor(private readonly settings: SettingsDialog) {
    this.dialog = settings.dialog;
    this.provider.onchange = () => this.selectProvider();
    input("model-base").oninput = () => this.updateNotice();
    button("cancel-settings").onclick = () => this.dialog.close();
    this.dialog.oncancel = (event) => {
      if (this.saving) event.preventDefault();
    };
    el("model-form").onsubmit = (event) => {
      event.preventDefault();
      void this.write(false);
    };
    button("clear-model").onclick = () => {
      void this.write(true);
    };
  }

  get open() {
    return this.dialog.open;
  }

  /**
   * Opens the settings window at `section`, with `current` in the model form, or, when it is
   * `undefined`, the saved settings read while the window is already open. Resolves when the
   * window closes, to the model settings saved meanwhile, if any.
   */
  edit(
    current: ModelSettings | null | undefined,
    generate: boolean,
    section: Section | "last" = "model",
  ): Promise<ModelSettings | null> {
    if (this.open) return Promise.resolve(null);
    const id = ++this.loadId;
    this.result = null;
    el("model-error").hidden = true;
    button("save-model").textContent = generate
      ? t("model.saveAndGenerate")
      : t("model.save");
    this.fill(current ?? null);
    const done = new Promise<ModelSettings | null>((resolve) => {
      this.dialog.addEventListener(
        "close",
        () => {
          input("model-key").value = "";
          resolve(this.result);
        },
        { once: true },
      );
    });
    this.settings.show(section);
    // A read still pending from an earlier opening must not leave the form disabled.
    if (current === undefined) void this.load(id);
    else this.setBusy(false);
    return done;
  }

  private fill(current: ModelSettings | null) {
    this.current = current;
    this.provider.value = current?.provider ?? deepSeek.provider;
    this.selectProvider();
    button("clear-model").hidden = !current;
  }

  /**
   * Reads the saved settings without holding up the window: the rest of the settings must
   * open even if this is slow or fails.
   */
  private async load(id: number) {
    this.setBusy(true);
    el("send-notice").textContent = t("model.loading");
    try {
      const current = await api.modelSettings();
      if (id === this.loadId && this.open) this.fill(current);
    } catch (error) {
      if (id !== this.loadId || !this.open) return;
      el("model-error").textContent = String(error);
      el("model-error").hidden = false;
      this.updateNotice();
    } finally {
      if (id === this.loadId) this.setBusy(false);
    }
  }

  private setBusy(busy: boolean) {
    el("model-form")
      .querySelectorAll<
        HTMLInputElement | HTMLButtonElement | HTMLSelectElement
      >("button, input, select")
      .forEach((control) => {
        control.disabled = busy;
      });
  }

  private selectProvider() {
    const custom = this.provider.value === "custom";
    const existing =
      this.current?.provider === this.provider.value ? this.current : null;
    el("base-field").hidden = !custom;
    input("model-base").required = custom;
    input("model-base").value =
      existing?.baseUrl ?? (custom ? "" : deepSeek.baseUrl);
    input("model-name").value =
      existing?.model ?? (custom ? "" : deepSeek.model);
    input("model-key").value = "";
    this.updateNotice();
  }

  private updateNotice() {
    const base = cleanBase(input("model-base").value);
    const keep =
      this.current?.provider === this.provider.value &&
      this.current?.baseUrl === base;
    input("model-key").required = !keep;
    input("model-key").placeholder = keep
      ? t("model.keyKept")
      : t("model.keyNeeded");
    el("send-notice").textContent = t("model.notice", {
      base: base || t("model.noticeNoBase"),
    });
  }

  private async write(remove: boolean) {
    if (this.saving) return;
    this.saving = true;
    this.setBusy(true);
    try {
      if (remove) {
        await api.clearModel();
        this.result = null;
      } else {
        this.result = await api.saveModel(
          {
            provider: this.provider.value as ModelSettings["provider"],
            baseUrl: cleanBase(input("model-base").value),
            model: input("model-name").value.trim(),
          },
          input("model-key").value.trim() || null,
        );
      }
      this.dialog.close();
    } catch (error) {
      el("model-error").textContent = String(error);
      el("model-error").hidden = false;
    } finally {
      this.saving = false;
      this.setBusy(false);
    }
  }
}
