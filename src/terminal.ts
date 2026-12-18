import type { Terminal, ITheme } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { api, type Project } from "./api";
import { contextMenu, copyText, menuText } from "./context-menu";
import { button, el } from "./dom";
import { t } from "./i18n";
import { preferences } from "./preferences";

function colors(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const color = (key: string) => style.getPropertyValue("--" + key).trim();
  return {
    background: color("bg"),
    foreground: color("ink"),
    cursor: color("accent"),
    cursorAccent: color("bg"),
    selectionBackground: color("selected"),
    black: color("ink"),
    white: color("soft"),
    red: color("red"),
    green: color("green"),
    yellow: color("syntax-num"),
    blue: color("syntax-fn"),
    magenta: color("syntax-key"),
    cyan: color("syntax-str"),
  };
}

interface Session {
  root: string;
  terminal: Terminal;
  fit: FitAddon;
  id?: number;
}

/** Hiding the panel keeps the shell alive. Switching projects drops the old PTY in Rust. */
export class TerminalPanel {
  private readonly panel = el("terminal-panel");
  private readonly screen = el("terminal-screen");
  private readonly toggleButton = button("terminal-toggle");
  private project?: Project;
  private session?: Session;
  private opening = false;

  constructor(
    private readonly report: (error: unknown) => void,
    private readonly returnFocus: () => void,
  ) {
    this.toggleButton.onclick = () => this.toggle();
    button("terminal-hide").onclick = () => this.hide();
    button("terminal-stop").onclick = () => this.stop();
    button("terminal-restart").onclick = () => void this.start();
    button("terminal-clear").onclick = () => {
      this.session?.terminal.clear();
      this.session?.terminal.focus();
    };
    new ResizeObserver(() => this.fit()).observe(this.screen);
    new MutationObserver(() => {
      if (!this.session) return;
      this.session.terminal.options.theme = colors();
      this.session.terminal.options.fontSize = preferences().fontSize;
      this.fit();
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "style"],
    });
    this.setUpResize();
    contextMenu("#terminal-screen", () => {
      const term = this.session?.terminal;
      if (!term) return [];
      term.focus();
      return [
        {
          label: menuText("edit.copy"),
          enabled: term.hasSelection(),
          run: () => void copyText(term.getSelection()).catch(this.report),
        },
        "paste",
        "separator",
        { label: t("edit.selectAll"), run: () => term.selectAll() },
      ];
    });
  }

  setProject(project: Project) {
    this.project = project;
    this.session?.terminal.dispose();
    this.session = undefined;
    this.opening = false;
    this.panel.hidden = true;
    this.toggleButton.hidden = false;
    this.toggleButton.setAttribute("aria-expanded", "false");
    el("terminal-project").textContent = project.name;
    el("terminal-project").title = project.root;
  }

  toggle() {
    if (!this.project) return;
    if (!this.panel.hidden) {
      this.hide();
      return;
    }
    this.panel.hidden = false;
    this.toggleButton.setAttribute("aria-expanded", "true");
    if (!this.session) void this.start();
    else {
      this.fit();
      this.session.terminal.focus();
    }
  }

  private hide() {
    this.panel.hidden = true;
    this.toggleButton.setAttribute("aria-expanded", "false");
    this.returnFocus();
  }

  private fit() {
    if (!this.panel.hidden && this.screen.clientWidth > 0)
      this.session?.fit.fit();
  }

  private setUpResize() {
    const handle = el("terminal-resize");
    const height = (value: number) => {
      const max = Math.floor(this.panel.parentElement!.clientHeight * 0.65);
      this.panel.style.height = Math.min(max, Math.max(110, value)) + "px";
    };
    handle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const bottom = this.panel.getBoundingClientRect().bottom;
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove = (event) => height(bottom - event.clientY);
      handle.onlostpointercapture = () => {
        handle.onpointermove = null;
      };
    };
    handle.onkeydown = (e) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        height(this.panel.offsetHeight + (e.key === "ArrowUp" ? 20 : -20));
      }
    };
    handle.ondblclick = () => this.panel.style.removeProperty("height");
  }

  private async start() {
    const project = this.project;
    if (!project || this.opening) return;
    this.opening = true;
    this.panel.focus();
    this.session?.terminal.dispose();
    this.session = undefined;
    this.screen.replaceChildren();
    el("terminal-shell").textContent = t("terminal.starting");
    button("terminal-restart").hidden = true;
    button("terminal-stop").hidden = true;
    try {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (project !== this.project) return;
      const terminal = new Terminal({
        fontFamily: '"IBM Plex Mono", "SFMono-Regular", Menlo, monospace',
        fontSize: preferences().fontSize,
        theme: colors(),
        cursorBlink: true,
        scrollback: 5000,
        allowTransparency: false,
        disableStdin: true,
      });
      const fit = new FitAddon();
      const session: Session = { root: project.root, terminal, fit };
      this.session = session;
      terminal.loadAddon(fit);
      terminal.open(this.screen);
      this.fit();
      const initial = { cols: terminal.cols, rows: terminal.rows };
      const { id, shell } = await api.openTerminal(
        project.root,
        initial.cols,
        initial.rows,
      );
      if (session !== this.session) return;
      session.id = id;
      el("terminal-shell").textContent = shell;
      button("terminal-stop").hidden = false;
      terminal.options.disableStdin = false;
      // Serialize keyboard and paste events, including in shells that echo input slowly.
      let writes = Promise.resolve();
      const fail = (error: unknown) => {
        if (session === this.session && session.id) this.report(error);
      };
      terminal.onData((data) => {
        writes = writes
          .then(async () => {
            if (session === this.session && session.id)
              await api.writeTerminal(project.root, id, data);
          })
          .catch(fail);
      });
      const resize = ({ cols, rows }: { cols: number; rows: number }) => {
        if (session.id)
          void api.resizeTerminal(project.root, id, cols, rows).catch(fail);
      };
      terminal.onResize(resize);
      if (initial.cols !== terminal.cols || initial.rows !== terminal.rows)
        resize(terminal);
      if (document.activeElement === this.panel) terminal.focus();
      void this.read(session, id);
    } catch (error) {
      if (this.project !== project) return;
      this.exited();
      this.report(error);
    } finally {
      if (this.project === project) this.opening = false;
    }
  }

  private async read(session: Session, id: number) {
    try {
      while (session === this.session) {
        const data = await api.readTerminal(session.root, id);
        if (session !== this.session) return;
        const bytes = new Uint8Array(data);
        if (!bytes.length) break;
        // xterm's decoder carries incomplete UTF-8 sequences across reads.
        await new Promise<void>((done) => session.terminal.write(bytes, done));
      }
    } catch (error) {
      if (session === this.session) this.report(error);
    } finally {
      if (session === this.session) {
        session.id = undefined;
        session.terminal.options.disableStdin = true;
        this.exited();
        void api.closeTerminal(session.root, id).catch(this.report);
      }
    }
  }

  private exited() {
    el("terminal-shell").textContent = t("terminal.exited");
    button("terminal-stop").hidden = true;
    button("terminal-restart").hidden = false;
  }

  private stop() {
    const session = this.session;
    this.session = undefined;
    session?.terminal.dispose();
    if (session?.id)
      void api.closeTerminal(session.root, session.id).catch(this.report);
    this.hide();
  }
}
