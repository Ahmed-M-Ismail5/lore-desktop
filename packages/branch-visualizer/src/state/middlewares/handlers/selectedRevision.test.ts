// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { vi } from "vitest";

import { handleSelectedRevision } from "./selectedRevision";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import { viewedBranchChanged } from "../../slices/branchesSlice";
import { focusRequested } from "../../slices/revisionsSlice";

import type { PlatformEvent } from "../../../types/platformEvents";

const createSelectedRevisionEvent = (
  branchId: string,
  revisionId: string
): PlatformEvent => ({
  tagName: PlatformEventTag.SELECTED_REVISION,
  data: { branchId, revisionId },
});

describe("handleSelectedRevision", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("ignores an event with another tagName", () => {
    const storeApi = createMockStoreApi();

    handleSelectedRevision(
      {
        tagName: PlatformEventTag.BRANCH_CREATED,
        data: { branchId: "branch-1" },
      },
      storeApi
    );

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("selects the revision like a focus, without notifying the editor", () => {
    const storeApi = createMockStoreApi();

    handleSelectedRevision(
      createSelectedRevisionEvent("branch-1", "rev-1"),
      storeApi
    );

    const dispatched = vi.mocked(storeApi.dispatch).mock.calls.map((c) => c[0]);
    expect(dispatched.slice(0, 2)).toEqual([
      viewedBranchChanged("branch-1"),
      focusRequested({ branchId: "branch-1", revisionId: "rev-1" }),
    ]);
    expect(dispatched[1]).not.toHaveProperty("payload.notify");
  });

  it("highlights the branch alone for an empty revisionId", () => {
    const storeApi = createMockStoreApi();

    handleSelectedRevision(
      createSelectedRevisionEvent("branch-1", ""),
      storeApi
    );

    expect(storeApi.dispatch).toHaveBeenCalledWith(
      focusRequested({ branchId: "branch-1", revisionId: null })
    );
  });

  it.each(["", "   "])(
    "silently ignores branchId %j, as the editor has no selection",
    (branchId) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const storeApi = createMockStoreApi();

      handleSelectedRevision(
        createSelectedRevisionEvent(branchId, "rev-1"),
        storeApi
      );

      expect(storeApi.dispatch).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  );
});
