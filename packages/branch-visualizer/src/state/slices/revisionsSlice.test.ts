// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import {
  branchArchived,
  loreBranchInfo,
  loreBranchListEntry,
  branchCopyConfirmed,
} from "./branchesSlice";
import revisionsSlice, {
  branchRefreshFailed,
  branchRefreshStarted,
  parentFetchSettled,
  parentFetchStarted,
  focusApplied,
  focusRequestDropped,
  focusRequested,
  branchLaneSelected,
  clearSelectedRevision,
  pulseBranch,
  clearBranchPulse,
  revisionsForBranchLoaded,
  setCurrentCutoffDate,
  setCurrentRevision,
  setSelectedRevision,
  setSelection,
  setInitialTimeSpan,
  setGraphVisibility,
  setProgressiveLoadStatus,
  setRewoundState,
  loreRevisionHistoryBatch,
  loreRevisionHistoryEntry,
} from "./revisionsSlice";
import { sliceTester } from "../../utils/sliceTester";
import {
  branchListRequested,
  cancelPendingBranchInfo,
  loreBranchListEnd,
  remoteArchiveDetectionResolved,
  remoteArchiveDetectionStarted,
} from "../actions/branchList";
import {
  getMissingParentRevisions,
  parentRevisionProbeRequested,
  revisionHistoryRequested,
} from "../actions/revisionHistory";

import type { IInitialStateType } from "./revisionsSlice";
import type { Tester, SliceTester } from "../../utils/sliceTester";
import type { IRevisionMetadata } from "../actions/revisionHistory";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";

const createMockRevisionEvent = (
  overrides: Partial<LoreRevisionHistoryEntryEventData> = {}
): LoreRevisionHistoryEntryEventData => ({
  revision: "revision-hash-123",
  revisionNumber: 1,
  parent: ["parent-hash-1", ""],
  ...overrides,
});

const createMockMetadata = (
  overrides: Partial<IRevisionMetadata> = {}
): IRevisionMetadata => ({
  timestamp: 1700000000,
  message: "Test commit message",
  branch: "branch-id-1",
  "merged-by": "",
  "created-by": "user-1",
  "committed-by": "user-1",
  "reviewed-by": "",
  "change-request": "",
  "status-checks": "",
  ...overrides,
});

const initialState: IInitialStateType = {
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
};

