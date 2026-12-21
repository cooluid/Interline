import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import type {
  Change,
  FileData,
  Commit,
  CommitFile,
  CommitPath,
  ImageCopy,
  ModelSettings,
  SearchFile,
  SearchQuery,
  SearchResults,
  Snapshot,
  UpdateStatus,
} from "../src/api";
import { SEARCH_LIMIT } from "../src/api";
import { BLUE, RED } from "./pictures";

const root = "/interline-test";
const options = new URLSearchParams(location.search);
const gitMissing = options.has("git-missing");
const historyReads = { pages: [] as (string | null)[], documents: 0 };
/** `?svn`: the project is a Subversion working copy. */
const svnMode = options.has("svn");

function lines(count: number) {
  return Array.from(
    { length: count },
    (_, index) => "Line " + (index + 1),
  ).join("\n");
}
const disk = new Map([
  ["example.txt", lines(180)],
  ["short.txt", lines(8)],
  ["large.txt", lines(4096)],
  ["huge.log", ""],
]);
if (options.has("children")) disk.set("child/a.txt", "a");
const tooLarge = new Set(["huge.log"]);
/** Files deleted from the fake disk, which then read as missing. */
const removed = new Set<string>();
/** Committed copies that differ from the disk in more than the usual way. */
const heads = new Map<string, string>();
const head = (path: string) =>
  path === "short.txt"
    ? null
    : (heads.get(path) ??
      (disk.get(path) ?? "").replace("Line 1000\n", "Previous value\n"));
const changes: Record<string, Change> = {
  "short.txt": { status: "A", oldPath: null },
  "large.txt": { status: "M", oldPath: null },
};

/**
 * `?big`: a project the size of a large repository, to measure speed: 50,000 files in
 * nested folders, about 650 of them changed, and a 30,000-line file with 600 changed lines.
 */
if (options.has("big")) {
  const pad = (n: number) => String(n).padStart(2, "0");
  const kinds = [".ts", ".tsx", ".js", ".json", ".md", ".css", ".rs", ".go"];
  for (let a = 0; a < 25; a++)
    for (let b = 0; b < 20; b++)
      for (let c = 0; c < 4; c++)
        for (let i = 0; i < 25; i++) {
          const path = `pkg${pad(a)}/mod${pad(b)}/part${c}/file${pad(i)}${kinds[(a + b + i) % kinds.length]}`;
          disk.set(path, `first line of ${path}\nsecond line\nthird line\n`);
          if (c === 0 && b % 2 === 0 && i < 2) {
            changes[path] = { status: "M", oldPath: null };
            heads.set(path, `first line of ${path}\nsecond line\n`);
          }
        }
  for (let i = 0; i < 150; i++) {
    disk.set(`new/note${i}.txt`, "new\n");
    changes[`new/note${i}.txt`] = { status: "A", oldPath: null };
  }
  const huge = Array.from(
    { length: 30000 },
    (_, k) => `export const value${k} = ${k} * 2;`,
  );
  heads.set("big/huge.ts", huge.join("\n") + "\n");
  disk.set(
    "big/huge.ts",
    huge.map((line, k) => (k % 50 ? line : line + " // edited")).join("\n") +
      "\n",
  );
  changes["big/huge.ts"] = { status: "M", oldPath: null };
}
/**
 * In a working copy, also a file not versioned yet, and a folder moved as a whole whose two
 * files are committed and discarded together.
 */
if (svnMode) {
  disk.set("notes/todo.txt", "remember\n");
  changes["notes/todo.txt"] = { status: "A", oldPath: null, unversioned: true };
  for (const name of ["a.ts", "b.ts"]) {
    disk.set(`lib/${name}`, `export const value = "${name}";\n`);
    heads.set(`lib/${name}`, `export const value = "old ${name}";\n`);
    changes[`lib/${name}`] = {
      status: "R",
      oldPath: `old/${name}`,
      group: "lib",
    };
  }
}
const originalProps: Record<string, { value: string; binary: boolean }> = {
  "svn:ignore": { value: "*.tmp\n", binary: false },
};
const currentProps = structuredClone(originalProps);
if (svnMode && options.has("props")) {
  changes["assets/"] = { status: "M", oldPath: null };
  currentProps["svn:ignore"].value = "*.tmp\n*.o\n";
}
const workingCopy = {
  url: "https://svn.example/repo/trunk",
  relativeUrl: "^/trunk",
  revision: 42,
};

const branch: Omit<Snapshot, "changes"> = {
  branch: "main",
  upstream: "origin/main",
  publication: null,
  ahead: 0,
  behind: 0,
  fetchedAt: null,
};
/** Commits the remote has that the next fetch brings in; null leaves the count alone. */
let remoteCommits: number | null = options.has("remote")
  ? Number(options.get("remote"))
  : null;
