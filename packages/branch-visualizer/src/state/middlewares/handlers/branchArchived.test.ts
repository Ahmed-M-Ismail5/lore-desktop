// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { vi } from "vitest";

import { handleBranchArchived } from "./branchArchived";
import { createMockStoreApi } from "./testUtils.test";
import { PlatformEventTag } from "../../../types/platformEvents";
import {
  branchCategoryResolved,
  branchInfoRequested,
  branchArchiveResolutionPending,
  cancelPendingBranchInfo,
} from "../../actions/branchList";
import {
  archivedBranchInfoReceived,
  branchArchived,
} from "../../slices/branchesSlice";

import type { PlatformEvent } from "../../../types/platformEvents";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const createBranchArchivedEvent = (branchId: string): PlatformEvent => ({
  tagName: PlatformEventTag.BRANCH_ARCHIVED,
  data: {
    branchId,
  },
});

const createBranchEntry = (
  overrides: Partial<LoreBranchListEntryEventData> = {}
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.LOCAL,
  id: "branch-to-delete",
  name: "feature",
  category: "default",
  latest: "abc123",
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  archived: false,
  ...overrides,
});

const createRevision = (
  revisionId: string,
  parent: [string, string] = ["0", "0"]
) =>
  ({
    revision: revisionId,
    revisionNumber: 1,
    parent,
    metadata: {
      timestamp: 1700000000,
      message: "",
      branch: "",
    },
  }) as unknown as LoreRevisionHistoryEntryEventData & { metadata: unknown };

