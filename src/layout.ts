// Pure layout model: a column of rows, each row a list of panes.
// Sizes are flex fractions (any positive numbers; only ratios matter).
// No DOM here, so it can be unit-tested.

export interface Cell {
  id: string;
  width: number;
}

export interface Row {
  height: number;
  panes: Cell[];
}

export interface Layout {
  rows: Row[];
}

export const emptyLayout = (): Layout => ({ rows: [] });

export function paneCount(l: Layout): number {
  return l.rows.reduce((n, r) => n + r.panes.length, 0);
}

export function paneIds(l: Layout): string[] {
  return l.rows.flatMap((r) => r.panes.map((p) => p.id));
}

export function findPane(l: Layout, id: string): { row: number; col: number } | null {
  for (let r = 0; r < l.rows.length; r++) {
    const c = l.rows[r].panes.findIndex((p) => p.id === id);
    if (c >= 0) return { row: r, col: c };
  }
  return null;
}

/** Target column count for n panes: ceil(sqrt(n)). */
export function targetCols(n: number): number {
  return Math.max(1, Math.ceil(Math.sqrt(n)));
}

/** Target row count for n panes. */
export function targetRows(n: number): number {
  return n === 0 ? 0 : Math.ceil(n / targetCols(n));
}

/**
 * How the auto grid fills. "rows": a layout is rows of panes, and a short
 * last row spans the full width (3 panes: two on top, one underneath both).
 * "cols": the same model holds columns instead, and a short last column
 * spans the full height (3 panes: the third goes under the left one).
 * With "cols", every "row" in this file is a column on screen.
 */
export type Fill = "rows" | "cols";

/** Panes per line, and how many lines, for n panes. */
function limits(n: number, fill: Fill): { cap: number; lines: number } {
  return fill === "cols" ? { cap: targetRows(n), lines: targetCols(n) } : { cap: targetCols(n), lines: targetRows(n) };
}

export function evenRow(row: Row): void {
  for (const p of row.panes) p.width = 1;
}

export function evenRows(l: Layout): void {
  for (const r of l.rows) r.height = 1;
}

function avg(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 1;
}

/**
 * Add a pane. It goes into the first row that has room for the target
 * column count; otherwise a new row is started. Only the row that
 * received the pane is re-evened; a new row takes an average height share
 * so the other rows keep their relative sizes.
 */
export function addPane(l: Layout, id: string, fill: Fill = "rows"): void {
  const n = paneCount(l) + 1;
  const cols = limits(n, fill).cap;
  const row = l.rows.find((r) => r.panes.length < cols);
  if (row) {
    row.panes.push({ id, width: 1 });
    evenRow(row);
  } else {
    const h = avg(l.rows.map((r) => r.height));
    l.rows.push({ height: h, panes: [{ id, width: 1 }] });
  }
}

/**
 * Remove a row, giving its height to its neighbours. If the rows were all
 * the same height (never resized), they simply stay even.
 */
function dropRow(l: Layout, r: number): void {
  const allEven = l.rows.every((x) => Math.abs(x.height - l.rows[0].height) < 1e-6);
  const [gone] = l.rows.splice(r, 1);
  if (allEven) return;
  const above = l.rows[r - 1];
  const below = l.rows[r];
  if (above && below) {
    above.height += gone.height / 2;
    below.height += gone.height / 2;
  } else if (above) {
    above.height += gone.height;
  } else if (below) {
    below.height += gone.height;
  }
}

/**
 * Remove a pane. Its row is re-evened; an empty row is dropped and its
 * height goes to its neighbours. Then rows are rebalanced if the shape
 * has drifted far from the target.
 */
export function removePane(l: Layout, id: string, fill: Fill = "rows"): boolean {
  const pos = findPane(l, id);
  if (!pos) return false;
  const row = l.rows[pos.row];
  row.panes.splice(pos.col, 1);
  if (row.panes.length === 0) {
    dropRow(l, pos.row);
  } else {
    evenRow(row);
  }
  rebalance(l, fill);
  return true;
}

/**
 * Move panes between neighbouring rows until no row has more than the
 * target column count and there are no more rows than needed. Only rows
 * that are touched get re-evened.
 */
