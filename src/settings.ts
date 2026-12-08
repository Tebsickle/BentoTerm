// Small settings overlay: shells, font, theme, gap, drag modifier, keybinds.

import { ACTIONS, Config, configPath, Modifier, normalize, ShellDef } from "./config";
import { invoke } from "@tauri-apps/api/core";
import { bindable, comboFromEvent, parseCombo } from "./keybinds";

export interface SettingsHooks {
  save(cfg: Config): Promise<void>;
  setKeybindsEnabled(on: boolean): void;
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}

function field(label: string, input: HTMLElement): HTMLElement {
  return h("label", { className: "field" }, h("span", {}, label), input);
}

export class Settings {
  private overlay: HTMLDivElement | null = null;
  /** Ends the keybind capture in progress, if any. */
  private stopCapture: (() => void) | null = null;

  constructor(private hooks: SettingsHooks) {}

  get isOpen(): boolean {
    return this.overlay != null;
  }

  async open(cfg: Config): Promise<void> {
    if (this.overlay) return;
    this.hooks.setKeybindsEnabled(false);
    const draft: Config = JSON.parse(JSON.stringify(cfg));

    const fontFamily = h("input", { type: "text", value: draft.font.family });
    const fontSize = h("input", { type: "number", min: "6", max: "48", value: String(draft.font.size) });
    const gap = h("input", { type: "number", min: "0", max: "24", value: String(draft.gap) });
    const anim = h("input", { type: "checkbox", checked: draft.animations });
    const fab = h("input", { type: "checkbox", checked: draft.showNewButton });
    const fill = h("select");
    for (const [v, label] of [
      ["rows", "Underneath both (fill rows)"],
      ["cols", "Under the left one (fill columns)"],
    ] as const) {
      fill.append(h("option", { value: v, textContent: label, selected: v === draft.autoFill }));
    }
    const bg = h("input", { type: "color", value: draft.theme.background });
    const fg = h("input", { type: "color", value: draft.theme.foreground });
    const accent = h("input", { type: "color", value: draft.theme.accent });

    const defShell = h("select");
    const fillShells = (shells: Record<string, ShellDef>) => {
      defShell.replaceChildren(
        ...Object.entries(shells).map(([k, s]) =>
          h("option", { value: k, textContent: s.name || k, selected: k === draft.defaultShell }),
        ),
      );
    };
    fillShells(draft.shells);

    const dragMod = h("select");
    for (const m of ["Alt", "Ctrl", "Shift", "Meta"] as Modifier[]) {
      dragMod.append(h("option", { value: m, textContent: m, selected: m === draft.dragModifier }));
    }

    const shellsJson = h("textarea", {
      className: "shells-json",
      spellcheck: false,
      value: JSON.stringify(draft.shells, null, 2),
    });
    const shellsErr = h("div", { className: "error" });
    shellsJson.addEventListener("input", () => {
      try {
        const parsed = JSON.parse(shellsJson.value);
        const n = normalize({ shells: parsed });
        shellsErr.textContent = "";
        const chosen = defShell.value; // keep the user's pick if it still exists
        fillShells(n.shells);
        if (Object.hasOwn(n.shells, chosen)) defShell.value = chosen;
      } catch (e) {
        shellsErr.textContent = "Invalid JSON";
      }
    });

    const keyErr = h("div", { className: "error" });
    const sameCombo = (a: string, b: string) => {
      const x = parseCombo(a), y = parseCombo(b);
      return !!x && !!y && JSON.stringify(x).toLowerCase() === JSON.stringify(y).toLowerCase();
    };
    const keyRows = ACTIONS.map(({ action, label }) => {
      const btn = h("button", { className: "key-capture", textContent: draft.keybinds[action] });
      btn.addEventListener("click", () => {
        this.stopCapture?.(); // only one capture at a time
        btn.textContent = "Press keys…";
        btn.classList.add("capturing");
        keyErr.textContent = "";
        const onKey = (e: KeyboardEvent) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Escape") return done();
          const c = comboFromEvent(e);
          if (!c) return; // modifiers only so far
          if (!bindable(c)) {
            keyErr.textContent = `${c} can't be bound: use Ctrl, Alt or Win (not Ctrl+C / Ctrl+V), or F1–F12`;
            return done();
          }
          const clash = ACTIONS.find((o) => o.action !== action && sameCombo(draft.keybinds[o.action], c));
          if (clash) {
            keyErr.textContent = `${c} is already used by "${clash.label}"`;
            return done();
          }
          draft.keybinds[action] = c;
          done();
        };
        const done = () => {
          window.removeEventListener("keydown", onKey, true);
          btn.textContent = draft.keybinds[action];
          btn.classList.remove("capturing");
          this.stopCapture = null;
        };
        this.stopCapture = done;
        window.addEventListener("keydown", onKey, true);
      });
      return h("div", { className: "key-row" }, h("span", {}, label), btn);
    });

