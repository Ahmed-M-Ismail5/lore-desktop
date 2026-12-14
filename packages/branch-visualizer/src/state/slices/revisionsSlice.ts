// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { createSlice } from "@reduxjs/toolkit";

import {
  branchArchived,
  loreBranchInfo,
  loreBranchListEntry,
  loreBranchListEntries,
  branchCopyConfirmed,
} from "./branchesSlice";
import { isEmptyOrZeros } from "../../utils/isEmptyOrZeros";
import {
  indexRevisionHashes,
  internRevisionMetadata,
  shareParentHashes,
} from "../../utils/revisionCompaction";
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
  type IRevisionMetadata,
} from "../actions/revisionHistory";

import type { LoreLocation } from "../../types/types";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type { PayloadAction } from "@reduxjs/toolkit";

export type IRevisionData = LoreRevisionHistoryEntryEventData & {
  metadata: IRevisionMetadata;
};

export type FocusRequest = {
  seq: number;
  branchId: string;
  revisionId: string | null;
  notify?: boolean;
};

export interface IInitialStateType {
  repositoryId: string | null;
  list: {
    [LoreLocation.LOCAL]: {
      [branchId: string]: {
        [revisionId: string]: IRevisionData;
      };
    };
    [LoreLocation.REMOTE]: {
      [branchId: string]: {
        [revisionId: string]: IRevisionData;
      };
    };
  };
  revisionsLoaded: {
    [LoreLocation.LOCAL]: {
      [branchId: string]: boolean;
    };
    [LoreLocation.REMOTE]: {
      [branchId: string]: boolean;
    };
  };
  parentRevisionsLoading: {
    [revisionId: string]: "loading" | "loaded";
  };
  currentRevision: string | null;
  rewound: boolean;
  focusRequest: FocusRequest | null;
  focusSeq: number;
  branchPulse: { branchId: string; seq: number } | null;
  selectedRevisionId: string | null;
  selectedBranchId: string | null;
  progressiveLoadStatus: "idle" | "loading";
  // Host-driven: false while the keep-alive page is hidden, so progressive
  // loading stands down instead of grinding behind a display:none graph.
  graphVisible: boolean;
  currentCutoffDate: number | null;
  initialTimeSpan: number | null;
  parentResolutionRevisions: Record<string, IRevisionData>;
  branchListEndedLocations: {
    [LoreLocation.LOCAL]: boolean;
    [LoreLocation.REMOTE]: boolean;
  };
  remoteArchiveDetectionPending: Record<string, true>;
  remoteListExpected?: boolean;
  // Keyed `${location}:${branchId}` — fetches are per location, not per branch.
  branchRefreshPending: Record<string, true>;
  branchRefreshTotal: number;
  // Keyed by command id — the parent-backfill tail that keeps running for tens
  // of seconds after the initial-load pill would otherwise go quiet.
  parentFetchPending: Record<string, true>;
  parentFetchTotal: number;
}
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
  branchListEndedLocations: { local: false, remote: false },
  remoteArchiveDetectionPending: {},
  branchRefreshPending: {},
  branchRefreshTotal: 0,
  parentFetchPending: {},
  parentFetchTotal: 0,
};

// Branch ids are user-controlled, so membership is an own-property check: a
// key like `local:toString` must not read as pending via the prototype.
const isRefreshPending = (state: IInitialStateType, key: string) =>
  Object.prototype.hasOwnProperty.call(state.branchRefreshPending, key);

// The pill shows "N / M" for one refresh burst; once the last fetch lands the
// denominator resets so the next burst starts from zero.
const clearBranchRefresh = (state: IInitialStateType, key: string) => {
  if (!isRefreshPending(state, key)) return;
  delete state.branchRefreshPending[key];
  if (!Object.keys(state.branchRefreshPending).length) {
    state.branchRefreshTotal = 0;
  }
};

const isParentFetchPending = (state: IInitialStateType, commandId: string) =>
  Object.prototype.hasOwnProperty.call(state.parentFetchPending, commandId);

const clearParentFetch = (state: IInitialStateType, commandId: string) => {
  if (!isParentFetchPending(state, commandId)) return;
  delete state.parentFetchPending[commandId];
  if (!Object.keys(state.parentFetchPending).length) {
    state.parentFetchTotal = 0;
  }
};

