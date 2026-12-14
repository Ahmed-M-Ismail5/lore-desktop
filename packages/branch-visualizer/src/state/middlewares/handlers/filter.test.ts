// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { handleFilter } from "./filter";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import { setFilter } from "../../slices/filtersSlice";

import type { PlatformEvent } from "../../../types/platformEvents";

const createFilterEvent = (
  showAllPersonalBranches: boolean,
  shownPersonalBranchOwners: string[]
): PlatformEvent => ({
  tagName: PlatformEventTag.FILTER,
  data: { showAllPersonalBranches, shownPersonalBranchOwners },
});

describe("handleFilter", () => {
  it("Should return early when event tagName does not match FILTER", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_ARCHIVED,
      data: { branchId: "branch-1" },
    };

    handleFilter(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should dispatch setFilter with showAllPersonalBranches true", () => {
    const storeApi = createMockStoreApi();
    const event = createFilterEvent(true, []);

    handleFilter(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      setFilter({
        showAllPersonalBranches: true,
        shownPersonalBranchOwners: [],
      })
    );
  });

  it("Should dispatch setFilter with specific owners", () => {
    const storeApi = createMockStoreApi();
    const event = createFilterEvent(false, ["user-1", "user-2"]);

    handleFilter(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      setFilter({
        showAllPersonalBranches: false,
        shownPersonalBranchOwners: ["user-1", "user-2"],
      })
    );
  });
});
