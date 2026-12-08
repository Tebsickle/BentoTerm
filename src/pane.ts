// One terminal pane: xterm.js + fit + webgl, a close button, and a PTY bridge.

import { Channel, invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import type { Config, ShellDef } from "./config";
import { AiWatch } from "./aiwatch";
import { cleanTitle, parseCwd, sanitizePaste, shortPath } from "./termtext";

type PtyMsg = { t: "data"; d: string } | { t: "exit"; code: number | null };

export interface PaneHooks {
  onFocus(p: Pane): void;
  onZoom(p: Pane): void; // header maximize button
  onClose(p: Pane): void; // user asked to close (×)
  onExit(p: Pane): void; // shell exited by itself
  onCwd(p: Pane): void;
}

const GLYPH = { close: "✕", max: "⤢", restore: "⤡" };

const SHELL_COLORS: Record<string, string> = {
  powershell: "#4c9aff",
  pwsh: "#4c9aff",
  cmd: "#c8c8c8",
  wsl: "#f0883e",
  gitbash: "#e86a5a",
};

export function shellColor(key: string): string {
  return SHELL_COLORS[key] ?? "#9d8cff";
}

/** A shell that dies this soon with an error is treated as failing to start. */
const QUICK_EXIT_MS = 3000;

function xtermTheme(cfg: Config) {
  return {
    background: cfg.theme.background,
    foreground: cfg.theme.foreground,
    cursor: cfg.theme.foreground,
    selectionBackground: cfg.theme.accent + "55",
  };
}

export class Pane {
  readonly el: HTMLDivElement;
  private body: HTMLDivElement; // the terminal host
  private nameEl: HTMLSpanElement;
  private cwdEl: HTMLSpanElement;
  private zoomBtn: HTMLButtonElement;
  /** User-chosen name; null means "use the program's title, else the shell's name". */
  title: string | null;
  /** Title set by the running program (OSC 0/2), if it is a real name. */
  private progTitle: string | null = null;
  /** Lights the pane up when an AI CLI in it is waiting for the user. */
  private ai = new AiWatch((on) => this.el.classList.toggle("attention", on));
  readonly term: Terminal;
  private fitAddon = new FitAddon();
  private webgl: WebglAddon | null = null;
  private ptyId: number | null = null;
  private pending: string[] = [];
  private lastSize = "";
  private fitTimer = 0;
  private ro: ResizeObserver;
  private started = false;
  private disposed = false;
  private exited = false;
  private exitCode: number | null = null;
  private spawnedAt = 0;
  /** After a failed start, the next Enter restarts the shell. */
  private restartOnEnter = false;
  /** While true (pane is mid-animation), size changes don't refit the terminal. */
  holdFit = false;
  cwd: string | null;

  get isStarted(): boolean {
    return this.started;
  }

  constructor(
    readonly id: string,
    readonly shellKey: string,
    private shell: ShellDef,
    cwd: string | null,
    title: string | null,
    cfg: Config,
    private hooks: PaneHooks,
  ) {
    this.cwd = cwd;
    this.el = document.createElement("div");
    this.el.className = "pane";
    this.el.dataset.id = id;

    this.title = title;

    // Header: [● name]  path ............ [⤢ ✕]
    const head = document.createElement("div");
    head.className = "pane-header";
    const tab = document.createElement("div");
    tab.className = "pane-tab";
    const dot = document.createElement("span");
    dot.className = "shell-dot";
    dot.style.background = shellColor(shellKey);
    this.nameEl = document.createElement("span");
    this.nameEl.className = "pane-name";
    this.nameEl.title = "Double-click to rename";
    const close = document.createElement("button");
    close.className = "pane-btn pane-close";
    close.title = "Close";
    close.textContent = GLYPH.close;
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      this.hooks.onClose(this);
    });
    tab.append(dot, this.nameEl);

    this.cwdEl = document.createElement("span");
    this.cwdEl.className = "pane-cwd";

    // Top right, as in wmux: [⤢] [✕]
    const actions = document.createElement("div");
    actions.className = "pane-actions";
    this.zoomBtn = document.createElement("button");
    this.zoomBtn.className = "pane-btn pane-zoom";
    this.zoomBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.hooks.onZoom(this);
    });
    actions.append(this.zoomBtn, close);
    const headLeft = document.createElement("div");
    headLeft.className = "pane-head-left";
    headLeft.append(tab, this.cwdEl);
    head.append(headLeft, actions);
    this.el.appendChild(head);

    const host = document.createElement("div");
    host.className = "term";
    this.el.appendChild(host);
    this.body = host;
    this.setZoomed(false);
    this.updateHeader();

    this.term = new Terminal({
      fontFamily: cfg.font.family,
      fontSize: cfg.font.size,
      theme: xtermTheme(cfg),
      altClickMovesCursor: false,
      allowProposedApi: true,
      scrollback: 5000,
      cursorBlink: true,
    });
    this.term.loadAddon(this.fitAddon);

    // OSC 7 / 9;9 come from the prompt hooks: a new cwd, and the shell is back at its prompt.
    this.term.parser.registerOscHandler(7, (d) => {
      if (this.ai.prompt()) this.clearProgTitle();
      return this.setCwd(parseCwd(7, d));
    });
    this.term.parser.registerOscHandler(9, (d) => {
      if (this.ai.osc9(d)) this.clearProgTitle();
      return this.setCwd(parseCwd(9, d));
    });

    // Programs name the tab through OSC 0/2 (Claude Code sets "✳ Claude Code").
    this.term.onTitleChange((t) => {
      this.ai.title(t);
      const next = cleanTitle(t);
      if (next !== this.progTitle) {
        this.progTitle = next;
        this.updateHeader();
      }
    });
    this.term.onBell(() => this.ai.bell());

    this.term.attachCustomKeyEventHandler((e) => this.clipboardKeys(e));
    this.term.onData((d) => {
      if (this.restartOnEnter) {
        if (d.includes("\r")) {
          this.restartOnEnter = false;
          this.respawn();
        }
        return;
      }
      // Focus-in/out and mouse reports are not the user answering.
      if (!/^\x1b\[(?:[IO]|<[\d;]+[mM]|M[\s\S]{3})$/.test(d)) {
        if (d.includes("\r") && !this.ai.running) this.ai.command(this.cursorLine());
        this.ai.input();
      }
      this.send(d);
    });
    const activate = () => {
      this.ai.seen();
      this.hooks.onFocus(this);
    };
    this.el.addEventListener("focusin", activate);
    this.el.addEventListener("mousedown", activate);
    // Right-click, as in Windows Terminal: copy the selection if there is
    // one, otherwise paste. (No browser menu.)
    host.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = this.term.getSelection();
      if (sel) {
        this.copy(sel);
        this.term.clearSelection();
      } else this.pasteClipboard();
      this.term.focus();
    });
    // Native paste (Ctrl+V): sanitize before xterm sees it.
    host.addEventListener(
      "paste",
      (e) => {
        const t = e.clipboardData?.getData("text/plain");
        e.preventDefault();
        e.stopImmediatePropagation();
        if (t) this.term.paste(sanitizePaste(t));
      },
      true,
    );

    this.ro = new ResizeObserver(() => this.scheduleFit());
  }

  get shellName(): string {
    return this.shell.name || this.shellKey;
  }

  get displayName(): string {
    return this.title || this.progTitle || this.shellName;
  }

  /** An AI CLI exited: drop the title it left behind. */
  private clearProgTitle(): void {
    if (this.progTitle == null) return;
    this.progTitle = null;
    this.updateHeader();
  }

  /** Text of the line the cursor is on, joined with the rows it wrapped from. */
  private cursorLine(): string {
    const b = this.term.buffer.active;
    let y = b.baseY + b.cursorY;
    let s = b.getLine(y)?.translateToString(true) ?? "";
    while (y > 0 && b.getLine(y)?.isWrapped) {
      y--;
      s = (b.getLine(y)?.translateToString(true) ?? "") + s;
    }
    return s;
  }

  updateHeader(): void {
    this.nameEl.textContent = this.displayName;
    this.cwdEl.textContent = shortPath(this.cwd);
    this.cwdEl.title = this.cwd ?? "";
  }

  /** Inline editor over the name. Resolves with the new text, or null if cancelled. */
  editName(): Promise<string | null> {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.className = "pane-name-input";
      input.value = this.displayName;
      input.spellcheck = false;
      this.nameEl.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        input.replaceWith(this.nameEl);
        resolve(v);
      };
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(input.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        }
      });
      input.addEventListener("blur", () => finish(input.value));
    });
  }

  setZoomed(on: boolean): void {
    this.zoomBtn.textContent = on ? GLYPH.restore : GLYPH.max;
    this.zoomBtn.title = on ? "Restore" : "Maximize";
  }

  private setCwd(p: string | null): boolean {
    if (p && p !== this.cwd) {
      this.cwd = p;
      this.updateHeader();
      this.hooks.onCwd(this);
    }
    return false; // let other handlers see it too
  }

  /** Ctrl+Shift+C copies the selection, Ctrl+Shift+V pastes. */
  private clipboardKeys(e: KeyboardEvent): boolean {
    if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey || e.altKey) return true;
    if (e.code === "KeyC") {
      const sel = this.term.getSelection();
      if (sel) this.copy(sel);
      e.preventDefault();
      return false;
    }
    if (e.code === "KeyV") {
      this.pasteClipboard();
      e.preventDefault();
      return false;
    }
    return true;
  }

  // The clipboard goes through the app (Rust), not the browser clipboard API,
  // so the webview never shows a permission prompt.
  private copy(text: string): void {
    invoke("clipboard_write", { text }).catch((e) => console.warn("copy failed", e));
  }

  private pasteClipboard(): void {
    invoke<string>("clipboard_read")
      .then((t) => t && this.term.paste(sanitizePaste(t)))
      .catch((e) => console.warn("paste failed", e));
  }

  /** Open the terminal and start the shell. The element must be in the DOM. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.term.open(this.body);
    this.loadWebgl();
    this.fitNow();
    this.ro.observe(this.el);
    await this.spawn();
  }

  /** True if the shell died right after starting with an error (bad config, crash). */
  get failedToStart(): boolean {
    return this.exitCode !== 0 && Date.now() - this.spawnedAt < QUICK_EXIT_MS;
  }

  /** Show why the shell stopped and restart it on the next Enter. */
  promptRestart(): void {
    if (this.disposed || !this.exited) return;
    const why = this.exitCode == null ? "could not start" : `exited with code ${this.exitCode}`;
    this.term.write(`\r\n\x1b[33m[process ${why} — press Enter to restart]\x1b[0m\r\n`);
    this.restartOnEnter = true;
  }

  /** The shell exited: start a fresh one in this pane (used for the last pane). */
  async respawn(): Promise<void> {
    if (this.disposed || !this.exited) return;
    this.exited = false;
    this.exitCode = null;
    this.restartOnEnter = false;
    this.lastSize = "";
    this.ai.prompt();
    this.progTitle = null;
    this.updateHeader();
    this.term.reset();
    await this.spawn();
  }

  private async spawn(): Promise<void> {
    const ch = new Channel<PtyMsg>();
    ch.onmessage = (m) => {
      if (this.disposed) return; // late output after close
      if (m.t === "data") {
        this.term.write(m.d);
        this.ai.output();
      } else this.handleExit(m.code);
    };
    this.spawnedAt = Date.now();
    let id: number;
    try {
      id = await invoke<number>("pty_spawn", {
        command: this.shell.command,
        args: this.shell.args,
        cwd: this.cwd,
        cols: this.term.cols,
        rows: this.term.rows,
        onEvent: ch,
      });
    } catch (err) {
      this.term.write(`\x1b[31mBentoTerm: ${err}\x1b[0m\r\n`);
      this.pending = [];
      this.exited = true;
      this.promptRestart();
      return;
    }
    if (this.disposed) {
      invoke("pty_kill", { id }).catch(() => {});
      return;
    }
    // The exit message can arrive before the spawn result: don't adopt a dead id.
    if (this.exited) return;
    this.ptyId = id;
    for (const d of this.pending.splice(0)) this.send(d);
    this.syncSize(true);
  }

  private loadWebgl(): void {
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        gl.dispose();
        this.webgl = null;
      });
      this.term.loadAddon(gl);
      this.webgl = gl;
    } catch {
      this.webgl = null; // fall back to the DOM renderer
    }
  }

  private handleExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.pending = [];
    this.ptyId = null;
    if (!this.disposed) this.hooks.onExit(this);
  }

  private send(d: string): void {
    if (this.ptyId == null) {
      if (!this.exited) this.pending.push(d);
      return;
    }
    invoke("pty_write", { id: this.ptyId, data: d }).catch(() => {});
  }

  /** Debounced fit + PTY resize, so splitter drags don't spam ConPTY. */
  scheduleFit(delay = 50): void {
    if (this.holdFit) return;
    clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => this.fitNow(), delay);
  }

  fitNow(): void {
    if (!this.started || this.disposed) return;
    if (this.el.offsetWidth < 10 || this.el.offsetHeight < 10) return; // hidden (zoom)
    try {
      this.fitAddon.fit();
    } catch {
      return;
    }
    this.syncSize();
  }

  private syncSize(force = false): void {
    const size = `${this.term.cols}x${this.term.rows}`;
    if (this.ptyId == null || (!force && size === this.lastSize)) return;
    this.lastSize = size;
    invoke("pty_resize", { id: this.ptyId, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
  }

  focus(): void {
    this.term.focus();
  }

  setFocused(on: boolean): void {
    this.el.classList.toggle("focused", on);
  }

  applyConfig(cfg: Config): void {
    this.term.options.fontFamily = cfg.font.family;
    this.term.options.fontSize = cfg.font.size;
    this.term.options.theme = xtermTheme(cfg);
    if (this.webgl) this.webgl.clearTextureAtlas();
    this.scheduleFit(0);
  }

  /** Kill the shell and free everything. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.fitTimer);
    this.ai.dispose();
    this.ro.disconnect();
    if (this.ptyId != null) invoke("pty_kill", { id: this.ptyId }).catch(() => {});
    this.term.dispose();
    this.el.remove();
  }
}
