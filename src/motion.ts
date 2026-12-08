// Window-manager style motion: panes are animated by their real geometry
// (left/top/width/height), each axis driven by its own spring. Nothing is
// scaled, so borders, corners, headers and text never distort, and a new
// layout change mid-flight simply retargets the springs, keeping velocity.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Key = keyof Rect;
const KEYS: Key[] = ["x", "y", "w", "h"];

interface Axis {
  v: number; // current value (px, container coords)
  vel: number; // px/s
  to: number;
}

interface Body {
  el: HTMLElement;
  axes: Record<Key, Axis>;
  /** Holds the pane's place in its split while it's out of flow. */
  slot: HTMLElement | null;
}

export interface SpringConfig {
  /** Seconds for one undamped oscillation: lower = snappier. */
  response: number;
  /** 1 = no overshoot; < 1 = a little bounce. */
  damping: number;
}

export const SPRING: SpringConfig = { response: 0.34, damping: 0.86 };

const STEP = 1 / 240; // integration step (s)
const REST_PX = 0.25;
const REST_VEL = 4;

export class Motion {
  private bodies = new Map<string, Body>();
  private raf = 0;
  private last = 0;

  constructor(
    private container: HTMLElement,
    private onSettle: (id: string) => void,
    public spring: SpringConfig = SPRING,
  ) {}

  /** Viewport rect -> container (absolute-position) coordinates. */
  private local(r: DOMRect | Rect): Rect {
    const c = this.container.getBoundingClientRect();
    const x = "left" in r ? r.left : r.x;
    const y = "top" in r ? r.top : r.y;
    const w = "width" in r ? r.width : r.w;
    const h = "height" in r ? r.height : r.h;
    return { x: x - c.left, y: y - c.top, w, h };
  }

  /** Velocity of each animating pane, to carry into the next animation. */
  velocities(): Map<string, Rect> {
    const m = new Map<string, Rect>();
    for (const [id, b] of this.bodies) {
      m.set(id, { x: b.axes.x.vel, y: b.axes.y.vel, w: b.axes.w.vel, h: b.axes.h.vel });
    }
    return m;
  }

  /**
   * Animate el from a viewport rect to another. The element is taken out of
   * flow (class "anim", absolute) until it settles.
   */
  animate(id: string, el: HTMLElement, from: DOMRect | Rect, to: DOMRect | Rect, vel?: Rect): void {
    const f = this.local(from);
    const t = this.local(to);
    const axes = {} as Record<Key, Axis>;
    for (const k of KEYS) axes[k] = { v: f[k], vel: vel?.[k] ?? 0, to: t[k] };
    let slot: HTMLElement | null = null;
    if (el.parentElement?.classList.contains("box")) {
      // Without this, neighbours that aren't moving would stretch into the gap.
      slot = document.createElement("div");
      slot.className = "pane-slot";
      slot.style.flexGrow = el.style.flexGrow || "1";
      el.before(slot);
    }
    this.bodies.set(id, { el, axes, slot });
    el.classList.add("anim");
    this.apply(el, axes);
    if (!this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame((t) => this.tick(t));
    }
  }

  /** Put an element back in normal flow and forget it. */
  release(id: string): void {
    const b = this.bodies.get(id);
    if (!b) return;
    this.bodies.delete(id);
    b.slot?.remove();
    b.el.classList.remove("anim", "anim-top");
    for (const p of ["left", "top", "width", "height"] as const) b.el.style.removeProperty(p);
  }

  /** Jump everything to its target and release it (e.g. on window resize). */
  finishAll(): void {
    for (const id of [...this.bodies.keys()]) {
      this.release(id);
      this.onSettle(id);
    }
  }

  /** Release everything without reporting (a new layout is about to start). */
  releaseAll(): void {
    for (const id of [...this.bodies.keys()]) this.release(id);
  }

  private apply(el: HTMLElement, a: Record<Key, Axis>): void {
    el.style.left = `${a.x.v}px`;
    el.style.top = `${a.y.v}px`;
    el.style.width = `${Math.max(0, a.w.v)}px`;
    el.style.height = `${Math.max(0, a.h.v)}px`;
  }

  private tick(now: number): void {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const w = (2 * Math.PI) / this.spring.response;
    const k = w * w;
    const c = 2 * this.spring.damping * w;
    const steps = Math.max(1, Math.round(dt / STEP));
    const h = dt / steps;

    for (const [id, b] of this.bodies) {
      let resting = true;
      for (const key of KEYS) {
        const a = b.axes[key];
        for (let i = 0; i < steps; i++) {
          // Semi-implicit Euler: stable for stiff springs at small steps.
          a.vel += (-k * (a.v - a.to) - c * a.vel) * h;
          a.v += a.vel * h;
        }
        if (Math.abs(a.v - a.to) > REST_PX || Math.abs(a.vel) > REST_VEL) resting = false;
      }
      if (resting) {
        this.release(id);
        this.onSettle(id);
      } else {
        this.apply(b.el, b.axes);
      }
    }

    this.raf = this.bodies.size ? requestAnimationFrame((t) => this.tick(t)) : 0;
  }
}
