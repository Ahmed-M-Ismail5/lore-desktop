// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { createSlice } from "@reduxjs/toolkit";

import { isEmptyOrZeros } from "../../utils/isEmptyOrZeros";
import { isPersonal } from "../../utils/isPersonal";
import {
  branchListRequested,
  remoteArchiveDetectionResolved,
} from "../actions/branchList";

import type { LoreLocation } from "../../types/types";
import type {
  HiddenArchivedParents,
  IHiddenArchivedParentRevision,
} from "../../utils/hiddenArchivedParentWalks";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type { Draft, PayloadAction } from "@reduxjs/toolkit";

export interface IInitialStateType {
  list: {
    [LoreLocation.REMOTE]: LoreBranchListEntryEventData[];
    [LoreLocation.LOCAL]: LoreBranchListEntryEventData[];
  };
  currentBranchId: string | null;
  archivedBranches: Record<string, LoreBranchListEntryEventData>;
  revealedArchivedBranchIds: string[];
  pendingVisibleArchivedBranchIds: string[];
  hiddenArchivedParents: HiddenArchivedParents;
  layoutAnchorNodeId: string | null;
  viewedBranchId: string | null;
}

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
const applyBranchListEntry = (
  state: Draft<IInitialStateType>,
  event: LoreBranchListEntryEventData
) => {
  const location =
    event.location === LoreBranchLocation.LOCAL ? "local" : "remote";
  state.list[location].push(event);

  if (event.isCurrent) {
    state.currentBranchId = event.id;
  }

  // Membership gate avoids unnecessary Immer reference churn on the archived state.
  if (state.archivedBranches[event.id] !== undefined) {
    delete state.archivedBranches[event.id];
  }
  if (state.hiddenArchivedParents[event.id] !== undefined) {
    delete state.hiddenArchivedParents[event.id];
  }
  if (state.revealedArchivedBranchIds.includes(event.id)) {
    state.revealedArchivedBranchIds = state.revealedArchivedBranchIds.filter(
      (id) => id !== event.id
    );
  }
  const confirmsActive =
    event.location === LoreBranchLocation.REMOTE || isPersonal(event);
  if (
    confirmsActive &&
    state.pendingVisibleArchivedBranchIds.includes(event.id)
  ) {
    state.pendingVisibleArchivedBranchIds =
      state.pendingVisibleArchivedBranchIds.filter((id) => id !== event.id);
  }
};