describe("revisionsSlice", () => {
  let revisionsSliceTester: Tester<IInitialStateType>;

  beforeAll(() => {
    revisionsSliceTester = (sliceTester as SliceTester<IInitialStateType>)(
      revisionsSlice
    );
  });

  describe("loreRevisionHistoryEntry", () => {
    it("Should add local revision entry", () => {
      const event = createMockRevisionEvent({ revision: "rev-1" });
      const metadata = createMockMetadata({ branch: "branch-1" });

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryEntry({
          event,
          metadata,
          location: LoreBranchLocation.LOCAL,
        })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toEqual({
        ...event,
        metadata,
      });
    });

    it("Should initialize location object if undefined", () => {
      const event = createMockRevisionEvent({ revision: "rev-1" });
      const metadata = createMockMetadata({ branch: "branch-1" });

      const stateWithUndefinedLocal = {
        ...initialState,
        list: {
          ...initialState.list,
          local: undefined,
        },
      } as unknown as IInitialStateType;

      const result = revisionsSlice(
        stateWithUndefinedLocal,
        loreRevisionHistoryEntry({
          event,
          metadata,
          location: LoreBranchLocation.LOCAL,
        })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toEqual({
        ...event,
        metadata,
      });
    });

    it("Should add remote revision entry", () => {
      const event = createMockRevisionEvent({ revision: "rev-1" });
      const metadata = createMockMetadata({ branch: "branch-1" });

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryEntry({
          event,
          metadata,
          location: LoreBranchLocation.REMOTE,
        })
      );

      expect(result.list.remote["branch-1"]["rev-1"]).toEqual({
        ...event,
        metadata,
      });
    });

    it("Should not overwrite existing revision", () => {
      const existingEvent = createMockRevisionEvent({
        revision: "rev-1",
        revisionNumber: 1,
      });
      const existingMetadata = createMockMetadata({
        branch: "branch-1",
        message: "Original message",
      });

      const stateWithRevision: IInitialStateType = {
        ...initialState,
        list: {
          local: {
            "branch-1": {
              "rev-1": { ...existingEvent, metadata: existingMetadata },
            },
          },
          remote: {},
        },
      };

      const newEvent = createMockRevisionEvent({
        revision: "rev-1",
        revisionNumber: 999,
      });
      const newMetadata = createMockMetadata({
        branch: "branch-1",
        message: "New message",
      });

      const result = revisionsSlice(
        stateWithRevision,
        loreRevisionHistoryEntry({
          event: newEvent,
          metadata: newMetadata,
          location: LoreBranchLocation.LOCAL,
        })
      );

      expect(result.list.local["branch-1"]["rev-1"].revisionNumber).toBe(1);
      expect(result.list.local["branch-1"]["rev-1"].metadata.message).toBe(
        "Original message"
      );
    });
  });

  describe("loreRevisionHistoryBatch", () => {
    it("Should add multiple revision entries in batch", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "rev-1" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
        {
          event: createMockRevisionEvent({ revision: "rev-2" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryBatch({ entries })
      );

      expect(Object.keys(result.list.local["branch-1"])).toHaveLength(2);
      expect(result.list.local["branch-1"]["rev-1"]).toBeDefined();
      expect(result.list.local["branch-1"]["rev-2"]).toBeDefined();
    });

    it("Should initialize location object if undefined", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "rev-1" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const stateWithUndefinedLocal = {
        ...initialState,
        list: {
          ...initialState.list,
          local: undefined,
        },
      } as unknown as IInitialStateType;

      const result = revisionsSlice(
        stateWithUndefinedLocal,
        loreRevisionHistoryBatch({ entries })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toBeDefined();
    });

    it("Should add entries to different branches", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "rev-1" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
        {
          event: createMockRevisionEvent({ revision: "rev-2" }),
          metadata: createMockMetadata({ branch: "branch-2" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryBatch({ entries })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toBeDefined();
      expect(result.list.local["branch-2"]["rev-2"]).toBeDefined();
    });

    it("Should add entries to both local and remote", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "rev-1" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
        {
          event: createMockRevisionEvent({ revision: "rev-2" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.REMOTE,
        },
      ];

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryBatch({ entries })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toBeDefined();
      expect(result.list.remote["branch-1"]["rev-2"]).toBeDefined();
    });
  });

  describe("revisionsForBranchLoaded", () => {
    it("Should mark local branch as loaded", () => {
      const stateWithUnloadedBranch: IInitialStateType = {
        ...initialState,
        revisionsLoaded: {
          local: { "branch-1": false },
          remote: {},
        },
      };

      revisionsSliceTester(
        stateWithUnloadedBranch,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.LOCAL,
          branchId: "branch-1",
        }),
        {
          ...initialState,
          revisionsLoaded: {
            local: { "branch-1": true },
            remote: {},
          },
        }
      );
    });

    it("Should mark remote branch as loaded", () => {
      const stateWithUnloadedBranch: IInitialStateType = {
        ...initialState,
        revisionsLoaded: {
          local: {},
          remote: { "branch-1": false },
        },
      };

      revisionsSliceTester(
        stateWithUnloadedBranch,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.REMOTE,
          branchId: "branch-1",
        }),
        {
          ...initialState,
          revisionsLoaded: {
            local: {},
            remote: { "branch-1": true },
          },
        }
      );
    });

    it("Should not modify state if branch is already loaded", () => {
      const stateWithLoadedBranch: IInitialStateType = {
        ...initialState,
        revisionsLoaded: {
          local: { "branch-1": true },
          remote: {},
        },
      };

      revisionsSliceTester(
        stateWithLoadedBranch,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.LOCAL,
          branchId: "branch-1",
        }),
        stateWithLoadedBranch
      );
    });
  });

  describe("setGraphVisibility", () => {
    it("Should mark the graph hidden", () => {
      revisionsSliceTester(initialState, setGraphVisibility(false), {
        ...initialState,
        graphVisible: false,
      });
    });

    it("Should mark the graph visible again", () => {
      const hidden: IInitialStateType = {
        ...initialState,
        graphVisible: false,
      };
      revisionsSliceTester(hidden, setGraphVisibility(true), {
        ...hidden,
        graphVisible: true,
      });
    });
  });

  describe("setCurrentRevision", () => {
    it("Should set current revision", () => {
      revisionsSliceTester(initialState, setCurrentRevision("revision-hash"), {
        ...initialState,
        currentRevision: "revision-hash",
      });
    });

    it("Should clear current revision when set to null", () => {
      const stateWithCurrentRevision: IInitialStateType = {
        ...initialState,
        currentRevision: "some-revision",
      };

      revisionsSliceTester(stateWithCurrentRevision, setCurrentRevision(null), {
        ...initialState,
        currentRevision: null,
      });
    });
  });

  describe("setRewoundState", () => {
    it("Should set rewound to true", () => {
      revisionsSliceTester(initialState, setRewoundState(true), {
        ...initialState,
        rewound: true,
      });
    });

    it("Should clear rewound when set to false", () => {
      const rewoundState: IInitialStateType = {
        ...initialState,
        rewound: true,
      };

      revisionsSliceTester(rewoundState, setRewoundState(false), {
        ...initialState,
        rewound: false,
      });
    });
  });

  describe("focus request", () => {
    const request = {
      seq: 3,
      branchId: "branch-1",
      revisionId: "rev-1",
    };
    const withRequest: IInitialStateType = {
      ...initialState,
      focusSeq: 3,
      focusRequest: request,
    };

    it("focusRequested bumps the sequence and fills the slot, replacing an earlier request whole", () => {
      revisionsSliceTester(
        withRequest,
        focusRequested({
          branchId: "branch-2",
          revisionId: null,
        }),
        {
          ...initialState,
          focusSeq: 4,
          focusRequest: {
            seq: 4,
            branchId: "branch-2",
            revisionId: null,
          },
        }
      );
    });

    it("focusApplied selects and clears the slot", () => {
      revisionsSliceTester(
        withRequest,
        focusApplied({ seq: 3, branchId: "branch-1", revisionId: "rev-1" }),
        {
          ...initialState,
          focusSeq: 3,
          selectedBranchId: "branch-1",
          selectedRevisionId: "rev-1",
        }
      );
    });

    it("focusApplied for a superseded seq changes nothing", () => {
      revisionsSliceTester(
        withRequest,
        focusApplied({ seq: 2, branchId: "branch-1", revisionId: "rev-1" }),
        withRequest
      );
    });

    it("focusRequestDropped clears the slot; with a seq it clears only a matching request", () => {
      revisionsSliceTester(withRequest, focusRequestDropped(undefined), {
        ...initialState,
        focusSeq: 3,
      });
      revisionsSliceTester(withRequest, focusRequestDropped(3), {
        ...initialState,
        focusSeq: 3,
      });
      revisionsSliceTester(withRequest, focusRequestDropped(2), withRequest);
    });

    it("setSelection, clearSelectedRevision and branchLaneSelected clear the slot", () => {
      revisionsSliceTester(
        withRequest,
        setSelection({ branchId: "b9", revisionId: "r9" }),
        {
          ...initialState,
          focusSeq: 3,
          selectedBranchId: "b9",
          selectedRevisionId: "r9",
        }
      );
      revisionsSliceTester(withRequest, clearSelectedRevision(), {
        ...initialState,
        focusSeq: 3,
      });
      revisionsSliceTester(withRequest, branchLaneSelected("b9"), {
        ...initialState,
        focusSeq: 3,
      });
    });
  });

  describe("pulseBranch", () => {
    it("sets the branch with seq 1 from null and increments seq on a repeat so pulsing the same branch twice is observable", () => {
      revisionsSliceTester(initialState, pulseBranch("branch-1"), {
        ...initialState,
        branchPulse: { branchId: "branch-1", seq: 1 },
      });
      revisionsSliceTester(
        { ...initialState, branchPulse: { branchId: "branch-1", seq: 1 } },
        pulseBranch("branch-1"),
        { ...initialState, branchPulse: { branchId: "branch-1", seq: 2 } }
      );
      revisionsSliceTester(
        { ...initialState, branchPulse: { branchId: "branch-1", seq: 2 } },
        pulseBranch("branch-2"),
        { ...initialState, branchPulse: { branchId: "branch-2", seq: 3 } }
      );
    });
  });

  describe("clearBranchPulse", () => {
    it("clears a pending pulse request", () => {
      revisionsSliceTester(
        { ...initialState, branchPulse: { branchId: "branch-1", seq: 4 } },
        clearBranchPulse(),
        { ...initialState, branchPulse: null }
      );
    });
  });

  describe("setSelectedRevision", () => {
    it("Should select a revision, replacing any previous selection", () => {
      revisionsSliceTester(
        { ...initialState, selectedRevisionId: "rev-1" },
        setSelectedRevision("rev-2"),
        { ...initialState, selectedRevisionId: "rev-2" }
      );
    });
  });

  describe("setSelection", () => {
    it("Should record the clicked branch and revision", () => {
      revisionsSliceTester(
        initialState,
        setSelection({ branchId: "b1", revisionId: "rev-2" }),
        { ...initialState, selectedBranchId: "b1", selectedRevisionId: "rev-2" }
      );
    });

    it("Should record a branch-only selection and drop the revision", () => {
      revisionsSliceTester(
        {
          ...initialState,
          selectedBranchId: "b1",
          selectedRevisionId: "rev-1",
        },
        setSelection({ branchId: "b2", revisionId: null }),
        { ...initialState, selectedBranchId: "b2", selectedRevisionId: null }
      );
    });
  });

  describe("clearSelectedRevision", () => {
    it("Should clear the selected revision and the selected branch", () => {
      revisionsSliceTester(
        {
          ...initialState,
          selectedRevisionId: "rev-1",
          selectedBranchId: "b1",
        },
        clearSelectedRevision(),
        { ...initialState, selectedRevisionId: null, selectedBranchId: null }
      );
    });
  });

  describe("extraReducers", () => {
    describe("branchListRequested", () => {
      it("Should drop a pending branch pulse when branchListRequested is dispatched", () => {
        revisionsSliceTester(
          { ...initialState, branchPulse: { branchId: "branch-1", seq: 2 } },
          { type: branchListRequested.type },
          {
            ...initialState,
            branchPulse: null,
            branchListEndedLocations: { local: false, remote: false },
          }
        );
      });

      it("Should clear the selected revision when branchListRequested is dispatched", () => {
        revisionsSliceTester(
          { ...initialState, selectedRevisionId: "rev-1" },
          { type: branchListRequested.type },
          {
            ...initialState,
            selectedRevisionId: null,
            branchListEndedLocations: { local: false, remote: false },
          }
        );
      });

      it("Should clear revision lists when branchListRequested is dispatched", () => {
        const stateWithRevisions: IInitialStateType = {
          ...initialState,
          list: {
            local: {
              "branch-1": {
                "rev-1": {
                  ...createMockRevisionEvent(),
                  metadata: createMockMetadata(),
                },
              },
            },
            remote: {
              "branch-1": {
                "rev-2": {
                  ...createMockRevisionEvent({ revision: "rev-2" }),
                  metadata: createMockMetadata(),
                },
              },
            },
          },
        };

        revisionsSliceTester(
          stateWithRevisions,
          { type: branchListRequested.type },
          {
            ...stateWithRevisions,
            list: {
              local: {},
              remote: {},
            },
            branchListEndedLocations: { local: false, remote: false },
            remoteArchiveDetectionPending: {},
            branchRefreshPending: {},
            branchRefreshTotal: 0,
            parentFetchPending: {},
            parentFetchTotal: 0,
          }
        );
      });
    });

    describe("branchArchived", () => {
      it("Should symmetrically clear every per-branch field for the deleted branch while leaving other branches untouched", () => {
        const stateWithTwoBranches: IInitialStateType = {
          ...initialState,
          list: {
            local: {
              "branch-1": {
                "rev-1": {
                  ...createMockRevisionEvent({ revision: "rev-1" }),
                  metadata: createMockMetadata({ branch: "branch-1" }),
                },
              },
              "branch-2": {
                "rev-2": {
                  ...createMockRevisionEvent({ revision: "rev-2" }),
                  metadata: createMockMetadata({ branch: "branch-2" }),
                },
              },
            },
            remote: {
              "branch-1": {
                "rev-1-r": {
                  ...createMockRevisionEvent({ revision: "rev-1-r" }),
                  metadata: createMockMetadata({ branch: "branch-1" }),
                },
              },
              "branch-2": {
                "rev-2-r": {
                  ...createMockRevisionEvent({ revision: "rev-2-r" }),
                  metadata: createMockMetadata({ branch: "branch-2" }),
                },
              },
            },
          },
          revisionsLoaded: {
            local: { "branch-1": true, "branch-2": true },
            remote: { "branch-1": true, "branch-2": true },
          },
        };

        const result = revisionsSlice(
          stateWithTwoBranches,
          branchArchived("branch-1")
        );

        expect(result.list.local["branch-1"]).toBeUndefined();
        expect(result.list.remote["branch-1"]).toBeUndefined();
        expect(result.revisionsLoaded.local["branch-1"]).toBeUndefined();
        expect(result.revisionsLoaded.remote["branch-1"]).toBeUndefined();

        expect(result.list.local["branch-2"]).toBeDefined();
        expect(result.list.remote["branch-2"]).toBeDefined();
        expect(result.revisionsLoaded.local["branch-2"]).toBe(true);
        expect(result.revisionsLoaded.remote["branch-2"]).toBe(true);
      });
    });

    describe("loreBranchListEntry", () => {
      it("Should initialize revisionsLoaded for local branch", () => {
        const result = revisionsSlice(initialState, {
          type: loreBranchListEntry.type,
          payload: {
            id: "branch-1",
            location: LoreBranchLocation.LOCAL,
            name: "main",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          },
        });

        expect(result.revisionsLoaded.local["branch-1"]).toBe(false);
      });

      it("Should initialize revisionsLoaded for remote branch", () => {
        const result = revisionsSlice(initialState, {
          type: loreBranchListEntry.type,
          payload: {
            id: "branch-1",
            location: LoreBranchLocation.REMOTE,
            name: "main",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          },
        });

        expect(result.revisionsLoaded.remote["branch-1"]).toBe(false);
      });

      it("Should not override existing revisionsLoaded state", () => {
        const stateWithLoaded: IInitialStateType = {
          ...initialState,
          revisionsLoaded: {
            local: { "branch-1": true },
            remote: {},
          },
        };

        const result = revisionsSlice(stateWithLoaded, {
          type: loreBranchListEntry.type,
          payload: {
            id: "branch-1",
            location: LoreBranchLocation.LOCAL,
            name: "main",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          },
        });

        expect(result.revisionsLoaded.local["branch-1"]).toBe(true);
      });
    });

    describe("loreBranchInfo", () => {
      it("Should mark local branch as loaded if it has local revision", () => {
        const result = revisionsSlice(initialState, {
          type: loreBranchInfo.type,
          payload: {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "local-hash",
            latestRemote: "0000000000000000000000000000000000000000",
            parent: "",
            branchPoint: "",
            creator: "user-1",
            created: 1700000000,
          },
        });

        expect(result.revisionsLoaded.local["branch-1"]).toBe(true);
      });

      it("Should mark remote branch as loaded if it has remote revision", () => {
        const result = revisionsSlice(initialState, {
          type: loreBranchInfo.type,
          payload: {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "0000000000000000000000000000000000000000",
            latestRemote: "remote-hash",
            parent: "",
            branchPoint: "",
            creator: "user-1",
            created: 1700000000,
          },
        });

        expect(result.revisionsLoaded.remote["branch-1"]).toBe(true);
      });

      it("Should not override existing revisionsLoaded state", () => {
        const stateWithLoaded: IInitialStateType = {
          ...initialState,
          revisionsLoaded: {
            local: { "branch-1": true },
            remote: {},
          },
        };

        const result = revisionsSlice(stateWithLoaded, {
          type: loreBranchInfo.type,
          payload: {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "local-hash",
            latestRemote: "remote-hash",
            parent: "",
            branchPoint: "",
            creator: "user-1",
            created: 1700000000,
          },
        });

        expect(result.revisionsLoaded.local["branch-1"]).toBe(true);
      });
    });

    describe("getMissingParentRevisions", () => {
      it("Should mark parent revisions as loading", () => {
        const result = revisionsSlice(initialState, {
          type: getMissingParentRevisions.type,
          payload: {
            "parent-rev-1": "child-rev-1",
            "parent-rev-2": "child-rev-2",
          },
        });

        expect(result.parentRevisionsLoading["parent-rev-1"]).toBe("loading");
        expect(result.parentRevisionsLoading["parent-rev-2"]).toBe("loading");
      });

      it("Should not mark zeros hash as loading", () => {
        const result = revisionsSlice(initialState, {
          type: getMissingParentRevisions.type,
          payload: {
            "0000000000000000000000000000000000000000": "child-rev-1",
            "parent-rev-2": "child-rev-2",
          },
        });

        expect(
          result.parentRevisionsLoading[
            "0000000000000000000000000000000000000000"
          ]
        ).toBeUndefined();
        expect(result.parentRevisionsLoading["parent-rev-2"]).toBe("loading");
      });

      it("Should not override already loading revision", () => {
        const stateWithLoading: IInitialStateType = {
          ...initialState,
          parentRevisionsLoading: {
            "parent-rev-1": "loaded",
          },
        };

        const result = revisionsSlice(stateWithLoading, {
          type: getMissingParentRevisions.type,
          payload: {
            "parent-rev-1": "child-rev-1",
          },
        });

        expect(result.parentRevisionsLoading["parent-rev-1"]).toBe("loaded");
      });
    });

    describe("revisionHistoryRequested", () => {
      it("Should not mark a progressive-load cursor as a resolved parent", () => {
        const result = revisionsSlice(
          initialState,
          revisionHistoryRequested({
            branchId: "personal-branch",
            revisionId: "personal-merge-rev",
            onlyLocal: true,
            onlyRemote: false,
            date: 1000,
          })
        );

        expect(result.parentRevisionsLoading).toEqual({});
      });

      it("Should not mark a focused revision fetch as a resolved parent", () => {
        const result = revisionsSlice(
          initialState,
          revisionHistoryRequested({ revisionId: "focused-rev" })
        );

        expect(result.parentRevisionsLoading).toEqual({});
      });

      it("Should keep a probed parent loaded when its walk is requested", () => {
        const result = revisionsSlice(
          { ...initialState, parentRevisionsLoading: { "rev-1": "loaded" } },
          revisionHistoryRequested({ revisionId: "rev-1", onlyRemote: true })
        );

        expect(result.parentRevisionsLoading["rev-1"]).toBe("loaded");
      });

      it("Should not modify state when no revisionId provided", () => {
        const result = revisionsSlice(initialState, {
          type: revisionHistoryRequested.type,
          payload: {
            branchId: "branch-1",
            onlyLocal: true,
          },
        });

        expect(result.parentRevisionsLoading).toEqual({});
      });
    });

    describe("parentRevisionProbeRequested", () => {
      it("Should mark the probed parent as loaded so it is not flagged missing again", () => {
        const result = revisionsSlice(
          { ...initialState, parentRevisionsLoading: { "rev-1": "loading" } },
          parentRevisionProbeRequested("rev-1")
        );

        expect(result.parentRevisionsLoading["rev-1"]).toBe("loaded");
      });
    });
  });

  describe("branchListRequested resets progressive state", () => {
    it("Should reset all progressive loading state", () => {
      const stateWithProgressiveData: IInitialStateType = {
        ...initialState,
        progressiveLoadStatus: "loading",
        currentCutoffDate: 1700000000,
        initialTimeSpan: 86400,
      };

      const result = revisionsSlice(stateWithProgressiveData, {
        type: branchListRequested.type,
      });

      expect(result.progressiveLoadStatus).toBe("idle");
      expect(result.currentCutoffDate).toBeNull();
      expect(result.initialTimeSpan).toBeNull();
    });
  });

  describe("parentResolutionRevisions", () => {
    it("Should store revisions in parentResolutionRevisions when isParentResolution is true", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "personal-rev-1" }),
          metadata: createMockMetadata({ branch: "personal/alice" }),
          location: LoreBranchLocation.LOCAL,
        },
        {
          event: createMockRevisionEvent({ revision: "fork-point-on-main" }),
          metadata: createMockMetadata({ branch: "main-branch" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryBatch({ entries, isParentResolution: true })
      );

      // Should NOT be in the main list
      expect(result.list.local["personal/alice"]).toBeUndefined();
      expect(result.list.local["main-branch"]).toBeUndefined();
      // Should be in parentResolutionRevisions
      expect(result.parentResolutionRevisions["personal-rev-1"]).toBeDefined();
      expect(
        result.parentResolutionRevisions["fork-point-on-main"]
      ).toBeDefined();
    });

    it("Should store revisions in main list when isParentResolution is false or absent", () => {
      const entries = [
        {
          event: createMockRevisionEvent({ revision: "rev-1" }),
          metadata: createMockMetadata({ branch: "branch-1" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const result = revisionsSlice(
        initialState,
        loreRevisionHistoryBatch({ entries })
      );

      expect(result.list.local["branch-1"]["rev-1"]).toBeDefined();
      expect(result.parentResolutionRevisions["rev-1"]).toBeUndefined();
    });

    it("Should reset parentResolutionRevisions on branchListRequested", () => {
      const stateWithParentResolution: IInitialStateType = {
        ...initialState,
        parentResolutionRevisions: {
          "rev-1": {
            ...createMockRevisionEvent({ revision: "rev-1" }),
            metadata: createMockMetadata(),
          },
        },
      };

      const result = revisionsSlice(stateWithParentResolution, {
        type: branchListRequested.type,
      });

      expect(result.parentResolutionRevisions).toEqual({});
    });

    it("Should not overwrite existing revision in parentResolutionRevisions", () => {
      const existingRevision = {
        ...createMockRevisionEvent({ revision: "rev-1", revisionNumber: 1 }),
        metadata: createMockMetadata({ message: "Original" }),
      };
      const stateWithExisting: IInitialStateType = {
        ...initialState,
        parentResolutionRevisions: { "rev-1": existingRevision },
      };

      const entries = [
        {
          event: createMockRevisionEvent({
            revision: "rev-1",
            revisionNumber: 999,
          }),
          metadata: createMockMetadata({ branch: "branch-1", message: "New" }),
          location: LoreBranchLocation.LOCAL,
        },
      ];

      const result = revisionsSlice(
        stateWithExisting,
        loreRevisionHistoryBatch({ entries, isParentResolution: true })
      );

      expect(result.parentResolutionRevisions["rev-1"].revisionNumber).toBe(1);
    });
  });

  describe("progressive loading reducers", () => {
    it("Should set progressiveLoadStatus", () => {
      const result = revisionsSlice(
        initialState,
        setProgressiveLoadStatus("loading")
      );
      expect(result.progressiveLoadStatus).toBe("loading");

      const result2 = revisionsSlice(result, setProgressiveLoadStatus("idle"));
      expect(result2.progressiveLoadStatus).toBe("idle");
    });

    it("Should set currentCutoffDate", () => {
      const result = revisionsSlice(
        initialState,
        setCurrentCutoffDate(1700000000)
      );
      expect(result.currentCutoffDate).toBe(1700000000);
    });

    it("Should set initialTimeSpan", () => {
      const result = revisionsSlice(initialState, setInitialTimeSpan(86400));
      expect(result.initialTimeSpan).toBe(86400);
    });
  });

  describe("remoteArchiveDetectionPending", () => {
    it("Should populate pending entries on remoteArchiveDetectionStarted", () => {
      const result = revisionsSlice(
        initialState,
        remoteArchiveDetectionStarted(["branch-a", "branch-b", "branch-c"])
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-a": true,
        "branch-b": true,
        "branch-c": true,
      });
    });

    it("Should merge with existing pending entries", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true },
      };
      const result = revisionsSlice(
        stateWithPending,
        remoteArchiveDetectionStarted(["branch-b"])
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-a": true,
        "branch-b": true,
      });
    });

    it("Should remove a pending entry on remoteArchiveDetectionResolved", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true, "branch-b": true },
      };
      const result = revisionsSlice(
        stateWithPending,
        remoteArchiveDetectionResolved("branch-a")
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-b": true,
      });
    });

    it("Should no-op when resolving an unknown pending entry", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true },
      };
      const result = revisionsSlice(
        stateWithPending,
        remoteArchiveDetectionResolved("branch-z")
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-a": true,
      });
    });

    it("Should clear pending entries on branchListRequested", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true, "branch-b": true },
      };
      const result = revisionsSlice(stateWithPending, {
        type: branchListRequested.type,
      });
      expect(result.remoteArchiveDetectionPending).toEqual({});
    });

    it("Should clear a pending entry on cancelPendingBranchInfo", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true, "branch-b": true },
      };
      const result = revisionsSlice(
        stateWithPending,
        cancelPendingBranchInfo("branch-a")
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-b": true,
      });
    });

    it("Should clear a pending entry on branchArchived (Path 1 race safety net)", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        remoteArchiveDetectionPending: { "branch-a": true, "branch-b": true },
      };
      const result = revisionsSlice(
        stateWithPending,
        branchArchived("branch-a")
      );
      expect(result.remoteArchiveDetectionPending).toEqual({
        "branch-b": true,
      });
    });
  });
  describe("branchRefreshPending", () => {
    it("Should add the location-keyed entry and grow the total on branchRefreshStarted", () => {
      const result = revisionsSlice(
        initialState,
        branchRefreshStarted({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshPending).toEqual({ "local:branch-a": true });
      expect(result.branchRefreshTotal).toBe(1);
    });

    it("Should not grow the total when the same location is already pending", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: { "local:branch-a": true },
        branchRefreshTotal: 1,
      };
      const result = revisionsSlice(
        stateWithPending,
        branchRefreshStarted({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshTotal).toBe(1);
    });

    it("Should count the local and remote fetch of one branch separately", () => {
      const withLocal = revisionsSlice(
        initialState,
        branchRefreshStarted({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      const withBoth = revisionsSlice(
        withLocal,
        branchRefreshStarted({
          branchId: "branch-a",
          location: LoreBranchLocation.REMOTE,
        })
      );
      expect(withBoth.branchRefreshPending).toEqual({
        "local:branch-a": true,
        "remote:branch-a": true,
      });
      expect(withBoth.branchRefreshTotal).toBe(2);

      const afterLocalLanded = revisionsSlice(
        withBoth,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.LOCAL,
          branchId: "branch-a",
        })
      );
      expect(afterLocalLanded.branchRefreshPending).toEqual({
        "remote:branch-a": true,
      });
      expect(afterLocalLanded.branchRefreshTotal).toBe(2);
    });

    it("Should not treat an inherited prototype name as already pending", () => {
      const result = revisionsSlice(
        initialState,
        branchRefreshStarted({
          branchId: "toString",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshPending).toEqual({ "local:toString": true });
      expect(result.branchRefreshTotal).toBe(1);
    });

    it("Should clear the entry on revisionsForBranchLoaded and keep the total while others are pending", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: {
          "local:branch-a": true,
          "local:branch-b": true,
        },
        branchRefreshTotal: 2,
      };
      const result = revisionsSlice(
        stateWithPending,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.LOCAL,
          branchId: "branch-a",
        })
      );
      expect(result.branchRefreshPending).toEqual({ "local:branch-b": true });
      expect(result.branchRefreshTotal).toBe(2);
    });

    it("Should reset the total to zero once the last pending fetch lands", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: { "local:branch-a": true },
        branchRefreshTotal: 3,
      };
      const result = revisionsSlice(
        stateWithPending,
        revisionsForBranchLoaded({
          location: LoreBranchLocation.LOCAL,
          branchId: "branch-a",
        })
      );
      expect(result.branchRefreshPending).toEqual({});
      expect(result.branchRefreshTotal).toBe(0);
    });

    it("Should clear both location keys of the branch on branchArchived", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: {
          "local:branch-a": true,
          "remote:branch-a": true,
          "local:branch-b": true,
        },
        branchRefreshTotal: 3,
      };
      const result = revisionsSlice(
        stateWithPending,
        branchArchived("branch-a")
      );
      expect(result.branchRefreshPending).toEqual({ "local:branch-b": true });
    });

    it("Should clear the entry on branchRefreshFailed without marking the branch loaded", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        revisionsLoaded: { local: { "branch-a": false }, remote: {} },
        branchRefreshPending: { "local:branch-a": true },
        branchRefreshTotal: 1,
      };
      const result = revisionsSlice(
        stateWithPending,
        branchRefreshFailed({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshPending).toEqual({});
      expect(result.branchRefreshTotal).toBe(0);
      expect(result.revisionsLoaded.local["branch-a"]).toBe(false);
    });

    it("Should only clear the failed location and keep the total while others are pending", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: {
          "local:branch-a": true,
          "remote:branch-a": true,
        },
        branchRefreshTotal: 2,
      };
      const result = revisionsSlice(
        stateWithPending,
        branchRefreshFailed({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshPending).toEqual({ "remote:branch-a": true });
      expect(result.branchRefreshTotal).toBe(2);
    });

    it("Should be a no-op on branchRefreshFailed for a key that is not pending", () => {
      const result = revisionsSlice(
        initialState,
        branchRefreshFailed({
          branchId: "branch-a",
          location: LoreBranchLocation.LOCAL,
        })
      );
      expect(result.branchRefreshPending).toEqual({});
      expect(result.branchRefreshTotal).toBe(0);
    });

    it("Should reset both fields on branchListRequested", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        branchRefreshPending: { "local:branch-a": true },
        branchRefreshTotal: 4,
      };
      const result = revisionsSlice(stateWithPending, {
        type: branchListRequested.type,
      });
      expect(result.branchRefreshPending).toEqual({});
      expect(result.branchRefreshTotal).toBe(0);
    });
  });

  describe("parentFetchPending", () => {
    it("Should add the command id and grow the total on parentFetchStarted", () => {
      const result = revisionsSlice(
        initialState,
        parentFetchStarted({ commandId: "cmd-1" })
      );
      expect(result.parentFetchPending).toEqual({ "cmd-1": true });
      expect(result.parentFetchTotal).toBe(1);
    });

    it("Should not grow the total when the command id is already pending", () => {
      const withFirst = revisionsSlice(
        initialState,
        parentFetchStarted({ commandId: "cmd-1" })
      );
      const result = revisionsSlice(
        withFirst,
        parentFetchStarted({ commandId: "cmd-1" })
      );
      expect(result.parentFetchTotal).toBe(1);
    });

    it("Should accumulate the whole burst in the denominator", () => {
      const result = ["cmd-1", "cmd-2", "cmd-3"].reduce(
        (state, commandId) =>
          revisionsSlice(state, parentFetchStarted({ commandId })),
        initialState
      );
      expect(result.parentFetchTotal).toBe(3);
      expect(Object.keys(result.parentFetchPending)).toHaveLength(3);
    });

    it("Should clear the entry on parentFetchSettled and keep the total while others are pending", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        parentFetchPending: { "cmd-1": true, "cmd-2": true },
        parentFetchTotal: 2,
      };
      const result = revisionsSlice(
        stateWithPending,
        parentFetchSettled({ commandId: "cmd-1" })
      );
      expect(result.parentFetchPending).toEqual({ "cmd-2": true });
      expect(result.parentFetchTotal).toBe(2);
    });

    it("Should reset the total to zero once the last pending fetch settles", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        parentFetchPending: { "cmd-1": true },
        parentFetchTotal: 9,
      };
      const result = revisionsSlice(
        stateWithPending,
        parentFetchSettled({ commandId: "cmd-1" })
      );
      expect(result.parentFetchPending).toEqual({});
      expect(result.parentFetchTotal).toBe(0);
    });

    it("Should be a no-op when settling an unknown command id", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        parentFetchPending: { "cmd-1": true },
        parentFetchTotal: 1,
      };
      const result = revisionsSlice(
        stateWithPending,
        parentFetchSettled({ commandId: "cmd-other" })
      );
      expect(result.parentFetchPending).toEqual({ "cmd-1": true });
      expect(result.parentFetchTotal).toBe(1);
    });

    it("Should not treat an inherited prototype name as already pending", () => {
      const result = revisionsSlice(
        initialState,
        parentFetchStarted({ commandId: "toString" })
      );
      expect(result.parentFetchPending).toEqual({ toString: true });
      expect(result.parentFetchTotal).toBe(1);
    });

    it("Should reset both fields on branchListRequested", () => {
      const stateWithPending: IInitialStateType = {
        ...initialState,
        parentFetchPending: { "cmd-1": true },
        parentFetchTotal: 7,
      };
      const result = revisionsSlice(stateWithPending, {
        type: branchListRequested.type,
      });
      expect(result.parentFetchPending).toEqual({});
      expect(result.parentFetchTotal).toBe(0);
    });
  });
});