const markBranchListEntryUnloaded = (
  state: IInitialStateType,
  { id, location }: { id: string; location: LoreBranchLocation }
) => {
  const locationString =
    location === LoreBranchLocation.LOCAL ? "local" : "remote";
  if (state.revisionsLoaded[locationString][id] === undefined) {
    state.revisionsLoaded[locationString][id] = false;
  }
};

const markRevisionsForBranchLoaded = (
  state: IInitialStateType,
  { location, branchId }: { location: LoreBranchLocation; branchId: string }
) => {
  if (!branchId) return;
  const locationString =
    location === LoreBranchLocation.LOCAL ? "local" : "remote";
  if (state.revisionsLoaded[locationString][branchId] === false) {
    state.revisionsLoaded[locationString][branchId] = true;
  }
  clearBranchRefresh(state, `${locationString}:${branchId}`);
};

const revisionsSlice = createSlice({
  name: "revisionsSlice",
  initialState,
  reducers: {
    loreRevisionHistoryEntry: (
      state,
      action: PayloadAction<{
        event: LoreRevisionHistoryEntryEventData;
        metadata: IRevisionMetadata;
        location: LoreBranchLocation;
      }>
    ) => {
      const { event, metadata, location } = action.payload;
      if (!metadata?.branch) return;

      const locationString =
        location === LoreBranchLocation.LOCAL ? "local" : "remote";
      const loc =
        state.list[locationString] ?? (state.list[locationString] = {});
      const branchMap = loc[metadata.branch] ?? (loc[metadata.branch] = {});

      if (!branchMap[event.revision]) {
        branchMap[event.revision] = {
          ...event,
          metadata: internRevisionMetadata(metadata),
        };
      }
    },
    loreRevisionHistoryBatch: (
      state,
      action: PayloadAction<{
        entries: Array<{
          event: LoreRevisionHistoryEntryEventData;
          metadata: IRevisionMetadata;
          location: LoreBranchLocation;
        }>;
        isParentResolution?: boolean;
      }>
    ) => {
      const { entries, isParentResolution } = action.payload;
      const byHash = indexRevisionHashes(entries);

      if (isParentResolution) {
        for (const { event, metadata } of entries) {
          if (!metadata?.branch) continue;
          if (!state.parentResolutionRevisions[event.revision]) {
            state.parentResolutionRevisions[event.revision] = {
              ...event,
              ...(event.parent && {
                parent: shareParentHashes(event.parent, byHash),
              }),
              metadata: internRevisionMetadata(metadata),
            };
          }
        }
        return;
      }

      for (const { event, metadata, location } of entries) {
        if (!metadata?.branch) continue;

        const locationString =
          location === LoreBranchLocation.LOCAL ? "local" : "remote";
        const loc =
          state.list[locationString] ?? (state.list[locationString] = {});
        const branchMap = loc[metadata.branch] ?? (loc[metadata.branch] = {});

        if (!branchMap[event.revision]) {
          branchMap[event.revision] = {
            ...event,
            ...(event.parent && {
              parent: shareParentHashes(event.parent, byHash),
            }),
            metadata: internRevisionMetadata(metadata),
          };
        }
      }
    },
    revisionsForBranchLoaded: (
      state,
      action: PayloadAction<{ location: LoreBranchLocation; branchId: string }>
    ) => {
      markRevisionsForBranchLoaded(state, action.payload);
    },
    // One Immer pass per arrival flush: a dispatch per branch copies the
    // whole `revisionsLoaded` map once per branch.
    revisionsForBranchesLoaded: (
      state,
      action: PayloadAction<
        { location: LoreBranchLocation; branchId: string }[]
      >
    ) => {
      for (const loaded of action.payload) {
        markRevisionsForBranchLoaded(state, loaded);
      }
    },
    branchRefreshStarted: (
      state,
      action: PayloadAction<{ branchId: string; location: LoreBranchLocation }>
    ) => {
      const { branchId, location } = action.payload;
      if (!branchId) return;
      const locationString =
        location === LoreBranchLocation.LOCAL ? "local" : "remote";
      const key = `${locationString}:${branchId}`;
      if (isRefreshPending(state, key)) return;
      state.branchRefreshPending[key] = true;
      state.branchRefreshTotal += 1;
    },
    // An errored walk never reports revisions, so the key is cleared without
    // marking the branch loaded — otherwise the pill hangs forever.
    branchRefreshFailed: (
      state,
      action: PayloadAction<{ branchId: string; location: LoreBranchLocation }>
    ) => {
      const { branchId, location } = action.payload;
      if (!branchId) return;
      const locationString =
        location === LoreBranchLocation.LOCAL ? "local" : "remote";
      clearBranchRefresh(state, `${locationString}:${branchId}`);
    },
    // Dispatched when a parent fetch is actually sent, not when it is queued,
    // so the denominator tracks real in-flight work.
    parentFetchStarted: (
      state,
      action: PayloadAction<{ commandId: string }>
    ) => {
      const { commandId } = action.payload;
      if (!commandId || isParentFetchPending(state, commandId)) return;
      state.parentFetchPending[commandId] = true;
      state.parentFetchTotal += 1;
    },
    // Every scheduler release site settles, parent-shaped or not, so an
    // unknown command id is a no-op by design.
    parentFetchSettled: (
      state,
      action: PayloadAction<{ commandId: string }>
    ) => {
      clearParentFetch(state, action.payload.commandId);
    },
    setCurrentRevision: (state, action: PayloadAction<string | null>) => {
      state.currentRevision = action.payload;
    },
    setRewoundState: (state, action: PayloadAction<boolean>) => {
      state.rewound = action.payload;
    },
    focusRequested: (
      state,
      action: PayloadAction<{
        branchId: string;
        revisionId: string | null;
        notify?: boolean;
      }>
    ) => {
      state.focusSeq += 1;
      state.focusRequest = { seq: state.focusSeq, ...action.payload };
    },
    focusApplied: (
      state,
      action: PayloadAction<{
        seq: number;
        branchId: string;
        revisionId: string | null;
      }>
    ) => {
      const { seq, branchId, revisionId } = action.payload;
      if (state.focusRequest?.seq !== seq) return;
      state.selectedBranchId = branchId;
      state.selectedRevisionId = revisionId;
      state.focusRequest = null;
    },
    focusRequestDropped: (state, action: PayloadAction<number | undefined>) => {
      if (
        action.payload !== undefined &&
        state.focusRequest?.seq !== action.payload
      ) {
        return;
      }
      state.focusRequest = null;
    },
    branchLaneSelected: (state, _action: PayloadAction<string>) => {
      state.focusRequest = null;
    },
    clearBranchPulse: (state) => {
      state.branchPulse = null;
    },
    pulseBranch: (state, action: PayloadAction<string>) => {
      state.branchPulse = {
        branchId: action.payload,
        seq: (state.branchPulse?.seq ?? 0) + 1,
      };
    },
    setSelectedRevision: (state, action: PayloadAction<string>) => {
      state.selectedRevisionId = action.payload;
    },
    setSelection: (
      state,
      action: PayloadAction<{ branchId: string; revisionId: string | null }>
    ) => {
      state.selectedBranchId = action.payload.branchId;
      state.selectedRevisionId = action.payload.revisionId;
      state.focusRequest = null;
    },
    clearSelectedRevision: (state) => {
      state.selectedRevisionId = null;
      state.selectedBranchId = null;
      state.focusRequest = null;
    },
    setProgressiveLoadStatus: (
      state,
      action: PayloadAction<"idle" | "loading">
    ) => {
      state.progressiveLoadStatus = action.payload;
    },
    setGraphVisibility: (state, action: PayloadAction<boolean>) => {
      state.graphVisible = action.payload;
    },
    setCurrentCutoffDate: (state, action: PayloadAction<number>) => {
      state.currentCutoffDate = action.payload;
    },
    setInitialTimeSpan: (state, action: PayloadAction<number>) => {
      state.initialTimeSpan = action.payload;
    },
  },
  extraReducers(builder) {
    builder
      .addMatcher(remoteArchiveDetectionStarted.match, (state, action) => {
        for (const id of action.payload) {
          state.remoteArchiveDetectionPending[id] = true;
        }
      })
      .addMatcher(remoteArchiveDetectionResolved.match, (state, action) => {
        delete state.remoteArchiveDetectionPending[action.payload];
      })
      .addMatcher(branchListRequested.match, (state, action) => {
        if (action.payload?.remoteBranchesEnabled !== undefined) {
          state.remoteListExpected = action.payload.remoteBranchesEnabled;
        }
        state.branchPulse = null;
        state.list = { local: {}, remote: {} };
        state.revisionsLoaded = { local: {}, remote: {} };
        state.progressiveLoadStatus = "idle";
        state.currentCutoffDate = null;
        state.initialTimeSpan = null;
        state.parentResolutionRevisions = {};
        state.branchListEndedLocations = { local: false, remote: false };
        state.remoteArchiveDetectionPending = {};
        state.branchRefreshPending = {};
        state.branchRefreshTotal = 0;
        state.parentFetchPending = {};
        state.parentFetchTotal = 0;
        state.selectedRevisionId = null;
        state.selectedBranchId = null;
      })
      .addMatcher(loreBranchListEnd.match, (state, action) => {
        const location =
          action.payload.location === LoreBranchLocation.LOCAL
            ? "local"
            : "remote";
        state.branchListEndedLocations[location] = true;
        if (location === "local" && state.remoteListExpected === false) {
          state.branchListEndedLocations.remote = true;
        }
      })
      .addMatcher(cancelPendingBranchInfo.match, (state, action) => {
        delete state.remoteArchiveDetectionPending[action.payload];
      })
      .addMatcher(branchArchived.match, (state, action) => {
        const branchId = action.payload;
        delete state.list.local[branchId];
        delete state.list.remote[branchId];
        delete state.revisionsLoaded.local[branchId];
        delete state.revisionsLoaded.remote[branchId];
        delete state.remoteArchiveDetectionPending[branchId];
        clearBranchRefresh(state, `local:${branchId}`);
        clearBranchRefresh(state, `remote:${branchId}`);
      })
      .addMatcher(loreBranchListEntry.match, (state, action) => {
        markBranchListEntryUnloaded(state, action.payload);
      })
      .addMatcher(loreBranchListEntries.match, (state, action) => {
        for (const entry of action.payload) {
          markBranchListEntryUnloaded(state, entry);
        }
      })
      .addMatcher(branchCopyConfirmed.match, (state, action) => {
        const { entry, loaded } = action.payload;
        const locationString =
          entry.location === LoreBranchLocation.LOCAL ? "local" : "remote";
        if (state.revisionsLoaded[locationString][entry.id] === undefined) {
          state.revisionsLoaded[locationString][entry.id] = loaded;
        }
      })
      .addMatcher(loreBranchInfo.match, (state, action) => {
        const { id, latest, latestRemote } = action.payload;
        const hasLocal = !isEmptyOrZeros(latest);
        const hasRemote = !isEmptyOrZeros(latestRemote);

        if (hasLocal && state.revisionsLoaded.local[id] === undefined) {
          state.revisionsLoaded.local[id] = true;
        }
        if (hasRemote && state.revisionsLoaded.remote[id] === undefined) {
          state.revisionsLoaded.remote[id] = true;
        }
      })
      .addMatcher(getMissingParentRevisions.match, (state, action) => {
        for (const parentId of Object.keys(action.payload)) {
          if (
            !state.parentRevisionsLoading[parentId] &&
            !isEmptyOrZeros(parentId)
          ) {
            state.parentRevisionsLoading[parentId] = "loading";
          }
        }
      })
      .addMatcher(parentRevisionProbeRequested.match, (state, action) => {
        state.parentRevisionsLoading[action.payload] = "loaded";
      });
  },
});
export const {
  loreRevisionHistoryEntry,
  loreRevisionHistoryBatch,
  revisionsForBranchLoaded,
  revisionsForBranchesLoaded,
  branchRefreshStarted,
  branchRefreshFailed,
  parentFetchStarted,
  parentFetchSettled,
  setCurrentRevision,
  setRewoundState,
  focusRequested,
  focusApplied,
  focusRequestDropped,
  branchLaneSelected,
  pulseBranch,
  clearBranchPulse,
  setSelectedRevision,
  setSelection,
  clearSelectedRevision,
  setProgressiveLoadStatus,
  setGraphVisibility,
  setCurrentCutoffDate,
  setInitialTimeSpan,
} = revisionsSlice.actions;
export default revisionsSlice.reducer;
