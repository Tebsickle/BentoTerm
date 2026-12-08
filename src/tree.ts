// Split-tree layout, VS Code style: every node is either a pane (leaf) or a
// split that lays its children side by side ("row") or stacked ("col").
// `size` is a node's flex share within its parent (only ratios matter).
//
// While the user hasn't docked anything by hand (`auto`), the tree is kept in
// the strict shape col[ row[leaf...] ... ] so the rows auto-tiler in layout.ts
// can keep managing it. The first drag-to-dock switches to free-form.
// No DOM here, so it can be unit-tested.

import { addPane, Fill, Layout, removePane } from "./layout";

export type { Fill };

export type Dir = "row" | "col";
export type Side = "left" | "right" | "top" | "bottom";

export interface Leaf {
  kind: "leaf";
  id: string;
  size: number;
}

export interface Split {
  kind: "split";
  dir: Dir;
  size: number;
  children: Node[];
}

export type Node = Leaf | Split;

export interface Tree {
  root: Node | null;
  /** Auto-tiled grid (true) or arranged by hand (false). */
  auto: boolean;
  /** How the auto grid fills: rows (3rd under both) or columns (3rd under the left). */
  fill: Fill;
}

export const emptyTree = (fill: Fill = "rows"): Tree => ({ root: null, auto: true, fill });

export const leaf = (id: string, size = 1): Leaf => ({ kind: "leaf", id, size });

export function leafIds(n: Node | null): string[] {
  if (!n) return [];
  return n.kind === "leaf" ? [n.id] : n.children.flatMap(leafIds);
}

/** The leaf with this id and the split holding it (null for a root leaf). */
export function findLeaf(root: Node | null, id: string): { leaf: Leaf; parent: Split | null } | null {
  if (!root) return null;
  if (root.kind === "leaf") return root.id === id ? { leaf: root, parent: null } : null;
  for (const c of root.children) {
    if (c.kind === "leaf" && c.id === id) return { leaf: c, parent: root };
    const f = c.kind === "split" ? findLeaf(c, id) : null;
    if (f) return f;
  }
  return null;
}

const sideDir = (s: Side): Dir => (s === "left" || s === "right" ? "row" : "col");
const sideFirst = (s: Side) => s === "left" || s === "top";

// ---- rows <-> tree (auto mode) ----
// The rows model's "rows" are rows on screen for fill "rows" (col[row[...]...])
// and columns on screen for fill "cols" (row[col[...]...]).

const outer = (fill: Fill): Dir => (fill === "cols" ? "row" : "col");
const inner = (fill: Fill): Dir => (fill === "cols" ? "col" : "row");

export function fromRows(l: Layout, fill: Fill = "rows"): Node | null {
  if (!l.rows.length) return null;
  return {
    kind: "split",
    dir: outer(fill),
    size: 1,
    children: l.rows.map((r) => ({
      kind: "split",
      dir: inner(fill),
      size: r.height,
      children: r.panes.map((p) => leaf(p.id, p.width)),
    })),
  };
}

/** Is this the auto grid's shape for this fill? */
export function isRowsShaped(root: Node | null, fill: Fill = "rows"): boolean {
  return (
    !!root &&
    root.kind === "split" &&
    root.dir === outer(fill) &&
    root.children.every((c) => c.kind === "split" && c.dir === inner(fill) && c.children.every((x) => x.kind === "leaf"))
  );
}

/** Read an auto-shaped tree back as rows (any other shape is flattened). */
export function toRows(root: Node | null, fill: Fill = "rows"): Layout {
  if (!root) return { rows: [] };
  if (isRowsShaped(root, fill)) {
    return {
      rows: ((root as Split).children as Split[]).map((r) => ({
        height: r.size,
        panes: (r.children as Leaf[]).map((p) => ({ id: p.id, width: p.size })),
      })),
    };
  }
  return { rows: [{ height: 1, panes: leafIds(root).map((id) => ({ id, width: 1 })) }] };
}

// ---- edits ----

/**
 * Tidy the tree: drop empty splits, replace one-child splits by their child
 * (which takes over the split's share), and merge a split into a parent of
 * the same direction (its children's shares scaled to fill its slot).
 */
export function normalize(n: Node | null): Node | null {
  if (!n || n.kind === "leaf") return n;
  const out: Node[] = [];
  for (const c of n.children) {
    const k = normalize(c);
    if (!k) continue;
    if (k.kind === "split" && k.dir === n.dir) {
      const sum = k.children.reduce((a, x) => a + x.size, 0) || 1;
      for (const g of k.children) out.push({ ...g, size: (g.size / sum) * k.size });
    } else out.push(k);
  }
  if (!out.length) return null;
  if (out.length === 1) return { ...out[0], size: n.size };
  return { ...n, children: out };
}

/** Take a pane out of the tree; its neighbours share the freed space. */
export function removeLeaf(root: Node | null, id: string): Node | null {
  if (!root) return null;
  if (root.kind === "leaf") return root.id === id ? null : root;
  const strip = (s: Split): Split => ({
    ...s,
    children: s.children
      .filter((c) => !(c.kind === "leaf" && c.id === id))
      .map((c) => (c.kind === "split" ? strip(c) : c)),
  });
  return normalize(strip(root));
}

/**
 * Put pane `id` (not currently in the tree) on one side of `target`: a pane
 * id, or null for the whole layout (a full-height / full-width strip).
 */
