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
   * Opens the settings window with `current` in the model form, at `section`. Resolves when
   * the window closes, to the model settings saved meanwhile, if any.
   */
  edit(
    current: ModelSettings | null,
    generate: boolean,
    section: Section | "last" = "model",
  ): Promise<ModelSettings | null> {
    if (this.open) return Promise.resolve(null);
    this.current = current;
    this.result = null;
    this.provider.value = current?.provider ?? deepSeek.provider;
    this.selectProvider();
    el("model-error").hidden = true;
    button("clear-model").hidden = !current;
    button("save-model").textContent = generate
      ? t("model.saveAndGenerate")
      : t("model.save");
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
    return done;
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
    const form = el<HTMLFormElement>("model-form");
    const controls = form.querySelectorAll<
      HTMLInputElement | HTMLButtonElement | HTMLSelectElement
    >("button, input, select");
    controls.forEach((control) => {
      control.disabled = true;
    });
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
      controls.forEach((control) => {
        control.disabled = false;
      });
    }
  }
}