/** Other local branches, and the remote ones, as `git for-each-ref` would list them. */
const hour = 3600;
const now = () => Math.floor(Date.now() / 1000);
const otherBranches = [
  {
    name: "feature/login",
    upstream: "origin/feature/login",
    ahead: 2,
    behind: 0,
    gone: false,
  },
  {
    name: "old-idea",
    upstream: "origin/old-idea",
    ahead: 0,
    behind: 0,
    gone: true,
  },
  {
    name: "hotfix",
    upstream: "origin/hotfix",
    ahead: 0,
    behind: 0,
    gone: false,
  },
];
/** Branches checked out in other worktrees, and their folders. */
const worktrees: Record<string, string> = { hotfix: "/work/demo-hotfix" };
/** Worktree folders deleted without telling Git. */
const goneFolders = new Set<string>();
const remoteBranches = [
  "origin/main",
  "origin/feature/login",
  "origin/release-1.0",
];
/** Files whose changes switching would overwrite, until they are left on a branch. */
let blockedFiles: string[] | null = null;
/** The changes left on each branch, stashed until it is switched to again. */
const leftOn = new Map<string, Record<string, Change>>();
let branchesTruncated = false;

/** The branch's history, newest first: 260 commits, so that it reads in pages. */
const hashOf = (n: number) => n.toString(16).padStart(40, "0");
const history: Commit[] = Array.from({ length: 260 }, (_, i) => ({
  hash: hashOf(1000 + i),
  short: hashOf(1000 + i).slice(-7),
  parents: i === 259 ? [] : [hashOf(1001 + i)],
  author: i % 2 ? "Grace" : "Ada",
  email: i % 2 ? "grace@example.invalid" : "ada@example.invalid",
  time: Math.floor(Date.parse("2026-12-01T10:00:00Z") / 1000) - i * 3600,
  subject: i === 0 ? "Add the history view" : `Commit ${260 - i}`,
  refs: i === 0 ? ["main"] : i === 1 ? ["origin/main", "tag: v1.0"] : [],
  unpushed: i === 0,
}));
if (svnMode)
  history.forEach((entry, i) => {
    entry.hash = entry.short = "r" + (260 - i);
    entry.parents = i === 259 ? [] : ["r" + (259 - i)];
    entry.unpushed = false;
    entry.refs = [entry.hash];
  });
/** The files every commit but the first changed, as `git diff-tree` lists them. */
const commitFiles: CommitFile[] = [
  { path: "art/logo.png", oldPath: null, status: "M" },
  { path: "bin/tool", oldPath: null, status: "M" },
  { path: "docs/new.md", oldPath: null, status: "A" },
  { path: "old.txt", oldPath: null, status: "D" },
  { path: "src/app.ts", oldPath: null, status: "M" },
  { path: "src/renamed.ts", oldPath: "src/original.ts", status: "R" },
];
const bundle = "main.min.js";
if (options.has("paged")) {
  changes[bundle] = { status: "M", oldPath: null };
  disk.set(bundle, "");
  commitFiles.unshift({ path: bundle, status: "M", oldPath: null });
}

function diffPage(start = 0, query = "", major = false, expanded = false) {
  const matches = Array.from({ length: 19 }, (_, index) => ({
    index,
    oldAt: index * 1000,
    newAt: index * 1010,
    prefix: expanded ? "const example = " : "",
    old: "old" + index,
    new: index === 12 ? "needle <script>" : "new" + index,
    suffix: ";",
  })).filter(
    (row) =>
      (!major || row.index === 12) && (!query || row.new.includes(query)),
  );
  start = Math.floor(start / 8) * 8;
  return {
    start,
    total: matches.length,
    rows: matches.slice(start, start + 8),
  };
}
function paged(id: number) {
  return {
    text: null,
    base: null,
    exists: true,
    tooLarge: false,
    binary: false,
    directory: false,
    large: { id, before: 14_000_000, after: 15_000_000, page: diffPage() },
  };
}

function commitDocument(file: CommitPath) {
  if (options.has("paged") && file.path === bundle) return paged(2);
  const plain = (text: string | null, base: string | null) => ({
    text,
    base: file.parent ? base : null,
    exists: text !== null,
    binary: false,
    tooLarge: false,
    directory: false,
    encoding: text === null ? null : "UTF-8",
    bom: false,
  });
  switch (file.path) {
    case "src/app.ts":
      return plain(
        "const answer = 42;\nexport { answer };\n",
        "const answer = 41;\n",
      );
    case "docs/new.md":
      return plain("# New\n", null);
    case "old.txt":
      return plain(null, "gone\n");
    case "src/renamed.ts":
      return plain("export {};\n", "export {};\n");
    case "bin/tool":
      return {
        ...plain(null, null),
        exists: true,
        binary: true,
        size: 2048,
        baseSize: file.parent ? 1024 : null,
      };
    default:
      return plain("# Readme\n", null);
  }
}

/** How many fetches the app started by itself. */
let remoteChecks = 0;
let modelSettings: ModelSettings | null = options.has("model")
  ? {
      provider: "custom",
      model: "fixture",
      baseUrl: "https://model.example/v1",
    }
  : null;
