// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { GraphLayoutEngine } from "./graphLayoutEngine";
import { GraphLayoutSession } from "./graphLayoutSession";
import { createGraphView } from "./graphView";

import type { ILayoutData } from "./graphLayoutSession";
import type { IGraphView } from "./graphView";
import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";

const ROOT = "0".repeat(64);

const branch = (id: string, stack: IBranchListEntry["stack"] = []) =>
  ({
    id,
    name: id,
    displayName: id,
    location: LoreBranchLocation.REMOTE,
    category: id === "main" ? "default" : "",
    latest: "",
    stack,
    creator: "u",
    created: id === "main" ? 1 : 2,
    isCurrent: id === "main",
    archived: false,
  }) as IBranchListEntry;

const revision = (
  id: string,
  parent: string,
  timestamp: number,
  branchId = "main"
) =>
  ({
    revision: id,
    revisionNumber: timestamp,
    parent: [parent, ROOT],
    metadata: { branch: branchId, timestamp } as IRevisionMetadata,
  }) as IRevisionData;

const main = branch("main");
const feature = branch("feature", [
  { branch: "main", revision: "a" },
] as unknown as IBranchListEntry["stack"]);
const a = revision("a", ROOT, 1);
const b = revision("b", "a", 2);
const c = revision("c", "b", 3);
const f1 = revision("f1", "a", 4, "feature");

const params = {
  currentUser: null,
  syncedBranchId: null,
  currentRevisionId: null,
  reuseLanes: false,
  labelInterval: 1200,
};

// Builds as the worker path does: the response crosses a structured clone,
// so every table arrives as a new object.
const viewBuilder = () => {
  const engine = new GraphLayoutEngine();
  const session = new GraphLayoutSession();
  let previous: IGraphView | null = null;
  return (data: ILayoutData): IGraphView => {
    const { message, table } = session.message("worker", "repo", data, params, {
      inline: {},
    });
    const { response } = engine.build({ ...message, id: 0 });
    if (response.type !== "layout") throw new Error(response.type);
    const cloned = structuredClone(response);
    previous = createGraphView(
      cloned.compact,
      cloned.summary,
      data.branches,
      table,
      cloned.version,
      "worker",
      previous
    );
    return previous;
  };
};

describe("createGraphView", () => {
  it("reuses every per-branch table a rebuild left unchanged", () => {
    const build = viewBuilder();
    const branches = [main, feature];
    const first = build({ revisions: [a, b, f1], branches });
    const second = build({ revisions: [a, b, f1], branches });

    expect(second).not.toBe(first);
    expect(second.branchLanes).toBe(first.branchLanes);
    expect(second.branchRecords).toBe(first.branchRecords);
    expect(second.summary.branchFocus).toBe(first.summary.branchFocus);
    expect(second.laneOfBranch).toBe(first.laneOfBranch);
    expect(second.branchOrder).toBe(first.branchOrder);
    expect(second.summary.branchLanes).toBe(second.branchLanes);
    expect(second.summary.branchRecords).toBe(second.branchRecords);
    expect(Object.getPrototypeOf(second.branchRecords)).toBeNull();
  });

  it("builds a new table only where the content changed", () => {
    const build = viewBuilder();
    const branches = [main, feature];
    const first = build({ revisions: [a, b, f1], branches });
    const grown = build({ revisions: [a, b, c, f1], branches });

    expect(grown.summary.branchFocus).not.toBe(first.summary.branchFocus);
    expect(grown.summary.branchFocus.main).not.toEqual(
      first.summary.branchFocus.main
    );
    expect(grown.branchLanes).toBe(first.branchLanes);
    expect(grown.branchRecords).toBe(first.branchRecords);
    expect(grown.laneOfBranch).toBe(first.laneOfBranch);
  });

  it("replaces the lane tables when a branch is added", () => {
    const build = viewBuilder();
    const first = build({ revisions: [a, b], branches: [main] });
    const second = build({ revisions: [a, b, f1], branches: [main, feature] });

    expect(second.branchLanes).not.toBe(first.branchLanes);
    expect(second.branchRecords).not.toBe(first.branchRecords);
    expect(second.laneOfBranch).not.toBe(first.laneOfBranch);
    expect(second.branchOrder).not.toBe(first.branchOrder);
    expect("feature" in second.branchLanes).toBe(true);
    expect("feature" in second.branchRecords).toBe(true);
    expect("feature" in first.branchRecords).toBe(false);
    expect(Object.getPrototypeOf(second.branchLanes)).toBeNull();
  });
});
