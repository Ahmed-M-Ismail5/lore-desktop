// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import { ConflictResolutionSide } from "@shared/conflicts";

import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "./lastLoadedRepositorySelector";

import type { RootState } from "../store";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

export interface RepositoryStatusFileIndexes {
  stagedPathsSet: Set<string>;
  resolvedConflictPathsSet: Set<string>;
  unresolvedConflictPathsSet: Set<string>;
  directoryStagingMap: Record<string, boolean>;
  statusByPath: Record<string, LoreRepositoryStatusFileEventData>;
}

// A file replaced by a same-named folder (or the reverse) is reported as a
// delete and an add at one path; the delete must not displace the add. A
// conflict entry wins regardless, so a delete/modify conflict stays resolvable.
const replacesIndexedStatus = (
  existing: LoreRepositoryStatusFileEventData,
  next: LoreRepositoryStatusFileEventData
): boolean => {
  if (next.flagConflict) return true;
  if (existing.flagConflict) return false;
  return (
    existing.action === LoreFileAction.DELETE ||
    next.action !== LoreFileAction.DELETE
  );
};

// Pluck inputs (not the full repo) so scanState/scanScopePath flips don't
// invalidate this selector's memo or the heavy downstream file-tree selector.
// Immer's structural sharing keeps statusFiles + id stable across flips.
export const selectLastLoadedRepositoryStatusFileIndexes = createSelector(
  [
    lastLoadedRepositoryStatusFilesSelector,
    lastLoadedRepositoryIdSelector,
    (state: RootState) => state.submitFlow.conflictResolutions,
    (state: RootState) => state.submitFlow.optimisticStaging,
  ],
  (
    statusFiles,
    repositoryId,
    conflictResolutions,
    optimisticStaging
  ): RepositoryStatusFileIndexes | null => {
    if (!statusFiles || !repositoryId) return null;

    const repoConflictResolutions =
      conflictResolutions[repositoryId] ?? STABLE_EMPTY_OBJECT;
    const repoOptimisticStaging =
      optimisticStaging[repositoryId] ?? STABLE_EMPTY_OBJECT;

    const stagedPathsSet = new Set<string>();
    const resolvedConflictPathsSet = new Set<string>();
    const unresolvedConflictPathsSet = new Set<string>();
    // Null-prototype: keys are user-controlled file paths and may collide
    // with Object.prototype names (e.g. "__proto__", "toString").
    const statusByPath: Record<string, LoreRepositoryStatusFileEventData> =
      Object.create(null);

    // Single pass to build all lookup structures
    for (const statusFile of statusFiles) {
      const existing = statusByPath[statusFile.path];
      if (!existing || replacesIndexedStatus(existing, statusFile)) {
        statusByPath[statusFile.path] = statusFile;
      }

      // Optimistic overrides take precedence over flagStaged
      const optimisticValue = repoOptimisticStaging[statusFile.path];
      const isStaged =
        optimisticValue !== undefined ? optimisticValue : statusFile.flagStaged;
      if (isStaged) {
        stagedPathsSet.add(statusFile.path);
      }

      if (statusFile.flagConflict) {
        const resolution = repoConflictResolutions[statusFile.path];
        const isResolvedInMemory = !!(
          resolution && resolution !== ConflictResolutionSide.INDETERMINATE
        );
        const isResolved =
          isResolvedInMemory || !statusFile.flagConflictUnresolved;

        if (isResolved) {
          resolvedConflictPathsSet.add(statusFile.path);
        } else {
          unresolvedConflictPathsSet.add(statusFile.path);
        }
      }
    }

    // Bottom-up: count total and staged descendants per directory in one pass
    // over files, then derive the boolean. O(files × depth) instead of
    // O(dirs × files).
    const dirTotal: Record<string, number> = Object.create(null);
    const dirStaged: Record<string, number> = Object.create(null);

    for (const statusFile of statusFiles) {
      const parts = statusFile.path.split("/");
      if (parts.length <= 1) continue;
      const isStaged = stagedPathsSet.has(statusFile.path);
      let path = "";
      for (let i = 0; i < parts.length - 1; i++) {
        path = path ? `${path}/${parts[i]}` : parts[i];
        dirTotal[path] = (dirTotal[path] ?? 0) + 1;
        if (isStaged) {
          dirStaged[path] = (dirStaged[path] ?? 0) + 1;
        }
      }
    }

    const directoryStagingMap: Record<string, boolean> = Object.create(null);
    for (const dirPath in dirTotal) {
      directoryStagingMap[dirPath] =
        dirTotal[dirPath] === (dirStaged[dirPath] ?? 0);
    }

    return {
      stagedPathsSet,
      resolvedConflictPathsSet,
      unresolvedConflictPathsSet,
      directoryStagingMap,
      statusByPath,
    };
  }
);
