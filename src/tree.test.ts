import { describe, expect, it } from "vitest";
import {
  addToTree,
  dock,
  dockInTree,
  emptyTree,
  fromRows,
  leaf,
  leafIds,
  Node,
  normalize,
  removeFromTree,
  removeLeaf,
  sanitize,
  setFill,
  swapLeaves,
  toRows,
  Tree,
} from "./tree";
import { shape } from "./layout";

/** Compact picture of a tree: row[a,col[b,c]]. */
function pic(n: Node | null): string {
  if (!n) return "-";
  return n.kind === "leaf" ? n.id : `${n.dir}[${n.children.map(pic).join(",")}]`;
}

function build(n: number): Tree {
  const t = emptyTree();
  for (let i = 1; i <= n; i++) addToTree(t, `p${i}`);
  return t;
}

describe("auto mode", () => {
  it("uses the rows auto-tiler", () => {
    expect(shape(toRows(build(3).root))).toEqual([2, 1]);
    expect(shape(toRows(build(7).root))).toEqual([3, 3, 1]);
    expect(pic(build(3).root)).toBe("col[row[p1,p2],row[p3]]");
  });

  it("rebalances on remove", () => {
    const t = build(5); // 3 + 2
    removeFromTree(t, "p5");
    expect(shape(toRows(t.root))).toEqual([2, 2]);
    expect(t.auto).toBe(true);
  });

  it("round-trips rows", () => {
    const t = build(4);
    expect(fromRows(toRows(t.root))).toEqual(t.root);
  });
});

describe("dock", () => {
  it("makes two on the left and one on the right", () => {
    const t = build(3); // [p1 p2] / [p3]
    // p2 under p1, then p3 along the whole right side.
    expect(dockInTree(t, "p2", "p1", "bottom")).toBe(true);
    expect(pic(t.root)).toBe("col[p1,p2,p3]");
    dockInTree(t, "p3", null, "right");
    expect(pic(t.root)).toBe("row[col[p1,p2],p3]");
    expect(t.auto).toBe(false);
  });

  it("splitting a pane on its right side wraps it in a row", () => {
    const r = dock(normalize(fromRows(toRows(build(3).root))), "p3", "p1", "right");
    expect(pic(r)).toBe("row[p1,p3,p2]");
  });

  it("splitting across the parent's direction nests a split", () => {
    const r = dock(normalize({ kind: "split", dir: "row", size: 1, children: [leaf("a"), leaf("b"), leaf("c")] }), "c", "a", "top");
    expect(pic(r)).toBe("row[col[c,a],b]");
  });

  it("same-direction sibling takes half the target's share", () => {
    const root: Node = { kind: "split", dir: "row", size: 1, children: [leaf("a", 2), leaf("b", 2), leaf("c", 1)] };
    const r = dock(root, "c", "a", "left");
    expect(pic(r)).toBe("row[c,a,b]");
    expect((r as any).children.map((x: Node) => x.size)).toEqual([1, 1, 2]);
  });

  it("dock to a whole side of a row of panes adds a share", () => {
    const root: Node = { kind: "split", dir: "row", size: 1, children: [leaf("a"), leaf("b"), leaf("c")] };
    expect(pic(dock(root, "a", null, "right"))).toBe("row[b,c,a]");
    expect(pic(dock(root, "a", null, "bottom"))).toBe("col[row[b,c],a]");
  });

  it("ignores self and unknown targets", () => {
    const t = build(2);
    expect(dockInTree(t, "p1", "p1", "left")).toBe(false);
    expect(dockInTree(t, "p1", "zz", "left")).toBe(false);
    expect(t.auto).toBe(true);
  });

  it("never loses a pane", () => {
    const t = build(6);
    const ids = leafIds(t.root).sort();
    const sides = ["left", "right", "top", "bottom"] as const;
    for (let i = 0; i < 60; i++) {
      const all = leafIds(t.root);
      const a = all[(i * 7) % all.length];
      const b = i % 5 === 0 ? null : all[(i * 3 + 1) % all.length];
      dockInTree(t, a, b, sides[i % 4]);
      expect(leafIds(t.root).sort()).toEqual(ids);
    }
  });
});

