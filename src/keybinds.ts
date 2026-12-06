// "Ctrl+Shift+T"-style key combos: parse, match, capture.
// Listens in the capture phase so xterm never sees a bound key.

import type { Action } from "./config";

export interface Combo {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  key: string;
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS"]);

/** Layout-robust key name: letters/digits from e.code, arrows without "Arrow". */
export function keyName(e: KeyboardEvent): string {
  if (e.code.startsWith("Key")) return e.code.slice(3);
  if (e.code.startsWith("Digit")) return e.code.slice(5);
  if (e.key === " ") return "Space";
  if (e.key.startsWith("Arrow")) return e.key.slice(5);
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

export function parseCombo(s: string): Combo | null {
  // "Ctrl++" means Ctrl and the plus key.
  const parts = s.replace(/\+\+$/, "+Plus").split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const c: Combo = { ctrl: false, shift: false, alt: false, meta: false, key: "" };
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === "ctrl" || l === "control") c.ctrl = true;
    else if (l === "shift") c.shift = true;
    else if (l === "alt") c.alt = true;
    else if (l === "meta" || l === "win" || l === "cmd") c.meta = true;
    else if (l === "plus") c.key = "+";
    else c.key = p.length === 1 ? p.toUpperCase() : p.replace(/^Arrow/, "");
  }
  return c.key ? c : null;
}

export function matches(c: Combo, e: KeyboardEvent): boolean {
  return (
    e.ctrlKey === c.ctrl &&
    e.shiftKey === c.shift &&
    e.altKey === c.alt &&
    e.metaKey === c.meta &&
    keyName(e).toLowerCase() === c.key.toLowerCase()
  );
}

/**
 * Is this combo safe to bind? It needs Ctrl, Alt or Meta (or be F1-F12), and
 * must not take a key the terminal needs.
 */
export function bindable(s: string): boolean {
  const c = parseCombo(s);
  if (!c) return false;
  if (!c.ctrl && !c.alt && !c.meta) return /^F([1-9]|1[0-2])$/.test(c.key);
  const plainCtrl = c.ctrl && !c.shift && !c.alt && !c.meta;
  return !(plainCtrl && ["C", "V"].includes(c.key));
}

/** Turn a keydown into a combo string, or null if only modifiers are down. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.shiftKey) parts.push("Shift");
  if (e.altKey) parts.push("Alt");
  if (e.metaKey) parts.push("Meta");
  parts.push(keyName(e));
  return parts.join("+");
}

export class Keybinds {
  private bound: { action: Action; combo: Combo }[] = [];
  enabled = true;

  constructor(private run: (a: Action) => void) {
    window.addEventListener("keydown", (e) => this.onKey(e), { capture: true });
  }

  set(map: Record<Action, string>): void {
    this.bound = [];
    for (const [action, s] of Object.entries(map) as [Action, string][]) {
      const combo = parseCombo(s);
      if (combo) this.bound.push({ action, combo });
    }
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.enabled || e.isComposing) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || (t.tagName === "TEXTAREA" && !t.classList.contains("xterm-helper-textarea")))) return;
    const hit = this.bound.find((b) => matches(b.combo, e));
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    // Holding a key must not close or open pane after pane.
    if (e.repeat) return;
    this.run(hit.action);
  }
}
