// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import branchesSlice, {
  archivedBranchInfoReceived,
  branchArchived,
  remoteBranchTipPushed,
  hideArchivedBranches,
  revealArchivedBranches,
  setCurrentBranchId,
  loreBranchInfo,
  loreBranchListBegin,
  loreBranchListEntry,
  visibleArchivedBranchesReceived,
  archivedBranchCleared,
  hiddenArchivedParentRegistered,
  branchCopyConfirmed,
  viewedBranchChanged,
} from "./branchesSlice";
import { BranchCategory } from "../../types/types";
import { sliceTester } from "../../utils/sliceTester";
import {
  branchListRequested,
  remoteArchiveDetectionResolved,
} from "../actions/branchList";

import type { IInitialStateType } from "./branchesSlice";
import type { Tester, SliceTester } from "../../utils/sliceTester";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
} from "@lore-vcs/sdk/types/events";

const createMockBranchListEntry = (
  overrides: Partial<LoreBranchListEntryEventData> = {}
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.LOCAL,
  id: "branch-id-1",
  name: "main",
  category: "default",
  latest: "abc123",
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  archived: false,
  ...overrides,
});

const createMockBranchInfoEvent = (
  overrides: Partial<LoreBranchInfoEventData> = {}
): LoreBranchInfoEventData => ({
  id: "branch-id-1",
  name: "main",
  category: "default",
  latest: "abc123",
  latestRemote: "def456",
  parent: "parent-branch-id",
  branchPoint: "branch-point-hash",
  creator: "user-1",
  created: 1700000000,
  stack: [],
  archived: false,
  ...overrides,
});

const initialState: IInitialStateType = {
  list: {
    remote: [],
    local: [],
  },
  currentBranchId: null,
  archivedBranches: {},
  revealedArchivedBranchIds: [],
  pendingVisibleArchivedBranchIds: [],
  hiddenArchivedParents: {},
  layoutAnchorNodeId: null,
  viewedBranchId: null,
};

const createMockArchivedBranchListEntry = (
  overrides: Partial<LoreBranchListEntryEventData> = {}
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  id: "archived-1",
  name: "feature-x",
  category: "default",
  latest: "latest-rev",
  stack: [{ branch: "parent-branch", revision: "branch-point-rev" }],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  archived: false,
  ...overrides,
});

