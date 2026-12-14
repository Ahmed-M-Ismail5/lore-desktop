// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { createMockStoreApi } from "./testUtils.test";
import { handleVisibleArchivedBranches } from "./visibleArchivedBranches";
import { PlatformEventTag } from "../../../types/platformEvents";
import { visibleArchivedBranchesReceived } from "../../slices/branchesSlice";

import type { PlatformEvent } from "../../../types/platformEvents";

const createVisibleArchivedBranchesEvent = (
  archivedBranchIds: string[]
): PlatformEvent => ({
  tagName: PlatformEventTag.VISIBLE_ARCHIVED_BRANCHES,
  data: { archivedBranchIds },
});

describe("handleVisibleArchivedBranches", () => {
  it("Should return early when event tagName does not match VISIBLE_ARCHIVED_BRANCHES", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_ARCHIVED,
      data: { branchId: "branch-1" },
    };

    handleVisibleArchivedBranches(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should dispatch visibleArchivedBranchesReceived with empty array", () => {
    const storeApi = createMockStoreApi();
    const event = createVisibleArchivedBranchesEvent([]);

    handleVisibleArchivedBranches(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      visibleArchivedBranchesReceived({ branchIds: [] })
    );
  });

  it("Should dispatch visibleArchivedBranchesReceived with the received branch ids", () => {
    const storeApi = createMockStoreApi();
    const event = createVisibleArchivedBranchesEvent(["id-1", "id-2", "id-3"]);

    handleVisibleArchivedBranches(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      visibleArchivedBranchesReceived({ branchIds: ["id-1", "id-2", "id-3"] })
    );
  });
});
