// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";

import { lastLoadedRepositoryStatusFilesSelector } from "./lastLoadedRepositorySelector";

export const lastLoadedRepositoryHasConflictsSelector = createSelector(
  [lastLoadedRepositoryStatusFilesSelector],
  (statusFiles) => {
    if (!statusFiles) return false;
    return getStatusFilesSummary(statusFiles).hasConflict;
  }
);