describe("handleBranchArchived", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("Should return early when event tagName does not match BRANCH_ARCHIVED", () => {
    const storeApi = createMockStoreApi();
    const wrongEvent = {
      tagName: PlatformEventTag.BRANCH_CREATED,
      data: { branchId: "branch-1" },
    };

    handleBranchArchived(wrongEvent, storeApi);

    expect(storeApi.dispatch).not.toHaveBeenCalled();
  });

  it.each([PlatformEventTag.BRANCH_ARCHIVED, PlatformEventTag.BRANCH_DELETED])(
    "Should act on a %s event",
    (tagName) => {
      const storeApi = createMockStoreApi();

      handleBranchArchived(
        { tagName, data: { branchId: "non-existent-branch" } },
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledWith(
        cancelPendingBranchInfo("non-existent-branch")
      );
    }
  );

  it("Should dispatch cancelPendingBranchInfo when branch does not exist in state", () => {
    const storeApi = createMockStoreApi();
    const event = createBranchArchivedEvent("non-existent-branch");

    handleBranchArchived(event, storeApi);

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      cancelPendingBranchInfo("non-existent-branch")
    );
  });

  it("Should dispatch cancelPendingBranchInfo when a different branch exists but the target does not", () => {
    const otherEntry = createBranchEntry({ id: "other-branch" });
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: { local: [otherEntry], remote: [] },
        currentBranchId: null,
        archivedBranches: {},
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    handleBranchArchived(
      createBranchArchivedEvent("branch-to-delete"),
      storeApi
    );

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      cancelPendingBranchInfo("branch-to-delete")
    );
  });

  it("Should only dispatch branchArchived for a personal branch (no archived UI surface, no category cache mark, no disambiguation)", () => {
    const entry = createBranchEntry({ category: "personal" });
    const storeApi = createMockStoreApi({
      branchesSlice: {
        list: { local: [entry], remote: [] },
        currentBranchId: null,
        archivedBranches: {},
        revealedArchivedBranchIds: [],
        pendingVisibleArchivedBranchIds: [],
        hiddenArchivedParents: {},
        layoutAnchorNodeId: null,
        viewedBranchId: null,
      },
    });

    handleBranchArchived(
      createBranchArchivedEvent("branch-to-delete"),
      storeApi
    );

    expect(storeApi.dispatch).toHaveBeenCalledTimes(1);
    expect(storeApi.dispatch).toHaveBeenCalledWith(
      branchArchived("branch-to-delete")
    );
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchCategoryResolved("branch-to-delete")
    );
    expect(storeApi.dispatch).not.toHaveBeenCalledWith(
      branchInfoRequested("branch-to-delete")
    );
  });

  describe("disambiguation path (no children, no merge references)", () => {
    it("Should dispatch branchArchiveResolutionPending and branchInfoRequested (no synchronous branchArchived) for a non-personal branch in the local list", () => {
      const entry = createBranchEntry({ location: LoreBranchLocation.LOCAL });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry], remote: [] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(2);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        branchArchiveResolutionPending("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchInfoRequested("branch-to-delete")
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        branchArchived("branch-to-delete")
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        archivedBranchInfoReceived(entry)
      );
    });

    it("Should dispatch branchArchiveResolutionPending and branchInfoRequested for a non-personal branch in the remote list", () => {
      const entry = createBranchEntry({ location: LoreBranchLocation.REMOTE });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [], remote: [entry] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(2);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        branchArchiveResolutionPending("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchInfoRequested("branch-to-delete")
      );
    });

    it("Should dispatch branchArchiveResolutionPending and branchInfoRequested when the branch exists in both lists", () => {
      const localEntry = createBranchEntry({
        location: LoreBranchLocation.LOCAL,
        latest: "local-rev",
      });
      const remoteEntry = createBranchEntry({
        location: LoreBranchLocation.REMOTE,
        latest: "remote-rev",
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [localEntry], remote: [remoteEntry] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(2);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        branchArchiveResolutionPending("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchInfoRequested("branch-to-delete")
      );
    });

    it("Should dispatch branchArchiveResolutionPending for an empty non-personal branch (latest === fork-point) with no children", () => {
      const entry = createBranchEntry({
        latest: "fork-point-rev",
        stack: [{ branch: "parent-branch", revision: "fork-point-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry], remote: [] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(2);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        branchArchiveResolutionPending("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchInfoRequested("branch-to-delete")
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        branchArchived("branch-to-delete")
      );
    });
  });

  describe("fast-path — hasChildren", () => {
    it("Should register archive and prefer the remote entry when the branch exists in both lists and has an active child", () => {
      const localEntry = createBranchEntry({
        location: LoreBranchLocation.LOCAL,
        latest: "local-rev",
      });
      const remoteEntry = createBranchEntry({
        location: LoreBranchLocation.REMOTE,
        latest: "remote-rev",
      });
      const childEntry = createBranchEntry({
        id: "child-branch",
        latest: "child-rev",
        stack: [{ branch: "branch-to-delete", revision: "local-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [localEntry, childEntry], remote: [remoteEntry] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(remoteEntry)
      );
    });

    it("Should dispatch archivedBranchInfoReceived for an empty non-personal branch that has an active child branch", () => {
      const entry = createBranchEntry({
        latest: "fork-point-rev",
        stack: [{ branch: "parent-branch", revision: "fork-point-rev" }],
      });
      const childEntry = createBranchEntry({
        id: "child-branch",
        latest: "child-rev",
        stack: [{ branch: "branch-to-delete", revision: "fork-point-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry, childEntry], remote: [] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchCategoryResolved("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        3,
        branchArchived("branch-to-delete")
      );
    });

    it("Should dispatch archivedBranchInfoReceived for an empty non-personal branch that has an archived child branch", () => {
      const entry = createBranchEntry({
        latest: "fork-point-rev",
        stack: [{ branch: "parent-branch", revision: "fork-point-rev" }],
      });
      const archivedChild = createBranchEntry({
        id: "archived-child-branch",
        latest: "archived-child-rev",
        stack: [{ branch: "branch-to-delete", revision: "fork-point-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry], remote: [] },
          currentBranchId: null,
          archivedBranches: { [archivedChild.id]: archivedChild },
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
    });

    it("Should dispatch archivedBranchInfoReceived for an empty branch whose only child is an empty active branch with an active grandchild", () => {
      const entry = createBranchEntry({
        latest: "fork-point-rev",
        stack: [{ branch: "parent-branch", revision: "fork-point-rev" }],
      });
      const emptyChild = createBranchEntry({
        id: "empty-child-branch",
        latest: "fork-point-rev",
        stack: [{ branch: "branch-to-delete", revision: "fork-point-rev" }],
      });
      const activeGrandchild = createBranchEntry({
        id: "active-grandchild-branch",
        latest: "grandchild-rev",
        stack: [{ branch: "empty-child-branch", revision: "fork-point-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry, emptyChild, activeGrandchild], remote: [] },
          currentBranchId: null,
          archivedBranches: {},
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
    });

    it("Should dispatch archivedBranchInfoReceived for an empty branch whose only child is an empty archived branch with an active grandchild", () => {
      const entry = createBranchEntry({
        latest: "fork-point-rev",
        stack: [{ branch: "parent-branch", revision: "fork-point-rev" }],
      });
      const emptyArchivedChild = createBranchEntry({
        id: "empty-archived-child-branch",
        latest: "fork-point-rev",
        stack: [{ branch: "branch-to-delete", revision: "fork-point-rev" }],
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry], remote: [] },
          currentBranchId: null,
          archivedBranches: { [emptyArchivedChild.id]: emptyArchivedChild },
          revealedArchivedBranchIds: [],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
          layoutAnchorNodeId: null,
          viewedBranchId: null,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
    });
  });

  describe("fast-path — hasMergeReference", () => {
    it("Should register archive when another branch's loaded revision references a revision on the deleted branch via parent[1]", () => {
      const entry = createBranchEntry({
        location: LoreBranchLocation.LOCAL,
        latest: "deleted-branch-rev",
      });
      const otherBranch = createBranchEntry({
        id: "other-branch",
        latest: "other-rev",
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry, otherBranch], remote: [] },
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
            local: {
              "branch-to-delete": {
                "deleted-branch-rev": createRevision(
                  "deleted-branch-rev"
                ) as never,
              },
              "other-branch": {
                "other-rev": createRevision("other-rev", [
                  "other-parent",
                  "deleted-branch-rev",
                ]) as never,
              },
            },
            remote: {},
          },
          revisionsLoaded: { local: {}, remote: {} },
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

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchCategoryResolved("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        3,
        branchArchived("branch-to-delete")
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        branchArchiveResolutionPending("branch-to-delete")
      );
    });

    it("Should detect merge references across remote-location revisions too", () => {
      const entry = createBranchEntry({
        location: LoreBranchLocation.REMOTE,
        latest: "deleted-branch-rev",
      });
      const otherBranch = createBranchEntry({
        id: "other-branch",
        location: LoreBranchLocation.REMOTE,
        latest: "other-rev",
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [], remote: [entry, otherBranch] },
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
              "branch-to-delete": {
                "deleted-branch-rev": createRevision(
                  "deleted-branch-rev"
                ) as never,
              },
              "other-branch": {
                "other-rev": createRevision("other-rev", [
                  "other-parent",
                  "deleted-branch-rev",
                ]) as never,
              },
            },
          },
          revisionsLoaded: { local: {}, remote: {} },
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

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        branchArchiveResolutionPending("branch-to-delete")
      );
    });

    it("Should not treat parent[0] (direct parent) as a merge reference", () => {
      const entry = createBranchEntry({
        location: LoreBranchLocation.LOCAL,
        latest: "deleted-branch-rev",
      });
      const otherBranch = createBranchEntry({
        id: "other-branch",
        latest: "other-rev",
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry, otherBranch], remote: [] },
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
            local: {
              "branch-to-delete": {
                "deleted-branch-rev": createRevision(
                  "deleted-branch-rev"
                ) as never,
              },
              "other-branch": {
                // parent[0] equals a revision on the deleted branch, parent[1] does not.
                "other-rev": createRevision("other-rev", [
                  "deleted-branch-rev",
                  "0",
                ]) as never,
              },
            },
            remote: {},
          },
          revisionsLoaded: { local: {}, remote: {} },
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

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        branchArchiveResolutionPending("branch-to-delete")
      );
    });

    it("Should register archive when a revision in parentResolutionRevisions (editor merge-via-personal-branch) references the deleted branch via parent[1]", () => {
      const entry = createBranchEntry({
        location: LoreBranchLocation.LOCAL,
        latest: "deleted-branch-rev",
      });
      const mainBranch = createBranchEntry({
        id: "main-branch",
        latest: "main-merge-rev",
      });
      const storeApi = createMockStoreApi({
        branchesSlice: {
          list: { local: [entry, mainBranch], remote: [] },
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
            local: {
              "branch-to-delete": {
                "deleted-branch-rev": createRevision(
                  "deleted-branch-rev"
                ) as never,
              },
              "main-branch": {
                // main's merge commit points to the personal merge branch, not
                // directly to the deleted branch — so it's the personal branch's
                // revision (below) that carries the parent[1] to deleted.
                "main-merge-rev": createRevision("main-merge-rev", [
                  "main-parent",
                  "personal-merge-rev",
                ]) as never,
              },
            },
            remote: {},
          },
          revisionsLoaded: { local: {}, remote: {} },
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
          parentResolutionRevisions: {
            "personal-merge-rev": {
              ...createRevision("personal-merge-rev", [
                "personal-parent",
                "deleted-branch-rev",
              ]),
              metadata: {
                timestamp: 1700000000,
                message: "",
                branch: "personal-merge-branch",
              },
            } as never,
          },
          branchListEndedLocations: { local: true, remote: true },
          remoteArchiveDetectionPending: {},
          branchRefreshPending: {},
          branchRefreshTotal: 0,
          parentFetchPending: {},
          parentFetchTotal: 0,
        },
      });

      handleBranchArchived(
        createBranchArchivedEvent("branch-to-delete"),
        storeApi
      );

      expect(storeApi.dispatch).toHaveBeenCalledTimes(3);
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        1,
        archivedBranchInfoReceived(entry)
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        2,
        branchCategoryResolved("branch-to-delete")
      );
      expect(storeApi.dispatch).toHaveBeenNthCalledWith(
        3,
        branchArchived("branch-to-delete")
      );
      expect(storeApi.dispatch).not.toHaveBeenCalledWith(
        branchArchiveResolutionPending("branch-to-delete")
      );
    });
  });
});
