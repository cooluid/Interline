import type { Message, zh } from "./zh-CN";

const plural = (count: string | number, one: string, many: string) =>
  `${count} ${Number(count) === 1 ? one : many}`;

export const en: Record<keyof typeof zh, Message> = {
  // Title bar and document
  "open.label": "Open Project",
  "open.title": "Open Project ({key})",
  "open.dialogTitle": "Open Project Folder",
  "save.label": "Save",
  "save.title": "Save ({key})",
  "view.modes": "File view",
  "view.diff": "Changes",
  "view.edit": "File",
  "discard.changes": "Discard Changes",
  "discard.restore": "Restore File",
  "discard.deleteNew": "Delete New File",

  // Sidebar
  "sidebar.resize": "Resize the sidebar (double-click to reset)",
  "sidebar.hide": "Hide Sidebar ({key})",
  "sidebar.show": "Show Sidebar ({key})",
  "project.none": "No Project",
  "project.menu": "Projects",
  "project.switch": "Recent projects and windows",
  "recent.heading": "Recent",
  "recent.newWindow": "Open “{name}” in New Window",
  "menu.openFolder": "Open Project…",
  "menu.openInNewWindow": "Open Project in New Window…",
  "menu.newWindow": "New Window",
  "settings.button": "Settings",
  "settings.buttonTitle": "Settings ({key})",
  "scope.label": "Show",
  "scope.changes": "Changes",
  "scope.files": "All Files",
  "changesView.tree": "View as Tree",
  "changesView.list": "View as List",
  "tree.label": "Project files",
  "tree.truncated": "Too many files: only the first {count} are listed.",
  "tree.noChanges": "No changes to review",
  "tree.noFiles": "No files to browse",
  "tree.include": "Include {path} in the commit",
  "tree.refuse.conflict":
    "Has unresolved conflicts. Resolve them in a terminal before committing.",
  "tree.refuse.nested":
    "Another Git repository; it is not committed with this project",
  "tree.refuse.none": "Nothing here can be committed",
  "change.A": "Added",
  "change.M": "Modified",
  "change.D": "Deleted",
  "change.R": "Renamed",
  "change.U": "Conflict",
  "change.N": "Nested repository",

  // Commit panel
  "commit.selected": "{chosen} of {total} selected",
  "commit.label": "Commit message",
  "commit.placeholder": "Commit message ({key} to commit)",
  "commit.button": "Commit",
  "commit.files": ({ count }) => `Commit ${plural(count, "File", "Files")}`,
  "assistant.generate": "Generate",
  "assistant.generating": "Generating…",
  "suggestion.dismiss": "Dismiss",
  "suggestion.apply": "Replace",

  // Branch bar
  "branch.local": "Local workspace",
  "branch.folder": "Local folder",
  "branch.detached": "No branch",
  "branch.detachedHint": "Check out or create a branch to pull or push",
  diverged: "Diverged",
  "diverged.hint": "Merge or rebase in a terminal first",
  "diverged.detail":
    "Diverged from {upstream} ({ahead} ahead, {behind} behind). Merge or rebase in a terminal first.",
  cancel: "Cancel",
  pull: "Pull",
  push: "Push",
  publish: "Publish Branch",
  "pull.needsBranch": "Pull: check out or create a branch first",
  "push.needsBranch": "Push: check out or create a branch first",
  "pull.prefixed": "Pull: {detail}",
  "push.prefixed": "Push: {detail}",
  "pull.needsUpstream": "Pull: set an upstream for this branch first",
  "publish.blocked": "Publish branch: {reason}",
  "publish.to": "Publish {branch} to {remote}",
  "pull.from": "Pull from {upstream}",
  "pull.fromBehind": ({ upstream, count }) =>
    `Pull from ${upstream} (${plural(count, "new commit", "new commits")} at the last fetch)`,
  "push.to": ({ upstream, count }) =>
    `Push ${plural(count, "commit", "commits")} to ${upstream}`,
  "push.nothing": "Push: no commits to push",

  // Main area
  "welcome.text": "Open a local folder to review changes or edit files.",
  "empty.choose": "Choose a File",
  "empty.chooseDetail":
    "Open a file from the tree, or press {key} to find one by name.",
  "empty.clean": "No Changes",
  "empty.cleanDetail": "Changes show up here once files are saved.",
  browse: "Browse All Files",
  "conflict.text": "The file changed on disk. Your edits are kept.",
  "conflict.reload": "Reload",
  "note.nested":
    "This is another Git repository and is not committed with this project. Add it as a submodule in a terminal, or commit in its own repository.",
  "note.directory":
    "This is a folder, such as a submodule, with no text to show.",
  "note.tooLarge":
    "This file is larger than {size} MB and is not shown, to keep the app responsive.",
  "note.binary":
    "This file is binary, or its encoding is not recognised. If it is text, reopen it with another encoding from the menu at the bottom right.",
  "error.close": "Dismiss",
  fold: "Fold",
  unfold: "Unfold",

  // Status bar
  "status.ready": "Ready",
  "status.cancelling": "Cancelling…",
  "status.loading": "Loading…",
  "status.saving": "Saving…",
  "status.conflict": "Changed on disk",
  "status.unsaved": "Unsaved",
  "status.saved": "Saved",
  "status.deleted": "Deleted",
  "status.watching": "Watching for changes",
  "status.cursor": "Ln {line}, Col {column}",
  "status.selections": ({ count }) =>
    ` (${plural(count, "selection", "selections")})`,
  "encoding.label": "File encoding",
  "encoding.unknown": "Unknown encoding",
  "encoding.title":
    "File encoding. Reopen with another encoding, or convert and save.",
  "encoding.unknownTitle":
    "Encoding not recognised. Reopen with another encoding.",
  "encoding.reopen": "Reopen with Encoding",
  "encoding.convert": "Save with Encoding",
  "encoding.gbk": "GBK (Simplified Chinese)",
  "encoding.gb18030": "GB18030 (Simplified Chinese)",
  "encoding.big5": "Big5 (Traditional Chinese)",
  "encoding.shiftJis": "Shift_JIS (Japanese)",
  "encoding.eucJp": "EUC-JP (Japanese)",
  "encoding.eucKr": "EUC-KR (Korean)",
  "encoding.windows1252": "Windows-1252 (Western)",
  "encoding.windows1251": "Windows-1251 (Cyrillic)",

  // Quick open
  "quickOpen.title": "Go to File",
  "quickOpen.placeholder": "Search files by name",
  "quickOpen.results": "Matching files",
  "quickOpen.loading": "Reading the file list…",
  "quickOpen.none": "No matching files",
  "quickOpen.hint": "Type a file name",
  "quickOpen.truncated": "Too many files: only the first {count} are searched.",
  "quickOpen.failed": "Could not read the file list: {error}",

  // Git operations
  "operation.commit": "Committing…",
  "operation.push": "Pushing…",
  "operation.pull": "Pulling…",
  "operation.discard": "Discarding…",
  "closeBlocked.commit":
    "A commit is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.push":
    "A push is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.pull":
    "A pull is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.discard":
    "Changes are being discarded. Wait for it to finish before closing the window.",
  "draft.commit.question": "“{name}” has unsaved edits. Save them and commit?",
  "draft.commit.ok": "Save and Commit",
  "draft.generate.question":
    "“{name}” has unsaved edits. Save them and generate a message?",
  "draft.generate.ok": "Save and Generate",
  "discard.restore.question": "Restore the deleted file “{name}”?",
  "discard.restore.ok": "Restore",
  "discard.deleteNew.question":
    "Delete the new file “{name}”? It moves to the {trash}.",
  "discard.deleteNew.ok": "Delete",
  "discard.changes.question":
    "Discard the changes to “{name}”? The current file moves to the {trash}.",
  "discard.draftLost": " Unsaved edits are lost too.",
  "trash.mac": "Trash",
  "trash.other": "Recycle Bin",
  "confirm.discardDraft": "Discard unsaved edits to “{name}”?",
  "confirm.discardDraft.ok": "Discard Edits",
  "confirm.discardDraft.cancel": "Keep Editing",

  // Settings
  "settings.title": "Settings",
  "settings.close": "Close",
  "settings.general": "General",
  "settings.appearance": "Appearance",
  "settings.editor": "Editor",
  "settings.model": "Commit Messages",
  "settings.about": "About",
  "settings.language": "Language",
  "settings.language.system": "System",
  "settings.language.hint": "Also sets the language of menus and Git messages.",
  "settings.theme": "Theme",
  "settings.theme.system": "System",
  "settings.theme.light": "Light",
  "settings.theme.dark": "Dark",
  "settings.palette": "Colors",
  "settings.palette.paper": "Paper",
  "settings.palette.slate": "Slate",
  "settings.palette.contrast": "High Contrast",
  "settings.fontSize": "Editor font size",
  "settings.wrap": "Word wrap",
  "settings.wrap.hint": "Toggle with {key}",
  "settings.tabSize": "Tab size",
  "settings.tabSize.hint":
    "How many columns a tab takes. New indentation follows the file (tabs or spaces); files without indentation use this many spaces.",
  "settings.about.version": "Version {version}",
  "settings.about.summary":
    "A desktop app for reviewing local changes, editing text, and committing and pushing.",
  "settings.about.credits": "Built with Tauri and CodeMirror · MIT License",
  "settings.model.heading": "Commit Message Model",
  "model.provider": "Provider",
  "model.custom": "Custom compatible API",
  "model.base": "API base URL",
  "model.name": "Model",
  "model.key": "API key",
  "model.remove": "Remove",
  "model.save": "Save",
  "model.saveAndGenerate": "Save and Generate",
  "model.keyKept": "Saved · leave empty to keep",
  "model.keyNeeded": "API key for this service",
  "model.notice":
    "When you generate, the on-disk diff of the selected files is sent to {base}. The API key is kept in the system keychain.",
  "model.noticeNoBase": "the service address you enter",
  "model.loading": "Reading the model settings…",
};
