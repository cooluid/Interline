import { api, type Snapshot } from "./api";
import { CANCELLED, type Operations } from "./operations";
import { preferences } from "./preferences";
import type { Workspace } from "./workspace";

const CHECK_PERIOD = 5 * 60_000;
const TICK = 60_000;

/** Manual fetch can also use the remote a new branch would be published to. */
export function canFetch(snapshot: Snapshot, remotes: boolean) {
  const { upstream, publication } = snapshot;
  return remotes && (!!upstream || (!!publication && "remote" in publication));
}

/** A remote check only knows whether the upstream ref changed since the last fetch. */
export class RemoteCheck {
  running = false;
  changed = false;
  failure = "";
  private target = "";
  private lastTried = 0;

  constructor(
    private readonly workspace: Workspace,
    private readonly operations: Operations,
    private readonly render: () => void,
  ) {
    window.setInterval(() => void this.maybe(), TICK);
    document.addEventListener("visibilitychange", () => void this.maybe());
  }

  /** A successful push also updates the tracking ref, without writing FETCH_HEAD. */
  synced() {
    this.changed = false;
    this.failure = "";
    this.lastTried = Date.now();
    this.render();
  }

  async maybe() {
    const { root, snapshot, abilities } = this.workspace;
    const { branch, upstream, fetchedAt } = snapshot;
    const target =
      root && upstream && abilities.remotes && preferences().autoFetch
        ? JSON.stringify([root, branch, upstream, fetchedAt])
        : "";
    if (target !== this.target) {
      this.target = target;
      this.lastTried = 0;
      this.changed = false;
      this.failure = "";
      this.render();
    }
    if (
      !target ||
      !root ||
      this.running ||
      this.operations.busy ||
      document.visibilityState === "hidden" ||
      Date.now() - Math.max(this.lastTried, fetchedAt ?? 0) < CHECK_PERIOD
    )
      return;
    this.lastTried = Date.now();
    this.running = true;
    this.render();
    try {
      const changed = await api.checkUpstream(root);
      if (target === this.target && changed !== null) {
        this.changed = changed;
        this.failure = "";
      }
    } catch (error) {
      if (target === this.target && !CANCELLED.includes(String(error)))
        this.failure = String(error);
    } finally {
      this.running = false;
      this.render();
      if (target !== this.target) void this.maybe();
    }
  }
}