let confirmAnswer = true;
let prompts = 0;
let lastPrompt = "";
const calls: { command: string; args: Record<string, unknown> }[] = [];

/** The kinds of file Interline can open by default, and those it does: the app before. */
const defaultAppExtensions = ["txt", "md", "js", "ts", "json"];
const defaultApps = new Map<string, string>();
/** `?dev-build`: a development build, which cannot become the default app. */
const defaultAppStatus = () => ({
  supported: !options.has("no-default-app"),
  available: !options.has("dev-build"),
  extensions: defaultAppExtensions,
  defaults: [...defaultApps.keys()],
  restorable: defaultApps.size > 0,
});
const failures = new Map<string, string>();
const warnings = new Map<string, string>();
/** The system language the fake backend reports: `?locale=en-US` overrides it. */
const systemLocale = options.get("locale") ?? "zh-Hans-CN";
/** Every language the interface asked the backend for, in order. */
const locales: string[] = [];
/** Files stored in another encoding: how they read in each encoding that can read them. */
const encoded = new Map<
  string,
  { encoding: string | null; bom: boolean; readings: Record<string, string> }
>();
let listTruncated = false;
let held: { resolve(): void; reject(reason: string): void } | undefined;
const holds = new Set<string>();
/** What the next folder dialog answers; null is cancelling it. */
let nextFolder: string | null = null;
/** Projects another window has open: opening one here brings that window forward. */
const elsewhere = new Set<string>();
/** Pictures: the copy on disk and the committed one, either of which may be missing. */
const pictures = new Map<
  string,
  { current: ImageCopy | null; base: ImageCopy | null }
>();
/** Files that are not text: their sizes on disk and as committed (null: no such copy). */
const binaries = new Map<
  string,
  { size: number | null; baseSize: number | null }
>();
/** Files whose committed copy Git LFS keeps elsewhere, not on this machine. */
const lfsElsewhere = new Set<string>();
/** The app's own update, as the backend reports it. */
let updateStatus: UpdateStatus = { state: "idle" };
/** Each update check asked for: true when the user asked. */
const updateChecks: boolean[] = [];
/** Restarts into an update asked for, and how many were called off since. */
const restarts = { asked: 0, cancelled: 0 };
/** A right-click menu entry as the app sends it: its own commands carry a channel. */
interface MenuEntry {
  text?: string;
  /** The system's own commands, such as "Copy", and "Separator". */
  item?: string;
  enabled?: boolean;
  accelerator?: string | null;
  handler?: { onmessage(id: string): void };
}
/** Menus made, by resource id, and the one on screen. */
const menus = new Map<number, MenuEntry[]>();
let nextResource = 1;
let menuShown: MenuEntry[] | null = null;
let clipboard: string | null = null;
/** How often the open file was read in full, and how often found unchanged. */
const documentReads = { full: 0, unchanged: 0 };
let fileListings = 0;
/** How often pictures were read in full, and how often found unchanged. */
const pictureReads = { full: 0, unchanged: 0 };
/** Whether the next search waits for `finishSearch`, and the one waiting: it ends with its
 * results, or with null when a newer search or `cancel_search` stops it, as in the backend. */
let holdSearch = false;
let heldSearch: ((stopped: boolean) => void) | undefined;

