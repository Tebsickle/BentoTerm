// A draggable border between two adjacent flex items.

import { resizePair } from "./layout";

export interface SplitterOpts {
  axis: "x" | "y"; // x: vertical bar moving left/right; y: horizontal bar moving up/down
  a: HTMLElement;
  b: HTMLElement;
  get(): [number, number]; // current flex fractions
  set(fa: number, fb: number): void;
  minPx: number;
  onEnd(): void;
  onDouble(): void;
}

export function makeSplitter(o: SplitterOpts): HTMLDivElement {
  const el = document.createElement("div");
  el.className = `splitter splitter-${o.axis}`;

  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    document.body.classList.add(o.axis === "x" ? "resizing-x" : "resizing-y");

    const ra = o.a.getBoundingClientRect();
    const rb = o.b.getBoundingClientRect();
    const pxA = o.axis === "x" ? ra.width : ra.height;
    const pxB = o.axis === "x" ? rb.width : rb.height;
    const [fa, fb] = o.get();
    const start = o.axis === "x" ? e.clientX : e.clientY;
    let latest = start;
    let raf = 0;

    const apply = () => {
      raf = 0;
      const [na, nb] = resizePair(fa, fb, pxA, pxB, latest - start, o.minPx);
      o.set(na, nb);
    };
    const move = (ev: PointerEvent) => {
      latest = o.axis === "x" ? ev.clientX : ev.clientY;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    let ended = false;
    const up = () => {
      if (ended) return;
      ended = true;
      if (raf) {
        cancelAnimationFrame(raf);
        apply();
      }
      el.classList.remove("dragging");
      document.body.classList.remove("resizing-x", "resizing-y");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (latest !== start) o.onEnd();
    };
    // On window, not the splitter: a re-render mid-drag can remove the
    // splitter, and its pointerup would never arrive (stuck resize cursor).
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  el.addEventListener("dblclick", (e) => {
    e.preventDefault();
    o.onDouble();
  });
  return el;
}
