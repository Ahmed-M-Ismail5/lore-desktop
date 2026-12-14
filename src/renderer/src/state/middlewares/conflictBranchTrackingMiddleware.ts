// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";

import { loreBranchInfoLookup } from "../actions/loreBranchInfoLookup";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { setMergingFromBranchName } from "../slices/branchesSlice";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../store";

const ZERO_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Middleware that tracks the source branch when conflicts are detected.
 *
 * When a merge creates conflicts (either from UI or CLI), this middleware:
 * 1. Detects conflicts via flagConflict on status files
 * 2. Checks if revisionMerged is present (non-zero)
 * 3. Looks up the branch name using revisionMergedParentBranch
 * 4. Stores it in branchesSlice.mergingFromBranchName for display
 */
export const conflictBranchTrackingMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  return (next) => (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    next(action);

    if (loreLoadRepository.fulfilled.match(action)) {
      const repository = action.payload as SliceRepository;
      const repositoryId = repository.id;

      const hasConflicts = getStatusFilesSummary(
        repository.statusFiles
      ).hasConflict;

      if (!hasConflicts) {
        return;
      }

      const revisionMerged = repository.statusRevision.revisionMerged;

      if (!revisionMerged || revisionMerged === ZERO_HASH) {
        return;
      }

      const state = storeApi.getState();
      // No list yet (fresh clone in conflict) still allows the lookup below.
      const branches = state.branches.list[repositoryId] ?? {
        local: {},
        remote: {},
      };

      const branchId = repository.statusRevision.revisionMergedParentBranch;

      let branchName: string | undefined;

      if (branchId && branchId !== ZERO_HASH) {
        const localBranch = Object.values(branches.local || {}).find(
          (b) => b.id === branchId
        );
        if (localBranch) {
          branchName = localBranch.name;
        } else {
          const remoteBranch = Object.values(branches.remote || {}).find(
            (b) => b.id === branchId
          );
          if (remoteBranch) {
            branchName = remoteBranch.name;
          }
        }
      }

      // Fallback: Search for branch whose latest revision matches revisionMerged
      if (!branchName) {
        const localBranchByRevision = Object.values(branches.local || {}).find(
          (b) => b.latest === revisionMerged
        );
        if (localBranchByRevision) {
          branchName = localBranchByRevision.name;
        } else {
          const remoteBranchByRevision = Object.values(
            branches.remote || {}
          ).find((b) => b.latest === revisionMerged);
          if (remoteBranchByRevision) {
            branchName = remoteBranchByRevision.name;
          }
        }
      }

      // Neither listing holds it (e.g. Remote is off): resolve it by id once.
      // The repeated loads of a conflicted repo must not re-ask the server.
      if (!branchName && branchId && branchId !== ZERO_HASH) {
        const lookedUp = state.branches.lookedUp?.[repositoryId];
        if (lookedUp?.[branchId]) {
          branchName = lookedUp[branchId].name;
        } else if (!lookedUp || !Object.hasOwn(lookedUp, branchId)) {
          void storeApi
            .dispatch(
              loreBranchInfoLookup({
                repositoryId,
                path: repository.repositoryPath,
                branch: branchId,
              })
            )
            .then((result) => {
              if (!loreBranchInfoLookup.fulfilled.match(result)) return;
              const latest = storeApi.getState();
              const loaded = lastLoadedRepositorySelector(latest);
              // The merge may have been aborted or the repo switched meanwhile.
              const stillMerging =
                loaded?.id === repositoryId &&
                loaded.statusRevision.revisionMergedParentBranch === branchId &&
                getStatusFilesSummary(loaded.statusFiles).hasConflict;
              if (
                stillMerging &&
                result.payload &&
                latest.branches.mergingFromBranchName !== result.payload.name
              ) {
                storeApi.dispatch(
                  setMergingFromBranchName(result.payload.name)
                );
              }
            });
        }
      }

      // Only dispatch if branch name changed
      if (branchName && state.branches.mergingFromBranchName !== branchName) {
        storeApi.dispatch(setMergingFromBranchName(branchName));
      }
    }
  };
};