/** Lets tests change the fake disk and repository and answer dialogs. */
const fixture = {
  disk: (path: string) => disk.get(path),
  setDisk: (path: string, text: string) => void disk.set(path, text),
  setBranch: (next: Partial<typeof branch>) => void Object.assign(branch, next),
  /** Reports the file list as cut short, as for a very large plain folder. */
  truncateList: () => void (listTruncated = true),
  /**
   * Stores a file in `encoding` (null: not recognised), with its text in each encoding
   * that can read it.
   */
  setEncoded: (
    path: string,
    encoding: string | null,
    readings: Record<string, string>,
    bom = false,
  ) => {
    encoded.set(path, { encoding, bom, readings });
    disk.set(path, (encoding && readings[encoding]) ?? "");
  },
  /** Sets the committed copy of a file. */
  setHead: (path: string, text: string) => void heads.set(path, text),
  /** Adds or replaces a change in the fake repository. */
  setChange: (path: string, change: Change) => void (changes[path] = change),
  /** Reports a file system change the way the Rust watcher does. */
  changed: (relist = true) => emit("workspace-changed", [root, relist]),
  fileListings: () => fileListings,
  /** The Finder asks the app to open `file` in the project at `at`, as a double click does. */
  openFile: (file: string | null, at = root) =>
    emit("open-file", { root: at, file }),
  answerConfirm: (answer: boolean) => void (confirmAnswer = answer),
  prompts: () => prompts,
  /** The text of the last confirmation the app asked for. */
  lastPrompt: () => lastPrompt,
  aheadBy: (count: number) => {
    branch.ahead = count;
    for (let i = 0; i < history.length; i++) {
      history[i].unpushed = i < count;
      history[i].refs = history[i].refs.filter((ref) => ref !== "origin/main");
    }
    history[count].refs.push("origin/main");
  },
  /** Makes switching branches refuse to overwrite the changes to `files`. */
  blockSwitch: (files: string[]) => void (blockedFiles = files),
  /** Lists the branches as if there were more than the backend reads. */
  truncateBranches: () => void (branchesTruncated = true),
  /** Deletes the folder of the worktree that has `branch` checked out, behind Git's back. */
  loseWorktree: (branch: string) => void goneFolders.add(worktrees[branch]),
  /** Languages the interface set on the backend, in order. */
  locales: () => [...locales],
  /** Commands received, without the read-only ones. */
  historyReads: () => historyReads,
  calls: () => calls.map((c) => c.command),
  lastCall: (command: string) =>
    calls.filter((c) => c.command === command).pop()?.args,
  failNext: (command: string, message: string) =>
    void failures.set(command, message),
  /** Makes the next call of `command` succeed with a warning. */
  warnNext: (command: string, message: string) =>
    void warnings.set(command, message),
  /** Asks to close the window, as the title bar button or Quit would. */
  requestClose: () => emit("tauri://close-requested"),
  /** Keeps the next call of `command` running until it is cancelled. */
  holdNext: (command: string) => void holds.add(command),
  finishHeld: () => held?.resolve(),
  /** Answers the next folder dialog with `path`. */
  chooseFolder: (path: string | null) => void (nextFolder = path),
  /** Makes `path` open in another window, as far as this one can tell. */
  openElsewhere: (path: string) => void elsewhere.add(path),
  /** Stores a picture: its copy on disk and its committed copy (null: none). */
  setImage: (
    path: string,
    current: ImageCopy | null,
    base: ImageCopy | null = null,
  ) => void pictures.set(path, { current, base }),
  pictureReads: () => ({ ...pictureReads }),
  documentReads: () => ({ ...documentReads }),
  /** Makes the committed copy of `path` one that Git LFS does not have here. */
  setLfsElsewhere: (path: string) => void lfsElsewhere.add(path),
  /** Gives the remote `count` commits that the next fetch brings in. */
  setRemoteCommits: (count: number) => void (remoteCommits = count),
  remoteChecks: () => remoteChecks,
  /** Moves the app's update along, as the backend reports to every window. */
  setUpdate: (status: UpdateStatus) => {
    updateStatus = status;
    return emit("update-status", status);
  },
  updateChecks: () => [...updateChecks],
  restarts: () => ({ ...restarts }),
  /**
   * The right-click menu on screen, null if none: labels, `-` for separators, `[Copy]` for
   * the system's own commands, and disabled items in parentheses. Shortcuts follow a tab.
   */
  menu: () =>
    menuShown?.map((entry) =>
      entry.item === "Separator"
        ? "-"
        : entry.item
          ? `[${entry.item}]`
          : (entry.enabled === false ? `(${entry.text})` : entry.text!) +
            (entry.accelerator ? "\t" + entry.accelerator : ""),
    ) ?? null,
  /** Chooses an item of the menu on screen, by its label; the menu closes. */
  chooseMenu: (label: string) => {
    const entry = menuShown?.find((each) => !each.item && each.text === label);
    if (!entry?.handler || entry.enabled === false)
      throw new Error("No such menu item: " + label);
    menuShown = null;
    entry.handler.onmessage(label);
  },
  /** Closes the menu on screen without choosing, as Escape does. */
  closeMenu: () => void (menuShown = null),
  /** What the app last put on the clipboard. */
  clipboard: () => clipboard,
  /** Keeps the next search running until `finishSearch`, or until another one starts. */
  holdSearch: () => void (holdSearch = true),
  finishSearch: () => heldSearch?.(false),
  /** Stores a file that is not text, by its sizes (null: no such copy). */
  setBinary: (
    path: string,
    size: number | null,
    baseSize: number | null = null,
  ) => void binaries.set(path, { size, baseSize }),
};
declare global {
  interface Window {
    fixture: typeof fixture;
  }
}
window.fixture = fixture;

function snapshot() {
  if (svnMode)
    return {
      branch: null,
      upstream: null,
      publication: null,
      ahead: 0,
      behind: 0,
      fetchedAt: null,
      changes: structuredClone(changes),
      workingCopy,
    };
  return gitMissing
    ? {
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        publication: null,
        changes: {},
      }
    : { ...branch, changes: structuredClone(changes) };
}

async function operation(command: string, effect: () => void) {
  const failure = failures.get(command);
  failures.delete(command);
  if (failure) throw failure;
  if (holds.delete(command))
    await new Promise<void>((resolve, reject) => (held = { resolve, reject }));
  effect();
  const warning = warnings.get(command) ?? null;
  warnings.delete(command);
  return warning;
}

