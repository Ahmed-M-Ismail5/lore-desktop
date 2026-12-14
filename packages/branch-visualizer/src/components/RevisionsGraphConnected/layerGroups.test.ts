// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { layerGroups } from "./layerGroups";
import { buildAppearanceFixture } from "../../utils/graph/appearance/appearanceFixture";
import { cullGraph } from "../../utils/graph/culling";

import type { ICulledGraph } from "../../utils/graph/culling";
import type { IBranchRenderRecord } from "../../utils/graph/renderTypes";

const INFINITE = {
  minX: -Infinity,
  maxX: Infinity,
  minY: -Infinity,
  maxY: Infinity,
};

describe("layerGroups", () => {
  const { layout, labels, ctx } = buildAppearanceFixture();
  const cull = (bounds = INFINITE) =>
    cullGraph({
      bounds,
      layout,
      labels,
      icons: layout.archiveIcons,
      branchesWithColorById: ctx.branchesWithColorById,
    });

  it("every visible element id appears in exactly one group of its layer, in culled order; only the tracked and current ids yield flagged groups, including an empty group and a group holding only a cross-lane edge", () => {
    const culled = cull();
    const groups = layerGroups(
      culled,
      layout.branchRecords,
      "main",
      "personal-me"
    );

    for (const layer of ["edges", "nodes", "overlays"] as const) {
      expect(
        groups[layer].map((group) => group.branchId),
        layer
      ).toEqual(culled.order);
      for (const group of groups[layer]) {
        expect(group.laneY, group.branchId).toBe(
          layout.branchRecords[group.branchId].laneY
        );
        expect(group.tracked, group.branchId).toBe(group.branchId === "main");
        expect(group.current, group.branchId).toBe(
          group.branchId === "personal-me"
        );
      }
    }
    const once = (ids: string[][], all: string[]) => {
      const seen: Record<string, number> = Object.create(null);
      for (const list of ids)
        for (const id of list) seen[id] = (seen[id] ?? 0) + 1;
      expect(Object.keys(seen).sort()).toEqual([...all].sort());
      expect(Object.values(seen).every((count) => count === 1)).toBe(true);
    };
    const allOf = (pick: (branchId: string) => string[]) =>
      culled.order.flatMap(pick);
    once(
      groups.edges.map((g) => g.edgeIds),
      allOf((id) => culled.byBranch[id].edgeIds)
    );
    once(
      groups.nodes.map((g) => g.nodeIds),
      allOf((id) => culled.byBranch[id].nodeIds)
    );
    once(
      groups.nodes.map((g) => g.labelKeys),
      allOf((id) => culled.byBranch[id].labelKeys)
    );
    once(
      groups.overlays.map((g) => g.iconIndices.map(String)),
      allOf((id) => culled.byBranch[id].iconIndices.map(String))
    );
    for (const group of groups.edges) {
      expect(group.nodeIds, group.branchId).toEqual([]);
      expect(group.labelKeys, group.branchId).toEqual([]);
      expect(group.iconIndices, group.branchId).toEqual([]);
    }
    for (const group of groups.nodes) {
      expect(group.edgeIds, group.branchId).toEqual([]);
      expect(group.iconIndices, group.branchId).toEqual([]);
    }
    for (const group of groups.overlays) {
      expect(group.edgeIds, group.branchId).toEqual([]);
      expect(group.nodeIds, group.branchId).toEqual([]);
      expect(group.labelKeys, group.branchId).toEqual([]);
    }
    expect(
      groups.overlays.find((g) => g.branchId === "main")?.iconIndices
    ).toEqual([0, 1]);
    expect(
      groups.overlays.find((g) => g.branchId === "feature-t")?.iconIndices
    ).toEqual([]);

    const t2 = layout.nodes.t2;
    const crossLane = layerGroups(
      cull({ minX: t2.x, maxX: t2.x, minY: t2.y, maxY: t2.y }),
      layout.branchRecords,
      "feature-t",
      null
    );
    expect(crossLane.edges.map((g) => g.branchId)).toEqual([
      "main",
      "feature-t",
    ]);
    expect(crossLane.nodes.map((g) => g.branchId)).toEqual([
      "main",
      "feature-t",
    ]);
    expect(crossLane.overlays.map((g) => g.branchId)).toEqual([
      "main",
      "feature-t",
    ]);
    expect(crossLane.nodes[0].nodeIds).toEqual([]);
    expect(crossLane.overlays[0].iconIndices).toEqual([]);
    expect(crossLane.edges[0].edgeIds.length).toBeGreaterThan(0);
    expect(crossLane.edges[0].tracked).toBe(false);
    expect(crossLane.edges[1].tracked).toBe(true);
    expect(crossLane.edges.every((g) => !g.current)).toBe(true);
    expect(crossLane.nodes[1].nodeIds).toEqual(["t2"]);
  });

  it("__proto__ and toString groups are independent", () => {
    const records: Record<string, IBranchRenderRecord> = Object.create(null);
    for (const [branchId, lane] of [
      ["main", 0],
      ["__proto__", 1],
      ["toString", 2],
    ] as const) {
      records[branchId] = { branchId, lane, laneY: lane * 48 };
    }
    const byBranch: ICulledGraph["byBranch"] = Object.create(null);
    byBranch.main = {
      edgeIds: ["m"],
      nodeIds: ["m1"],
      labelKeys: [],
      iconIndices: [],
    };
    byBranch["__proto__"] = {
      edgeIds: [],
      nodeIds: ["x1"],
      labelKeys: ["__proto__:x1"],
      iconIndices: [],
    };
    const toStringKey: string = "toString";
    byBranch[toStringKey] = {
      edgeIds: ["t"],
      nodeIds: [],
      labelKeys: [],
      iconIndices: [0],
    };
    const culled: ICulledGraph = {
      order: ["main", "__proto__", "toString"],
      byBranch,
    };
    const groups = layerGroups(culled, records, "__proto__", "toString");
    expect(
      groups.nodes.map((g) => [g.branchId, g.nodeIds, g.labelKeys, g.laneY])
    ).toEqual([
      ["main", ["m1"], [], 0],
      ["__proto__", ["x1"], ["__proto__:x1"], 48],
      ["toString", [], [], 96],
    ]);
    expect(
      groups.edges.map((g) => [g.branchId, g.edgeIds, g.tracked, g.current])
    ).toEqual([
      ["main", ["m"], false, false],
      ["__proto__", [], true, false],
      ["toString", ["t"], false, true],
    ]);
    expect(groups.overlays.map((g) => g.iconIndices)).toEqual([[], [], [0]]);
  });
});