    const cwdInput = h("input", {
      type: "text",
      value: draft.defaultCwd,
      placeholder: "Home folder",
      spellcheck: false,
    });
    const cwdErr = h("div", { className: "error" });
    let cwdTimer = 0;
    const checkCwd = () => {
      clearTimeout(cwdTimer);
      cwdTimer = window.setTimeout(async () => {
        const ok = await invoke<boolean>("dir_exists", { path: cwdInput.value }).catch(() => true);
        cwdErr.textContent = ok ? "" : "Folder not found: new terminals will open in your home folder";
      }, 250);
    };
    cwdInput.addEventListener("input", checkCwd);
    checkCwd();

    const pathEl = h("code", { className: "cfg-path" });
    configPath().then((p) => (pathEl.textContent = p));

    const cancel = h("button", { className: "btn", textContent: "Cancel" });
    const save = h("button", { className: "btn primary", textContent: "Save" });

    const panel = h(
      "div",
      { className: "settings" },
      h("h2", {}, "Settings"),
      h(
        "div",
        { className: "cols" },
        h(
          "section",
          {},
          h("h3", {}, "Appearance"),
          field("Font family", fontFamily),
          field("Font size", fontSize),
          field("Gap (px)", gap),
          h("label", { className: "check" }, anim, h("span", {}, "Animate layout changes")),
          h("label", { className: "check" }, fab, h("span", {}, "Show New button (bottom right)")),
          field("3rd terminal opens", fill),
          h("div", { className: "colors" }, field("Background", bg), field("Text", fg), field("Accent", accent)),
          h("h3", {}, "Shells"),
          field("Default shell", defShell),
          field("Default folder for new terminals", cwdInput),
          cwdErr,
          field("Shell list (JSON)", shellsJson),
          shellsErr,
        ),
        h(
          "section",
          {},
          h("h3", {}, "Keybinds"),
          ...keyRows,
          keyErr,
          field("Drag-to-swap modifier", dragMod),
        ),
      ),
      h("div", { className: "footer" }, h("span", {}, "File: ", pathEl), h("div", {}, cancel, save)),
    );

    const overlay = h("div", { className: "overlay" }, panel);
    overlay.addEventListener("pointerdown", (e) => {
      if (e.target === overlay) this.close();
    });
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).classList.contains("capturing")) this.close();
    });
    cancel.addEventListener("click", () => this.close());
    save.addEventListener("click", async () => {
      let shells = draft.shells;
      try {
        shells = JSON.parse(shellsJson.value);
      } catch {
        shellsErr.textContent = "Fix the shell list JSON before saving";
        return;
      }
      const next = normalize({
        ...draft,
        shells,
        defaultShell: defShell.value,
        defaultCwd: cwdInput.value,
        dragModifier: dragMod.value,
        gap: Number(gap.value),
        animations: anim.checked,
        showNewButton: fab.checked,
        autoFill: fill.value,
        font: { family: fontFamily.value, size: Number(fontSize.value) },
        theme: { background: bg.value, foreground: fg.value, accent: accent.value },
      });
      try {
        await this.hooks.save(next);
      } catch (e) {
        shellsErr.textContent = `Could not save: ${e}`;
        return;
      }
      this.close();
    });

    document.body.appendChild(overlay);
    this.overlay = overlay;
    fontFamily.focus();
  }

  close(): void {
    this.stopCapture?.();
    this.overlay?.remove();
    this.overlay = null;
    this.hooks.setKeybindsEnabled(true);
  }
}
