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
  "view.image": "Image",
  "view.preview": "Preview",
  "discard.changes": "Discard Changes",
  "discard.restore": "Restore File",
  "discard.deleteNew": "Delete New File",
  "editor.open": "Open in {name} ({key})",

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
  "scope.history": "History",
  "scope.search": "Search",
  "time.justNow": "just now",
  "large.title": "Paged diff · Read only",
  "large.count": "{count} segments",
  "large.find": "Filter segments and context",
  "large.major": "Large edits",
  "large.majorHint":
    "Show segments with at least 128 changed bytes on either side",
  "large.expand": "More context",
  "large.prev": "Previous page",
  "large.next": "Next page",
  "large.jump": "Go to page",
  "large.position": "Browse diff pages",
  "large.none": "No matching segments",
  "large.same": "The two versions are identical",
  "large.offset": "UTF-8 byte offset, starting at 0",
  "history.label": "Commit history",
  "history.empty": "No commits yet",
  "history.loading": "Reading the history…",
  "history.unpushed": "Not pushed yet",
  "history.parent": "Parent",
  "history.merge": "A merge: compared with its first parent",
  "history.files": ({ count }) => `${plural(count, "file", "files")} changed`,
  "history.filesLabel": "Files in the commit",
  "history.choose": "Choose a commit to see its changes",
  "history.noFiles": "This commit changes no files",
  "history.status": "History",
  "info.inCommit.deleted": "This commit deleted it.",
  "changesView.tree": "View as Tree",
  "changesView.list": "View as List",
  "tree.label": "Project files",
  "tree.truncated": "Too many files: only the first {count} are listed.",
  "tree.noChanges": "No changes to review",
  "tree.loading": "Reading the file list…",
  "tree.noFiles": "No files to browse",
  "tree.include": "Include {path} in the commit",
  "tree.refuse.conflict":
    "Has unresolved conflicts. Resolve them in a terminal before committing.",
  "tree.refuse.nested":
    "Another Git repository; it is not committed with this project",
  "tree.refuse.nested.svn":
    "Another working copy or an external; it is not committed with this project",
  "history.previous": "Compared with",
  "operation.property": "Editing properties…",
  "operation.resolve": "Resolving conflict…",
  "closeBlocked.property":
    "Wait for the property edit to finish before closing.",
  "closeBlocked.resolve":
    "Wait for conflict resolution to finish before closing.",
  "draft.resolve.question": "Save edits to “{name}” before resolving?",
  "draft.resolve.ok": "Save and Continue",
  "svn.openChild": "Open SVN Working Copy in New Window",
  "svn.folderHint": "Right-click to open this SVN working copy separately.",
  "svn.properties": "Directory Properties",
  "svn.folder": "Project-relative path",
  "svn.load": "Load",
  "svn.name": "Property name",
  "svn.base": "Original · BASE",
  "svn.localValue": "Working copy",
  "svn.add": "＋ New Property",
  "svn.delete": "Delete Property",
  "svn.restore": "Restore Original",
  "svn.apply": "Save to Working Copy",
  "svn.note": "Select the directory in Changes to commit saved properties.",
  "svn.missing": "Not set",
  "svn.binary": "Binary properties are read-only.",
  "svn.duplicate": "This property already exists. Select it on the left.",
  "svn.revertQuestion":
    "Discard property edits on “{path}”? Files inside will stay unchanged.",
  "svn.revertMany":
    "This restores properties on {count} folders without reverting their contents.",
  "svn.conflict": "Resolve this SVN conflict before committing.",
  "svn.resolve": "Resolve Conflict",
  "svn.mine": "Local · compared with base",
  "svn.theirs": "Incoming · compared with base",
  "svn.result": "Merge result",
  "svn.method": "Resolution",
  "svn.useMine": "Use Local",
  "svn.useTheirs": "Use Incoming",
  "svn.both": "Keep Both",
  "svn.next": "Next · {count} left",
  "svn.merge": "Save merged result",
  "svn.fullMine": "Use entire local version",
  "svn.fullTheirs": "Use entire incoming version",
  "svn.working": "Keep current working copy",
  "svn.confirm": "Mark Resolved",
  "svn.unmerged": "Remove the remaining conflict markers first.",
  "svn.warning": "Replaces the entire conflicted item, including merged edits.",
  "svn.resolved": "Review the result in Changes before committing.",
  "svn.nontext":
    "No text comparison is available. Choose which version to keep.",
  "svn.tree":
    "Tree conflict · {operation} / {action} / {reason}. Check the structure on disk before marking it resolved.",
  "svn.propsConflict":
    "Property conflict. Keeping the working copy accepts its current properties.",
  "svn.drop": "Discard unsaved edits in this dialog?",
  "svn.dropOK": "Discard Edits",
  "svn.loading": "Loading…",
  "svn.items": "Commit {count} Items to Server",
  "tree.unversionedTruncated":
    "Too many changes to list all unversioned files.",
  "tree.group":
    "Versioned files in “{folder}” are committed or discarded together.",
  "tree.refuse.none": "Nothing here can be committed",
  "tree.newFile": "New file name",
  "newFile.emptyPart": "Put a name before and after each /",
  "newFile.dots": "“.” and “..” can't be used as names",
  "newFile.git": "Files can't be created inside the .git folder",
  "newFile.fileExists": "A file named “{name}” already exists",
  "newFile.folderExists": "A folder named “{name}” already exists",
  "newFile.notFolder": "“{name}” is a file, not a folder",
  "change.A": "Added",
  "change.M": "Modified",
  "change.D": "Deleted",
  "change.R": "Renamed",
  "change.U": "Conflict",
  "change.N": "Nested repository",
  "change.unversioned": "Unversioned",
  "change.unversionedHint":
    "Not under version control yet. Select it to add it to version control (svn add) as it is committed",

  // Commit panel
  "commit.selected": "{chosen} of {total} selected",
  "commit.label": "Commit message",
  "commit.placeholder": "Commit message ({key} to commit)",
  "commit.button": "Commit",
  "commit.server": ({ count }) =>
    `Commit ${plural(count, "File", "Files")} to Server`,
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
  fetch: "Fetch",
  "fetch.title": "Fetch from the remote ({when})",
  "fetch.last": "last fetched {time}",
  "fetch.never": "never fetched",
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
  update: "Update",
  "update.title": "Update the working copy from the server (svn update)",
  "workingCopy.title": "SVN working copy: {url}\nRevision r{revision}",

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
  "note.nested.svn":
    "This is another working copy or an external (svn:externals) and is not committed with this project. Commit in its own working copy when you need to.",
  "note.directory":
    "This is a folder, such as a submodule, with no text to show.",
  "info.size": "Size",
  "info.binary": "This isn't a text file, so it doesn't open here.",
  "info.tooLarge":
    "This file is larger than {size} MB, so it doesn't open here, to keep the app responsive.",
  "info.deleted":
    "The file was deleted. The button in the title bar restores it.",
  "info.encodingHint":
    "If it is text after all, reopen it with another encoding from the menu at the bottom right.",
  "reveal.mac": "Show in Finder",
  "reveal.windows": "Show in Explorer",
  "reveal.other": "Open Containing Folder",
  "kind.pdf": "PDF document",
  "kind.audio": "Audio",
  "kind.video": "Video",
  "kind.font": "Font",
  "kind.archive": "Archive or package",
  "kind.office": "Office document",
  "kind.program": "Program or library",
  "kind.database": "Database",
  "kind.design": "Design file",
  "kind.text": "Text file",
  "kind.binary": "Binary file",
  "error.close": "Dismiss",
  "markdown.remoteImage": "web image not loaded",
  "markdown.missingImage": "image not found",
  "markdown.missingFile": "The project has no {path}",
  "image.before": "Before",
  "image.after": "After",
  "image.added": "Added",
  "image.deleted": "Deleted",
  "image.same": "The picture itself is unchanged",
  "image.tooLarge": "Larger than {size} MB, so not shown",
  "image.broken": "This picture can't be shown",
  "image.lfs": "Kept by Git LFS, which doesn't have this version here",
  "notice.lfs":
    "This file is kept by Git LFS, which doesn't have its committed version on this machine, so only the current text shows, with nothing to compare.",
  "info.lfs":
    "This file is kept by Git LFS, which doesn't have one of its versions on this machine; sizes are as LFS records them.",
  fold: "Fold",
  unfold: "Unfold",

  // Right-click menus
  "edit.undo": "Undo",
  "edit.redo": "Redo",
  "edit.cut": "Cut",
  "edit.copy": "Copy",
  "edit.copy.other": "Copy",
  "edit.paste": "Paste",
  "edit.selectAll": "Select All",
  "edit.find": "Find…",
  "context.newFile": "New File…",
  "context.openIn": "Open in {name}",
  "context.copyPath": "Copy Path",
  "context.copyRelativePath": "Copy Relative Path",
  "context.copyHash": "Copy Commit Hash",
  "context.copyMessage": "Copy Commit Message",
  "context.openLink": "Open Link",
  "context.copyLink": "Copy Link Address",
  "context.newWindow": "Open in New Window",
  "context.forget": "Remove from Recent",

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

  // Search in files
  "search.placeholder": "Search in files",
  "search.options": "Search options",
  "search.results": "Search results",
  "search.case": "Match Case ({key})",
  "search.word": "Match Whole Word ({key})",
  "search.regex": "Use Regular Expression ({key})",
  "search.hint": "Find text in every file of the project.",
  "search.searching": "Searching…",
  "search.none": "No results found",
  "search.found": ({ count, files }) =>
    `${plural(count, "result", "results")} in ${plural(files, "file", "files")}`,
  "search.fileCount": ({ count }) => plural(count, "result", "results"),
  "search.more": ({ count }) =>
    `${plural(count, "more line", "more lines")} not listed`,
  "search.truncated":
    "Too many results: only some are listed. Try something more specific.",
  "search.filesTruncated":
    "Too many files: only the first {count} were searched.",
  "search.skipped": ({ count }) =>
    `${plural(count, "file", "files")} over 10 MB not searched.`,

  // Git operations
  "operation.commit": "Committing…",
  "operation.push": "Pushing…",
  "operation.pull": "Pulling…",
  "operation.fetch": "Fetching…",
  "operation.update": "Updating…",
  "operation.switch": "Switching branches…",
  "closeBlocked.switch":
    "Switching branches. Wait for it to finish before closing the window.",
  "branches.label": "Branches",
  "branches.title": "Switch or create a branch (current: {branch})",
  "branches.search": "Find or create a branch",
  "branches.local": "Local branches",
  "branches.remote": "Remote branches",
  "branches.create": "Create branch “{name}”",
  "branches.loading": "Reading the branches…",
  "branches.none": "No matching branches",
  "branches.gone": "gone from the remote",
  "branches.left": "changes left here",
  "branches.worktree": "in another worktree",
  "branches.worktreeTitle":
    "Checked out in another worktree: {folder}\nClick to open that folder in a new window",
  "branches.worktreeGone": "worktree folder is gone",
  "branches.worktreeGoneTitle":
    "Git has it checked out in a worktree at {folder}, but that folder is gone\nClick to clean up the record and switch to it",
  "switch.prune.question":
    "Git has {branch} checked out in another worktree, but its folder is gone:\n{folder}\n\nGit can forget worktrees whose folders are gone (git worktree prune), and then switch. Only Git's records go; no files are touched. If the folder was only moved, reconnect it with git worktree repair in a terminal instead.",
  "switch.prune.ok": "Clean Up and Switch",
  "branches.truncated":
    "Too many branches: only the most recently committed are listed.",
  "switch.blocked":
    "Switching to {target} would overwrite changes that aren't committed yet.",
  "switch.blocked.files":
    "Switching to {target} would overwrite changes to these files that aren't committed yet:",
  "switch.blocked.more": ({ count }) =>
    `and ${plural(count, "more file", "more files")}`,
  "switch.leave.question":
    "You can leave all uncommitted changes, new files included, on {branch} and then switch. They come back when you switch to {branch} here again.",
  "switch.leave.ok": "Leave Changes and Switch",
  "operation.discard": "Discarding…",
  "closeBlocked.commit":
    "A commit is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.push":
    "A push is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.pull":
    "A pull is in progress. Wait for it, or cancel it, before closing the window.",
  "closeBlocked.discard":
    "Changes are being discarded. Wait for it to finish before closing the window.",
  "closeBlocked.update":
    "An update is in progress. Wait for it, or cancel it, before closing the window.",
  "draft.update.question":
    "“{name}” has unsaved edits. Save them before updating the working copy?",
  "draft.update.ok": "Save and Update",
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
  "discard.many.question": ({ count }) =>
    `Discard the changes to these ${plural(count, "file", "files")}?`,
  "discard.many.added": ({ count }) =>
    Number(count) === 1
      ? "1 new file is deleted. "
      : `${count} new files are deleted. `,
  "discard.many.deleted": ({ count }) =>
    Number(count) === 1
      ? "1 deleted file comes back. "
      : `${count} deleted files come back. `,
  "discard.many.trash": "The current file moves to the {trash}.",
  "discard.many.folder":
    "The current files move to the {trash} together, in one folder laid out like the project, so a mistake can be undone from there.",
  "discard.many.ok": ({ count }) => `Discard ${plural(count, "File", "Files")}`,
  "discard.selected": ({ count }) =>
    `Discard Changes to ${plural(count, "Selected File", "Selected Files")}…`,
  "discard.folder": "Discard Changes in This Folder…",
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
  "settings.general.summary":
    "Interface language, background updates, and opening files from the Finder.",
  "settings.appearance.summary": "Theme, colours and the editor's text size.",
  "settings.editor.summary":
    "Wrapping, indentation, and the editor that files open in.",
  "settings.model.summary":
    "The model service that writes commit messages when you click Generate.",
  "settings.about": "About",
  "settings.language": "Language",
  "settings.language.system": "System",
  "settings.autoFetch": "Fetch automatically",
  "settings.autoFetch.hint":
    "When a project opens, when you come back to the window, and every 5 minutes, fetch the current branch's remote in the background, so commits to pull show up. Your files and branches are not changed.",
  "settings.language.hint":
    "Also sets the language of menus and version control messages.",
  "settings.autoUpdate": "Update automatically",
  "settings.autoUpdate.hint":
    "Now and then, check for a new version of Interline and download it in the background; it takes effect when you restart. Turned off, you can still check in About.",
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
  "settings.defaultApp": "Default app",
  "settings.defaultApp.make": "Make Default",
  "settings.defaultApp.done": "Default",
  "settings.defaultApp.restore": "Restore Previous Apps",
  "settings.defaultApp.none":
    "Once Interline is the default, double-clicking these text and code files in the Finder opens their project in Interline, with the file selected.",
  "settings.defaultApp.some":
    "Interline opens {count} of these {total} kinds of file now. Making it the default changes the rest.",
  "settings.defaultApp.all":
    "Double-clicking these {total} kinds of file in the Finder opens their project in Interline, with the file selected.",
  "settings.defaultApp.kinds": "Which files ({count} kinds)",
  "settings.defaultApp.note":
    "To macOS, .ts is also a video format: once Interline is the default, such videos go to Interline too.",
  "settings.defaultApp.unavailable":
    "Only an installed copy of Interline can become the default app, not a development build.",
  "settings.externalEditor": "External editor",
  "settings.externalEditor.none": "None found",
  "settings.externalEditor.hint":
    "{key} or the button in the title bar opens the current file in this editor, at the cursor's line. Unsaved edits are saved first.",
  "settings.externalEditor.noneHint":
    "Works with Visual Studio Code, Cursor, Windsurf, VSCodium, Zed, Sublime Text and Xcode. Reopen Settings after installing one.",
  "settings.about.version": "Version {version}",
  "settings.about.summary":
    "A desktop app for reviewing local changes, editing text, and committing and pushing.",
  "settings.about.credits": "Built with Tauri and CodeMirror · MIT License",
  "update.check": "Check for Updates",
  "update.unsupported": "Development builds don't check for updates.",
  "update.checking": "Checking for updates…",
  "update.upToDate": "Interline is up to date.",
  "update.downloading": "Downloading version {version}…",
  "update.downloadingPercent": "Downloading version {version}…  {percent}%",
  "update.ready":
    "Version {version} is ready and takes effect when you restart.",
  "update.restart": "Restart",
  "update.retry": "Try Again",
  "update.restartShort": "Restart to Update",
  "update.restartTo": "Restart and update to version {version}",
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
