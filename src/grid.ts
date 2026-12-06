// Renders the layout model as nested flexboxes with splitters between items.
// Pane elements are re-parented, never recreated, so shells and scrollback survive.

import {
  addPane,
  emptyLayout,
  evenRow,
  evenRows,
  Layout,
  paneIds,
  removePane,
  swapPanes,
} from "./layout";
import { Motion } from "./motion";
import { makeSplitter } from "./splitter";
import type { Pane } from "./pane";

const MIN_W = 120;
const MIN_H = 60;
/** Decelerate (things arriving / appearing). */
const EASE_OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** Accelerate (things leaving). */
const EASE_IN = "cubic-bezier(0.4, 0, 1, 1)";
/** New windows start at this fraction of their size, centred on their slot. */
const POP_FROM = 0.86;

function shrink(r: DOMRect, f: number): DOMRect {
  return new DOMRect(r.left + (r.width * (1 - f)) / 2, r.top + (r.height * (1 - f)) / 2, r.width * f, r.height * f);
}

function near(a: DOMRect, b: DOMRect): boolean {
  return (
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

export interface GridHooks {
  onChange(): void; // layout changed (save session)
}

export class Grid {
  layout: Layout = emptyLayout();
  readonly panes = new Map<string, Pane>();
  zoomed: string | null = null;
  focused: string | null = null;
  private rendered = false;
  private motion: Motion;
  /** Animate layout changes (add, remove, swap, zoom, even-out). */
  animate = true;

  constructor(readonly root: HTMLElement, private hooks: GridHooks) {
    this.motion = new Motion(root, (id) => this.settled(id));
    // Targets are stale once the window changes size: land everything now.
    window.addEventListener("resize", () => this.motion.finishAll());
  }

  /** A pane finished moving: let its terminal fit the final size. */
  private settled(id: string): void {
    const p = this.panes.get(id);
    if (!p) return;
    p.holdFit = false;
    p.scheduleFit(0);
  }

  get count(): number {
    return this.panes.size;
  }

  /** Add a pane to the auto-tiled grid (or to a prebuilt layout slot). */
  add(p: Pane, placeInLayout = true): void {
    this.panes.set(p.id, p);
    if (placeInLayout) addPane(this.layout, p.id);
    this.zoomed = null;
  }

  remove(id: string): void {
    const p = this.panes.get(id);
    if (!p) return;
    const order = this.visualOrder();
    const idx = order.indexOf(id);
    const at = p.el.isConnected ? p.el.getBoundingClientRect() : null;
    this.panes.delete(id);
    removePane(this.layout, id);
    if (this.zoomed === id) this.zoomed = null;
    this.render();
    this.animateOut(p, at);
    if (this.focused === id) {
      this.focused = null;
      const rest = order.filter((x) => x !== id);
      const next = rest[Math.min(idx, rest.length - 1)];
      if (next) this.focus(next);
    }
    this.hooks.onChange();
  }

  /**
   * Swap two panes. `lifted` is where the dragged pane (a) is on screen at
   * drop time, so it flies from the cursor into its new slot.
   */
  swap(a: string, b: string, lifted?: DOMRect): void {
    if (!swapPanes(this.layout, a, b)) {
      if (lifted) this.settleFrom(a, lifted);
      return;
    }
    this.render(lifted ? new Map([[a, lifted]]) : undefined);
    this.focus(a);
    this.hooks.onChange();
  }

  /** A dragged pane was dropped nowhere: glide it back home from `from`. */
  settleFrom(id: string, from: DOMRect): void {
    this.render(new Map([[id, from]]));
  }

  toggleZoom(id?: string): void {
    if (id) this.setFocused(id);
    if (!this.focused) return;
    this.zoomed = this.zoomed ? null : this.focused;
    this.render();
    this.focus(this.focused);
  }

  focus(id: string): void {
    const p = this.panes.get(id);
    if (!p) return;
    if (this.zoomed && this.zoomed !== id) {
      this.zoomed = id; // follow focus while zoomed
      this.render();
    }
    this.setFocused(id);
    p.focus();
  }

  /** Mark a pane focused without stealing DOM focus (used by pane hooks). */
  setFocused(id: string): void {
    if (this.focused === id || !this.panes.has(id)) return;
    this.focused = id;
    for (const [pid, p] of this.panes) p.setFocused(pid === id);
  }

  visualOrder(): string[] {
    return paneIds(this.layout);
  }

  /** Nearest pane in a direction, by on-screen rectangles (works with uneven rows). */
  neighbor(dir: "left" | "right" | "up" | "down"): string | null {
    if (!this.focused || this.zoomed) return null;
    const cur = this.panes.get(this.focused)?.el.getBoundingClientRect();
    if (!cur) return null;
    const cx = cur.left + cur.width / 2;
    const cy = cur.top + cur.height / 2;
    let best: string | null = null;
    let bestScore = Infinity;
    for (const [id, p] of this.panes) {
      if (id === this.focused) continue;
      const r = p.el.getBoundingClientRect();
      let primary: number;
      let overlap: number;
      if (dir === "left" || dir === "right") {
        primary = dir === "left" ? cur.left - r.right : r.left - cur.right;
        overlap = Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top);
      } else {
        primary = dir === "up" ? cur.top - r.bottom : r.top - cur.bottom;
        overlap = Math.min(cur.right, r.right) - Math.max(cur.left, r.left);
      }
      if (primary < -2) continue; // not in that direction
      const ox = r.left + r.width / 2 - cx;
      const oy = r.top + r.height / 2 - cy;
      const off = dir === "left" || dir === "right" ? Math.abs(oy) : Math.abs(ox);
      const score = primary * 4 + off + (overlap > 0 ? 0 : 10000);
      if (score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  /**
   * Lay out the current model. With animation on, every pane springs from
   * where it is on screen now (or from `from`, e.g. a dropped pane) to its
   * new slot, keeping any velocity it already had.
   */
  render(from?: Map<string, DOMRect>): void {
    // Refocus the terminal afterwards, unless the user is typing in an input
    // (e.g. renaming a pane), which a re-render must not interrupt.
    const active = document.activeElement;
    const hadFocus = this.root.contains(active) && active?.tagName !== "INPUT";
    for (const [id, p] of this.panes) p.setZoomed(this.zoomed === id);

    const anim = this.animate && this.rendered;
    const before = anim ? this.measure() : null;
    const vel = anim ? this.motion.velocities() : null;
    this.motion.releaseAll(); // back into flow so the new layout can be measured

    this.renderInner();
    this.startNew();
    this.updateBehind(anim);

    if (anim) this.play(before!, vel!, from);
    else {
      for (const p of this.panes.values()) p.holdFit = false;
      if (!this.rendered && this.animate) this.intro();
    }
    this.rendered = true;
    if (hadFocus && this.focused) this.panes.get(this.focused)?.focus();
  }

  // ---- animation ----

  /** On-screen boxes of the visible panes, mid-flight ones included. */
  private measure(): Map<string, DOMRect> {
    const m = new Map<string, DOMRect>();
    for (const [id, p] of this.panes) {
      // Panes hidden behind a maximized one are still laid out in their slots,
      // so they're measured too: on restore they fade in place, not pop in.
      const r = p.el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) m.set(id, r);
    }
    return m;
  }

  /** Open terminals that haven't started yet, while they're at their final size. */
  private startNew(): void {
    for (const p of this.panes.values()) {
      if (!p.isStarted && p.el.isConnected) p.start().catch((e) => console.error("pane start failed", e));
    }
  }

  private play(before: Map<string, DOMRect>, vel: Map<string, { x: number; y: number; w: number; h: number }>, from?: Map<string, DOMRect>): void {
    // Measure every target first: taking one pane out of flow to animate it
    // would change its neighbours' measured slots.
    const targets = new Map<string, DOMRect>();
    for (const [id, p] of this.panes) {
      if (this.zoomed && id !== this.zoomed) continue; // behind the overlay: stays put
      const to = p.el.getBoundingClientRect();
      if (to.width > 0 && to.height > 0) targets.set(id, to);
    }
    // Fit terminals to their final size while everything is still in flow.
    for (const [id, p] of this.panes) {
      if (!targets.has(id)) continue;
      p.holdFit = false;
      p.fitNow();
    }
    for (const [id, to] of targets) {
      const p = this.panes.get(id)!;
      let start = from?.get(id) ?? before.get(id);
      const v = vel.get(id);
      if (!start) {
        // A new window: pops open from slightly smaller, fading in.
        start = shrink(to, POP_FROM);
        p.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: EASE_OUT });
      } else if (!v && near(start, to)) {
        continue;
      }
      // The terminal already has its final size; the box now moves around
      // that content instead of reflowing it every frame.
      p.holdFit = true;
      if (from?.has(id) || id === this.zoomed) p.el.classList.add("anim-top");
      this.motion.animate(id, p.el, start, to, v);
    }
  }

  /** Panes behind a maximized one fade out (and back in), keeping their size. */
  private updateBehind(anim: boolean): void {
    for (const [id, p] of this.panes) {
      const el = p.el;
      const hide = !!this.zoomed && id !== this.zoomed;
      const hidden = el.dataset.behind === "1";
      if (hide === hidden) continue;
      el.dataset.behind = hide ? "1" : "";
      const current = Number(getComputedStyle(el).opacity) || 0;
      for (const a of el.getAnimations()) a.cancel();
      if (hide) {
        if (!anim) {
          el.classList.add("behind");
          continue;
        }
        el.animate([{ opacity: current }, { opacity: 0 }], { duration: 150, easing: EASE_IN }).onfinish = () => {
          if (el.dataset.behind === "1") el.classList.add("behind");
        };
      } else {
        el.classList.remove("behind");
        if (anim) el.animate([{ opacity: hidden ? 0 : current }, { opacity: 1 }], { duration: 220, delay: 60, easing: EASE_OUT, fill: "backwards" });
      }
    }
  }

  /** First paint: panes settle in one after another. */
  private intro(): void {
    this.visualOrder().forEach((id, i) => {
      this.panes.get(id)?.el.animate(
        [
          { opacity: 0, transform: "translateY(10px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 340, delay: 45 * i, easing: EASE_OUT, fill: "backwards" },
      );
    });
  }

  /** A closed window shrinks and fades where it was while the others fill in. */
  private animateOut(p: Pane, at: DOMRect | null): void {
    // A pane hidden behind a maximized one just goes: fading it out on top
    // would flash it over the maximized pane.
    if (!this.animate || !at || at.width === 0 || p.el.classList.contains("behind")) {
      p.dispose();
      return;
    }
    const el = p.el;
    for (const a of el.getAnimations({ subtree: true })) a.cancel();
    el.classList.remove("anim", "anim-top", "zoomed", "behind");
    Object.assign(el.style, {
      position: "fixed",
      left: `${at.left}px`,
      top: `${at.top}px`,
      width: `${at.width}px`,
      height: `${at.height}px`,
      zIndex: "30",
      pointerEvents: "none",
    });
    document.body.appendChild(el);
    el.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(0.9)" },
      ],
      { duration: 170, easing: EASE_IN, fill: "forwards" },
    ).finished.finally(() => p.dispose());
  }

  private renderInner(): void {
    // There is always at least one pane: the last one can't be closed.
    if (!paneIds(this.layout).length) {
      this.root.replaceChildren();
      return;
    }

    // Maximize is an overlay: the normal layout stays underneath (so the other
    // terminals keep their size), and the maximized pane floats over it, with
    // an empty slot holding its place in the row.
    if (this.zoomed && !this.panes.has(this.zoomed)) this.zoomed = null;
    this.root.classList.toggle("zoomed", !!this.zoomed);
    for (const [id, p] of this.panes) p.el.classList.toggle("zoomed", id === this.zoomed);

    const out: HTMLElement[] = [];
    const rowEls: HTMLDivElement[] = [];
    let zoomedEl: HTMLElement | null = null;
    this.layout.rows.forEach((row, ri) => {
      const rowEl = document.createElement("div");
      rowEl.className = "row";
      rowEl.style.flexGrow = String(row.height);
      rowEls.push(rowEl);

      row.panes.forEach((cell, ci) => {
        const p = this.panes.get(cell.id);
        if (!p) return;
        if (ci > 0) {
          const prev = this.panes.get(row.panes[ci - 1].id);
          if (prev) {
            const left = row.panes[ci - 1];
            rowEl.appendChild(
              makeSplitter({
                axis: "x",
                a: prev.el,
                b: p.el,
                get: () => [left.width, cell.width],
                set: (fa, fb) => {
                  left.width = fa;
                  cell.width = fb;
                  prev.el.style.flexGrow = String(fa);
                  p.el.style.flexGrow = String(fb);
                },
                minPx: MIN_W,
                onEnd: () => this.hooks.onChange(),
                onDouble: () => {
                  evenRow(row);
                  this.render();
                  this.hooks.onChange();
                },
              }),
            );
          }
        }
        p.el.style.flexGrow = String(cell.width);
        if (cell.id === this.zoomed) {
          const slot = document.createElement("div");
          slot.className = "pane-slot";
          slot.style.flexGrow = String(cell.width);
          rowEl.appendChild(slot);
          zoomedEl = p.el; // appended after the rows; .zoomed floats it over them
        } else {
          rowEl.appendChild(p.el);
        }
      });

      if (ri > 0) {
        const above = this.layout.rows[ri - 1];
        const aboveEl = rowEls[ri - 1];
        out.push(
          makeSplitter({
            axis: "y",
            a: aboveEl,
            b: rowEl,
            get: () => [above.height, row.height],
            set: (fa, fb) => {
              above.height = fa;
              row.height = fb;
              aboveEl.style.flexGrow = String(fa);
              rowEl.style.flexGrow = String(fb);
            },
            minPx: MIN_H,
            onEnd: () => this.hooks.onChange(),
            onDouble: () => {
              evenRows(this.layout);
              this.render();
              this.hooks.onChange();
            },
          }),
        );
      }
      out.push(rowEl);
    });
    if (zoomedEl) out.push(zoomedEl);
    this.root.replaceChildren(...out);
  }
}
