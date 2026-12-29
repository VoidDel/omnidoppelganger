import { describe, expect, it } from "vitest";
import { makeMockSessionItem } from "../test/mockApi";
import { buildSessionTree } from "./sessionTree";

describe("buildSessionTree", () => {
  it("computes multi-level depths, ancestor chains, and pre-order descendants", () => {
    const root = makeMockSessionItem({ id: "root", title: "Main" });
    const lead = makeMockSessionItem({ id: "lead", parent: "root", title: "Lead" });
    const leafA = makeMockSessionItem({ id: "leaf-a", parent: "lead", title: "Leaf A", status: "running" });
    const leafB = makeMockSessionItem({ id: "leaf-b", parent: "lead", title: "Leaf B", archived: true });
    const peer = makeMockSessionItem({ id: "peer", parent: "root", title: "Peer" });

    const tree = buildSessionTree([root, lead, leafA, leafB, peer]);

    expect(tree.depthOf.get("root")).toBe(0);
    expect(tree.depthOf.get("lead")).toBe(1);
    expect(tree.depthOf.get("leaf-a")).toBe(2);
    expect(tree.rootOf.get("leaf-a")).toBe("root");
    expect(tree.ancestorsOf("leaf-a").map((s) => s.id)).toEqual(["root", "lead"]);

    const visible = tree.descendantsOf("root");
    expect(visible.map((n) => [n.session.id, n.depth])).toEqual([
      ["lead", 1],
      ["leaf-a", 2],
      ["peer", 1],
    ]);

    const withActiveArchived = tree.descendantsOf("root", { activeId: "leaf-b" });
    expect(withActiveArchived.map((n) => n.session.id)).toContain("leaf-b");

    expect(tree.statsOf("root")).toEqual({
      total: 4,
      visible: 3,
      running: 1,
      waiting: 0,
      archived: 1,
    });
  });

  it("handles orphan subagents and cyclic parent pointers safely without infinite loops", () => {
    const orphan = makeMockSessionItem({ id: "orphan", parent: "missing" });
    const a = makeMockSessionItem({ id: "a", parent: "b" });
    const b = makeMockSessionItem({ id: "b", parent: "a" });
    const tree = buildSessionTree([orphan, a, b]);

    expect(tree.depthOf.get("orphan")).toBe(0);
    expect(tree.ancestorsOf("orphan")).toEqual([]);
    expect(tree.descendantsOf("a").map((n) => n.session.id)).toEqual(["b"]);
  });
});
