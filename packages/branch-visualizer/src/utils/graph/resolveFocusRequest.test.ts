// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { resolveFocusRequest } from "./resolveFocusRequest";
import { GraphNodeType } from "../../types/types";

import type {
  INodeLookup,
  IResolveFocusRequestArgs,
} from "./resolveFocusRequest";
import type { TGraphNode } from "../../types/types";

const revisionNode = (id: string, branchId: string, x: number) =>
  ({
    id,
    type: GraphNodeType.REVISION,
    branchId,
    x,
    y: 0,
    lane: 0,
  }) as TGraphNode;

const labelNode = (branchId: string, x: number) =>
  ({
    id: `label:${branchId}`,
    type: GraphNodeType.BRANCH_LABEL,
    branchId,
    x,
    y: 0,
    lane: 1,
  }) as TGraphNode;

const lookup = <T>(entries: Record<string, T>) =>
  Object.assign(Object.create(null) as Record<string, T>, entries);

// The record semantics the resolver had before it took a lookup.
const nodeLookup = (nodes: Record<string, TGraphNode>): INodeLookup => ({
  get: (nodeId) => nodes[nodeId],
  head: (branchId) => {
    let head: TGraphNode | undefined;
    let label: TGraphNode | undefined;
    for (const node of Object.values(nodes)) {
      if (node.branchId !== branchId) continue;
      if (node.type === GraphNodeType.BRANCH_LABEL) label = node;
      else if (!head || node.x > head.x) head = node;
    }
    return head ?? label;
  },
});

const base = (
  overrides: Partial<IResolveFocusRequestArgs> = {}
): IResolveFocusRequestArgs => ({
  request: { seq: 1, branchId: "b1", revisionId: null },
  currentBranchLoaded: true,
  allRevisionsLoaded: true,
  revisionLists: {
    local: { b1: { r1: {}, r2: {} }, b2: { s1: {} } },
    remote: {},
  },
  nodes: nodeLookup({
    r1: revisionNode("r1", "b1", 0),
    r2: revisionNode("r2", "b1", 100),
    s1: revisionNode("s1", "b2", 50),
    "label:b3": labelNode("b3", 10),
  }),
  branchRecords: lookup({
    b1: { branchId: "b1", lane: 0, laneY: 0 },
    b2: { branchId: "b2", lane: 1, laneY: 48 },
    b3: { branchId: "b3", lane: 2, laneY: 96 },
  }),
  listedBranchIds: ["b1", "b2", "b3"],
  shownBranchIds: ["b1", "b2", "b3"],
  parentByBranchId: lookup({ b1: undefined, b2: undefined, b3: undefined }),
  ...overrides,
});

const withRequest = (
  branchId: string,
  revisionId: string | null,
  overrides: Partial<IResolveFocusRequestArgs> = {}
) =>
  base({
    request: { seq: 1, branchId, revisionId },
    ...overrides,
  });

