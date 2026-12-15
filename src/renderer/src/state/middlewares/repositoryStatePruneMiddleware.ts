// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { loreBranchList } from "../actions/loreBranchList";
import {
  repositoryStateRemoved,
  revisionBucketsPruned,
} from "../actions/repositoryState";
import { releaseEvictedRevisionSelectors } from "../selectors/lastLoadedRepositoryRevisionsSelector";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { revisionsHistorySelectedBranchIdSelector } from "../selectors/revisionsHistorySelectedBranchIdSelector";
import {
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
} from "../slices/branchesSlice";
import { removeRepository } from "../slices/repositoriesSlice";
import { forEachBranchRevisions } from "../slices/revisionShards";
import {
  activeRevisionsBranchChanged,
  loreRevisionHistoryEntries,
} from "../slices/revisionsSlice";
import { loreUserInfoEntry } from "../slices/usersSlice";

import type { AppDispatch, RootState } from "../store";
import type {
  Middleware,
  MiddlewareAPI,
  UnknownAction,
} from "@reduxjs/toolkit";

const isRepositoryListed = (state: RootState, repositoryId: string) =>
  Object.values(state.repositories.list).some(
    (entry) => entry?.id === repositoryId
  );

// Removal can't stop Lore output already queued over IPC, and these reducers
// recreate a repository's maps from event metadata alone, so a late batch would
// bring back (and persist) the state just dropped.
function withoutUnlistedRepositories(
  getState: () => RootState,
  action: UnknownAction
): UnknownAction | null {
  if (
    loreBranchListBegin.match(action) ||
    loreBranchListEntries.match(action) ||
    loreBranchListEnd.match(action) ||
    loreUserInfoEntry.match(action)
  ) {
    return isRepositoryListed(getState(), action.payload.metadata.repositoryId)
      ? action
      : null;
  }
  if (loreRevisionHistoryEntries.match(action)) {
    const { entries } = action.payload;
    const state = getState();
    const listed = entries.filter((entry) =>
      isRepositoryListed(state, entry.metadata.repositoryId)
    );
    if (listed.length === entries.length) return action;
    if (listed.length === 0) return null;
    return { ...action, payload: { ...action.payload, entries: listed } };
  }
  return action;
}

// Slices keyed by repository id only grow; this drops what nothing can read
// again: a removed repository's state, late Lore events for it, and the
// revision histories of branches that no longer exist.
export const repositoryStatePruneMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) => (next) => (action) => {
    const passed = withoutUnlistedRepositories(
      storeApi.getState,
      action as UnknownAction
    );
    if (!passed) return undefined;
    action = passed;

    if (removeRepository.match(action)) {
      const removedId =
        storeApi.getState().repositories.list[action.payload]?.id;
      const result = next(action);
      if (removedId && !isRepositoryListed(storeApi.getState(), removedId)) {
        storeApi.dispatch(repositoryStateRemoved({ repositoryId: removedId }));
      }
      return result;
    }

    const result = next(action);

    if (
      loreRevisionHistoryEntries.match(action) ||
      revisionBucketsPruned.match(action) ||
      repositoryStateRemoved.match(action)
    ) {
      releaseEvictedRevisionSelectors(storeApi.getState());
    }

    if (!activeRevisionsBranchChanged.match(action)) {
      const state = storeApi.getState();
      const repositoryId = lastLoadedRepositorySelector(state)?.id;
      const branchId = revisionsHistorySelectedBranchIdSelector(state);
      const active = state.revisions.activeRevisionsBranch;
      const nextActive =
        repositoryId && branchId ? { repositoryId, branchId } : null;
      if (
        active?.repositoryId !== nextActive?.repositoryId ||
        active?.branchId !== nextActive?.branchId
      ) {
        storeApi.dispatch(activeRevisionsBranchChanged(nextActive));
      }
    }

    if (loreBranchList.fulfilled.match(action)) {
      const { repositoryId } = action.meta.arg;
      const state = storeApi.getState();
      const branches = state.branches.list[repositoryId];
      const archived = state.archivedBranches.list[repositoryId];
      // Only a finished listing of every location says what is gone.
      if (!branches || branches.isListingBranches || !archived) return result;
      const keep = new Set([
        ...Object.keys(branches.local),
        ...Object.keys(branches.remote),
        ...Object.keys(archived),
      ]);
      const selected = state.revisions.selectedRevisionsBranchId;
      if (selected) keep.add(selected);
      const current = state.branches.selectedBranchId;
      if (current) keep.add(current);
      let hasStaleBucket = false;
      forEachBranchRevisions(state.revisions.list[repositoryId], (id) => {
        if (!keep.has(id)) hasStaleBucket = true;
      });
      if (hasStaleBucket) {
        storeApi.dispatch(
          revisionBucketsPruned({ repositoryId, keepBranchIds: [...keep] })
        );
      }
    }

    return result;
  };
