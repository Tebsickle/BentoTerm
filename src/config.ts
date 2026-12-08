import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface ShellDef {
  name?: string;
  command: string;
  args: string[];
}

export type Action =
  | "newTerminal"
  | "closeTerminal"
  | "focusLeft"
  | "focusRight"
  | "focusUp"
  | "focusDown"
  | "toggleZoom";

export type Modifier = "Alt" | "Ctrl" | "Shift" | "Meta";

export interface Config {
  defaultShell: string;
  /** Folder new terminals start in; empty = home. Supports ~ and %VARS%. */
  defaultCwd: string;
  shells: Record<string, ShellDef>;
  font: { family: string; size: number };
  theme: { background: string; foreground: string; accent: string };
  gap: number;
  animations: boolean;
  /** The floating New button, bottom right. */
  showNewButton: boolean;
  /** Auto grid fill: "rows" (3rd terminal under both) or "cols" (under the left one). */
  autoFill: "rows" | "cols";
  dragModifier: Modifier;
  keybinds: Record<Action, string>;
}

export const ACTIONS: { action: Action; label: string }[] = [
  { action: "newTerminal", label: "New terminal" },
  { action: "closeTerminal", label: "Close terminal" },
  { action: "focusLeft", label: "Focus left" },
  { action: "focusRight", label: "Focus right" },
  { action: "focusUp", label: "Focus up" },
  { action: "focusDown", label: "Focus down" },
  { action: "toggleZoom", label: "Maximize pane" },
];

export const DEFAULT_CONFIG: Config = {
  defaultShell: "powershell",
  defaultCwd: "",
  shells: {
    powershell: { name: "PowerShell", command: "pwsh.exe|powershell.exe", args: ["-NoLogo"] },
    cmd: { name: "Command Prompt", command: "cmd.exe", args: [] },
  },
  font: { family: "Cascadia Mono, Consolas, monospace", size: 14 },
  theme: { background: "#1e1e1e", foreground: "#d4d4d4", accent: "#4c9aff" },
  gap: 6,
  animations: true,
  showNewButton: true,
  autoFill: "rows",
  dragModifier: "Alt",
  keybinds: {
    // Ctrl+Shift so plain Ctrl+T / Ctrl+W still reach the shell and editors
    // (readline transpose / delete-word, vim window prefix, nano search).
    newTerminal: "Ctrl+Shift+T",
    closeTerminal: "Ctrl+Shift+W",
    focusLeft: "Alt+Left",
    focusRight: "Alt+Right",
    focusUp: "Alt+Up",
    focusDown: "Alt+Down",
    toggleZoom: "Ctrl+Shift+Z",
  },
};

const isObj = (x: unknown): x is Record<string, any> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Fill in anything missing or malformed from the defaults. */
export function normalize(raw: unknown): Config {
  const d = DEFAULT_CONFIG;
  const r = isObj(raw) ? raw : {};
  const shells: Record<string, ShellDef> = {};
  if (isObj(r.shells)) {
    for (const [k, v] of Object.entries(r.shells)) {
      if (k === "__proto__") continue;
      if (isObj(v) && typeof v.command === "string" && v.command) {
        shells[k] = {
          name: typeof v.name === "string" ? v.name : k,
          command: v.command,
          args: Array.isArray(v.args) ? v.args.map(String) : [],
        };
      }
    }
  }
  if (!Object.keys(shells).length) Object.assign(shells, d.shells);
  const str = (v: unknown, f: string) => (typeof v === "string" && v ? v : f);
  // Colours must be #rrggbb: the settings colour pickers and the "+alpha"
  // selection colour only work with that form.
  const color = (v: unknown, f: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : f);
  const num = (v: unknown, f: number, lo: number, hi: number) =>
    typeof v === "number" && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : f;
  const font = isObj(r.font) ? r.font : {};
  const theme = isObj(r.theme) ? r.theme : {};
  const kb = isObj(r.keybinds) ? r.keybinds : {};
  const keybinds = { ...d.keybinds };
  for (const { action } of ACTIONS) if (typeof kb[action] === "string") keybinds[action] = kb[action];
  const mods: Modifier[] = ["Alt", "Ctrl", "Shift", "Meta"];
  const defaultShell = str(r.defaultShell, d.defaultShell);
  return {
    defaultShell: Object.hasOwn(shells, defaultShell) ? defaultShell : Object.keys(shells)[0],
    defaultCwd: typeof r.defaultCwd === "string" ? r.defaultCwd.trim() : d.defaultCwd,
    shells,
    font: { family: str(font.family, d.font.family), size: num(font.size, d.font.size, 6, 48) },
    theme: {
      background: color(theme.background, d.theme.background),
      foreground: color(theme.foreground, d.theme.foreground),
      accent: color(theme.accent, d.theme.accent),
    },
    gap: num(r.gap, d.gap, 0, 24),
    animations: typeof r.animations === "boolean" ? r.animations : d.animations,
    showNewButton: typeof r.showNewButton === "boolean" ? r.showNewButton : d.showNewButton,
    autoFill: r.autoFill === "cols" || r.autoFill === "rows" ? r.autoFill : d.autoFill,
    dragModifier: mods.includes(r.dragModifier) ? r.dragModifier : d.dragModifier,
    keybinds,
  };
}

let lastWritten = "";

/** Load config.json; on first run write defaults plus detected shells. */
export async function loadConfig(): Promise<Config> {
  const text = await invoke<string | null>("config_load");
  if (text != null) {
    try {
      return normalize(JSON.parse(text));
    } catch {
      console.warn("config.json is not valid JSON; using defaults");
      return normalize({});
    }
  }
  const shells = await invoke<Record<string, ShellDef>>("detect_shells").catch(() => DEFAULT_CONFIG.shells);
  const cfg = normalize({ ...DEFAULT_CONFIG, shells });
  await saveConfig(cfg);
  return cfg;
}

export async function saveConfig(cfg: Config): Promise<void> {
  lastWritten = JSON.stringify(cfg, null, 2);
  await invoke("config_save", { text: lastWritten });
}

export function configPath(): Promise<string> {
  return invoke<string>("config_path");
}

/** Call cb with the new config whenever config.json changes on disk. */
export function onConfigChanged(cb: (cfg: Config) => void): void {
  listen("config-changed", async () => {
    const text = await invoke<string | null>("config_load");
    if (text == null || text === lastWritten) return;
    try {
      cb(normalize(JSON.parse(text)));
    } catch {
      // Mid-edit invalid JSON: keep the current config.
    }
  });
}
