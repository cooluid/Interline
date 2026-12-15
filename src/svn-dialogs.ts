import { confirm } from "@tauri-apps/plugin-dialog";
import { StateField, Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { api, type Conflict, type Properties, type Resolution } from "./api";
import { button, el } from "./dom";
import { comparisonState, editableState, fileExtensions } from "./editor";
import { t } from "./i18n";
import type { Operations } from "./operations";
import type { Workspace } from "./workspace";

class Panel {
  readonly dialog: HTMLDialogElement;
  protected readonly note: HTMLElement;
  private pending = false;
  protected dirty = false;

  constructor(id: string, close: string) {
    this.dialog = el(id + "-dialog");
    this.note = el(id + "-note");
    button(close).onclick = () => void this.close();
    this.dialog.oncancel = (event) => {
      event.preventDefault();
      void this.close();
    };
  }

  protected async leave() {
    return (
      !this.dirty ||
      confirm(t("svn.drop"), {
        title: "Interline",
        kind: "warning",
        okLabel: t("svn.dropOK"),
        cancelLabel: t("cancel"),
      })
    );
  }

  async close() {
    if (!this.pending && (await this.leave())) this.dialog.close();
  }

  protected async run(action: () => Promise<void>) {
    if (this.pending) return;
    this.pending = true;
    this.dialog.setAttribute("aria-busy", "true");
    this.note.classList.remove("problem");
    try {
      await action();
    } catch (err) {
      this.note.textContent = String(err);
      this.note.classList.add("problem");
    } finally {
      this.pending = false;
      this.dialog.removeAttribute("aria-busy");
    }
  }
}

export class PropertyDialog extends Panel {
  private readonly location = el<HTMLInputElement>("property-path");
  private readonly name = el<HTMLInputElement>("property-name");
  private readonly base = el<HTMLTextAreaElement>("property-base");
  private readonly value = el<HTMLTextAreaElement>("property-value");
  private data: Properties = { current: {}, base: {} };
  private selected = "";
  private folder = "";

  constructor(
    private readonly workspace: Workspace,
    private readonly operations: Operations,
  ) {
    super("property", "property-close");
    el("property-location").onsubmit = (event) => {
      event.preventDefault();
      void this.run(async () => {
        if (await this.leave()) await this.load(this.location.value);
      });
    };
    this.name.oninput =
      this.value.oninput =
      this.location.oninput =
        () => this.controls();
    button("property-add").onclick = () => this.pick("");
    button("property-apply").onclick = () => this.write(this.value.value);
    button("property-delete").onclick = () => this.write(null);
    button("property-revert").onclick = () =>
      this.write(this.data.base[this.selected]?.value ?? null);
  }

  show(folder = ".") {
    if (this.operations.busy || !this.workspace.abilities.properties) return;
    this.dirty = false;
    this.dialog.showModal();
    return this.run(() => this.load(folder));
  }

  private async load(folder: string, prefer = "") {
    this.folder = "";
    this.location.value = folder.replace(/\/$/, "") || ".";
    this.data = { current: {}, base: {} };
    this.select("");
    this.note.textContent = t("svn.loading");
    const path = this.location.value;
    const data = await api.readProperties(this.workspace.root!, path);
    this.folder = path;
    this.location.value = path;
    this.data = data;
    const names = this.names();
    this.select(names.includes(prefer) ? prefer : (names[0] ?? ""));
  }

  private names() {
    return [
      ...new Set([
        ...Object.keys(this.data.current),
        ...Object.keys(this.data.base),
      ]),
    ].sort();
  }

  private pick(name: string) {
    void this.run(async () => {
      if (await this.leave()) {
        this.select(name);
        (name ? this.value : this.name).focus();
      }
    });
  }

  private select(name: string) {
    this.selected = name;
    this.name.value = name;
    this.name.readOnly = !!name;
    const { base, current } = this.data;
    this.base.value = base[name]?.value ?? "";
    this.base.placeholder = base[name] ? "" : t("svn.missing");
    this.value.value = current[name]?.value ?? "";
    this.value.placeholder = current[name] ? "" : t("svn.missing");
    el("property-list").replaceChildren(
      ...this.names().map((key) => {
        const row = document.createElement("button");
        row.textContent = key;
        row.title = key;
        row.setAttribute("aria-pressed", String(key === name));
        if (current[key]?.value !== base[key]?.value) {
          const mark = document.createElement("span");
          mark.textContent = !base[key] ? "A" : !current[key] ? "D" : "M";
          mark.className = "tree-badge b-" + mark.textContent;
          row.append(mark);
        }
        row.onclick = () => this.pick(key);
        return row;
      }),
    );
    this.controls();
  }

  private controls() {
    const ready = !!this.folder && this.location.value === this.folder;
    const { base, current } = this.data;
    const key = this.selected;
    const binary = !!(current[key]?.binary || base[key]?.binary);
    const name = this.name.value.trim();
    const duplicate =
      !key && (Object.hasOwn(base, name) || Object.hasOwn(current, name));
    this.dirty = !!(
      this.name.value !== key ||
      this.value.value !== (current[key]?.value ?? "").replace(/\r\n?/g, "\n")
    );
    this.value.readOnly = binary || !ready;
    this.name.disabled = !ready;
    button("property-add").disabled = !ready;
    button("property-apply").disabled =
      !ready || binary || !name || duplicate || (!this.dirty && !!current[key]);
    button("property-delete").disabled = !ready || binary || !current[key];
    button("property-revert").disabled =
      !ready || binary || !key || current[key]?.value === base[key]?.value;
    this.note.textContent = t(
      binary ? "svn.binary" : duplicate ? "svn.duplicate" : "svn.note",
    );
  }

  private write(value: string | null) {
    void this.run(async () => {
      if (value !== this.value.value && !(await this.leave())) return;
      const name = this.name.value.trim();
      const before = this.data.current[this.selected]?.value ?? null;
      if (
        await this.operations.setProperty(this.folder, { name, before, value })
      ) {
        this.dirty = false;
        await this.load(this.folder, name);
      }
    });
  }
}

// Offsets refer to CodeMirror's LF document, even when the saved file uses CRLF.
function regions(text: string) {
  const blocks: {
    from: number;
    to: number;
    left: string;
    right: string;
    both: string;
  }[] = [];
  // Parse one marker at a time so a half-edited block never consumes the next one.
  let start = -1,
    local = 0,
    base = 0,
    split = 0,
    incoming = 0;
  for (const match of text.matchAll(
    /^(?:<<<<<<< [^\n]*|\|{7} [^\n]*|=======|>>>>>>> [^\n]*)(?:\n|$)/gm,
  )) {
    const at = match.index!;
    const after = at + match[0].length;
    switch (match[0][0]) {
      case "<":
        start = at;
        local = after;
        base = split = incoming = 0;
        break;
      case "|":
        base = at;
        break;
      case "=":
        split = at;
        incoming = after;
        break;
      case ">":
        if (start >= 0 && split > start) {
          const left = text.slice(local, base || split);
          const right = text.slice(incoming, at);
          blocks.push({
            from: start,
            to: after,
            left,
            right,
            both: left + right,
          });
        }
        start = -1;
    }
  }
  return blocks;
}
const conflictRegions = StateField.define<ReturnType<typeof regions>>({
  create: (state) => regions(state.doc.toString()),
  update: (blocks, tr) =>
    tr.docChanged ? regions(tr.newDoc.toString()) : blocks,
});

// Highlight the marker range the next choice will replace.
const highlightConflict = EditorView.decorations.compute(
  ["doc", "selection"],
  (state) => {
    const blocks = state.field(conflictRegions);
    const active =
      blocks.find((b) => b.to > state.selection.main.head) ?? blocks[0];
    if (!active) return Decoration.none;
    const lines = [];
    const from = state.doc.lineAt(active.from).number;
    const last = state.doc.lineAt(active.to - 1).number;
    for (let n = from; n <= last; n++) {
      const line = state.doc.line(n);
      const marker = /^(<<<<<<< |=======|>>>>>>> |\|{7} )/.test(line.text);
      lines.push(
        Decoration.line({
          class: marker ? "conflict-marker" : "conflict-active",
        }).range(line.from),
      );
    }
    return Decoration.set(lines);
  },
);

export class ConflictDialog extends Panel {
  private readonly method = el<HTMLSelectElement>("resolve-choice");
  private readonly views: EditorView[] = [];
  private result?: EditorView;
  private data?: Conflict;
  private path = "";
  private blocks: ReturnType<typeof regions> = [];

  constructor(
    private readonly workspace: Workspace,
    private readonly operations: Operations,
  ) {
    super("resolve", "resolve-cancel");
    this.dialog.onclose = () => {
      for (const view of this.views) view.destroy();
      this.views.length = 0;
      this.data = undefined;
      this.result = undefined;
      this.blocks = [];
    };
    this.method.onchange = () => this.controls();
    button("merge-next").onclick = () => this.next();
    for (const side of ["left", "right", "both"] as const) {
      button("merge-" + side).onclick = () => {
        const view = this.result!;
        const block = this.active();
        if (!block) return;
        view.dispatch({
          changes: {
            from: block.from,
            to: block.to,
            insert: Text.of(block[side].split("\n")),
          },
          selection: { anchor: block.from },
        });
        this.next(true);
      };
    }
    button("resolve-apply").onclick = () =>
      void this.run(async () => {
        const choice = this.method.value as Resolution["choice"];
        const resolution: Resolution =
          choice === "merge"
            ? { choice, result: this.result!.state.sliceDoc() }
            : { choice };
        if (
          await this.operations.resolve(this.path, this.data!.stamp, resolution)
        )
          this.dialog.close();
      });
  }

  async show(path: string) {
    if (
      !this.workspace.abilities.resolve ||
      !(await this.operations.prepareConflict(path))
    )
      return;
    this.path = path;
    this.dirty = false;
    this.method.replaceChildren();
    el("resolve-path").textContent = path;
    el("merge-panes").hidden = el("resolve-report").hidden = true;
    this.note.textContent = t("svn.loading");
    button("resolve-apply").disabled = true;
    this.dialog.showModal();
    await this.run(async () => {
      const data = await api.readConflict(this.workspace.root!, path);
      this.data = data;
      const { tree, working, mine, theirs, base } = data;
      const reports: string[] = [];
      if (tree) reports.push(t("svn.tree", { ...tree }));
      if (data.property)
        reports.push(t("svn.propsConflict"), data.report ?? "");
      if (
        !tree &&
        data.text &&
        working !== null &&
        mine !== null &&
        theirs !== null &&
        base !== null
      ) {
        const extensions = await fileExtensions(path);
        el("merge-panes").hidden = false;
        for (const [id, value] of [
          ["mine", mine],
          ["theirs", theirs],
        ]) {
          const state = comparisonState(
            Text.of(value.split(/\r\n?|\n/)),
            base.replace(/\r\n?/g, "\n"),
            extensions,
          );
          this.views.push(new EditorView({ parent: el("merge-" + id), state }));
        }
        const state = editableState(working, base, [
          extensions,
          conflictRegions,
          highlightConflict,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) this.scan();
          }),
        ]);
        this.result = new EditorView({ state, parent: el("merge-result") });
        this.views.push(this.result);
        this.method.add(new Option(t("svn.merge"), "merge"));
        this.scan();
        this.next(true);
      } else {
        if (data.text) reports.push(t("svn.nontext"));
        this.method.add(new Option(t("svn.working"), "working"));
      }
      const report = el("resolve-report");
      report.textContent = reports.join("\n");
      report.hidden = !reports.length;
      if (!tree) {
        this.method.add(new Option(t("svn.fullMine"), "mine"));
        this.method.add(new Option(t("svn.fullTheirs"), "theirs"));
      }
      this.controls();
    });
  }

  private scan() {
    const state = this.result!.state;
    this.dirty = state.sliceDoc() !== this.data!.working;
    this.blocks = state.field(conflictRegions);
    this.controls();
  }

  private controls() {
    const count = this.blocks.length;
    const whole =
      this.method.value === "mine" || this.method.value === "theirs";
    const pending =
      !whole &&
      (count > 0 ||
        (!!this.result &&
          /^(<<<<<<< |>>>>>>> |\|{7} )/m.test(
            this.result.state.doc.toString(),
          )));
    button("merge-next").textContent = t("svn.next", { count });
    for (const id of ["next", "left", "right", "both"])
      button("merge-" + id).disabled = !count || whole;
    el("merge-output").hidden = whole;
    el("merge-panes").classList.toggle("whole", whole);
    button("resolve-apply").disabled = pending || !this.data;
    this.note.textContent = t(
      whole ? "svn.warning" : pending ? "svn.unmerged" : "svn.resolved",
    );
  }

  private active() {
    const pos = this.result!.state.selection.main.head;
    return this.blocks.find((b) => b.to > pos) ?? this.blocks[0];
  }
  private next(includeCurrent = false) {
    const view = this.result!;
    const pos = view.state.selection.main.head;
    const block =
      this.blocks.find((b) =>
        includeCurrent ? b.from >= pos : b.from > pos,
      ) ?? this.blocks[0];
    if (block)
      view.dispatch({
        selection: { anchor: block.from },
        scrollIntoView: true,
      });
    view.focus();
  }
}