describe("remoteListExpected", () => {
  const reduce = revisionsSlice;

  it("stays unset without the payload key, so existing state stays both-lists, and reads the key otherwise", () => {
    expect(
      reduce(initialState, { type: branchListRequested.type })
        .remoteListExpected
    ).toBeUndefined();
    expect(
      reduce(initialState, branchListRequested({ revisionBatchSize: 5 }))
        .remoteListExpected
    ).toBeUndefined();
    expect(
      reduce(
        initialState,
        branchListRequested({ remoteBranchesEnabled: false })
      ).remoteListExpected
    ).toBe(false);
    expect(
      reduce(initialState, branchListRequested({ remoteBranchesEnabled: true }))
        .remoteListExpected
    ).toBe(true);
  });

  it("marks the remote end seen on LOCAL END when no remote list is expected", () => {
    const localOnly = reduce(
      initialState,
      branchListRequested({ remoteBranchesEnabled: false })
    );
    const ended = reduce(
      localOnly,
      loreBranchListEnd({ location: LoreBranchLocation.LOCAL, count: 1 })
    );
    expect(ended.branchListEndedLocations).toEqual({
      local: true,
      remote: true,
    });

    const bothLists = reduce(initialState, branchListRequested());
    const localEnded = reduce(
      bothLists,
      loreBranchListEnd({ location: LoreBranchLocation.LOCAL, count: 1 })
    );
    expect(localEnded.branchListEndedLocations).toEqual({
      local: true,
      remote: false,
    });
  });
});

describe("branchCopyConfirmed in revisionsSlice", () => {
  it("sets the loaded flag only when the copy has none yet", () => {
    const entry = {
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
    };
    const first = revisionsSlice(
      initialState,
      branchCopyConfirmed({ entry, loaded: true })
    );
    expect(first.revisionsLoaded.remote.b1).toBe(true);
    const second = revisionsSlice(
      first,
      branchCopyConfirmed({ entry, loaded: false })
    );
    expect(second.revisionsLoaded.remote.b1).toBe(true);
    expect(second.revisionsLoaded.local.b1).toBeUndefined();
  });
});
