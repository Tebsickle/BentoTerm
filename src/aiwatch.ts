// Notices when an AI coding CLI (Claude Code, Codex, Copilot, Gemini, ...) in a pane
// has finished a turn and is waiting for the user.
//
// While these CLIs work they redraw a spinner many times a second; when they stop
// (task done, or a question / permission prompt) the output goes quiet. So: output
// that keeps coming for MIN_WORK_MS, not caused by the user's own typing, followed by
// QUIET_MS of silence, means "your turn". A bell or an OSC 9 notification means the
// same right away. The shell prompt hooks (OSC 9;9 / OSC 7) mean the CLI has exited.

const AI_CMD =
  /(?:^|[\s>$&;|(\\/])(claude|codex|copilot|gemini|aider|opencode|qwen|amp|cursor-agent|goose|crush|droid|kiro-cli)(?:\.exe|\.cmd|\.ps1)?(?=\s|$)/i;
const AI_TITLE = /\b(claude|codex|copilot|gemini|aider|opencode|qwen|goose|crush)\b/i;

const QUIET_MS = 1500; // silence that ends a turn
const MIN_WORK_MS = 1200; // a turn must stream output at least this long
const ECHO_MS = 250; // output this soon after a keystroke is just its echo

export class AiWatch {
  /** An AI CLI was started from the prompt and the prompt has not come back yet. */
  private launched = false;
  /** The terminal title names an AI CLI. */
  private titled = false;
  private workStart = 0;
  private lastOut = 0;
  private lastIn = 0;
  private progress = false; // OSC 9;4 progress shown
  private titleWorking = false; // title shows a spinner glyph
  private timer = 0;
  attention = false;

  constructor(private onChange: (on: boolean) => void) {}

  get running(): boolean {
    return this.launched || this.titled;
  }

  /** The command line the user just submitted at the shell prompt. */
  command(line: string): void {
    if (AI_CMD.test(line)) this.launched = true;
  }

  /**
   * Once a title names an AI CLI it counts as running until the shell prompt is back:
   * Claude Code soon retitles to the conversation topic ("✳ Greeting reply").
   * Claude Code also marks its state in the title: a spinner glyph (◐ ◓ ◑ ◒ / braille)
   * while working, ✳ when idle. Working -> ✳ means the turn is over.
   */
  title(t: string): void {
    if (AI_TITLE.test(t)) this.titled = true;
    if (!this.running) return;
    const lead = /^\s*([^\p{L}\p{N}\s])/u.exec(t)?.[1] ?? "";
    const working = lead !== "" && lead !== "✳";
    if (working) this.titleWorking = true;
    else if (this.titleWorking) {
      this.titleWorking = false;
      if (lead === "✳") this.set(true);
    }
  }

  /** The shell drew its prompt. Returns true if an AI session just ended. */
  prompt(): boolean {
    const was = this.running;
    this.launched = this.titled = this.titleWorking = false;
    this.reset();
    this.set(false);
    return was;
  }

  /** OSC 9 payload: "9;path" is the prompt hook, "4;st;pr" progress, else a notification. */
  osc9(d: string): boolean {
    if (d.startsWith("9;")) return this.prompt();
    const m = /^4;(\d)/.exec(d);
    if (m) {
      const on = m[1] !== "0";
      if (this.progress && !on && this.running) this.set(true);
      this.progress = on;
    } else if (!/^\d+;/.test(d) && this.running) {
      this.set(true);
    }
    return false;
  }

  bell(): void {
    if (this.running) this.set(true);
  }

  /** The user typed into the pane. */
  input(): void {
    this.lastIn = performance.now();
    this.reset();
    this.set(false);
  }

  /** The user looked at the pane (clicked or focused it). */
  seen(): void {
    this.set(false);
  }

  output(): void {
    if (!this.running) return;
    const now = performance.now();
    if (now - this.lastIn < ECHO_MS) return;
    if (!this.workStart || now - this.lastOut > QUIET_MS) this.workStart = now;
    this.lastOut = now;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      if (this.running && this.lastOut - this.workStart >= MIN_WORK_MS) this.set(true);
      this.workStart = 0;
    }, QUIET_MS);
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private reset(): void {
    clearTimeout(this.timer);
    this.workStart = 0;
  }

  private set(on: boolean): void {
    if (on === this.attention) return;
    this.attention = on;
    this.onChange(on);
  }
}
