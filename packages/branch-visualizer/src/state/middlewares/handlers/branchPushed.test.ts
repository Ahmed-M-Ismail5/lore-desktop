// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { vi } from "vitest";

import { handleBranchPushed } from "./branchPushed";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import { branchInfoRequested } from "../../actions/branchList";
import { revisionHistoryRequested } from "../../actions/revisionHistory";
import { remoteBranchTipPushed } from "../../slices/branchesSlice";
import { branchRefreshStarted } from "../../slices/revisionsSlice";

import type { PlatformEvent } from "../../../types/platformEvents";
import type { RootState } from "../../store";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const remoteEntry = (
  id: string,
  overrides: Partial<LoreBranchListEntryEventData> = {}
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  id,
  name: id,
  category: "default",
  latest: "old-rev",
  stack: [],
  creator: "someone-else",
  created: 1700000000,
  isCurrent: false,
  archived: false,
  ...overrides,
});

const cachedRevision = (branch: string, revision: string) => ({
  revision,
  revisionNumber: 1,
  parent: ["", ""] as [string, string],
  metadata: {
    timestamp: 1700000000,
    message: "test",
    branch,
    "merged-by": "",
    "created-by": "someone-else",
    "committed-by": "someone-else",
    "reviewed-by": "",
    "change-request": "",
    "status-checks": "",
  },
});

const storeWith = (
  customize: (state: RootState) => void = () => {}
): ReturnType<typeof createMockStoreApi> => {
  const storeApi = createMockStoreApi();
  const state = storeApi.getState();
  state.branchesSlice.list.remote.push(remoteEntry("pushed"));
  customize(state);
  return storeApi;
};

const expectOneBoundedRead = (
  storeApi: ReturnType<typeof createMockStoreApi>,
  branchId: string
) => {
  const actions = vi.mocked(storeApi.dispatch).mock.calls.map(([a]) => a);
  expect(actions.filter((a) => branchInfoRequested.match(a as never))).toEqual([
    branchInfoRequested(branchId),
  ]);
  expect(
    actions.filter((a) => revisionHistoryRequested.match(a as never))
  ).toEqual([revisionHistoryRequested({ branchId, onlyRemote: true })]);
};

const createBranchPushedEvent = (
  branchId: string,
  revisionId: string
): PlatformEvent => ({
  tagName: PlatformEventTag.BRANCH_PUSHED,
  data: {
    branchId,
    revisionId,
  },
});

