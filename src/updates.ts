import { listen } from "@tauri-apps/api/event";
import { api, type UpdateStatus } from "./api";
import { el } from "./dom";
import { t } from "./i18n";
import { preferences } from "./preferences";

/** The first background check waits until the app has settled in. */
const FIRST_CHECK = 20_000;
/** How often a window asks for a background check; the backend runs one every few hours. */
const TICK = 30 * 60_000;

/**
 * The app's own updates as this window shows them: a line in Settings › About, and a
 * button in the status bar once a new version is ready. The backend checks, downloads and
 * installs, so every window sees the same thing; restarting asks about unsaved files the
 * way quitting does.
 */
export class Updates {
  private status: UpdateStatus = { state: "idle" };

  constructor(private readonly showError: (error: unknown) => void) {
    el("update-action").onclick = () => this.act();
    el("update-ready").onclick = () => this.restart();
  }

  async start() {
    let heard = false;
    await listen<UpdateStatus>("update-status", (event) => {
      heard = true;
      this.show(event.payload);
    });
    const status = await api.updateStatus();
    // An event that came in meanwhile is newer than what was read.
    if (!heard) this.show(status);
    window.setTimeout(() => this.maybe(), FIRST_CHECK);
    window.setInterval(() => this.maybe(), TICK);
  }

  /** A background check, if the user wants them; its failures show only in About. */
  maybe() {
    if (preferences().autoUpdate) api.checkForUpdates(false).catch(() => {});
  }

  /** The user asked: check now, even if a check ran a moment ago. */
  check() {
    api.checkForUpdates(true).catch(this.showError);
  }

  /** Rewrites the text, as after a language change. */
  render() {
    const status = this.status;
    let line = "";
    let action = "";
    switch (status.state) {
      case "idle":
        action = t("update.check");
        break;
      case "unsupported":
        line = t("update.unsupported");
        break;
      case "checking":
        line = t("update.checking");
        break;
      case "upToDate":
        line = t("update.upToDate");
        action = t("update.check");
        break;
      case "downloading": {
        const { version, received, total } = status;
        line = total
          ? t("update.downloadingPercent", {
              version,
              percent: Math.floor((received * 100) / total),
            })
          : t("update.downloading", { version });
        break;
      }
      case "ready":
        line = t("update.ready", { version: status.version });
        action = t("update.restart");
        break;
      case "failed":
        line = status.message;
        action = t("update.retry");
        break;
    }
    el("update-text").textContent = line;
    const button = el<HTMLButtonElement>("update-action");
    button.textContent = action;
    button.hidden = !action;
    const ready = el<HTMLButtonElement>("update-ready");
    ready.hidden = status.state !== "ready";
    ready.title =
      status.state === "ready"
        ? t("update.restartTo", { version: status.version })
        : "";
  }

  private show(status: UpdateStatus) {
    this.status = status;
    this.render();
  }

  private act() {
    if (this.status.state === "ready") this.restart();
    else this.check();
  }

  private restart() {
    api.restartToUpdate().catch(this.showError);
  }
}
