import { describe, expect, it } from "vitest";
import {
  addPane,
  emptyLayout,
  fromSaved,
  Layout,
  paneIds,
  rebalance,
  removePane,
  resizePair,
  shape,
  swapPanes,
} from "./layout";

function build(n: number): Layout {
  const l = emptyLayout();
  for (let i = 1; i <= n; i++) addPane(l, `p${i}`);
  return l;
}

describe("auto tiling", () => {
  const expected: Record<number, number[]> = {
    1: [1],
    2: [2],
    3: [2, 1],
    4: [2, 2],
    5: [3, 2],
    6: [3, 3],
    7: [3, 3, 1],
    8: [3, 3, 2],
    9: [3, 3, 3],
    10: [4, 3, 3],
    12: [4, 4, 4],
    13: [4, 4, 4, 1],
  };
  for (const [n, s] of Object.entries(expected)) {
    it(`${n} panes -> ${s.join("+")}`, () => {
      expect(shape(build(Number(n)))).toEqual(s);
    });
  }

  it("keeps insertion order", () => {
    expect(paneIds(build(4))).toEqual(["p1", "p2", "p3", "p4"]);
  });
});

describe("add keeps unaffected sizes", () => {
  it("adding to row 1 leaves row 0 custom widths and all heights alone", () => {
    const l = build(3); // 2 + 1
    l.rows[0].panes[0].width = 3;
    l.rows[0].panes[1].width = 1;
    l.rows[0].height = 2;
    l.rows[1].height = 1;
    addPane(l, "p4");
    expect(shape(l)).toEqual([2, 2]);
    expect(l.rows[0].panes.map((p) => p.width)).toEqual([3, 1]);
    expect(l.rows.map((r) => r.height)).toEqual([2, 1]);
    expect(l.rows[1].panes.map((p) => p.width)).toEqual([1, 1]);
  });

  it("a new row gets an average height share", () => {
    const l = build(2);
    l.rows[0].height = 4;
    l.rows[0].panes[0].width = 5;
    addPane(l, "p3");
    expect(l.rows.map((r) => r.height)).toEqual([4, 4]);
    expect(l.rows[0].panes[0].width).toBe(5);
  });
});

describe("remove", () => {
  it("re-evens only the affected row", () => {
    const l = build(6); // 3 + 3
    l.rows[0].panes.forEach((p, i) => (p.width = i + 1));
    l.rows[1].panes.forEach((p, i) => (p.width = i + 2));
    removePane(l, l.rows[1].panes[1].id);
    expect(shape(l)).toEqual([3, 2]);
    expect(l.rows[0].panes.map((p) => p.width)).toEqual([1, 2, 3]);
    expect(l.rows[1].panes.map((p) => p.width)).toEqual([1, 1]);
  });

  it("drops an empty row and hands its height to neighbours", () => {
    const l = build(7); // 3 + 3 + 1
    l.rows[0].height = 1;
    l.rows[1].height = 2;
    l.rows[2].height = 3;
    removePane(l, "p7");
    expect(shape(l)).toEqual([3, 3]);
    expect(l.rows.map((r) => r.height)).toEqual([1, 5]);
  });

  it("rows that were never resized stay even", () => {
    const l = build(7); // 3 + 3 + 1, all height 1
    removePane(l, "p7");
    expect(l.rows.map((r) => r.height)).toEqual([1, 1]);
  });

  it("middle row height is split between both neighbours", () => {
    const l = fromSaved([
      { height: 1, panes: [{ id: "a", width: 1 }] },
      { height: 2, panes: [{ id: "b", width: 1 }] },
      { height: 1, panes: [{ id: "c", width: 1 }, { id: "d", width: 1 }] },
    ]);
    // 4 panes: target is 2 cols x 2 rows; removing b leaves 1+2 which is fine
    removePane(l, "b");
    expect(shape(l)).toEqual([1, 2]);
    expect(l.rows.map((r) => r.height)).toEqual([2, 2]);
  });

  it("removing the last pane empties the layout", () => {
    const l = build(1);
    removePane(l, "p1");
    expect(l.rows).toEqual([]);
  });

  it("unknown id is a no-op", () => {
    const l = build(2);
    expect(removePane(l, "nope")).toBe(false);
    expect(shape(l)).toEqual([2]);
  });
});

describe("rebalance", () => {
  it("1+1+3 becomes two rows", () => {
    const l = fromSaved([
      { height: 1, panes: [{ id: "a", width: 1 }] },
      { height: 1, panes: [{ id: "b", width: 1 }] },
      { height: 1, panes: [1, 2, 3].map((i) => ({ id: `c${i}`, width: 1 })) },
    ]);
    rebalance(l);
    expect(l.rows.length).toBe(2);
    expect(shape(l).reduce((a, b) => a + b)).toBe(5);
    expect(Math.max(...shape(l))).toBeLessThanOrEqual(3);
  });

  it("over-full rows shed panes when the column target shrinks", () => {
    const l = build(5); // 3 + 2, target cols 3
    removePane(l, "p5"); // 4 panes, target cols 2 -> row 0 had 3
    expect(shape(l)).toEqual([2, 2]);
    expect(paneIds(l).sort()).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("leaves untouched rows' widths alone", () => {
    const l = build(9); // 3+3+3
    l.rows[0].panes.forEach((p, i) => (p.width = i + 1));
    removePane(l, "p7");
    removePane(l, "p8");
    removePane(l, "p9"); // row 2 empty -> dropped, 6 panes = 3+3
    expect(shape(l)).toEqual([3, 3]);
    expect(l.rows[0].panes.map((p) => p.width)).toEqual([1, 2, 3]);
  });

  it("shrinks through many removals without losing panes", () => {
    const l = build(13);
    const order = [3, 7, 1, 12, 5, 9, 13, 2, 4, 6, 8, 10, 11];
    let left = 13;
    for (const k of order) {
      removePane(l, `p${k}`);
      left--;
      expect(paneIds(l).length).toBe(left);
      for (const r of l.rows) expect(r.panes.length).toBeGreaterThan(0);
    }
    expect(l.rows).toEqual([]);
  });
});

describe("swap", () => {
  it("swaps ids but keeps slot sizes", () => {
    const l = build(4);
    l.rows[0].panes[0].width = 3;
    swapPanes(l, "p1", "p4");
    expect(paneIds(l)).toEqual(["p4", "p2", "p3", "p1"]);
    expect(l.rows[0].panes[0].width).toBe(3);
  });

  it("ignores self and unknown", () => {
    const l = build(2);
    expect(swapPanes(l, "p1", "p1")).toBe(false);
    expect(swapPanes(l, "p1", "x")).toBe(false);
  });
});

describe("resizePair", () => {
  it("moves the boundary and preserves the fraction sum", () => {
    const [a, b] = resizePair(1, 1, 500, 500, 100, 120);
    expect(a + b).toBeCloseTo(2);
    expect(a / (a + b)).toBeCloseTo(0.6);
  });

  it("clamps to the minimum size", () => {
    const [a, b] = resizePair(1, 1, 500, 500, 1000, 120);
    expect(b / (a + b)).toBeCloseTo(120 / 1000);
    const [c] = resizePair(1, 1, 500, 500, -1000, 120);
    expect(c / 2).toBeCloseTo(120 / 1000);
  });
});

describe("fromSaved", () => {
  it("drops empty rows and fixes bad sizes", () => {
    const l = fromSaved([
      { height: -1, panes: [{ id: "a", width: NaN }] },
      { height: 2, panes: [] },
    ]);
    expect(l.rows).toEqual([{ height: 1, panes: [{ id: "a", width: 1 }] }]);
  });
});
