import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./animations.css";

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Action, Config, loadConfig, normalize, onConfigChanged, saveConfig } from "./config";
import { attachDragSwap } from "./dragswap";
import { Grid } from "./grid";
import { Keybinds } from "./keybinds";
import { fromSaved } from "./layout";
import { fromRows, Node, sanitize, setFill } from "./tree";
import { Pane, PaneHooks } from "./pane";
import { isSafeCwd } from "./termtext";
import { Rail } from "./rail";
import { Settings } from "./settings";

interface SavedPane {
  width: number;
  shell: string;
  cwd: string | null;
  title?: string | null;
}
/** v1: rows of panes (auto grid only). */
interface SavedSessionV1 {
  version: 1;
  rows: { height: number; panes: SavedPane[] }[];
  focused: number;
}
type SavedNode =
  | { size: number; shell: string; cwd: string | null; title?: string | null }
  | { size: number; dir: "row" | "col"; children: SavedNode[] };
/** v2: the split tree. */
interface SavedSession {
  version: 2;
  auto: boolean;
  /** Fill of the auto grid when saved (missing: "rows"). */
  fill?: "rows" | "cols";
  root: SavedNode | null;
  focused: number;
}

let cfg: Config = normalize({});
let nextId = 1;
let closing = false;
let saveTimer = 0;

const gridEl = document.getElementById("grid")!;
const railEl = document.getElementById("rail")!;

const grid = new Grid(gridEl, {
  onChange: () => {
    syncLastPane();
    scheduleSave();
  },
});

/** The last terminal can't be closed from the UI (its × is hidden, CSS keys off
 *  this class, and the close keybind ignores it): only `exit` in its shell does,
 *  and that closes the window. */
function syncLastPane(): void {
  gridEl.classList.toggle("last-pane", grid.count <= 1);
}

function closePane(id: string): void {
  if (grid.count <= 1) return;
  grid.remove(id);
  syncLastPane();
}

async function renamePane(id: string): Promise<void> {
  const p = grid.panes.get(id);
  if (!p) return;
  if (grid.zoomed && grid.zoomed !== id) grid.focus(id);
  const v = await p.editName();
  if (v != null) {
    const t = v.trim();
    p.title = t && t !== p.shellName ? t : null;
    p.updateHeader();
    scheduleSave();
  }
  grid.focus(id);
}

/** Save the session and close the window. */
async function quitApp(): Promise<void> {
  if (closing) return;
  closing = true;
  await saveNow();
  await getCurrentWindow().destroy();
}

const paneHooks: PaneHooks = {
  onFocus: (p) => grid.setFocused(p.id),
  onClose: (p) => closePane(p.id),
  onExit: (p) => {
    if (closing) return;
    // A shell that failed right away stays open with the reason, instead of
    // vanishing (or, for the last pane, closing the window).
    if (p.failedToStart) p.promptRestart();
    // The last pane's shell exited (e.g. `exit`): that closes BentoTerm.
    else if (grid.count <= 1) quitApp();
    else closePane(p.id);
  },
  onCwd: () => scheduleSave(),
  onZoom: (p) => grid.toggleZoom(p.id),
};

const keybinds = new Keybinds((a) => runAction(a));

const settings = new Settings({
  save: async (next) => {
    applyConfig(next);
    await saveConfig(next);
  },
  setKeybindsEnabled: (on) => (keybinds.enabled = on),
});

const rail = new Rail(railEl, {
  newTerminal: (key) => newTerminal(key),
  openSettings: () => settings.open(cfg),
  close: () => quitApp(),
});

attachDragSwap({
  root: gridEl,
  modifier: () => cfg.dragModifier,
  zone: (x, y, src) => grid.dropZone(x, y, src),
  drop: (id, target, lifted) => grid.drop(id, target, lifted),
  settle: (id, lifted) => grid.settleFrom(id, lifted),
  focus: (id) => grid.focus(id),
  rename: (id) => renamePane(id),
});

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

function createPane(shellKey: string, cwd: string | null, title: string | null = null): Pane {
  const key = Object.hasOwn(cfg.shells, shellKey) ? shellKey : cfg.defaultShell;
  return new Pane(`p${nextId++}`, key, cfg.shells[key], cwd ?? (cfg.defaultCwd || null), title, cfg, paneHooks);
}

async function newTerminal(shellKey?: string): Promise<void> {
  const p = createPane(shellKey ?? cfg.defaultShell, null);
  grid.add(p);
  syncLastPane();
  grid.render();
  await nextFrame();
  grid.setFocused(p.id);
  await p.start();
  grid.focus(p.id);
  scheduleSave();
}

