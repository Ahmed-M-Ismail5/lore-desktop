// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  branchSelectorSlot,
  releaseEvictedRevisionSelectors,
  selectRevisionsForBranch,
} from "./lastLoadedRepositoryRevisionsSelector";
import { revisionShardOf } from "../slices/revisionShards";

import type { RootState } from "../store";

const stateWith = (list: unknown) =>
  ({ revisions: { list } }) as unknown as RootState;

describe("releaseEvictedRevisionSelectors", () => {
  it("drops slots whose bucket is gone and keeps live ones", () => {
    const live = stateWith({
      r: { [revisionShardOf("a")]: { a: { x: { revision: "x" } } } },
    });
    selectRevisionsForBranch(live, "r", "a");
    selectRevisionsForBranch(live, "r", "gone");
    const slotA = branchSelectorSlot("r", "a");
    const slotGone = branchSelectorSlot("r", "gone");
    releaseEvictedRevisionSelectors(live);
    expect(branchSelectorSlot("r", "a")).toBe(slotA);
    expect(branchSelectorSlot("r", "gone")).not.toBe(slotGone);
  });
});