describe("branchesSlice", () => {
  let branchesSliceTester: Tester<IInitialStateType>;

  beforeAll(() => {
    branchesSliceTester = (sliceTester as SliceTester<IInitialStateType>)(
      branchesSlice
    );
  });

  describe("loreBranchListBegin", () => {
    it("Should not modify state when branch list begins", () => {
      branchesSliceTester(initialState, loreBranchListBegin(), initialState);
    });
  });

  describe("loreBranchListEntry", () => {
    it("Should add local branch entry to the local list", () => {
      const entry = createMockBranchListEntry({
        location: LoreBranchLocation.LOCAL,
      });

      branchesSliceTester(initialState, loreBranchListEntry(entry), {
        ...initialState,
        list: {
          remote: [],
          local: [entry],
        },
      });
    });

    it("Should add remote branch entry to the remote list", () => {
      const entry = createMockBranchListEntry({
        location: LoreBranchLocation.REMOTE,
      });

      branchesSliceTester(initialState, loreBranchListEntry(entry), {
        ...initialState,
        list: {
          remote: [entry],
          local: [],
        },
      });
    });

    it("Should set currentBranchId when entry is current branch", () => {
      const entry = createMockBranchListEntry({
        id: "current-branch-id",
        isCurrent: true,
      });

      branchesSliceTester(initialState, loreBranchListEntry(entry), {
        ...initialState,
        list: {
          remote: [],
          local: [entry],
        },
        currentBranchId: "current-branch-id",
      });
    });

    it("Should not update currentBranchId when entry is not current", () => {
      const entry = createMockBranchListEntry({
        isCurrent: false,
      });

      branchesSliceTester(initialState, loreBranchListEntry(entry), {
        ...initialState,
        list: {
          remote: [],
          local: [entry],
        },
      });
    });

    it("Should append multiple entries to the list", () => {
      const entry1 = createMockBranchListEntry({ id: "branch-1" });
      const entry2 = createMockBranchListEntry({ id: "branch-2" });

      const stateWithEntry1: IInitialStateType = {
        ...initialState,
        list: {
          remote: [],
          local: [entry1],
        },
      };

      branchesSliceTester(stateWithEntry1, loreBranchListEntry(entry2), {
        ...initialState,
        list: {
          remote: [],
          local: [entry1, entry2],
        },
      });
    });

    it("Should clear archivedBranches[id] and filter revealedArchivedBranchIds when an entry arrives for a branch that was archived (disjointness invariant)", () => {
      const archivedEntry = createMockArchivedBranchListEntry({
        id: "branch-1",
      });
      const stateWithArchived: IInitialStateType = {
        ...initialState,
        archivedBranches: {
          "branch-1": archivedEntry,
          "branch-2": createMockArchivedBranchListEntry({
            id: "branch-2",
            name: "untouched",
          }),
        },
        revealedArchivedBranchIds: ["branch-1", "branch-2"],
      };

      const incoming = createMockBranchListEntry({ id: "branch-1" });
      const result = branchesSlice(
        stateWithArchived,
        loreBranchListEntry(incoming)
      );

      expect(result.archivedBranches["branch-1"]).toBeUndefined();
      expect(result.revealedArchivedBranchIds).not.toContain("branch-1");
      expect(result.archivedBranches["branch-2"]).toBeDefined();
      expect(result.revealedArchivedBranchIds).toContain("branch-2");
      expect(result.list.local).toHaveLength(1);
      expect(result.list.local[0].id).toBe("branch-1");
    });
  });

  describe("setCurrentBranchId", () => {
    it("Should set the current branch id", () => {
      branchesSliceTester(initialState, setCurrentBranchId("new-branch-id"), {
        ...initialState,
        currentBranchId: "new-branch-id",
      });
    });

    it("Should clear current branch id when set to null", () => {
      const stateWithCurrentBranch: IInitialStateType = {
        ...initialState,
        currentBranchId: "some-branch-id",
      };

      branchesSliceTester(stateWithCurrentBranch, setCurrentBranchId(null), {
        ...initialState,
        currentBranchId: null,
      });
    });
  });

  describe("loreBranchInfo", () => {
    it("Should add new local branch entry when local revision exists", () => {
      const event = createMockBranchInfoEvent({
        latest: "local-revision-hash",
        latestRemote: "0000000000000000000000000000000000000000",
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.local).toHaveLength(1);
      expect(result.list.local[0].id).toBe(event.id);
      expect(result.list.local[0].name).toBe(event.name);
      expect(result.list.local[0].latest).toBe(event.latest);
      expect(result.list.local[0].location).toBe(LoreBranchLocation.LOCAL);
      expect(result.list.remote).toHaveLength(0);
    });

    it("Should add new remote branch entry when remote revision exists", () => {
      const event = createMockBranchInfoEvent({
        latest: "0000000000000000000000000000000000000000",
        latestRemote: "remote-revision-hash",
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.remote).toHaveLength(1);
      expect(result.list.remote[0].id).toBe(event.id);
      expect(result.list.remote[0].latest).toBe(event.latestRemote);
      expect(result.list.remote[0].location).toBe(LoreBranchLocation.REMOTE);
      expect(result.list.local).toHaveLength(0);
    });

    it("Should add entries to both local and remote lists when both exist", () => {
      const event = createMockBranchInfoEvent({
        latest: "local-hash",
        latestRemote: "remote-hash",
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.local).toHaveLength(1);
      expect(result.list.remote).toHaveLength(1);
      expect(result.list.local[0].latest).toBe("local-hash");
      expect(result.list.remote[0].latest).toBe("remote-hash");
    });

    it("Should update existing local branch entry", () => {
      const existingEntry = createMockBranchListEntry({
        id: "branch-id",
        name: "old-name",
        latest: "old-hash",
      });

      const stateWithExisting: IInitialStateType = {
        ...initialState,
        list: {
          local: [existingEntry],
          remote: [],
        },
      };

      const event = createMockBranchInfoEvent({
        id: "branch-id",
        name: "new-name",
        latest: "new-hash",
        latestRemote: "0000000000000000000000000000000000000000",
      });

      const result = branchesSlice(stateWithExisting, loreBranchInfo(event));

      expect(result.list.local).toHaveLength(1);
      expect(result.list.local[0].name).toBe("new-name");
      expect(result.list.local[0].latest).toBe("new-hash");
    });

    it("Should update existing remote branch entry", () => {
      const existingEntry = createMockBranchListEntry({
        id: "branch-id",
        location: LoreBranchLocation.REMOTE,
        name: "old-name",
        latest: "old-hash",
      });

      const stateWithExisting: IInitialStateType = {
        ...initialState,
        list: {
          local: [],
          remote: [existingEntry],
        },
      };

      const event = createMockBranchInfoEvent({
        id: "branch-id",
        name: "new-name",
        latest: "0000000000000000000000000000000000000000",
        latestRemote: "new-remote-hash",
      });

      const result = branchesSlice(stateWithExisting, loreBranchInfo(event));

      expect(result.list.remote).toHaveLength(1);
      expect(result.list.remote[0].name).toBe("new-name");
      expect(result.list.remote[0].latest).toBe("new-remote-hash");
    });

    it("stores the full ancestry stack Lore reports, not just the direct parent", () => {
      const stack = [
        { branch: "parent-id", revision: "branch-point-hash" },
        { branch: "grandparent-id", revision: "grandparent-fork-hash" },
        { branch: "main-id", revision: "main-fork-hash" },
      ];
      const event = createMockBranchInfoEvent({
        parent: "parent-id",
        branchPoint: "branch-point-hash",
        stack,
        latest: "local-hash",
        latestRemote: "remote-hash",
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.local[0].stack).toEqual(stack);
      expect(result.list.remote[0].stack).toEqual(stack);
    });

    it("keeps the root branch's stack empty when Lore reports a zero-hash parent and an empty stack (local entry)", () => {
      const event = createMockBranchInfoEvent({
        parent: "0".repeat(32),
        branchPoint: "0".repeat(64),
        latest: "local-hash",
        latestRemote: "0".repeat(64),
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.local[0].stack).toEqual([]);
    });

    it("keeps the root branch's stack empty when Lore reports a zero-hash parent and an empty stack (remote entry)", () => {
      const event = createMockBranchInfoEvent({
        parent: "0".repeat(32),
        branchPoint: "0".repeat(64),
        latest: "0".repeat(64),
        latestRemote: "remote-hash",
      });

      const result = branchesSlice(initialState, loreBranchInfo(event));

      expect(result.list.remote[0].stack).toEqual([]);
    });

    it("Should clear archivedBranches[id] and filter revealedArchivedBranchIds when info arrives for a branch that was archived (disjointness invariant)", () => {
      const stateWithArchived: IInitialStateType = {
        ...initialState,
        archivedBranches: {
          "branch-id-1": createMockArchivedBranchListEntry({
            id: "branch-id-1",
          }),
          "branch-id-2": createMockArchivedBranchListEntry({
            id: "branch-id-2",
            name: "untouched",
          }),
        },
        revealedArchivedBranchIds: ["branch-id-1", "branch-id-2"],
      };

      const event = createMockBranchInfoEvent({
        id: "branch-id-1",
        latest: "local-hash",
        latestRemote: "remote-hash",
      });

      const result = branchesSlice(stateWithArchived, loreBranchInfo(event));

      expect(result.archivedBranches["branch-id-1"]).toBeUndefined();
      expect(result.revealedArchivedBranchIds).not.toContain("branch-id-1");
      expect(result.archivedBranches["branch-id-2"]).toBeDefined();
      expect(result.revealedArchivedBranchIds).toContain("branch-id-2");
    });

    it("Should NOT clear archivedBranches[id] when both latest and latestRemote are zeros (no upsert, no disjointness change)", () => {
      const stateWithArchived: IInitialStateType = {
        ...initialState,
        archivedBranches: {
          "branch-id-1": createMockArchivedBranchListEntry({
            id: "branch-id-1",
          }),
        },
        revealedArchivedBranchIds: ["branch-id-1"],
      };

      const event = createMockBranchInfoEvent({
        id: "branch-id-1",
        latest: "0000000000000000000000000000000000000000",
        latestRemote: "0000000000000000000000000000000000000000",
      });

      const result = branchesSlice(stateWithArchived, loreBranchInfo(event));

      expect(result.archivedBranches["branch-id-1"]).toBeDefined();
      expect(result.revealedArchivedBranchIds).toContain("branch-id-1");
    });
  });

  describe("remoteBranchTipPushed", () => {
    it("Should move the remote entry's tip and leave the local copy alone", () => {
      const local = createMockBranchListEntry({ id: "b", latest: "local" });
      const remote = createMockBranchListEntry({
        id: "b",
        location: LoreBranchLocation.REMOTE,
        latest: "old",
      });
      const state: IInitialStateType = {
        ...initialState,
        list: { local: [local], remote: [remote] },
      };

      branchesSliceTester(
        state,
        remoteBranchTipPushed({ branchId: "b", revisionId: "new" }),
        {
          ...initialState,
          list: { local: [local], remote: [{ ...remote, latest: "new" }] },
        }
      );
    });

    it("Should ignore a branch without a remote entry", () => {
      const local = createMockBranchListEntry({ id: "b" });
      const state: IInitialStateType = {
        ...initialState,
        list: { local: [local], remote: [] },
      };

      branchesSliceTester(
        state,
        remoteBranchTipPushed({ branchId: "b", revisionId: "new" }),
        state
      );
    });
  });

  describe("branchArchived", () => {
    it("Should remove branch from local list", () => {
      const entry = createMockBranchListEntry({
        id: "branch-to-delete",
        location: LoreBranchLocation.LOCAL,
      });

      const stateWithBranch: IInitialStateType = {
        ...initialState,
        list: {
          local: [entry],
          remote: [],
        },
      };

      branchesSliceTester(stateWithBranch, branchArchived("branch-to-delete"), {
        ...initialState,
        list: {
          local: [],
          remote: [],
        },
      });
    });

    it("Should remove branch from remote list", () => {
      const entry = createMockBranchListEntry({
        id: "branch-to-delete",
        location: LoreBranchLocation.REMOTE,
      });

      const stateWithBranch: IInitialStateType = {
        ...initialState,
        list: {
          local: [],
          remote: [entry],
        },
      };

      branchesSliceTester(stateWithBranch, branchArchived("branch-to-delete"), {
        ...initialState,
        list: {
          local: [],
          remote: [],
        },
      });
    });

    it("Should remove branch from both local and remote lists", () => {
      const localEntry = createMockBranchListEntry({
        id: "branch-to-delete",
        location: LoreBranchLocation.LOCAL,
      });
      const remoteEntry = createMockBranchListEntry({
        id: "branch-to-delete",
        location: LoreBranchLocation.REMOTE,
      });

      const stateWithBranch: IInitialStateType = {
        ...initialState,
        list: {
          local: [localEntry],
          remote: [remoteEntry],
        },
      };

      branchesSliceTester(stateWithBranch, branchArchived("branch-to-delete"), {
        ...initialState,
        list: {
          local: [],
          remote: [],
        },
      });
    });

    it("Should not affect other branches when deleting", () => {
      const branchToDelete = createMockBranchListEntry({
        id: "branch-to-delete",
      });
      const otherBranch = createMockBranchListEntry({ id: "other-branch" });

      const stateWithBranches: IInitialStateType = {
        ...initialState,
        list: {
          local: [branchToDelete, otherBranch],
          remote: [],
        },
      };

      branchesSliceTester(
        stateWithBranches,
        branchArchived("branch-to-delete"),
        {
          ...initialState,
          list: {
            local: [otherBranch],
            remote: [],
          },
        }
      );
    });
  });

  describe("extraReducers", () => {
    it("Should clear branch lists when branchListRequested is dispatched", () => {
      const localEntry = createMockBranchListEntry({ id: "local-branch" });
      const remoteEntry = createMockBranchListEntry({
        id: "remote-branch",
        location: LoreBranchLocation.REMOTE,
      });

      const stateWithBranches: IInitialStateType = {
        ...initialState,
        list: {
          local: [localEntry],
          remote: [remoteEntry],
        },
        currentBranchId: "local-branch",
      };

      branchesSliceTester(
        stateWithBranches,
        { type: branchListRequested.type },
        {
          ...initialState,
          currentBranchId: "local-branch",
        }
      );
    });
  });

  describe("archivedBranchInfoReceived", () => {
    it("Should upsert an archived branch indexed by id, storing the full BRANCH_LIST_ENTRY payload", () => {
      const entry = createMockArchivedBranchListEntry({
        id: "archived-1",
        name: "feature-x",
        category: "default",
        stack: [{ branch: "parent-id", revision: "branch-point-rev" }],
        created: 1700000000,
        latest: "latest-rev",
      });

      branchesSliceTester(initialState, archivedBranchInfoReceived(entry), {
        ...initialState,
        archivedBranches: { "archived-1": entry },
      });
    });

    it("Should overwrite an existing entry on a second receive for the same id", () => {
      const original = createMockArchivedBranchListEntry({
        id: "archived-1",
        name: "old-name",
      });
      const stateWithEntry: IInitialStateType = {
        ...initialState,
        archivedBranches: { "archived-1": original },
      };

      const updatedEntry = createMockArchivedBranchListEntry({
        id: "archived-1",
        name: "new-name",
        latest: "different-latest",
        stack: [{ branch: "parent-id", revision: "branch-point-rev" }],
      });

      branchesSliceTester(
        stateWithEntry,
        archivedBranchInfoReceived(updatedEntry),
        {
          ...initialState,
          archivedBranches: { "archived-1": updatedEntry },
        }
      );
    });

    it("Should add a new entry without affecting other entries", () => {
      const existing = createMockArchivedBranchListEntry({
        id: "archived-a",
        name: "branch-a",
      });
      const stateWithEntry: IInitialStateType = {
        ...initialState,
        archivedBranches: { "archived-a": existing },
      };

      const incomingEntry = createMockArchivedBranchListEntry({
        id: "archived-b",
        name: "branch-b",
        stack: [{ branch: "parent-id", revision: "branch-point-rev" }],
      });

      branchesSliceTester(
        stateWithEntry,
        archivedBranchInfoReceived(incomingEntry),
        {
          ...initialState,
          archivedBranches: {
            "archived-a": existing,
            "archived-b": incomingEntry,
          },
        }
      );
    });
  });

  describe("revealArchivedBranches", () => {
    it("Should set layoutAnchorNodeId when the payload carries an anchorNodeId", () => {
      branchesSliceTester(
        initialState,
        revealArchivedBranches({
          branchIds: ["archived-1"],
          anchorNodeId: "rev-2",
        }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-1"],
          layoutAnchorNodeId: "rev-2",
        }
      );
    });

    it("Should leave layoutAnchorNodeId as it was when the payload has no anchorNodeId", () => {
      const anchor = "rev-2";
      branchesSliceTester(
        { ...initialState, layoutAnchorNodeId: anchor },
        revealArchivedBranches({ branchIds: ["archived-1"] }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-1"],
          layoutAnchorNodeId: anchor,
        }
      );
    });

    it("Should add a single id to R when R is empty", () => {
      branchesSliceTester(
        initialState,
        revealArchivedBranches({ branchIds: ["archived-1"] }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-1"],
        }
      );
    });

    it("Should add a new id to R without disturbing existing ids", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
      };

      branchesSliceTester(
        stateWithR,
        revealArchivedBranches({ branchIds: ["archived-2"] }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-1", "archived-2"],
        }
      );
    });

    it("Should not duplicate an id already in R", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
      };

      branchesSliceTester(
        stateWithR,
        revealArchivedBranches({ branchIds: ["archived-1"] }),
        stateWithR
      );
    });

    it("Should add every id in a multi-id payload that is not already in R", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-2"],
      };

      branchesSliceTester(
        stateWithR,
        revealArchivedBranches({
          branchIds: ["archived-1", "archived-2", "archived-3"],
        }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-2", "archived-1", "archived-3"],
        }
      );
    });

    it("Should be a no-op when called with an empty branchIds", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
      };

      branchesSliceTester(
        stateWithR,
        revealArchivedBranches({ branchIds: [] }),
        stateWithR
      );
    });
  });

  describe("hideArchivedBranches", () => {
    it("Should set layoutAnchorNodeId when the payload carries an anchorNodeId", () => {
      branchesSliceTester(
        { ...initialState, revealedArchivedBranchIds: ["archived-1"] },
        hideArchivedBranches({
          branchIds: ["archived-1"],
          anchorNodeId: "rev-2",
        }),
        { ...initialState, layoutAnchorNodeId: "rev-2" }
      );
    });

    it("Should remove a single id from R", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1", "archived-2"],
      };

      branchesSliceTester(
        stateWithR,
        hideArchivedBranches({ branchIds: ["archived-1"] }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-2"],
        }
      );
    });

    it("Should be a no-op when the id is not in R", () => {
      branchesSliceTester(
        initialState,
        hideArchivedBranches({ branchIds: ["archived-1"] }),
        initialState
      );
    });

    it("Should remove every id in a multi-id payload from R", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: [
          "archived-1",
          "archived-2",
          "archived-3",
          "archived-4",
        ],
      };

      branchesSliceTester(
        stateWithR,
        hideArchivedBranches({
          branchIds: ["archived-1", "archived-2", "archived-3"],
        }),
        {
          ...initialState,
          revealedArchivedBranchIds: ["archived-4"],
        }
      );
    });

    it("Should ignore ids in the payload that are not in R", () => {
      const stateWithR: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
      };

      branchesSliceTester(
        stateWithR,
        hideArchivedBranches({ branchIds: ["archived-1", "archived-2"] }),
        {
          ...initialState,
          revealedArchivedBranchIds: [],
        }
      );
    });
  });

  describe("archivedBranchCleared", () => {
    it("Should drop the archived entry and its revealed/pending ids", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const keep = createMockArchivedBranchListEntry({ id: "archived-2" });
      branchesSliceTester(
        {
          ...initialState,
          archivedBranches: { "archived-1": entry, "archived-2": keep },
          revealedArchivedBranchIds: ["archived-1", "archived-2"],
          pendingVisibleArchivedBranchIds: ["archived-1"],
        },
        archivedBranchCleared("archived-1"),
        {
          ...initialState,
          archivedBranches: { "archived-2": keep },
          revealedArchivedBranchIds: ["archived-2"],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
        }
      );
    });
  });

  describe("visibleArchivedBranchesReceived", () => {
    it("Should clear both revealed and pending when called with empty branchIds", () => {
      const stateWithExisting: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
        pendingVisibleArchivedBranchIds: ["archived-2"],
      };

      branchesSliceTester(
        stateWithExisting,
        visibleArchivedBranchesReceived({ branchIds: [] }),
        initialState
      );
    });

    it("Should reveal all known IDs and leave pending empty when all IDs are in archivedBranches", () => {
      const entry1 = createMockArchivedBranchListEntry({ id: "archived-1" });
      const entry2 = createMockArchivedBranchListEntry({ id: "archived-2" });
      const stateWithKnown: IInitialStateType = {
        ...initialState,
        archivedBranches: { "archived-1": entry1, "archived-2": entry2 },
      };

      branchesSliceTester(
        stateWithKnown,
        visibleArchivedBranchesReceived({
          branchIds: ["archived-1", "archived-2"],
        }),
        {
          ...stateWithKnown,
          revealedArchivedBranchIds: ["archived-1", "archived-2"],
          pendingVisibleArchivedBranchIds: [],
          hiddenArchivedParents: {},
        }
      );
    });

    it("Should put all unknown IDs into pending and leave revealed empty when none are in archivedBranches", () => {
      branchesSliceTester(
        initialState,
        visibleArchivedBranchesReceived({
          branchIds: ["unknown-1", "unknown-2"],
        }),
        {
          ...initialState,
          pendingVisibleArchivedBranchIds: ["unknown-1", "unknown-2"],
        }
      );
    });

    it("Should partition known into revealed and unknown into pending", () => {
      const entry1 = createMockArchivedBranchListEntry({ id: "known-1" });
      const stateWithKnown: IInitialStateType = {
        ...initialState,
        archivedBranches: { "known-1": entry1 },
      };

      branchesSliceTester(
        stateWithKnown,
        visibleArchivedBranchesReceived({
          branchIds: ["known-1", "unknown-1"],
        }),
        {
          ...stateWithKnown,
          revealedArchivedBranchIds: ["known-1"],
          pendingVisibleArchivedBranchIds: ["unknown-1"],
        }
      );
    });

    it("Should drop an incoming ID that is currently active (in both list.local and list.remote)", () => {
      const localEntry = createMockBranchListEntry({ id: "active-1" });
      const remoteEntry = createMockBranchListEntry({
        id: "active-1",
        location: LoreBranchLocation.REMOTE,
      });
      const stateWithActive: IInitialStateType = {
        ...initialState,
        list: { local: [localEntry], remote: [remoteEntry] },
      };

      branchesSliceTester(
        stateWithActive,
        visibleArchivedBranchesReceived({ branchIds: ["active-1"] }),
        stateWithActive
      );
    });

    it("Should keep a local-only non-personal ID as pending because it may be archived on remote and not yet detected", () => {
      const localOnlyEntry = createMockBranchListEntry({ id: "local-only-1" });
      const stateWithLocalOnly: IInitialStateType = {
        ...initialState,
        list: { local: [localOnlyEntry], remote: [] },
      };

      branchesSliceTester(
        stateWithLocalOnly,
        visibleArchivedBranchesReceived({ branchIds: ["local-only-1"] }),
        {
          ...stateWithLocalOnly,
          pendingVisibleArchivedBranchIds: ["local-only-1"],
        }
      );
    });

    it("Should drop a local-only personal ID because personal branches are never remote-archive candidates", () => {
      const personalEntry = createMockBranchListEntry({
        id: "personal-1",
        category: BranchCategory.PERSONAL,
      });
      const stateWithPersonal: IInitialStateType = {
        ...initialState,
        list: { local: [personalEntry], remote: [] },
      };

      branchesSliceTester(
        stateWithPersonal,
        visibleArchivedBranchesReceived({ branchIds: ["personal-1"] }),
        stateWithPersonal
      );
    });

    it("Should drop an incoming ID that is currently active (in list.remote)", () => {
      const activeEntry = createMockBranchListEntry({
        id: "active-remote-1",
        location: LoreBranchLocation.REMOTE,
      });
      const stateWithActive: IInitialStateType = {
        ...initialState,
        list: { local: [], remote: [activeEntry] },
      };

      branchesSliceTester(
        stateWithActive,
        visibleArchivedBranchesReceived({ branchIds: ["active-remote-1"] }),
        stateWithActive
      );
    });

    it("Should remove prior revealed IDs not present in incoming list", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const stateWithPrior: IInitialStateType = {
        ...initialState,
        archivedBranches: { "archived-1": entry },
        revealedArchivedBranchIds: ["archived-1", "stale-1"],
      };

      const result = branchesSlice(
        stateWithPrior,
        visibleArchivedBranchesReceived({ branchIds: ["archived-1"] })
      );

      expect(result.revealedArchivedBranchIds).toEqual(["archived-1"]);
      expect(result.pendingVisibleArchivedBranchIds).toEqual([]);
    });

    it("Should remove prior pending IDs not present in incoming list", () => {
      const stateWithPrior: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["stale-pending"],
      };

      branchesSliceTester(
        stateWithPrior,
        visibleArchivedBranchesReceived({ branchIds: [] }),
        initialState
      );
    });

    it("Should deduplicate incoming IDs, producing a single entry", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const stateWithKnown: IInitialStateType = {
        ...initialState,
        archivedBranches: { "archived-1": entry },
      };

      const result = branchesSlice(
        stateWithKnown,
        visibleArchivedBranchesReceived({
          branchIds: ["archived-1", "archived-1"],
        })
      );

      expect(result.revealedArchivedBranchIds).toEqual(["archived-1"]);
      expect(result.pendingVisibleArchivedBranchIds).toEqual([]);
    });
  });

  describe("archivedBranchInfoReceived pending promotion", () => {
    it("Should promote a pending ID to revealed when archivedBranchInfoReceived arrives", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["archived-1"],
      };

      const result = branchesSlice(
        stateWithPending,
        archivedBranchInfoReceived(entry)
      );

      expect(result.archivedBranches["archived-1"]).toEqual(entry);
      expect(result.revealedArchivedBranchIds).toContain("archived-1");
      expect(result.pendingVisibleArchivedBranchIds).not.toContain(
        "archived-1"
      );
    });

    it("Should not double-add to revealed if ID is already there", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const stateWithBoth: IInitialStateType = {
        ...initialState,
        revealedArchivedBranchIds: ["archived-1"],
        pendingVisibleArchivedBranchIds: ["archived-1"],
      };

      const result = branchesSlice(
        stateWithBoth,
        archivedBranchInfoReceived(entry)
      );

      expect(
        result.revealedArchivedBranchIds.filter((id) => id === "archived-1")
      ).toHaveLength(1);
      expect(result.pendingVisibleArchivedBranchIds).not.toContain(
        "archived-1"
      );
    });

    it("Should not touch revealed when archivedBranchInfoReceived ID is not in pending", () => {
      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });

      branchesSliceTester(initialState, archivedBranchInfoReceived(entry), {
        ...initialState,
        archivedBranches: { "archived-1": entry },
      });
    });
  });

  describe("loreBranchListEntry pending self-clear", () => {
    it("Should clear a pending ID when a REMOTE entry arrives because a remote-listed branch is not archived", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-1", "branch-2"],
      };
      const entry = createMockBranchListEntry({
        id: "branch-1",
        location: LoreBranchLocation.REMOTE,
      });

      const result = branchesSlice(
        stateWithPending,
        loreBranchListEntry(entry)
      );

      expect(result.pendingVisibleArchivedBranchIds).not.toContain("branch-1");
      expect(result.pendingVisibleArchivedBranchIds).toContain("branch-2");
    });

    it("Should keep a pending ID when a LOCAL entry arrives because the branch may still be archived on remote", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-1", "branch-2"],
      };
      const entry = createMockBranchListEntry({
        id: "branch-1",
        location: LoreBranchLocation.LOCAL,
      });

      const result = branchesSlice(
        stateWithPending,
        loreBranchListEntry(entry)
      );

      expect(result.pendingVisibleArchivedBranchIds).toEqual([
        "branch-1",
        "branch-2",
      ]);
    });

    it("Should clear a pending ID when a personal LOCAL entry arrives because personal branches are never remote-archive candidates", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-1", "branch-2"],
      };
      const entry = createMockBranchListEntry({
        id: "branch-1",
        location: LoreBranchLocation.LOCAL,
        category: BranchCategory.PERSONAL,
      });

      const result = branchesSlice(
        stateWithPending,
        loreBranchListEntry(entry)
      );

      expect(result.pendingVisibleArchivedBranchIds).toEqual(["branch-2"]);
    });

    it("Should clear a pending ID once Path 3 confirms the local-only branch is active (remoteArchiveDetectionResolved)", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-1", "branch-2"],
      };

      branchesSliceTester(
        stateWithPending,
        remoteArchiveDetectionResolved("branch-1"),
        { ...stateWithPending, pendingVisibleArchivedBranchIds: ["branch-2"] }
      );
    });

    it("Should reveal a local-only ID that Path 3 already archived when the editor's list arrives afterwards", () => {
      const localEntry = createMockBranchListEntry({ id: "branch-1" });
      const afterLocalList = branchesSlice(
        initialState,
        loreBranchListEntry(localEntry)
      );
      const afterDetection = branchesSlice(
        afterLocalList,
        archivedBranchInfoReceived(localEntry)
      );
      const afterDelete = branchesSlice(
        afterDetection,
        branchArchived("branch-1")
      );
      const result = branchesSlice(
        afterDelete,
        visibleArchivedBranchesReceived({ branchIds: ["branch-1"] })
      );

      expect(result.revealedArchivedBranchIds).toEqual(["branch-1"]);
      expect(result.pendingVisibleArchivedBranchIds).toEqual([]);
    });

    it("Should promote a pending local-only ID to revealed once Path 3 confirms it archived on remote", () => {
      const localEntry = createMockBranchListEntry({ id: "branch-1" });
      const afterVisibleList = branchesSlice(
        initialState,
        visibleArchivedBranchesReceived({ branchIds: ["branch-1"] })
      );
      const afterLocalList = branchesSlice(
        afterVisibleList,
        loreBranchListEntry(localEntry)
      );
      const afterDetection = branchesSlice(
        afterLocalList,
        archivedBranchInfoReceived(localEntry)
      );
      const result = branchesSlice(afterDetection, branchArchived("branch-1"));

      expect(result.revealedArchivedBranchIds).toEqual(["branch-1"]);
      expect(result.pendingVisibleArchivedBranchIds).toEqual([]);
      expect(result.archivedBranches["branch-1"]).toEqual(localEntry);
      expect(result.list.local).toEqual([]);
    });
  });

  describe("loreBranchInfo pending self-clear", () => {
    it("Should clear a pending ID when the branch turns active via loreBranchInfo", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-id-1", "branch-id-2"],
      };
      const event = createMockBranchInfoEvent({
        id: "branch-id-1",
        latest: "local-hash",
        latestRemote: "remote-hash",
      });

      const result = branchesSlice(stateWithPending, loreBranchInfo(event));

      expect(result.pendingVisibleArchivedBranchIds).not.toContain(
        "branch-id-1"
      );
      expect(result.pendingVisibleArchivedBranchIds).toContain("branch-id-2");
    });

    it("Should NOT clear pending when loreBranchInfo has both latest zeros (no upsert)", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["branch-id-1"],
      };
      const event = createMockBranchInfoEvent({
        id: "branch-id-1",
        latest: "0000000000000000000000000000000000000000",
        latestRemote: "0000000000000000000000000000000000000000",
      });

      const result = branchesSlice(stateWithPending, loreBranchInfo(event));

      expect(result.pendingVisibleArchivedBranchIds).toContain("branch-id-1");
    });
  });

  describe("branchListRequested pending preservation", () => {
    it("Should preserve pendingVisibleArchivedBranchIds across branchListRequested so an early init response survives the cascade start", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["archived-1", "archived-2"],
      };

      const result = branchesSlice(stateWithPending, {
        type: branchListRequested.type,
      });

      expect(result.list).toEqual({ remote: [], local: [] });
      expect(result.pendingVisibleArchivedBranchIds).toEqual([
        "archived-1",
        "archived-2",
      ]);
    });

    it("Should still promote pending → revealed when archivedBranchInfoReceived arrives after branchListRequested (init-before-mount ordering)", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        pendingVisibleArchivedBranchIds: ["archived-1"],
      };
      const afterRequest = branchesSlice(stateWithPending, {
        type: branchListRequested.type,
      });

      const entry = createMockArchivedBranchListEntry({ id: "archived-1" });
      const result = branchesSlice(
        afterRequest,
        archivedBranchInfoReceived(entry)
      );

      expect(result.revealedArchivedBranchIds).toContain("archived-1");
      expect(result.pendingVisibleArchivedBranchIds).not.toContain(
        "archived-1"
      );
      expect(result.archivedBranches["archived-1"]).toEqual(entry);
    });
  });

  describe("hiddenArchivedParentRegistered", () => {
    const parent = { revisionId: "p1", onlyLocal: true, onlyRemote: false };

    it("Should record a merge parent under its hidden archived branch", () => {
      branchesSliceTester(
        initialState,
        hiddenArchivedParentRegistered({ branchId: "old", ...parent }),
        { ...initialState, hiddenArchivedParents: { old: [parent] } }
      );
    });

    it("Should keep one entry per parent revision and append new ones", () => {
      const withParent: IInitialStateType = {
        ...initialState,
        hiddenArchivedParents: { old: [parent] },
      };
      branchesSliceTester(
        withParent,
        hiddenArchivedParentRegistered({ branchId: "old", ...parent }),
        withParent
      );
      branchesSliceTester(
        withParent,
        hiddenArchivedParentRegistered({
          branchId: "old",
          revisionId: "p2",
          onlyRemote: true,
        }),
        {
          ...initialState,
          hiddenArchivedParents: {
            old: [parent, { revisionId: "p2", onlyRemote: true }],
          },
        }
      );
    });

    it("Should drop the registry entry when the branch turns up in the list, in BRANCH_INFO, or is cleared", () => {
      const hidden: IInitialStateType = {
        ...initialState,
        hiddenArchivedParents: { old: [parent], other: [parent] },
      };
      const listEntry = createMockBranchListEntry({ id: "old" });
      branchesSliceTester(hidden, loreBranchListEntry(listEntry), {
        ...hidden,
        list: { ...hidden.list, local: [listEntry] },
        hiddenArchivedParents: { other: [parent] },
      });

      const info = createMockBranchInfoEvent({ id: "old" });
      const afterInfo = branchesSlice(hidden, loreBranchInfo(info));
      expect(afterInfo.hiddenArchivedParents).toEqual({ other: [parent] });

      branchesSliceTester(hidden, archivedBranchCleared("old"), {
        ...hidden,
        hiddenArchivedParents: { other: [parent] },
      });
    });

    it("Should reset the registry when the branch list is re-requested", () => {
      branchesSliceTester(
        { ...initialState, hiddenArchivedParents: { old: [parent] } },
        { type: branchListRequested.type },
        initialState
      );
    });
  });
});