export function rebalance(l: Layout, fill: Fill = "rows"): void {
  const n = paneCount(l);
  if (n === 0) {
    l.rows = [];
    return;
  }
  const { cap: cols, lines: wantRows } = limits(n, fill);
  const touched = new Set<Row>();

  for (let guard = 0; guard < 1000; guard++) {
    // 1. An over-full row pushes its last pane toward the nearest row with room.
    const over = l.rows.findIndex((r) => r.panes.length > cols);
    if (over >= 0) {
      const room = nearestWithRoom(l, over, cols);
      if (room < 0) {
        // No room anywhere: start a new row after it.
        const cell = l.rows[over].panes.pop()!;
        const h = avg(l.rows.map((r) => r.height));
        const nr: Row = { height: h, panes: [cell] };
        l.rows.splice(over + 1, 0, nr);
        touched.add(l.rows[over]).add(nr);
        continue;
      }
      const dir = room > over ? 1 : -1;
      const from = l.rows[over];
      const to = l.rows[over + dir];
      const cell = dir > 0 ? from.panes.pop()! : from.panes.shift()!;
      if (dir > 0) to.panes.unshift(cell);
      else to.panes.push(cell);
      touched.add(from).add(to);
      continue;
    }

    // 2. Too many rows: empty the smallest row into neighbours with room.
    if (l.rows.length > wantRows) {
      let moved = false;
      const order = l.rows
        .map((r, i) => ({ i, n: r.panes.length }))
        .sort((a, b) => a.n - b.n);
      for (const { i } of order) {
        const src = l.rows[i];
        const above = l.rows[i - 1];
        const below = l.rows[i + 1];
        const capacity =
          (above ? cols - above.panes.length : 0) + (below ? cols - below.panes.length : 0);
        if (capacity < src.panes.length) continue;
        while (src.panes.length) {
          if (above && above.panes.length < cols) {
            above.panes.push(src.panes.shift()!);
            touched.add(above);
          } else {
            below!.panes.unshift(src.panes.pop()!);
            touched.add(below!);
          }
        }
        touched.delete(src);
        dropRow(l, i);
        moved = true;
        break;
      }
      if (moved) continue;
    }
    break;
  }

  for (const r of touched) if (l.rows.includes(r)) evenRow(r);
}

function nearestWithRoom(l: Layout, from: number, cols: number): number {
  for (let d = 1; d < l.rows.length; d++) {
    for (const i of [from + d, from - d]) {
      if (i >= 0 && i < l.rows.length && l.rows[i].panes.length < cols) return i;
    }
  }
  return -1;
}

/** Swap two panes; sizes belong to the slots, not the panes. */
export function swapPanes(l: Layout, a: string, b: string): boolean {
  const pa = findPane(l, a);
  const pb = findPane(l, b);
  if (!pa || !pb || a === b) return false;
  l.rows[pa.row].panes[pa.col].id = b;
  l.rows[pb.row].panes[pb.col].id = a;
  return true;
}

/**
 * Resize the boundary between two adjacent items whose current pixel sizes
 * are pxA and pxB and whose flex fractions are frA and frB. Moves the
 * boundary by deltaPx, clamped so neither side gets smaller than minPx.
 * Returns the new fractions (their sum is preserved).
 */
export function resizePair(
  frA: number,
  frB: number,
  pxA: number,
  pxB: number,
  deltaPx: number,
  minPx: number,
): [number, number] {
  const total = pxA + pxB;
  const sum = frA + frB;
  if (total <= 0) return [frA, frB];
  const lo = Math.min(minPx, total / 2);
  const a = Math.max(lo, Math.min(total - lo, pxA + deltaPx));
  const na = (sum * a) / total;
  return [na, sum - na];
}

/** Build a layout from saved rows (ids supplied by the caller). */
export function fromSaved(rows: { height: number; panes: { id: string; width: number }[] }[]): Layout {
  const sane = (x: unknown) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 1);
  return {
    rows: rows
      .filter((r) => r.panes.length)
      .map((r) => ({
        height: sane(r.height),
        panes: r.panes.map((p) => ({ id: p.id, width: sane(p.width) })),
      })),
  };
}

/** Row lengths, handy for tests and debugging. */
export function shape(l: Layout): number[] {
  return l.rows.map((r) => r.panes.length);
}
