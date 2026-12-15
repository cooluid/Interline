import type { Vcs } from "./api";

/** What the interface offers for a project, by its version control. */
export interface Abilities {
  /** The changes scope, the commit panel, comparisons with the last commit, discarding. */
  changes: boolean;
  /** The commit history. */
  history: boolean;
  /** The branch menu. */
  branches: boolean;
  /** Pushing, pulling and fetching, by hand and in the background. */
  remotes: boolean;
  /** Bringing the working copy up to date from its server (`svn update`). */
  update: boolean;
  properties: boolean;
  resolve: boolean;
}

const NONE: Abilities = {
  changes: false,
  history: false,
  branches: false,
  remotes: false,
  update: false,
  properties: false,
  resolve: false,
};

const BY_VCS: Record<Vcs, Abilities> = {
  git: {
    changes: true,
    history: true,
    branches: true,
    remotes: true,
    update: false,
    properties: false,
    resolve: false,
  },
  svn: {
    changes: true,
    history: true,
    branches: false,
    remotes: false,
    update: true,
    properties: true,
    resolve: true,
  },
};

/** What a project with `vcs` offers; a plain folder (null) offers none of it. */
export function abilities(vcs: Vcs | null | undefined): Abilities {
  return vcs ? BY_VCS[vcs] : NONE;
}