describe("branchCopyConfirmed", () => {
  const confirmed = (overrides: Partial<LoreBranchListEntryEventData> = {}) =>
    branchCopyConfirmed({
      entry: {
        location: LoreBranchLocation.REMOTE,
        id: "b1",
        name: "b1",
        category: "default",
        latest: "r1",
        stack: [],
        creator: "u1",
        created: 1,
        isCurrent: false,
        archived: false,
        ...overrides,
      },
      loaded: false,
    });

  it("upserts the copy in its location and never touches archived state", () => {
    const withArchived: IInitialStateType = {
      ...initialState,
      archivedBranches: {
        b1: {
          location: LoreBranchLocation.REMOTE,
          id: "b1",
          name: "b1",
          category: "default",
          latest: "r0",
          stack: [],
          creator: "u1",
          created: 1,
          isCurrent: false,
          archived: true,
        },
      },
    };
    const once = branchesSlice(withArchived, confirmed());
    const twice = branchesSlice(once, confirmed({ latest: "r2" }));
    expect(twice.list.remote.map((b) => b.latest)).toEqual(["r2"]);
    expect(twice.list.local).toEqual([]);
    expect(twice.archivedBranches.b1).toBe(withArchived.archivedBranches.b1);
  });

  it("drops a pending visible id for REMOTE and personal copies only", () => {
    const pending: IInitialStateType = {
      ...initialState,
      pendingVisibleArchivedBranchIds: ["b1"],
    };
    expect(
      branchesSlice(pending, confirmed()).pendingVisibleArchivedBranchIds
    ).toEqual([]);
    expect(
      branchesSlice(
        pending,
        confirmed({ location: LoreBranchLocation.LOCAL, category: "personal" })
      ).pendingVisibleArchivedBranchIds
    ).toEqual([]);
    expect(
      branchesSlice(pending, confirmed({ location: LoreBranchLocation.LOCAL }))
        .pendingVisibleArchivedBranchIds
    ).toEqual(["b1"]);
  });
});

