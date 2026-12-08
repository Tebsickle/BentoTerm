// Move panes by dragging, VS Code style: grab a pane's header, or hold the
// drag modifier (default Alt) and drag anywhere on the pane. The pane lifts
// and follows the cursor while a preview shows where it will land: the middle
// of another pane swaps with it, near one of its edges splits it on that
// side, and the layout's outer edge docks it along that whole side. Dropping
// anywhere else (or Esc) sends it back.

import type { Modifier } from "./config";
import type { DropTarget } from "./grid";

export interface DragSwapOpts {
  root: HTMLElement;
  modifier(): Modifier;
  /** What a drop at (x, y) would do, and where to preview it. */
  zone(x: number, y: number, src: string): { target: DropTarget; rect: DOMRect } | null;
  /** Drop; `lifted` is the dragged pane's on-screen box at drop time. */
  drop(id: string, target: DropTarget, lifted: DOMRect): void;
  /** Dropped nowhere: return the pane home from `lifted`. */
  settle(id: string, lifted: DOMRect): void;
  focus(id: string): void; // a header click that didn't turn into a drag
  rename(id: string): void; // double-click on a pane's name
}

const THRESHOLD = 4; // px of movement before a header press becomes a drag

function modDown(m: Modifier, e: MouseEvent): boolean {
  return m === "Alt" ? e.altKey : m === "Ctrl" ? e.ctrlKey : m === "Shift" ? e.shiftKey : e.metaKey;
}

/** Is this press a drag start? Header (not its buttons/inputs) or modifier+anywhere. */
function grabbable(o: DragSwapOpts, e: MouseEvent): HTMLElement | null {
  if (e.button !== 0) return null;
  const t = e.target as HTMLElement;
  if (t.closest("button, input, .splitter")) return null;
  const pane = t.closest(".pane") as HTMLElement | null;
  if (!pane) return null;
  if (t.closest(".pane-header") || modDown(o.modifier(), e)) return pane;
  return null;
}

export function attachDragSwap(o: DragSwapOpts): void {
  let lastNameClick = { id: "", t: 0 };

  // Capture phase on the grid root, so xterm never starts a selection.
  o.root.addEventListener(
    "pointerdown",
    (e) => {
      const src = grabbable(o, e);
      if (!src) return;
      e.preventDefault();
      e.stopPropagation();
      press(src, e);
    },
    { capture: true },
  );

  // Swallow the mousedown that follows, too (xterm listens for it).
  o.root.addEventListener(
    "mousedown",
    (e) => {
      if (grabbable(o, e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    { capture: true },
  );

  function press(src: HTMLElement, e: PointerEvent) {
    const pid = e.pointerId;
    const onName = !!(e.target as HTMLElement).closest(".pane-name");
    const x0 = e.clientX;
    const y0 = e.clientY;
    o.root.setPointerCapture(pid);

    let lifted = false;
    let target: DropTarget | null = null;
    const preview = document.createElement("div");
    preview.className = "drop-preview jump";

    const begin = () => {
      lifted = true;
      const rect = src.getBoundingClientRect();
      // Scale around the grab point so the pane stays under the cursor.
      src.style.transformOrigin = `${x0 - rect.left}px ${y0 - rect.top}px`;
      src.classList.add("lifted");
      document.body.classList.add("dragging-pane");
      document.body.appendChild(preview);
    };

    const showPreview = (r: DOMRect | null) => {
      if (!r) {
        preview.classList.remove("on");
        return;
      }
      // Appearing: jump straight to the spot; already showing: glide to it.
      preview.classList.toggle("jump", !preview.classList.contains("on"));
      Object.assign(preview.style, {
        left: `${r.left}px`,
        top: `${r.top}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
      });
      void preview.offsetWidth;
      preview.classList.add("on");
    };

    const place = (x: number, y: number) => {
      if (!lifted) {
        if (Math.hypot(x - x0, y - y0) < THRESHOLD) return;
        begin();
      }
      src.style.translate = `${x - x0}px ${y - y0}px`;
      const z = src.dataset.id ? o.zone(x, y, src.dataset.id) : null;
      const same = JSON.stringify(z?.target ?? null) === JSON.stringify(target);
      target = z?.target ?? null;
      if (!same) showPreview(z?.rect ?? null);
    };

    const move = (ev: PointerEvent) => place(ev.clientX, ev.clientY);
    const finish = (commit: boolean) => {
      o.root.removeEventListener("pointermove", move);
      o.root.removeEventListener("pointerup", up);
      o.root.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", esc, true);
      if (o.root.hasPointerCapture(pid)) o.root.releasePointerCapture(pid);
      const dragged = lifted;
      const at = src.getBoundingClientRect(); // where the lifted pane is now
      src.classList.remove("lifted");
      src.style.removeProperty("translate");
      src.style.removeProperty("transform-origin");
      preview.remove();
      document.body.classList.remove("dragging-pane");
      if (!dragged) {
        const id = src.dataset.id;
        if (!commit || !id) return;
        const now = performance.now();
        if (onName && lastNameClick.id === id && now - lastNameClick.t < 450) {
          lastNameClick = { id: "", t: 0 };
          o.rename(id);
        } else {
          if (onName) lastNameClick = { id, t: now };
          o.focus(id);
        }
        return;
      }
      const id = src.dataset.id;
      if (!id) return;
      if (commit && target) o.drop(id, target, at);
      else o.settle(id, at);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const esc = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    };
    o.root.addEventListener("pointermove", move);
    o.root.addEventListener("pointerup", up);
    o.root.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", esc, true);
  }
}
