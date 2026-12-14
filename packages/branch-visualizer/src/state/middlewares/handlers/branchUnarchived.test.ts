// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { handleBranchUnarchived } from "./branchUnarchived";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import { archivedBranchCleared } from "../../slices/branchesSlice";

describe("handleBranchUnarchived", () => {
  it("Should return early when event tagName does not match BRANCH_UNARCHIVED", () => {
    const storeApi = createMockStoreApi();

    handleBranchUnarchived(
      { tagName: PlatformEventTag.BRANCH_ARCHIVED, data: { branchId: "b-1" } },
      storeApi
    );

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should dispatch archivedBranchCleared for the branch id", () => {
    const storeApi = createMockStoreApi();

    handleBranchUnarchived(
      {
        tagName: PlatformEventTag.BRANCH_UNARCHIVED,
        data: { branchId: "b-1" },
      },
      storeApi
    );

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      archivedBranchCleared("b-1")
    );
  });
});
