import {
  createElement,
  FolderOpen,
  Folders,
  GitBranch,
  ListTree,
  FileDiff,
  CodeXml,
  Save,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  FileText,
  Braces,
  Code,
  Box,
  Network,
  Settings,
  List,
  PanelLeft,
  AppWindow,
  AppWindowPlus,
  Image,
  EighthNotes,
  Minus,
  Plus,
  Film,
  FileType,
  FileArchive,
  FileTerminal,
  SquareTerminal,
  Keyboard,
  TextAlignStart,
  Eraser,
  FileDatabase,
  File,
  Files,
  BookOpen,
  RefreshCw,
  History,
  Check,
  GitBranchPlus,
  ArrowDownToLine,
  ArrowUpFromLine,
  Undo2,
  Settings2,
  Sparkles,
  CircleArrowUp,
  SquareArrowOutUpRight,
  SlidersHorizontal,
  Palette,
  Info,
  X,
  Search,
  CaseSensitive,
  WholeWord,
  Regex,
  type IconNode,
} from "lucide";

const icons = {
  "folder-open": FolderOpen,
  folders: Folders,
  branch: GitBranch,
  tree: ListTree,
  diff: FileDiff,
  code: CodeXml,
  save: Save,
  "arrow-right": ArrowRight,
  down: ChevronDown,
  right: ChevronRight,
  folder: FolderClosed,
  text: FileText,
  braces: Braces,
  script: Code,
  json: Braces,
  config: Settings,
  resource: Box,
  scene: Network,
  list: List,
  panel: PanelLeft,
  window: AppWindow,
  image: Image,
  audio: EighthNotes,
  minus: Minus,
  plus: Plus,
  video: Film,
  font: FileType,
  archive: FileArchive,
  program: FileTerminal,
  terminal: SquareTerminal,
  keyboard: Keyboard,
  format: TextAlignStart,
  clear: Eraser,
  database: FileDatabase,
  file: File,
  files: Files,
  preview: BookOpen,
  fetch: RefreshCw,
  history: History,
  check: Check,
  "new-branch": GitBranchPlus,
  "new-window": AppWindowPlus,
  pull: ArrowDownToLine,
  push: ArrowUpFromLine,
  discard: Undo2,
  settings: Settings2,
  generate: Sparkles,
  update: CircleArrowUp,
  external: SquareArrowOutUpRight,
  sliders: SlidersHorizontal,
  palette: Palette,
  info: Info,
  close: X,
  search: Search,
  case: CaseSensitive,
  word: WholeWord,
  regex: Regex,
} satisfies Record<string, IconNode>;
export type IconName = keyof typeof icons;

export function icon(name: IconName) {
  return createElement(icons[name], {
    class: "icon-" + name,
    width: "16",
    height: "16",
    "stroke-width": "1.65",
    "aria-hidden": "true",
  });
}

export function iconsInPage() {
  document.querySelectorAll<HTMLElement>("[data-icon]").forEach((node) => {
    const name = node.dataset.icon!;
    if (!(name in icons)) throw new Error("Unknown icon: " + name);
    node.replaceWith(icon(name as IconName));
  });
}

export function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error("Missing element #" + id);
  return node as T;
}

export function button(id: string) {
  return el<HTMLButtonElement>(id);
}