/** A file and its committed copy, as the backend reads them. */
function readFixtureDocument(input: Record<string, unknown>) {
  const path = input.path as string;
  const binary = binaries.get(path);
  if (binary)
    return {
      text: null,
      base: null,
      exists: binary.size !== null,
      binary: true,
      tooLarge: false,
      directory: false,
      encoding: null,
      bom: false,
      size: binary.size,
      baseSize: input.basePath ? binary.baseSize : null,
    };
  const stored = encoded.get(path);
  if (stored) {
    const encoding = (input.encoding as string | null) ?? stored.encoding;
    const text = encoding === null ? undefined : stored.readings[encoding];
    if (encoding !== null && text === undefined)
      throw `这个文件不是有效的 ${encoding} 文本，没有改用这个编码打开`;
    return {
      text: text ?? null,
      base: text !== undefined && input.basePath ? text : null,
      exists: true,
      binary: text === undefined,
      tooLarge: false,
      directory: false,
      encoding,
      bom: encoding === stored.encoding && stored.bom,
    };
  }
  if (changes[path]?.status === "N")
    return {
      text: null,
      base: null,
      exists: true,
      binary: false,
      tooLarge: false,
      directory: true,
    };
  const text = disk.get(path);
  // Deleted, or never there: the backend reports both as missing.
  if (text === undefined && (removed.has(path) || !head(path)))
    return {
      text: null,
      base: input.basePath ? head(path) : null,
      exists: false,
      binary: false,
      tooLarge: false,
    };
  if (text === undefined) throw new Error("Unknown fixture file: " + path);
  if (tooLarge.has(path))
    return {
      text: null,
      base: null,
      exists: true,
      binary: false,
      tooLarge: true,
    };
  return {
    text,
    base: input.basePath ? head(path) : null,
    exists: true,
    binary: false,
    tooLarge: false,
    encoding: "UTF-8",
    bom: false,
  };
}

/**
 * Searches the fake disk as the backend searches the project: in path order, line by line,
 * at most 100 lines a file and `SEARCH_LIMIT` in all. Lines aren't cut here.
 */
