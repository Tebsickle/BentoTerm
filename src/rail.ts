// The top bar: settings (left), New + shell menu (centre), window controls
// (right, Windows-style). The bar itself is the window drag area.

import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Config } from "./config";

export interface RailHooks {
  newTerminal(shellKey?: string): void;
  openSettings(): void;
  close(): Promise<void>;
}

// Segoe Fluent / MDL2 glyphs give the native Windows caption-button look.
const GLYPH = { min: "", max: "", restore: "", close: "", gear: "" };
// Mini version of the app icon: four bento cells.
const LOGO = `<svg class="logo" viewBox="0 0 16 16" aria-hidden="true">
  <rect x="1" y="1" width="8.5" height="6.5" rx="1.6" fill="#4c9aff"/>
  <rect x="10.5" y="1" width="4.5" height="6.5" rx="1.6" fill="#ffb84d"/>
  <rect x="1" y="8.5" width="4.5" height="6.5" rx="1.6" fill="#5ec98c"/>
  <rect x="6.5" y="8.5" width="8.5" height="6.5" rx="1.6" fill="#e86a92"/>
</svg>`;

const ICON = {
  more: `<svg viewBox="0 0 10 10"><path d="M2.5 3.75L5 6.25L7.5 3.75"/></svg>`,
};

function button(cls: string, title: string, html: string, onClick: (e: MouseEvent) => void) {
  const b = document.createElement("button");
  b.className = cls;
  b.title = title;
  b.innerHTML = html;
  b.addEventListener("click", onClick);
  return b;
}

function div(cls: string, drag: boolean, ...kids: HTMLElement[]) {
  const d = document.createElement("div");
  d.className = cls;
  if (drag) d.setAttribute("data-tauri-drag-region", "");
  d.append(...kids);
  return d;
}

function brand(): HTMLElement {
  const b = document.createElement("div");
  b.className = "brand";
  b.setAttribute("data-tauri-drag-region", "");
  b.innerHTML = `${LOGO}<span class="brand-name"><span class="brand-a">Bento</span><span class="brand-b">Term</span></span>`;
  for (const el of b.querySelectorAll("*")) el.setAttribute("data-tauri-drag-region", "");
  return b;
}

export class Rail {
  private menu: HTMLDivElement | null = null;
  private cfg!: Config;
  private fab: HTMLDivElement;

  constructor(el: HTMLElement, private hooks: RailHooks) {
    const win = getCurrentWindow();
    el.setAttribute("data-tauri-drag-region", "");

    const settings = button("bar-btn open-settings", "Settings", GLYPH.gear, () => this.hooks.openSettings());

    // Floating New ▾ button, bottom right of the window.
    const split: HTMLDivElement = div(
      "split fab",
      false,
      button("split-main", "New terminal", `<span class="fab-plus">+</span>New`, () => this.hooks.newTerminal()),
      button("split-more", "Choose shell", ICON.more, (e) => {
        e.stopPropagation();
        this.toggleMenu(split);
      }),
    );

    const max = button("caption", "Maximize", GLYPH.max, () => win.toggleMaximize());
    const controls = div(
      "captions",
      false,
      button("caption", "Minimize", GLYPH.min, () => win.minimize()),
      max,
      button("caption caption-close", "Close", GLYPH.close, () => this.hooks.close()),
    );

    const syncMax = async () => {
      const m = await win.isMaximized();
      max.textContent = m ? GLYPH.restore : GLYPH.max;
      max.title = m ? "Restore" : "Maximize";
    };
    win.onResized(() => syncMax());
    syncMax();

    el.replaceChildren(
      div("bar-left", true, settings),
      div("bar-center", true, brand()),
      div("bar-right", true, controls),
    );
    document.getElementById("app")!.appendChild(split);
    this.fab = split;

    document.addEventListener("pointerdown", (e) => {
      if (this.menu && !this.menu.contains(e.target as Node)) this.closeMenu();
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (this.menu && e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          this.closeMenu();
        }
      },
      true,
    );
  }

  setConfig(cfg: Config): void {
    this.cfg = cfg;
    if (this.menu) this.closeMenu();
    this.fab.hidden = !cfg.showNewButton;
  }

  private toggleMenu(anchor: HTMLElement): void {
    if (this.menu) return this.closeMenu();
    const m = document.createElement("div");
    m.className = "shell-menu";
    for (const [key, s] of Object.entries(this.cfg.shells)) {
      const item = document.createElement("button");
      item.className = "shell-item";
      item.textContent = s.name || key;
      if (key === this.cfg.defaultShell) item.classList.add("default");
      item.addEventListener("click", () => {
        this.closeMenu();
        this.hooks.newTerminal(key);
      });
      m.appendChild(item);
    }
    document.body.appendChild(m);
    // Open upward from the floating button, right-aligned with it.
    const r = anchor.getBoundingClientRect();
    m.style.left = `${Math.max(4, r.right - m.offsetWidth)}px`;
    m.style.top = `${Math.max(4, r.top - m.offsetHeight - 6)}px`;
    this.menu = m;
    anchor.classList.add("open");
  }

  private closeMenu(): void {
    this.menu?.remove();
    this.menu = null;
    document.querySelector(".split.open")?.classList.remove("open");
  }
}