export function insertAt(root: Node | null, id: string, target: string | null, side: Side): Node | null {
  const dir = sideDir(side);
  const first = sideFirst(side);
  if (!root) return leaf(id);

  if (target == null) {
    if (root.kind === "split" && root.dir === dir) {
      const sum = root.children.reduce((a, c) => a + c.size, 0);
      const add = leaf(id, sum / root.children.length);
      return { ...root, children: first ? [add, ...root.children] : [...root.children, add] };
    }
    const old = { ...root, size: 1 };
    return normalize({ kind: "split", dir, size: 1, children: first ? [leaf(id), old] : [old, leaf(id)] });
  }

  const f = findLeaf(root, target);
  if (!f) return insertAt(root, id, null, side);
  const t = f.leaf;
  if (f.parent && f.parent.dir === dir) {
    // Same direction: become a sibling, taking half of the target's share.
    const i = f.parent.children.indexOf(t);
    t.size /= 2;
    f.parent.children.splice(first ? i : i + 1, 0, leaf(id, t.size));
    return root;
  }
  // Otherwise the target becomes a split of itself and the new pane.
  const wrap: Split = {
    kind: "split",
    dir,
    size: t.size,
    children: first ? [leaf(id), leaf(t.id)] : [leaf(t.id), leaf(id)],
  };
  if (!f.parent) return wrap;
  f.parent.children[f.parent.children.indexOf(t)] = wrap;
  return root;
}

/** Move pane `id` to one side of `target` (a pane id, or null for the whole layout). */
export function dock(root: Node | null, id: string, target: string | null, side: Side): Node | null {
  if (id === target || !findLeaf(root, id)) return root;
  if (target != null && !findLeaf(root, target)) return root;
  return normalize(insertAt(removeLeaf(root, id), id, target, side));
}

/** Swap two panes; sizes belong to the slots, not the panes. */
export function swapLeaves(root: Node | null, a: string, b: string): boolean {
  const fa = findLeaf(root, a);
  const fb = findLeaf(root, b);
  if (!fa || !fb || a === b) return false;
  fa.leaf.id = b;
  fb.leaf.id = a;
  return true;
}

/**
 * Where a new pane goes in a hand-arranged layout: beside the largest pane,
 * split along its longer side. `aspect` is the layout's width / height.
 */
export function largestLeaf(root: Node | null, aspect: number): { id: string; side: Side } | null {
  let best: { id: string; side: Side; area: number } | null = null;
  const walk = (n: Node, w: number, h: number) => {
    if (n.kind === "leaf") {
      if (!best || w * h > best.area + 1e-9) best = { id: n.id, side: w >= h ? "right" : "bottom", area: w * h };
      return;
    }
    const sum = n.children.reduce((a, c) => a + c.size, 0) || 1;
    for (const c of n.children) {
      const f = c.size / sum;
      walk(c, n.dir === "row" ? w * f : w, n.dir === "col" ? h * f : h);
    }
  };
  if (root) walk(root, aspect, 1);
  return best;
}

// ---- tree-level operations that respect auto mode ----

export function addToTree(t: Tree, id: string, aspect = 16 / 9): void {
  if (t.auto || !t.root) {
    const rows = toRows(t.root, t.fill);
    addPane(rows, id, t.fill);
    t.root = fromRows(rows, t.fill);
    t.auto = true;
    return;
  }
  const at = largestLeaf(t.root, aspect);
  t.root = normalize(insertAt(t.root, id, at?.id ?? null, at?.side ?? "right"));
}

export function removeFromTree(t: Tree, id: string): boolean {
  if (!findLeaf(t.root, id)) return false;
  if (t.auto) {
    const rows = toRows(t.root, t.fill);
    removePane(rows, id, t.fill);
    t.root = fromRows(rows, t.fill);
  } else {
    t.root = removeLeaf(t.root, id);
    // Down to one pane: nothing left to arrange, so auto-tiling takes over again.
    if (leafIds(t.root).length <= 1) {
      t.root = fromRows({ rows: leafIds(t.root).map((x) => ({ height: 1, panes: [{ id: x, width: 1 }] })) }, t.fill);
      t.auto = true;
    }
  }
  return true;
}

export function dockInTree(t: Tree, id: string, target: string | null, side: Side): boolean {
  const before = JSON.stringify(t.root);
  const next = dock(t.root, id, target, side);
  if (JSON.stringify(next) === before) return false;
  t.root = next;
  t.auto = false;
  return true;
}

/**
 * A sane tree from saved data (ids supplied by the caller). Hand-made layouts
 * are tidied; an auto grid that isn't in rows shape becomes hand-made.
 */
export function sanitize(n: Node | null, auto: boolean, fill: Fill = "rows"): Tree {
  const sane = (x: unknown) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 1);
  const walk = (x: Node): Node =>
    x.kind === "leaf"
      ? leaf(x.id, sane(x.size))
      : { kind: "split", dir: x.dir === "col" ? "col" : "row", size: sane(x.size), children: x.children.map(walk) };
  const root = n ? walk(n) : null;
  if (auto && isRowsShaped(root, fill)) return { root, auto: true, fill };
  return { root: normalize(root), auto: false, fill };
}

/**
 * Switch how the auto grid fills. An auto grid is re-tiled in the new
 * direction (custom sizes reset); a hand-made layout is left alone and only
 * uses the new fill once it's back to auto.
 */
export function setFill(t: Tree, fill: Fill): boolean {
  if (t.fill === fill) return false;
  t.fill = fill;
  if (!t.auto || !t.root) return false;
  const ids = leafIds(t.root);
  t.root = null;
  for (const id of ids) addToTree(t, id);
  return true;
}
