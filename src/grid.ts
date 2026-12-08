// Renders the layout model as nested flexboxes with splitters between items.
// Pane elements are re-parented, never recreated, so shells and scrollback survive.

import { addToTree, dockInTree, emptyTree, Fill, leafIds, Node, removeFromTree, setFill, Side, swapLeaves, Tree } from "./tree";
import { Motion } from "./motion";
import { makeSplitter } from "./splitter";
import type { Pane } from "./pane";

const MIN_W = 120;
const MIN_H = 60;
/** Within this many px of the layout's outer edge, a drop docks to the whole side. */
const EDGE_PX = 28;
/** A drop this close (fraction of the pane) to a pane's edge splits it; nearer the middle swaps. */
const SPLIT_ZONE = 0.3;

/** Where a dragged pane would land. */
export type DropTarget =
  | { kind: "swap"; id: string }
  | { kind: "dock"; id: string | null; side: Side }; // id null: the whole layout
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
  tree: Tree = emptyTree();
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
    if (placeInLayout) {
      const r = this.root.getBoundingClientRect();
      addToTree(this.tree, p.id, r.height > 0 ? r.width / r.height : 16 / 9);
    }
    this.zoomed = null;
  }

  remove(id: string): void {
    const p = this.panes.get(id);
    if (!p) return;
    const order = this.visualOrder();
    const idx = order.indexOf(id);
    const at = p.el.isConnected ? p.el.getBoundingClientRect() : null;
    this.panes.delete(id);
    removeFromTree(this.tree, id);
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
    if (!swapLeaves(this.tree.root, a, b)) {
      if (lifted) this.settleFrom(a, lifted);
      return;
    }
    this.render(lifted ? new Map([[a, lifted]]) : undefined);
    this.focus(a);
    this.hooks.onChange();
  }

  /** Change how the auto grid fills; an auto grid re-tiles right away. */
  setFill(fill: Fill): void {
    if (!setFill(this.tree, fill)) return;
    if (this.rendered) {
      this.render();
      this.hooks.onChange();
    }
  }

  /** Move pane `id` to one side of a pane, or of the whole layout (`target` null). */
  dock(id: string, target: string | null, side: Side, lifted?: DOMRect): void {
    if (!dockInTree(this.tree, id, target, side)) {
      if (lifted) this.settleFrom(id, lifted);
      return;
    }
    this.render(lifted ? new Map([[id, lifted]]) : undefined);
    this.focus(id);
    this.hooks.onChange();
  }

  /** Apply a drop from drag-and-drop. */
  drop(id: string, t: DropTarget, lifted: DOMRect): void {
    if (t.kind === "swap") this.swap(id, t.id, lifted);
    else this.dock(id, t.id, t.side, lifted);
  }

  /**
   * What dropping pane `src` at (x, y) would do, and the screen box to preview
   * it in. Near the layout's outer edge: dock to that whole side. Over another
   * pane: near one of its edges splits it there, the middle swaps.
   */
  dropZone(x: number, y: number, src: string): { target: DropTarget; rect: DOMRect } | null {
    if (this.zoomed || this.count < 2) return null;
    const g = this.root.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(this.root).paddingLeft) || 0;
    const area = new DOMRect(g.left + gap, g.top + gap, g.width - 2 * gap, g.height - 2 * gap);
    if (x < area.left || x > area.right || y < area.top || y > area.bottom) return null;

    const edge = nearestSide(area, x, y, "px");
    if (edge.px < EDGE_PX) {
      return { target: { kind: "dock", id: null, side: edge.side }, rect: part(area, edge.side, this.rootShare(edge.side)) };
    }
    for (const [id, p] of this.panes) {
      if (id === src) continue;
      const r = p.el.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const s = nearestSide(r, x, y);
      if (s.frac < SPLIT_ZONE) return { target: { kind: "dock", id, side: s.side }, rect: part(r, s.side, 0.5) };
      return { target: { kind: "swap", id }, rect: r };
    }
    return null;
  }

  /** Share of the layout a pane docked to a whole side would get. */
  private rootShare(side: Side): number {
    const r = this.tree.root;
    const dir = side === "left" || side === "right" ? "row" : "col";
    if (r?.kind === "split" && r.dir === dir && !this.tree.auto) return 1 / (r.children.length + 1);
    return 0.5;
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
    return leafIds(this.tree.root);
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
    const root = this.tree.root;
    if (!root || !leafIds(root).length) {
      this.root.replaceChildren();
      return;
    }

    // Maximize is an overlay: the normal layout stays underneath (so the other
    // terminals keep their size), and the maximized pane floats over it, with
    // an empty slot holding its place.
    if (this.zoomed && !this.panes.has(this.zoomed)) this.zoomed = null;
    this.root.classList.toggle("zoomed", !!this.zoomed);
    for (const [id, p] of this.panes) p.el.classList.toggle("zoomed", id === this.zoomed);

    let zoomedEl: HTMLElement | null = null;

    const build = (n: Node): HTMLElement | null => {
      if (n.kind === "leaf") {
        const p = this.panes.get(n.id);
        if (!p) return null;
        p.el.style.flexGrow = String(n.size);
        if (n.id !== this.zoomed) return p.el;
        const slot = document.createElement("div");
        slot.className = "pane-slot";
        slot.style.flexGrow = String(n.size);
        zoomedEl = p.el; // appended after the layout; .zoomed floats it over it
        return slot;
      }
      const box = document.createElement("div");
      box.className = `box box-${n.dir}`;
      box.style.flexGrow = String(n.size);
      let prev: { node: Node; el: HTMLElement } | null = null;
      for (const c of n.children) {
        const el = build(c);
        if (!el) continue;
        if (prev) box.appendChild(this.splitter(n, prev.node, prev.el, c, el));
        box.appendChild(el);
        prev = { node: c, el };
      }
      return box;
    };

    let top = build(root);
    if (top && root.kind === "leaf") {
      // A lone pane still sits in a box, so motion can hold its place in flow.
      const box = document.createElement("div");
      box.className = "box box-col";
      box.appendChild(top);
      top = box;
    }
    const out: HTMLElement[] = top ? [top] : [];
    if (zoomedEl) out.push(zoomedEl);
    this.root.replaceChildren(...out);
  }

  /** The draggable border between two neighbours in a split. */
  private splitter(parent: Node & { kind: "split" }, a: Node, aEl: HTMLElement, b: Node, bEl: HTMLElement): HTMLElement {
    const x = parent.dir === "row";
    return makeSplitter({
      axis: x ? "x" : "y",
      a: aEl,
      b: bEl,
      get: () => [a.size, b.size],
      set: (fa, fb) => {
        a.size = fa;
        b.size = fb;
        aEl.style.flexGrow = String(fa);
        bEl.style.flexGrow = String(fb);
      },
      minPx: x ? MIN_W : MIN_H,
      onEnd: () => this.hooks.onChange(),
      onDouble: () => {
        for (const c of parent.children) c.size = 1;
        this.render();
        this.hooks.onChange();
      },
    });
  }
}