const branchesSlice = createSlice({
  name: "branchesSlice",
  initialState,
  reducers: {
    loreBranchListBegin: (state) => {
      return state;
    },
    loreBranchListEntry: (
      state,
      action: PayloadAction<LoreBranchListEntryEventData>
    ) => {
      applyBranchListEntry(state, action.payload);
    },
    // One Immer pass for a whole list: per-entry dispatches copy the growing
    // list and rerun every list-keyed selector once per branch, O(n²) in the
    // branch count.
    loreBranchListEntries: (
      state,
      action: PayloadAction<LoreBranchListEntryEventData[]>
    ) => {
      for (const event of action.payload) applyBranchListEntry(state, event);
    },
    setCurrentBranchId: (state, action: PayloadAction<string | null>) => {
      state.currentBranchId = action.payload;
    },
    loreBranchInfo: (state, action: PayloadAction<LoreBranchInfoEventData>) => {
      const event = action.payload;
      const hasLocal = !isEmptyOrZeros(event.latest);
      const hasRemote = !isEmptyOrZeros(event.latestRemote);

      if (hasLocal) {
        const localEntry: LoreBranchListEntryEventData = {
          location: LoreBranchLocation.LOCAL,
          id: event.id,
          name: event.name,
          category: event.category,
          latest: event.latest,
          stack: event.stack,
          creator: event.creator,
          created: event.created,
          isCurrent: false,
          archived: false,
        };

        const existingIndex = state.list.local.findIndex(
          (b) => b.id === event.id
        );
        if (existingIndex >= 0) {
          state.list.local[existingIndex] = localEntry;
        } else {
          state.list.local.push(localEntry);
        }
      }

      if (hasRemote) {
        const remoteEntry: LoreBranchListEntryEventData = {
          location: LoreBranchLocation.REMOTE,
          id: event.id,
          name: event.name,
          category: event.category,
          latest: event.latestRemote,
          stack: event.stack,
          creator: event.creator,
          created: event.created,
          isCurrent: false,
          archived: false,
        };

        const existingIndex = state.list.remote.findIndex(
          (b) => b.id === event.id
        );
        if (existingIndex >= 0) {
          state.list.remote[existingIndex] = remoteEntry;
        } else {
          state.list.remote.push(remoteEntry);
        }
      }

      if (hasLocal || hasRemote) {
        if (state.archivedBranches[event.id] !== undefined) {
          delete state.archivedBranches[event.id];
        }
        if (state.hiddenArchivedParents[event.id] !== undefined) {
          delete state.hiddenArchivedParents[event.id];
        }
        if (state.revealedArchivedBranchIds.includes(event.id)) {
          state.revealedArchivedBranchIds =
            state.revealedArchivedBranchIds.filter((id) => id !== event.id);
        }
        if (state.pendingVisibleArchivedBranchIds.includes(event.id)) {
          state.pendingVisibleArchivedBranchIds =
            state.pendingVisibleArchivedBranchIds.filter(
              (id) => id !== event.id
            );
        }
      }
    },
    remoteBranchTipPushed: (
      state,
      action: PayloadAction<{ branchId: string; revisionId: string }>
    ) => {
      const { branchId, revisionId } = action.payload;
      const entry = state.list.remote.find((b) => b.id === branchId);
      if (entry && entry.latest !== revisionId) entry.latest = revisionId;
    },
    branchArchived: (state, action: PayloadAction<string>) => {
      const branchId = action.payload;
      state.list.local = state.list.local.filter((b) => b.id !== branchId);
      state.list.remote = state.list.remote.filter((b) => b.id !== branchId);
      if (
        state.viewedBranchId === branchId &&
        !Object.prototype.hasOwnProperty.call(state.archivedBranches, branchId)
      ) {
        state.viewedBranchId = null;
      }
    },
    viewedBranchChanged: {
      reducer: (
        state,
        action: PayloadAction<{
          branchId: string | null;
          anchorNodeId?: string;
        }>
      ) => {
        state.viewedBranchId = action.payload.branchId;
        if (action.payload.anchorNodeId) {
          state.layoutAnchorNodeId = action.payload.anchorNodeId;
        }
      },
      prepare: (branchId: string | null, anchorNodeId?: string) => ({
        payload: anchorNodeId ? { branchId, anchorNodeId } : { branchId },
      }),
    },
    branchCopyConfirmed: (
      state,
      action: PayloadAction<{
        entry: LoreBranchListEntryEventData;
        loaded: boolean;
      }>
    ) => {
      const entry = {
        ...action.payload.entry,
        stack: action.payload.entry.stack ?? [],
      };
      const location =
        entry.location === LoreBranchLocation.LOCAL ? "local" : "remote";
      const existingIndex = state.list[location].findIndex(
        (b) => b.id === entry.id
      );
      if (existingIndex >= 0) {
        state.list[location][existingIndex] = entry;
      } else {
        state.list[location].push(entry);
      }
      if (
        (location === "remote" || isPersonal(entry)) &&
        state.pendingVisibleArchivedBranchIds.includes(entry.id)
      ) {
        state.pendingVisibleArchivedBranchIds =
          state.pendingVisibleArchivedBranchIds.filter((id) => id !== entry.id);
      }
    },
    archivedBranchInfoReceived: (
      state,
      action: PayloadAction<LoreBranchListEntryEventData>
    ) => {
      const { id } = action.payload;
      state.archivedBranches[id] = action.payload;
      if (state.pendingVisibleArchivedBranchIds.includes(id)) {
        state.pendingVisibleArchivedBranchIds =
          state.pendingVisibleArchivedBranchIds.filter((p) => p !== id);
        if (!state.revealedArchivedBranchIds.includes(id)) {
          state.revealedArchivedBranchIds.push(id);
        }
      }
    },
    archivedBranchCleared: (state, action: PayloadAction<string>) => {
      const id = action.payload;
      if (state.archivedBranches[id] !== undefined) {
        delete state.archivedBranches[id];
      }
      if (state.hiddenArchivedParents[id] !== undefined) {
        delete state.hiddenArchivedParents[id];
      }
      state.revealedArchivedBranchIds = state.revealedArchivedBranchIds.filter(
        (p) => p !== id
      );
      state.pendingVisibleArchivedBranchIds =
        state.pendingVisibleArchivedBranchIds.filter((p) => p !== id);
    },
    hiddenArchivedParentRegistered: (
      state,
      action: PayloadAction<
        { branchId: string } & IHiddenArchivedParentRevision
      >
    ) => {
      const { branchId, ...parent } = action.payload;
      const parents = (state.hiddenArchivedParents[branchId] ??= []);
      if (parents.some((p) => p.revisionId === parent.revisionId)) return;
      parents.push(parent);
    },
    revealArchivedBranches: (
      state,
      action: PayloadAction<{ branchIds: string[]; anchorNodeId?: string }>
    ) => {
      if (action.payload.anchorNodeId) {
        state.layoutAnchorNodeId = action.payload.anchorNodeId;
      }
      const existing = new Set(state.revealedArchivedBranchIds);
      for (const id of action.payload.branchIds) {
        if (!existing.has(id)) {
          existing.add(id);
          state.revealedArchivedBranchIds.push(id);
        }
      }
    },
    hideArchivedBranches: (
      state,
      action: PayloadAction<{ branchIds: string[]; anchorNodeId?: string }>
    ) => {
      if (action.payload.anchorNodeId) {
        state.layoutAnchorNodeId = action.payload.anchorNodeId;
      }
      const removing = new Set(action.payload.branchIds);
      state.revealedArchivedBranchIds = state.revealedArchivedBranchIds.filter(
        (id) => !removing.has(id)
      );
      if (state.viewedBranchId !== null && removing.has(state.viewedBranchId)) {
        state.viewedBranchId = null;
      }
    },
    visibleArchivedBranchesReceived: (
      state,
      action: PayloadAction<{ branchIds: string[] }>
    ) => {
      // The host's visibleArchivedBranches list is the source of truth; replace, don't merge.
      const activeIds = new Set([
        ...state.list.remote.map((b) => b.id),
        ...state.list.local.filter(isPersonal).map((b) => b.id),
      ]);
      const seen = new Set<string>();
      const revealed: string[] = [];
      const pending: string[] = [];
      for (const id of action.payload.branchIds) {
        if (seen.has(id) || activeIds.has(id)) continue;
        seen.add(id);
        if (state.archivedBranches[id] !== undefined) {
          revealed.push(id);
        } else {
          pending.push(id);
        }
      }
      state.revealedArchivedBranchIds = revealed;
      state.pendingVisibleArchivedBranchIds = pending;
    },
  },
  extraReducers(builder) {
    builder
      .addMatcher(branchListRequested.match, (state) => {
        state.list = {
          remote: [],
          local: [],
        };
        state.hiddenArchivedParents = {};
      })
      .addMatcher(remoteArchiveDetectionResolved.match, (state, action) => {
        if (state.pendingVisibleArchivedBranchIds.includes(action.payload)) {
          state.pendingVisibleArchivedBranchIds =
            state.pendingVisibleArchivedBranchIds.filter(
              (id) => id !== action.payload
            );
        }
      });
  },
});
export const {
  loreBranchListBegin,
  loreBranchListEntry,
  loreBranchListEntries,
  setCurrentBranchId,
  loreBranchInfo,
  branchArchived,
  remoteBranchTipPushed,
  branchCopyConfirmed,
  archivedBranchInfoReceived,
  archivedBranchCleared,
  hiddenArchivedParentRegistered,
  revealArchivedBranches,
  hideArchivedBranches,
  visibleArchivedBranchesReceived,
  viewedBranchChanged,
} = branchesSlice.actions;
export default branchesSlice.reducer;