describe("resolveFocusRequest", () => {
  it("branch-only request targets the right-most revision node and pulses", () => {
    expect(resolveFocusRequest(withRequest("b1", null))).toMatchObject({
      type: "act",
      node: { id: "r2" },
      branchId: "b1",
      revisionId: null,
      pulse: true,
    });
  });

  it("branch-only request on a branch without revision nodes targets its label node", () => {
    expect(resolveFocusRequest(withRequest("b3", null))).toMatchObject({
      type: "act",
      node: { id: "label:b3" },
      pulse: true,
    });
  });

  it("a revision loaded under the branch targets its node and never pulses", () => {
    expect(resolveFocusRequest(withRequest("b1", "r1"))).toMatchObject({
      type: "act",
      node: { id: "r1" },
      revisionId: "r1",
      pulse: false,
    });
  });

  it("a revision loaded under the remote list counts as loaded", () => {
    const args = withRequest("b1", "r9", {
      revisionLists: { local: {}, remote: { b1: { r9: {} } } },
      nodes: nodeLookup({ r9: revisionNode("r9", "b1", 5) }),
    });

    expect(resolveFocusRequest(args)).toMatchObject({
      type: "act",
      node: { id: "r9" },
    });
  });

  it("a revision loaded under a different branch is dropped with a warning", () => {
    const result = resolveFocusRequest(withRequest("b1", "s1"));

    expect(result).toEqual({ type: "drop", warning: expect.any(String) });
  });

  it("a revision on an ancestor of the named branch is a branch-only focus of the named branch, also through a middle branch", () => {
    expect(
      resolveFocusRequest(
        withRequest("b3", "r1", {
          parentByBranchId: lookup({ b3: "b2", b2: "b1", b1: undefined }),
        })
      )
    ).toMatchObject({
      type: "act",
      branchId: "b3",
      revisionId: null,
      pulse: true,
    });
  });

  it("a revision on a sibling of the named branch is still dropped with a warning", () => {
    expect(
      resolveFocusRequest(
        withRequest("b3", "s1", {
          parentByBranchId: lookup({ b3: "b1", b2: "b1", b1: undefined }),
        })
      )
    ).toEqual({ type: "drop", warning: expect.any(String) });
  });

  it("a parent cycle ends the ancestor walk", () => {
    expect(
      resolveFocusRequest(
        withRequest("b3", "r1", {
          parentByBranchId: lookup({ b3: "b2", b2: "b3", b1: undefined }),
        })
      )
    ).toEqual({ type: "drop", warning: expect.any(String) });
  });

  it("waits while the named branch is not known yet, so its parent cannot be judged", () => {
    expect(
      resolveFocusRequest(
        withRequest("b9", "r1", {
          parentByBranchId: lookup({ b1: undefined }),
        })
      )
    ).toEqual({ type: "wait" });
  });

  it("an ancestor's label node id is not a revision: branch-only focus of the named branch", () => {
    expect(
      resolveFocusRequest(
        withRequest("b1", "label:b3", {
          parentByBranchId: lookup({ b1: "b3", b3: undefined }),
        })
      )
    ).toMatchObject({
      type: "act",
      branchId: "b1",
      revisionId: null,
      pulse: true,
    });
  });

  it("a revision that is not loaded anywhere waits while branch histories are still loading", () => {
    expect(
      resolveFocusRequest(
        withRequest("b1", "missing", { allRevisionsLoaded: false })
      )
    ).toEqual({ type: "wait" });
  });

  it("a revision that is not loaded anywhere falls back to a branch-only focus", () => {
    expect(resolveFocusRequest(withRequest("b1", "unknown"))).toMatchObject({
      type: "act",
      node: { id: "r2" },
      revisionId: null,
      pulse: true,
    });
  });

  it("waits while the current branch is not loaded, even for a request that would otherwise act or drop", () => {
    expect(
      resolveFocusRequest(
        withRequest("b1", null, { currentBranchLoaded: false })
      )
    ).toEqual({ type: "wait" });
    expect(
      resolveFocusRequest(
        withRequest("b1", "s1", { currentBranchLoaded: false })
      )
    ).toEqual({ type: "wait" });
  });

  it("waits for a branch that has no lane yet", () => {
    expect(
      resolveFocusRequest(
        withRequest("b4", null, {
          listedBranchIds: ["b1"],
          shownBranchIds: ["b1"],
        })
      )
    ).toEqual({ type: "wait" });
  });

  it("silently drops a branch that is listed but filtered out of the shown branches", () => {
    const result = resolveFocusRequest(
      withRequest("b4", null, {
        listedBranchIds: ["b1", "b4"],
        shownBranchIds: ["b1"],
      })
    );

    expect(result).toEqual({ type: "drop" });
  });

  it("waits when the lane exists but the target node has not been laid out", () => {
    expect(
      resolveFocusRequest(withRequest("b1", "r1", { nodes: nodeLookup({}) }))
    ).toEqual({ type: "wait" });
  });

  it("treats branch ids that collide with Object.prototype names as plain ids", () => {
    expect(resolveFocusRequest(withRequest("toString", null))).toEqual({
      type: "wait",
    });
  });
});
