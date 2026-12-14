// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { vi } from "vitest";

import { handleBranchCreated } from "./branchCreated";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import {
  branchInfoRequested,
  branchMarkedRestorationPending,
} from "../../actions/branchList";
import { revisionHistoryRequested } from "../../actions/revisionHistory";
import { branchRefreshStarted } from "../../slices/revisionsSlice";

import type { PlatformEvent } from "../../../types/platformEvents";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const createArchivedBranchEntry = (
  branchId: string
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  id: branchId,
  name: "feature-x",
  category: "default",
  latest: "abc123",
  stack: [{ branch: "parent", revision: "bp" }],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  archived: false,
});

const createBranchCreatedEvent = (branchId: string): PlatformEvent => ({
  tagName: PlatformEventTag.BRANCH_CREATED,
  data: {
    branchId,
  },
});

describe("handleBranchCreated", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("Should return early when event tagName does not match BRANCH_CREATED", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_ARCHIVED,
      data: { branchId: "branch-1" },
    };

    handleBranchCreated(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should return early when branch already exists in local list", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: {
          local: [
            {
              location: LoreBranchLocation.LOCAL,
              id: "existing-branch",
              name: "main",
              category: "default",
              latest: "abc123",
              stack: [],
              creator: "user-1",
              created: 1700000000,
              isCurrent: false,
              archived: false,
            },
          ],
          remote: [],
        },
        currentBranchId: null,
        archivedBranches: {},
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    const event = createBranchCreatedEvent("existing-branch");

    handleBranchCreated(event, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchRefreshStarted({
        branchId: "existing-branch",
        location: LoreBranchLocation.REMOTE,
      })
    );
  });

  it("Should return early when branch already exists in remote list", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: {
          local: [],
          remote: [
            {
              location: LoreBranchLocation.REMOTE,
              id: "existing-branch",
              name: "main",
              category: "default",
              latest: "abc123",
              stack: [],
              creator: "user-1",
              created: 1700000000,
              isCurrent: false,
              archived: false,
            },
          ],
        },
        currentBranchId: null,
        archivedBranches: {},
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    const event = createBranchCreatedEvent("existing-branch");

    handleBranchCreated(event, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchRefreshStarted({
        branchId: "existing-branch",
        location: LoreBranchLocation.REMOTE,
      })
    );
  });

  it("Should dispatch branchInfoRequested and revisionHistoryRequested when branch does not exist", () => {
    const storeApi = createMockStoreApi();
    const event = createBranchCreatedEvent("new-branch");

    handleBranchCreated(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      1,
      branchInfoRequested("new-branch")
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      2,
      branchRefreshStarted({
        branchId: "new-branch",
        location: LoreBranchLocation.REMOTE,
      })
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      3,
      revisionHistoryRequested({
        branchId: "new-branch",
        onlyRemote: true,
      })
    );
  });

  it("Should dispatch branchMarkedRestorationPending, branchInfoRequested, and revisionHistoryRequested when branch is in archivedBranches (unarchive triggers branchCreated)", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: { local: [], remote: [] },
        currentBranchId: null,
        archivedBranches: {
          "branch-1": createArchivedBranchEntry("branch-1"),
        },
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    handleBranchCreated(createBranchCreatedEvent("branch-1"), storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(4);
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      1,
      branchMarkedRestorationPending("branch-1")
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      2,
      branchInfoRequested("branch-1")
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      3,
      branchRefreshStarted({
        branchId: "branch-1",
        location: LoreBranchLocation.REMOTE,
      })
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      4,
      revisionHistoryRequested({
        branchId: "branch-1",
        onlyRemote: true,
      })
    );
  });

  it("Should NOT dispatch branchMarkedRestorationPending when branch is not in archivedBranches", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: { local: [], remote: [] },
        currentBranchId: null,
        archivedBranches: {
          "other-branch": createArchivedBranchEntry("other-branch"),
        },
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    handleBranchCreated(createBranchCreatedEvent("branch-1"), storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      1,
      branchInfoRequested("branch-1")
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      2,
      branchRefreshStarted({
        branchId: "branch-1",
        location: LoreBranchLocation.REMOTE,
      })
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      3,
      revisionHistoryRequested({
        branchId: "branch-1",
        onlyRemote: true,
      })
    );
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchMarkedRestorationPending("branch-1")
    );
  });

  it("Should dispatch branchInfoRequested and revisionHistoryRequested when different branches exist", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: {
          local: [
            {
              location: LoreBranchLocation.LOCAL,
              id: "other-branch",
              name: "feature",
              category: "default",
              latest: "def456",
              stack: [],
              creator: "user-2",
              created: 1700000001,
              isCurrent: false,
              archived: false,
            },
          ],
          remote: [],
        },
        currentBranchId: null,
        archivedBranches: {},
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    const event = createBranchCreatedEvent("new-branch");

    handleBranchCreated(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      1,
      branchInfoRequested("new-branch")
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      2,
      branchRefreshStarted({
        branchId: "new-branch",
        location: LoreBranchLocation.REMOTE,
      })
    );
    expect(storeApi.dispatch).toHaveBeenNthCalledWith(
      3,
      revisionHistoryRequested({
        branchId: "new-branch",
        onlyRemote: true,
      })
    );
  });
});
