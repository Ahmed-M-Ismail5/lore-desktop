// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  branchSelectorSlot,
  repositorySelectorSlot,
  releaseEvictedRevisionSelectors,
  selectRevisionsForBranch,
} from "./lastLoadedRepositoryRevisionsSelector";
import { revisionShardOf } from "../slices/revisionShards";

import type { RootState } from "../store";

const stateWith = (list: unknown) =>
  ({ revisions: { list } }) as unknown as RootState;

const bucketOf = (branch: string) => ({
  r: { [revisionShardOf(branch)]: { [branch]: { x: { revision: "x" } } } },
});

describe("releaseEvictedRevisionSelectors", () => {
  it("drops a slot whose bucket existed and is now gone", () => {
    const before = stateWith(bucketOf("evicted"));
    selectRevisionsForBranch(before, "r", "evicted");
    const slot = branchSelectorSlot("r", "evicted");
    releaseEvictedRevisionSelectors(before, stateWith({ r: {} }));
    expect(branchSelectorSlot("r", "evicted")).not.toBe(slot);
  });

  it("keeps slots of live buckets", () => {
    const live = stateWith(bucketOf("live"));
    selectRevisionsForBranch(live, "r", "live");
    const slot = branchSelectorSlot("r", "live");
    releaseEvictedRevisionSelectors(live, live);
    expect(branchSelectorSlot("r", "live")).toBe(slot);
  });

  it("keeps a queried branch with no bucket and its selector identity", () => {
    const empty = stateWith({ r: {} });
    const first = selectRevisionsForBranch(empty, "r", "pending");
    const slot = branchSelectorSlot("r", "pending");
    releaseEvictedRevisionSelectors(empty, stateWith({ r: {} }));
    expect(branchSelectorSlot("r", "pending")).toBe(slot);
    expect(selectRevisionsForBranch(empty, "r", "pending")).toBe(first);
  });

  it("replaces a repository slot whose repository was removed", () => {
    const slot = repositorySelectorSlot("gone");
    releaseEvictedRevisionSelectors(stateWith({ gone: {} }), stateWith({}));
    expect(repositorySelectorSlot("gone")).not.toBe(slot);
  });

  it("keeps a repository slot whose repository remains", () => {
    const state = stateWith({ kept: {} });
    const slot = repositorySelectorSlot("kept");
    releaseEvictedRevisionSelectors(state, state);
    expect(repositorySelectorSlot("kept")).toBe(slot);
  });
});