describe("free-form add / remove", () => {
  it("adds beside the largest pane, along its longer side", () => {
    const t = build(3);
    dockInTree(t, "p2", "p1", "bottom");
    dockInTree(t, "p3", null, "right"); // row[col[p1,p2],p3]
    addToTree(t, "p4", 16 / 9); // p3 is largest; half of 16:9 is taller than wide -> below it
    expect(pic(t.root)).toBe("row[col[p1,p2],col[p3,p4]]");
  });

  it("removing collapses one-child splits", () => {
    const t = build(3);
    dockInTree(t, "p2", "p1", "bottom");
    dockInTree(t, "p3", null, "right"); // row[col[p1,p2],p3]
    removeFromTree(t, "p2");
    expect(pic(t.root)).toBe("row[p1,p3]");
    expect(t.auto).toBe(false);
  });

  it("goes back to auto with one pane left", () => {
    const t = build(3);
    dockInTree(t, "p3", null, "right");
    removeFromTree(t, "p1");
    removeFromTree(t, "p2");
    expect(t.auto).toBe(true);
    addToTree(t, "p4");
    expect(shape(toRows(t.root))).toEqual([2]);
  });

  it("removeLeaf of the last pane empties the tree", () => {
    expect(removeLeaf(leaf("a"), "a")).toBeNull();
  });
});

describe("normalize", () => {
  it("flattens same-direction nesting, scaling shares", () => {
    const r = normalize({
      kind: "split",
      dir: "row",
      size: 1,
      children: [leaf("a", 1), { kind: "split", dir: "row", size: 2, children: [leaf("b", 1), leaf("c", 3)] }],
    });
    expect(pic(r)).toBe("row[a,b,c]");
    expect((r as any).children.map((x: Node) => x.size)).toEqual([1, 0.5, 1.5]);
  });
});

describe("swap", () => {
  it("swaps ids but keeps slot sizes", () => {
    const root: Node = { kind: "split", dir: "row", size: 1, children: [leaf("a", 3), leaf("b", 1)] };
    swapLeaves(root, "a", "b");
    expect(pic(root)).toBe("row[b,a]");
    expect((root as any).children[0].size).toBe(3);
  });
});

describe("sanitize", () => {
  it("keeps an auto grid in rows shape", () => {
    const t = sanitize(build(3).root, true);
    expect(t.auto).toBe(true);
    expect(pic(t.root)).toBe("col[row[p1,p2],row[p3]]");
  });

  it("fixes bad sizes and turns odd auto shapes into hand-made", () => {
    const t = sanitize({ kind: "split", dir: "row", size: NaN, children: [leaf("a", -1), { kind: "split", dir: "col", size: 1, children: [leaf("b"), leaf("c")] }] }, true);
    expect(t.auto).toBe(false);
    expect(pic(t.root)).toBe("row[a,col[b,c]]");
    expect((t.root as any).children[0].size).toBe(1);
  });
});

describe("column fill (3rd terminal under the left one)", () => {
  const cols = (n: number): Tree => {
    const t = emptyTree("cols");
    for (let i = 1; i <= n; i++) addToTree(t, `p${i}`);
    return t;
  };

  it("places panes column by column", () => {
    expect(pic(cols(2).root)).toBe("row[col[p1],col[p2]]");
    expect(pic(cols(3).root)).toBe("row[col[p1,p3],col[p2]]");
    expect(pic(cols(4).root)).toBe("row[col[p1,p3],col[p2,p4]]");
    expect(pic(cols(5).root)).toBe("row[col[p1,p3],col[p2,p4],col[p5]]");
    expect(pic(cols(6).root)).toBe("row[col[p1,p3],col[p2,p4],col[p5,p6]]");
    expect(pic(cols(7).root)).toBe("row[col[p1,p3,p7],col[p2,p4],col[p5,p6]]");
  });

  it("rebalances on remove", () => {
    const t = cols(5);
    removeFromTree(t, "p5");
    expect(pic(t.root)).toBe("row[col[p1,p3],col[p2,p4]]");
  });

  it("switching fill re-tiles an auto grid", () => {
    const t = build(3);
    expect(setFill(t, "cols")).toBe(true);
    expect(pic(t.root)).toBe("row[col[p1,p3],col[p2]]");
    expect(setFill(t, "rows")).toBe(true);
    expect(pic(t.root)).toBe("col[row[p1,p3],row[p2]]");
  });

  it("switching fill leaves a hand-made layout alone", () => {
    const t = build(3);
    dockInTree(t, "p3", null, "right");
    const before = pic(t.root);
    expect(setFill(t, "cols")).toBe(false);
    expect(pic(t.root)).toBe(before);
    expect(t.fill).toBe("cols");
  });

  it("sanitize keeps a saved column grid", () => {
    const t = sanitize(cols(3).root, true, "cols");
    expect(t.auto).toBe(true);
    expect(pic(t.root)).toBe("row[col[p1,p3],col[p2]]");
  });
});
