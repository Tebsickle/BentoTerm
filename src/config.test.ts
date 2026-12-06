import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, normalize } from "./config";
import { bindable, parseCombo } from "./keybinds";

describe("normalize", () => {
  it("fills defaults for garbage input", () => {
    expect(normalize(null)).toEqual(DEFAULT_CONFIG);
    expect(normalize({ gap: "x", font: 3 })).toEqual(DEFAULT_CONFIG);
  });

  it("only accepts #rrggbb colours", () => {
    const c = normalize({ theme: { background: "rgb(1,2,3)", foreground: "#abc", accent: "#A1B2C3" } });
    expect(c.theme.background).toBe(DEFAULT_CONFIG.theme.background);
    expect(c.theme.foreground).toBe(DEFAULT_CONFIG.theme.foreground);
    expect(c.theme.accent).toBe("#A1B2C3");
  });

  it("clamps numbers", () => {
    const c = normalize({ gap: 999, font: { size: 1 } });
    expect(c.gap).toBe(24);
    expect(c.font.size).toBe(6);
  });

  it("ignores prototype keys in shells and defaultShell", () => {
    const c = normalize(JSON.parse('{"shells":{"__proto__":{"command":"x.exe"},"a":{"command":"a.exe"}},"defaultShell":"toString"}'));
    expect(Object.keys(c.shells)).toEqual(["a"]);
    expect(c.defaultShell).toBe("a");
  });
});

describe("keybinds", () => {
  it("parses combos, including the plus key", () => {
    expect(parseCombo("Ctrl+Shift+T")).toEqual({ ctrl: true, shift: true, alt: false, meta: false, key: "T" });
    expect(parseCombo("Ctrl++")?.key).toBe("+");
    expect(parseCombo("Ctrl+")).toBeNull();
  });

  it("rejects combos that would eat terminal input", () => {
    expect(bindable("A")).toBe(false);
    expect(bindable("Shift+Enter")).toBe(false);
    expect(bindable("Ctrl+C")).toBe(false);
    expect(bindable("Ctrl+V")).toBe(false);
    expect(bindable("Ctrl+Shift+C")).toBe(true);
    expect(bindable("Alt+Left")).toBe(true);
    expect(bindable("F5")).toBe(true);
  });

  it("defaults are all bindable", () => {
    for (const s of Object.values(DEFAULT_CONFIG.keybinds)) expect(bindable(s)).toBe(true);
  });
});
