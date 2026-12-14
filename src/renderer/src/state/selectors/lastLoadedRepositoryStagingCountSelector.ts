// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";

import { lastLoadedRepositoryStatusFilesSelector } from "./lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "./lastLoadedRepositoryStatusFileIndexesSelector";

export const lastLoadedRepositoryStagingCountSelector = createSelector(
  [
    lastLoadedRepositoryStatusFilesSelector,
    selectLastLoadedRepositoryStatusFileIndexes,
  ],
  (statusFiles, lookups) => {
    if (!statusFiles || !lookups) {
      return { staged: 0, total: 0 };
    }

    const total = statusFiles.length;

    const staged = statusFiles.filter((status) => {
      if (lookups.stagedPathsSet.has(status.path)) {
        return true;
      }

      // Resolved conflicts count as staged
      if (status.flagConflict) {
        return lookups.resolvedConflictPathsSet.has(status.path);
      }

      return false;
    }).length;

    return { staged, total };
  }
);
