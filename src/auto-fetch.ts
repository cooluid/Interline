import { api, type Snapshot } from "./api";
import { CANCELLED, type Operations } from "./operations";
import { preferences } from "./preferences";
import type { Workspace } from "./workspace";

/** How long after a fetch, by the app or in a terminal, the next one is due. */
export const FETCH_PERIOD = 5 * 60_000;
/** How often to check whether a fetch is due. */
const TICK = 60_000;

/** Whether the branch has a remote to fetch from: its upstream's, or one to publish to. */
export function canFetch(snapshot: Snapshot, remotes: boolean) {
  const { upstream, publication } = snapshot;
  return remotes && (!!upstream || (!!publication && "remote" in publication));
}

export interface AutoFetchHost {
  refresh(): Promise<void>;
  render(): void;
}

/**
 * Fetches in the background, so commits to pull show up without a trip to the terminal:
 * when a project opens, when the window comes back, and every few minutes while it shows.
 * It gives way to anything the user starts, and its failures stay out of the way.
 */
export class AutoFetch {
  running = false;
  /** Why the last background fetch failed, until one succeeds. */
  failure = "";
  private root?: string;
  private lastTried = 0;

  constructor(
    private readonly workspace: Workspace,
    private readonly operations: Operations,
    private readonly host: AutoFetchHost,
  ) {
    window.setInterval(() => void this.maybe(), TICK);
    document.addEventListener("visibilitychange", () => void this.maybe());
  }

  /** Fetches if one is due and nothing stands in the way. */
  async maybe() {
    const { workspace } = this;
    const root = workspace.root;
    if (root !== this.root) {
      this.root = root;
      this.lastTried = 0;
      this.failure = "";
    }
    if (
      !root ||
      this.running ||
      this.operations.busy ||
      !preferences().autoFetch ||
      document.visibilityState === "hidden" ||
      !canFetch(workspace.snapshot, workspace.abilities.remotes)
    )
      return;
    const last = Math.max(this.lastTried, workspace.snapshot.fetchedAt ?? 0);
    if (Date.now() - last < FETCH_PERIOD) return;
    this.lastTried = Date.now();
    this.running = true;
    this.host.render();
    try {
      // False when it gave way to another Git operation; it is tried again later.
      if (await api.fetchInBackground(root)) {
        this.failure = "";
        if (workspace.root === root) await this.host.refresh();
      }
    } catch (error) {
      if (!CANCELLED.includes(String(error))) this.failure = String(error);
    } finally {
      this.running = false;
      this.host.render();
    }
  }
}