describe("viewedBranchId", () => {
  it("is set by viewedBranchChanged and cleared by null", () => {
    const viewed = branchesSlice(initialState, viewedBranchChanged("b1"));
    expect(viewed.viewedBranchId).toBe("b1");
    expect(
      branchesSlice(viewed, viewedBranchChanged(null)).viewedBranchId
    ).toBeNull();
  });

  it("is cleared when that branch is deleted and kept for another", () => {
    const state = { ...initialState, viewedBranchId: "b1" };
    expect(
      branchesSlice(state, branchArchived("b1")).viewedBranchId
    ).toBeNull();
    expect(branchesSlice(state, branchArchived("b2")).viewedBranchId).toBe(
      "b1"
    );
  });

  it("branchArchived keeps the viewed branch when it leaves an archive marker behind: the listed copy turned out to be archived", () => {
    const state = {
      ...initialState,
      viewedBranchId: "b1",
      archivedBranches: {
        b1: { id: "b1" } as IInitialStateType["archivedBranches"][string],
      },
    };
    expect(branchesSlice(state, branchArchived("b1")).viewedBranchId).toBe(
      "b1"
    );
  });

  it("is cleared when hideArchivedBranches names it and kept otherwise", () => {
    const state = { ...initialState, viewedBranchId: "b1" };
    expect(
      branchesSlice(state, hideArchivedBranches({ branchIds: ["b1", "b2"] }))
        .viewedBranchId
    ).toBeNull();
    expect(
      branchesSlice(state, hideArchivedBranches({ branchIds: ["b2"] }))
        .viewedBranchId
    ).toBe("b1");
  });

  it("survives branchListRequested, revealArchivedBranches and archivedBranchCleared", () => {
    const state = { ...initialState, viewedBranchId: "b1" };
    expect(branchesSlice(state, branchListRequested()).viewedBranchId).toBe(
      "b1"
    );
    expect(
      branchesSlice(state, revealArchivedBranches({ branchIds: ["b1"] }))
        .viewedBranchId
    ).toBe("b1");
    expect(
      branchesSlice(state, archivedBranchCleared("b1")).viewedBranchId
    ).toBe("b1");
  });
});