describe("handleBranchPushed", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("Should return early when event tagName does not match BRANCH_PUSHED", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_COMMITTED,
      data: { branchId: "branch-1", revisionId: "rev-1" },
    };

    handleBranchPushed(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it("Should return early when revision already exists in remote state and branch is active", () => {
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: {
          local: [],
          remote: [
            {
              location: 1,
              id: "branch-1",
              name: "branch-1",
              category: "default",
              latest: "rev-1",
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
      revisionsSlice: {
        repositoryId: null,
        list: {
          local: {},
          remote: {
            "branch-1": {
              "rev-1": {
                revision: "rev-1",
                revisionNumber: 1,
                parent: ["", ""],
                metadata: {
                  timestamp: 1700000000,
                  message: "test",
                  branch: "branch-1",
                  "merged-by": "",
                  "created-by": "user-1",
                  "committed-by": "user-1",
                  "reviewed-by": "",
                  "change-request": "",
                  "status-checks": "",
                },
              },
            },
          },
        },
        revisionsLoaded: {
          local: {},
          remote: {},
        },
        parentRevisionsLoading: {},
        currentRevision: null,
        rewound: false,
        focusRequest: null,
        focusSeq: 0,
        branchPulse: null,
        selectedRevisionId: null,
        selectedBranchId: null,
        progressiveLoadStatus: "idle",
        graphVisible: true,
        currentCutoffDate: null,
        initialTimeSpan: null,
        parentResolutionRevisions: {},
        branchListEndedLocations: { local: true, remote: true },
        remoteArchiveDetectionPending: {},
        branchRefreshPending: {},
        branchRefreshTotal: 0,
        parentFetchPending: {},
        parentFetchTotal: 0,
      },
    });

    const event = createBranchPushedEvent("branch-1", "rev-1");

    handleBranchPushed(event, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchRefreshStarted({
        branchId: "branch-1",
        location: LoreBranchLocation.REMOTE,
      })
    );
  });

  it("Should dispatch branchInfoRequested and revisionHistoryRequested with onlyRemote when revision does not exist", () => {
    const storeApi = createMockStoreApi();
    storeApi.getState().branchesSlice.currentBranchId = "branch-1";
    const event = createBranchPushedEvent("branch-1", "new-rev");

    handleBranchPushed(event, storeApi);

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
  });

  it("Should dispatch actions when branch exists but revision does not", () => {
    const storeApi = createMockStoreApi({
      revisionsSlice: {
        repositoryId: null,
        list: {
          local: {},
          remote: {
            "branch-1": {
              "existing-rev": {
                revision: "existing-rev",
                revisionNumber: 1,
                parent: ["", ""],
                metadata: {
                  timestamp: 1700000000,
                  message: "test",
                  branch: "branch-1",
                  "merged-by": "",
                  "created-by": "user-1",
                  "committed-by": "user-1",
                  "reviewed-by": "",
                  "change-request": "",
                  "status-checks": "",
                },
              },
            },
          },
        },
        revisionsLoaded: {
          local: {},
          remote: {},
        },
        parentRevisionsLoading: {},
        currentRevision: null,
        rewound: false,
        focusRequest: null,
        focusSeq: 0,
        branchPulse: null,
        selectedRevisionId: null,
        selectedBranchId: null,
        progressiveLoadStatus: "idle",
        graphVisible: true,
        currentCutoffDate: null,
        initialTimeSpan: null,
        parentResolutionRevisions: {},
        branchListEndedLocations: { local: true, remote: true },
        remoteArchiveDetectionPending: {},
        branchRefreshPending: {},
        branchRefreshTotal: 0,
        parentFetchPending: {},
        parentFetchTotal: 0,
      },
    });

    const event = createBranchPushedEvent("branch-1", "new-rev");

    handleBranchPushed(event, storeApi);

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
  });

  it("Should make no Lore request for an unlisted branch outside local-only mode", () => {
    const storeApi = createMockStoreApi({
      revisionsSlice: {
        repositoryId: null,
        list: {
          local: {},
          remote: {},
        },
        revisionsLoaded: {
          local: {},
          remote: {},
        },
        parentRevisionsLoading: {},
        currentRevision: null,
        rewound: false,
        focusRequest: null,
        focusSeq: 0,
        branchPulse: null,
        selectedRevisionId: null,
        selectedBranchId: null,
        progressiveLoadStatus: "idle",
        graphVisible: true,
        currentCutoffDate: null,
        initialTimeSpan: null,
        parentResolutionRevisions: {},
        branchListEndedLocations: { local: true, remote: true },
        remoteArchiveDetectionPending: {},
        branchRefreshPending: {},
        branchRefreshTotal: 0,
        parentFetchPending: {},
        parentFetchTotal: 0,
      },
    });

    const event = createBranchPushedEvent("non-existent-branch", "new-rev");

    handleBranchPushed(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      remoteBranchTipPushed({
        branchId: "non-existent-branch",
        revisionId: "new-rev",
      })
    );
  });

  describe("branches not shown", () => {
    it("Should update only the cached tip for a listed branch that is not shown", () => {
      const storeApi = storeWith();

      handleBranchPushed(
        createBranchPushedEvent("pushed", "new-rev"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
      expect(storeApi.dispatch).toHaveBeenCalledWith(
        remoteBranchTipPushed({ branchId: "pushed", revisionId: "new-rev" })
      );
    });

    it("Should not count another user's branch as own", () => {
      const storeApi = storeWith((state) => {
        state.usersSlice.currentUserId = "me";
      });

      handleBranchPushed(
        createBranchPushedEvent("pushed", "new-rev"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    });

    it("Should treat a prototype-named branch without revisions as not shown", () => {
      const storeApi = createMockStoreApi();
      storeApi
        .getState()
        .branchesSlice.list.remote.push(remoteEntry("toString"));

      handleBranchPushed(
        createBranchPushedEvent("toString", "new-rev"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
      expect(storeApi.dispatch).toHaveBeenCalledWith(
        remoteBranchTipPushed({ branchId: "toString", revisionId: "new-rev" })
      );
    });

    it("Should still restore an archived branch", () => {
      const storeApi = createMockStoreApi();
      storeApi.getState().branchesSlice.archivedBranches["pushed"] =
        remoteEntry("pushed", { archived: true });

      handleBranchPushed(
        createBranchPushedEvent("pushed", "new-rev"),
        storeApi
      );

      expectOneBoundedRead(storeApi, "pushed");
    });
  });

  describe("branches shown", () => {
    it.each<[string, (state: RootState) => void]>([
      [
        "a branch with a loaded lane",
        (state) => {
          state.revisionsSlice.list.remote["pushed"] = {
            "old-rev": cachedRevision("pushed", "old-rev"),
          };
        },
      ],
      [
        "a branch with a local copy",
        (state) => {
          state.branchesSlice.list.local.push(
            remoteEntry("pushed", { location: LoreBranchLocation.LOCAL })
          );
        },
      ],
      [
        "the current branch",
        (state) => {
          state.branchesSlice.currentBranchId = "pushed";
        },
      ],
      [
        "the viewed branch",
        (state) => {
          state.branchesSlice.viewedBranchId = "pushed";
        },
      ],
      [
        "the selected branch",
        (state) => {
          state.revisionsSlice.selectedBranchId = "pushed";
        },
      ],
      [
        "the user's own branch",
        (state) => {
          state.usersSlice.currentUserId = "someone-else";
        },
      ],
    ])("Should make exactly one bounded read for %s", (_label, customize) => {
      const storeApi = storeWith(customize);

      handleBranchPushed(
        createBranchPushedEvent("pushed", "new-rev"),
        storeApi
      );

      expectOneBoundedRead(storeApi, "pushed");
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        remoteBranchTipPushed({ branchId: "pushed", revisionId: "new-rev" })
      );
    });
  });
});