function searchDisk(query: SearchQuery): SearchResults {
  const source = query.regex
    ? query.pattern
    : query.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = query.wholeWord
    ? `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
    : source;
  let matcher: RegExp;
  try {
    matcher = new RegExp(body, query.caseSensitive ? "gu" : "giu");
  } catch {
    throw "正则表达式有误：unclosed group";
  }
  const files: SearchFile[] = [];
  let listed = 0;
  let matches = 0;
  let truncated = false;
  for (const path of [...disk.keys()].sort()) {
    if (removed.has(path) || binaries.has(path) || tooLarge.has(path)) continue;
    if (listed >= SEARCH_LIMIT) {
      truncated = true;
      break;
    }
    const file: SearchFile = { path, lines: [], more: 0, matches: 0 };
    disk
      .get(path)!
      .split("\n")
      .forEach((raw, index) => {
        const line = raw.replace(/\r$/, "");
        const ranges = [...line.matchAll(matcher)]
          .filter((match) => match[0])
          .map((match): [number, number] => [
            match.index,
            match.index + match[0].length,
          ]);
        if (!ranges.length) return;
        file.matches += ranges.length;
        if (file.lines.length === 100 || listed === SEARCH_LIMIT) {
          file.more++;
          return;
        }
        const indent = Math.min(
          line.length - line.trimStart().length,
          ranges[0][0],
        );
        file.lines.push({
          number: index + 1,
          text: line.slice(indent),
          ranges: ranges.map(([from, to]) => [from - indent, to - indent]),
          cutStart: false,
          cutEnd: false,
          from: ranges[0][0],
          to: ranges[0][1],
        });
        listed++;
      });
    if (!file.matches) continue;
    if (file.more && listed === SEARCH_LIMIT) truncated = true;
    matches += file.matches;
    files.push(file);
  }
  return {
    files,
    matches,
    truncated,
    filesTruncated: listTruncated,
    skipped: 0,
  };
}

// A terminal read stays pending until the shell has output. Keep bytes intact,
// including a multi-byte character split between two reads.
let terminalId = 0;
let terminalRead: ((bytes: Uint8Array) => void) | undefined;
let output: Uint8Array[] = [];
function emitTerminal(bytes: Uint8Array) {
  const resolve = terminalRead;
  terminalRead = undefined;
  if (resolve) resolve(bytes);
  else output.push(bytes);
}

mockWindows("main");
mockIPC(
  (command, args) => {
    const input = args as Record<string, unknown>;
    const path = input.path as string;
    if (
      !/^(read_|list_|open_project|window_start|check_upstream|default_app_status|plugin:event|plugin:app|plugin:menu|plugin:resources|system_locale|set_locale|update_status|check_for_updates|restart_to_update|cancel_restart)/.test(
        command,
      )
    )
      calls.push({ command, args: input });
    switch (command) {
      case "open_terminal": {
        const prompt = new TextEncoder().encode("\x1b[32m行间\x1b[0m $ ");
        output = [prompt.slice(0, 6), prompt.slice(6)];
        return { id: ++terminalId, shell: "sh" };
      }
      case "read_terminal":
        return (
          output.shift() ??
          new Promise<Uint8Array>((resolve) => {
            terminalRead = resolve;
          })
        );
      case "write_terminal":
        emitTerminal(
          new TextEncoder().encode(
            input.data === "\x04" ? "" : String(input.data),
          ),
        );
        return null;
      case "resize_terminal":
        return null;
      case "close_terminal":
        if (terminalRead) emitTerminal(new Uint8Array());
        return null;
      case "get_model_settings":
        return operation(command, () => {}).then(() => modelSettings);
      case "save_model_settings": {
        modelSettings = input.settings as ModelSettings;
        return modelSettings;
      }
      case "clear_model_settings":
        modelSettings = null;
        return null;
      case "generate_commit_message": {
        return operation(command, () => {}).then(() => "调整所选文件");
      }
      case "window_start":
        // `?finder=`: the Finder opens a file of the project in this window as soon as its
        // page has started, as when a file is double-clicked while the window opens.
        if (options.has("finder"))
          void emit("open-file", { root, file: options.get("finder") });
        // `?second` is a window other than the first; `?open=` one opened on a project,
        // and `&file=` a file to show in it, as when the Finder starts the app for a file.
        return {
          main: !options.has("second") && !options.has("open"),
          open: options.get("open"),
          file: options.get("file"),
        };
      case "default_app_status":
        return defaultAppStatus();
      case "make_default_app":
        if (failures.has(command)) {
          const message = failures.get(command);
          failures.delete(command);
          throw message;
        }
        for (const extension of defaultAppExtensions)
          if (!defaultApps.has(extension))
            defaultApps.set(extension, "/Applications/TextEdit.app");
        return defaultAppStatus();
      case "restore_default_apps":
        defaultApps.clear();
        return defaultAppStatus();
      case "new_window":
      case "reveal_file":
      case "open_link":
      case "open_in_editor":
        return null;
      case "list_editors":
        // `?no-editors`: a machine without a supported code editor.
        return options.has("no-editors")
          ? []
          : [
              { id: "vscode", name: "Visual Studio Code" },
              { id: "zed", name: "Zed" },
            ];
      case "plugin:dialog|open": {
        const folder = nextFolder;
        nextFolder = null;
        return folder;
      }
      case "open_project":
        if (elsewhere.has(path)) return null;
        if (path.startsWith("/missing/"))
          throw "无法打开文件夹：没有这个文件夹";
        if (path !== root)
          return {
            root: path,
            name: path.slice(path.lastIndexOf("/") + 1),
            vcs: "git",
            warning: null,
          };
        if (svnMode)
          return { root, name: "Fixture", vcs: "svn", warning: null };
        return gitMissing
          ? {
              root,
              name: "Fixture",
              vcs: null,
              warning: "未找到 Git，已按普通文件夹打开。",
            }
          : { root, name: "Fixture", vcs: "git", warning: null };
      case "read_changes":
        return snapshot();
      case "read_images": {
        const entry = pictures.get(path) ?? { current: null, base: null };
        const base = input.basePath ? entry.base : null;
        const stamp = JSON.stringify([entry.current, base]);
        if (input.known === stamp) {
          pictureReads.unchanged++;
          return { stamp, unchanged: true, current: null, base: null };
        }
        pictureReads.full++;
        return { stamp, unchanged: false, current: entry.current, base };
      }
      case "list_files":
        fileListings++;
        // Like the backend, a repository's tracked files only: the interface adds the
        // untracked ones from the changes.
        return operation(command, () => {}).then(() => ({
          paths: [...disk.keys()].filter(
            (path) =>
              gitMissing ||
              (changes[path]?.status !== "A" && changes[path]?.status !== "N"),
          ),
          truncated: listTruncated,
          svnRoots: options.has("children") ? ["child"] : [],
        }));
      case "search_files": {
        // A newer search stops the one before.
        heldSearch?.(true);
        const failure = failures.get(command);
        failures.delete(command);
        if (failure) throw failure;
        const query = input.query as SearchQuery;
        if (!holdSearch) return searchDisk(query);
        holdSearch = false;
        // Found now, so that finishing it later costs only what the interface does.
        const results = searchDisk(query);
        return new Promise((resolve) => {
          heldSearch = (stopped) => {
            heldSearch = undefined;
            resolve(stopped ? null : results);
          };
        });
      }
      case "cancel_search":
        heldSearch?.(true);
        return null;
      case "read_diff_page": {
        const req = input.request as Parameters<
          typeof import("../src/api").api.readDiffPage
        >[1];
        if (req.id !== (req.history ? 2 : 1)) throw "wrong comparison";
        return operation(command, () => {}).then(() =>
          diffPage(req.start, req.query, req.major, req.expanded),
        );
      }
      case "read_document": {
        if (options.has("paged") && path === bundle) return paged(1);
        const read: Partial<FileData> = readFixtureDocument(input);
        if (lfsElsewhere.has(input.path as string))
          Object.assign(read, { base: null, baseSize: 42, lfs: true });
        // The backend stamps each read; an unchanged file is not sent again.
        const stamp = JSON.stringify([read, input.basePath, input.encoding]);
        if (input.known === stamp) {
          documentReads.unchanged++;
          return { stamp, unchanged: true, exists: false, text: null };
        }
        documentReads.full++;
        return operation(command, () => {}).then(() => ({
          ...read,
          stamp,
          unchanged: false,
        }));
      }
      case "save_document": {
        if (disk.get(path) !== input.before)
          throw "磁盘上的文件已变化。请先复制需要保留的编辑，再重新载入文件。";
        disk.set(path, input.after as string);
        const target = (input.saveAs ?? input.stored) as {
          encoding: string;
          bom: boolean;
        };
        if (encoded.has(path))
          encoded.set(path, {
            ...target,
            readings: { [target.encoding]: input.after as string },
          });
        return null;
      }
      case "create_file":
        return operation(command, () => {
          const taken =
            disk.has(path) ||
            [...disk.keys()].some((file) => file.startsWith(path + "/"));
          if (taken) throw `已经有名为“${path}”的文件或文件夹`;
          const above = path
            .split("/")
            .slice(0, -1)
            .map((_, i, parts) => parts.slice(0, i + 1).join("/"))
            .find((folder) => disk.has(folder));
          if (above) throw `“${above}”是文件，不是文件夹`;
          disk.set(path, "");
          removed.delete(path);
          if (!gitMissing) changes[path] = { status: "A", oldPath: null };
        });
      case "commit_changes":
        return operation(command, () => {
          for (const committed of input.paths as string[])
            delete changes[committed];
          branch.ahead++;
          const top = history[0];
          history.unshift({
            ...top,
            hash: hashOf(5000 + history.length),
            short: hashOf(5000 + history.length).slice(-7),
            parents: [top.hash],
            time: Math.floor(Date.now() / 1000),
            subject: (input.message as string).split("\n")[0],
            refs: ["main"],
          });
          top.refs = [];
        });
      case "list_branches": {
        const local = [
          {
            name: "main",
            upstream: "origin/main",
            ahead: branch.ahead,
            behind: branch.behind,
            gone: false,
          },
          ...otherBranches,
        ].map((entry, i) => ({
          ...entry,
          time: now() - (i + 1) * 5 * hour,
          subject: `Work on ${entry.name}`,
          left: leftOn.has(entry.name),
          worktree: worktrees[entry.name] ?? null,
          worktreeMissing: goneFolders.has(worktrees[entry.name]),
        }));
        return {
          current: branch.branch,
          local,
          remote: remoteBranches.map((name, i) => ({
            name,
            upstream: null,
            ahead: 0,
            behind: 0,
            gone: false,
            time: now() - (i + 1) * 24 * hour,
            subject: `Latest on ${name}`,
            left: false,
            worktree: null,
            worktreeMissing: false,
          })),
          truncated: branchesTruncated,
        };
      }
      case "switch_branch": {
        const target = input.target as { kind: string; name: string };
        if (blockedFiles && !input.leave)
          return operation(command, () => {}).then(() => ({
            kind: "blocked",
            branch: branch.branch,
            files: blockedFiles,
          }));
        return operation(command, () => {
          if (input.leave) {
            leftOn.set(branch.branch!, { ...changes });
            for (const path of Object.keys(changes)) delete changes[path];
            blockedFiles = null;
          }
          const name =
            target.kind === "remote"
              ? target.name.slice(target.name.indexOf("/") + 1)
              : target.name;
          if (target.kind !== "local" && name !== "main")
            otherBranches.push({
              name,
              upstream: target.kind === "remote" ? target.name : "",
              ahead: 0,
              behind: 0,
              gone: false,
            });
          branch.branch = name;
          const left = leftOn.get(name);
          if (target.kind === "local" && left) {
            Object.assign(changes, left);
            leftOn.delete(name);
          }
        }).then((kept) => ({ kind: "done", kept }));
      }
      case "prune_worktrees":
        return operation(command, () => {
          for (const [name, folder] of Object.entries(worktrees))
            if (goneFolders.has(folder)) delete worktrees[name];
        });
      case "read_properties":
        return {
          current: structuredClone(currentProps),
          base: structuredClone(originalProps),
        };
      case "set_property":
        return operation(command, () => {
          const edit = input.edit as { name: string; value: string | null };
          if (edit.value === null) delete currentProps[edit.name];
          else currentProps[edit.name] = { value: edit.value, binary: false };
          const key = path + "/";
          if (JSON.stringify(currentProps) === JSON.stringify(originalProps))
            delete changes[key];
          else changes[key] = { status: "M", oldPath: null };
        });
      case "read_conflict":
        return {
          stamp: "version1",
          tree: null,
          property: false,
          text: true,
          report: null,
          mine: "local\nshared\nleft\n",
          theirs: "incoming\nshared\nright\n",
          base: "old\nshared\nend\n",
          working:
            "<<<<<<< .mine\nlocal\n||||||| .r1\nold\n=======\nincoming\n>>>>>>> .r2\nshared\n<<<<<<< .mine\nleft\n=======\nright\n>>>>>>> .r2\n",
        };
      case "resolve_conflict":
        return operation(command, () => {
          const merged = input.resolution as {
            choice: string;
            result?: string;
          };
          if (merged.result) disk.set(path, merged.result);
          changes[path] = { status: "M", oldPath: null };
        });
      case "read_log": {
        historyReads.pages.push((input.before as string) ?? null);
        const skip =
          svnMode && input.before
            ? history.findIndex((item) => item.hash === input.before) + 1
            : (input.skip as number);
        const limit = input.limit as number;
        return {
          commits: structuredClone(history.slice(skip, skip + limit)),
          more: skip + limit < history.length,
        };
      }
      case "read_commit": {
        const commit = history.find((entry) => entry.hash === input.hash);
        if (!commit) throw "读取提交失败：没有这个提交";
        const root = !commit.parents.length;
        return {
          message: `${commit.subject}\n\nWhy ${commit.subject.toLowerCase()}.`,
          parent: commit.parents[0] ?? null,
          files: root
            ? [{ path: "README.md", oldPath: null, status: "A" }]
            : commitFiles,
        };
      }
      case "read_commit_document":
        historyReads.documents++;
        return commitDocument(input.file as CommitPath);
      case "read_commit_images":
        return {
          stamp: (input.file as CommitPath).hash,
          unchanged: false,
          current: BLUE,
          base: RED,
        };
      case "push_branch":
        return operation(command, () => {
          if (
            !branch.upstream &&
            branch.publication &&
            "remote" in branch.publication
          ) {
            branch.upstream = branch.publication.remote + "/" + branch.branch;
            branch.publication = null;
          }
          branch.ahead = 0;
          for (const commit of history) {
            commit.unpushed = false;
            commit.refs = commit.refs.filter((ref) => ref !== branch.upstream);
          }
          if (branch.upstream) history[0].refs.push(branch.upstream);
        });
      case "check_upstream":
        remoteChecks++;
        return operation(command, () => {}).then(
          () => remoteCommits !== null && remoteCommits !== branch.behind,
        );
      case "fetch_remote":
        return operation(command, () => {
          if (remoteCommits !== null) branch.behind = remoteCommits;
          branch.fetchedAt = Date.now();
        });
      case "pull_branch":
        return operation(command, () => {
          remoteCommits = null;
          branch.behind = 0;
          branch.fetchedAt = Date.now();
        });
      case "update_working_copy":
        return operation(command, () => void (workingCopy.revision += 1));
      case "discard_changes":
        return operation(command, () => {
          for (const path of input.paths as string[]) {
            const base = head(path);
            if (base === null) {
              disk.delete(path);
              removed.add(path);
            } else disk.set(path, base);
            delete changes[path];
          }
        });
      case "cancel_operation":
        held?.reject("操作已取消");
        held = undefined;
        return null;
      case "plugin:window|destroy":
        return null;
      case "plugin:menu|new": {
        const rid = nextResource++;
        const options = input.options as { items?: MenuEntry[] };
        menus.set(rid, options.items ?? []);
        return [rid, `menu-${rid}`];
      }
      case "plugin:menu|popup":
        menuShown = menus.get(input.rid as number) ?? null;
        return null;
      case "plugin:resources|close":
        menus.delete(input.rid as number);
        return null;
      case "plugin:clipboard-manager|write_text":
        clipboard = input.text as string;
        return null;
      case "plugin:app|version":
        return "0.1.6";
      case "system_locale":
        return systemLocale;
      case "update_status":
        return updateStatus;
      case "check_for_updates":
        updateChecks.push(input.manual as boolean);
        return null;
      case "restart_to_update":
        restarts.asked++;
        return emit("tauri://close-requested");
      case "cancel_restart":
        restarts.cancelled++;
        return null;
      case "set_locale":
        locales.push(input.locale as string);
        return null;
      case "plugin:dialog|message": {
        prompts++;
        lastPrompt = input.message as string;
        const [ok, cancel] = (
          input.buttons as { OkCancelCustom: [string, string] }
        ).OkCancelCustom;
        return confirmAnswer ? ok : cancel;
      }
      default:
        throw new Error("Unexpected IPC command: " + command);
    }
  },
  { shouldMockEvents: true },
);
localStorage.setItem("interline.project", root);
await import("../src/main");
