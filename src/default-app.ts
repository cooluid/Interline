import { api, type DefaultAppStatus } from "./api";
import { button, el } from "./dom";
import { t } from "./i18n";

/**
 * The setting that makes Interline open text and code files from the Finder by default, and
 * gives them back to the apps they had. Shown where the system lets the app do that (macOS).
 */
export class DefaultAppSetting {
  private status?: DefaultAppStatus;
  private busy = false;
  private error = "";

  constructor() {
    button("default-app-make").onclick = () =>
      this.change(() => api.makeDefaultApp());
    button("default-app-restore").onclick = () =>
      this.change(() => api.restoreDefaultApps());
  }

  /** Reads where things stand again: the user may have changed them in the Finder. */
  async load() {
    try {
      this.status = await api.defaultAppStatus();
      this.error = "";
    } catch (e) {
      this.error = String(e);
    }
    this.render();
  }

  private async change(action: () => Promise<DefaultAppStatus>) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.render();
    try {
      this.status = await action();
    } catch (e) {
      // Some kinds may have changed before one failed.
      await this.load();
      this.error = String(e);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  render() {
    const status = this.status;
    el("default-app").hidden = !status?.supported;
    if (!status?.supported) return;
    const total = status.extensions.length;
    const count = status.defaults.length;
    const make = button("default-app-make");
    make.disabled = this.busy || !status.available || count === total;
    make.textContent =
      count === total && status.available
        ? t("settings.defaultApp.done")
        : t("settings.defaultApp.make");
    const restore = button("default-app-restore");
    restore.hidden = !status.restorable;
    restore.disabled = this.busy;
    el("default-app-state").textContent = !status.available
      ? t("settings.defaultApp.unavailable")
      : count === total
        ? t("settings.defaultApp.all", { total })
        : count
          ? t("settings.defaultApp.some", { count, total })
          : t("settings.defaultApp.none");
    el("default-app-summary").textContent = t("settings.defaultApp.kinds", {
      count: total,
    });
    el("default-app-kinds").textContent = status.extensions
      .map((extension) => "." + extension)
      .join(" ");
    const error = el("default-app-error");
    error.textContent = this.error;
    error.hidden = !this.error;
  }
}