function runAction(a: Action): void {
  switch (a) {
    case "newTerminal":
      newTerminal();
      break;
    case "closeTerminal":
      if (grid.focused) closePane(grid.focused);
      break;
    case "toggleZoom":
      grid.toggleZoom();
      break;
    case "focusLeft":
    case "focusRight":
    case "focusUp":
    case "focusDown": {
      const dir = a.slice(5).toLowerCase() as "left" | "right" | "up" | "down";
      const n = grid.neighbor(dir);
      if (n) grid.focus(n);
      break;
    }
  }
}

function applyConfig(next: Config): void {
  cfg = next;
  const s = document.documentElement.style;
  s.setProperty("--bg", cfg.theme.background);
  s.setProperty("--fg", cfg.theme.foreground);
  s.setProperty("--accent", cfg.theme.accent);
  s.setProperty("--gap", `${cfg.gap}px`);
  grid.setFill(cfg.autoFill);
  grid.animate = cfg.animations && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  keybinds.set(cfg.keybinds);
  rail.setConfig(cfg);
  for (const p of grid.panes.values()) p.applyConfig(cfg);
}

// ---- session ----

function snapshot(): SavedSession {
  const ids = grid.visualOrder();
  const save = (n: Node): SavedNode => {
    if (n.kind === "split") return { size: n.size, dir: n.dir, children: n.children.map(save) };
    const p = grid.panes.get(n.id)!;
    return { size: n.size, shell: p.shellKey, cwd: p.cwd, title: p.title };
  };
  return {
    version: 2,
    auto: grid.tree.auto,
    fill: grid.tree.fill,
    root: grid.tree.root ? save(grid.tree.root) : null,
    focused: grid.focused ? Math.max(0, ids.indexOf(grid.focused)) : 0,
  };
}

function scheduleSave(): void {
  if (closing) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => saveNow(), 400);
}

async function saveNow(): Promise<void> {
  clearTimeout(saveTimer);
  try {
    await invoke("session_save", { text: JSON.stringify(snapshot()) });
  } catch (e) {
    console.warn("session save failed", e);
  }
}

async function restore(): Promise<boolean> {
  let saved: SavedSession | SavedSessionV1;
  try {
    const text = await invoke<string | null>("session_load");
    if (!text) return false;
    saved = JSON.parse(text);
  } catch {
    return false;
  }

  const created: Pane[] = [];
  const make = (sp: Partial<SavedPane> | undefined): Pane => {
    const p = createPane(
      String(sp?.shell ?? ""),
      typeof sp?.cwd === "string" && isSafeCwd(sp.cwd) ? sp.cwd : null,
      typeof sp?.title === "string" && sp.title ? sp.title : null,
    );
    created.push(p);
    return p;
  };

  let root: Node | null = null;
  let auto = true;
  let fill: "rows" | "cols" = "rows";
  if (saved?.version === 2) {
    const load = (n: any, depth: number): Node | null => {
      if (!n || typeof n !== "object" || depth > 32) return null;
      if (Array.isArray(n.children)) {
        const children = n.children.map((c: any) => load(c, depth + 1)).filter(Boolean) as Node[];
        return children.length ? { kind: "split", dir: n.dir, size: n.size, children } : null;
      }
      return { kind: "leaf", id: make(n).id, size: n.size };
    };
    ({ root, auto, fill } = sanitize(load(saved.root, 0), saved.auto !== false, saved.fill === "cols" ? "cols" : "rows"));
  } else if (Array.isArray((saved as SavedSessionV1)?.rows)) {
    const rows = (saved as SavedSessionV1).rows
      .filter((r) => Array.isArray(r?.panes) && r.panes.length)
      .map((r) => ({ height: r.height, panes: r.panes.map((sp) => ({ id: make(sp).id, width: sp.width })) }));
    root = fromRows(fromSaved(rows));
  } else return false;
  if (!created.length || !root) return false;

  grid.tree = { root, auto, fill };
  setFill(grid.tree, cfg.autoFill); // saved under the other setting: re-tile
  for (const p of created) grid.add(p, false);
  syncLastPane();
  grid.render();
  await nextFrame();
  const focusIdx = Math.min(Math.max(0, saved.focused | 0), created.length - 1);
  await Promise.all(created.map((p) => p.start()));
  grid.focus(grid.visualOrder()[focusIdx]);
  return true;
}

// ---- boot ----

async function boot(): Promise<void> {
  if (import.meta.env.DEV) (window as any).__bento = { grid };
  await invoke("pty_kill_all").catch(() => {});
  applyConfig(await loadConfig().catch(() => normalize({})));
  onConfigChanged((next) => applyConfig(next));

  getCurrentWindow().onCloseRequested(async () => {
    closing = true;
    await saveNow();
  });

  if (!(await restore())) await newTerminal();
}

boot();