/** The side of `r` nearest to (x, y): distance in px and as a fraction of that axis. */
function nearestSide(r: DOMRect, x: number, y: number, by: "px" | "frac" = "frac"): { side: Side; px: number; frac: number } {
  const c: { side: Side; px: number; frac: number }[] = [
    { side: "left", px: x - r.left, frac: (x - r.left) / r.width },
    { side: "right", px: r.right - x, frac: (r.right - x) / r.width },
    { side: "top", px: y - r.top, frac: (y - r.top) / r.height },
    { side: "bottom", px: r.bottom - y, frac: (r.bottom - y) / r.height },
  ];
  // Panes pick by fraction, so wide ones don't favour their left/right edges.
  return c.reduce((a, b) => (b[by] < a[by] ? b : a));
}

/** The part of `r` on one side, `f` of its width or height. */
function part(r: DOMRect, side: Side, f: number): DOMRect {
  switch (side) {
    case "left":
      return new DOMRect(r.left, r.top, r.width * f, r.height);
    case "right":
      return new DOMRect(r.right - r.width * f, r.top, r.width * f, r.height);
    case "top":
      return new DOMRect(r.left, r.top, r.width, r.height * f);
    case "bottom":
      return new DOMRect(r.left, r.bottom - r.height * f, r.width, r.height * f);
  }
}
