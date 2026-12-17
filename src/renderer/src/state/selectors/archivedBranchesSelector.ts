// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";

import { branchFilterSelector } from "./branchFilterSelector";
import {
  lastLoadedRepositoryLocalBranchesSelector,
  lastLoadedRepositorySelector,
  lastLoadedRepositoryUsersSelector,
} from "./lastLoadedRepositorySelector";

import type { RootState } from "../store";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { ILoreBranchExtended } from "@renderer/components/BranchListItem";

// Archived-branches selector: returns entries from archivedBranchesSlice for the
// active repo, deduped by id. The slice already keys by id so dedup is defensive.
export const archivedBranchesSelector = createSelector(
  [
    lastLoadedRepositorySelector,
    (state: RootState) => state.archivedBranches.list,
  ],
  (repo, archivedList): LoreBranchListEntryEventData[] => {
    if (!repo?.id) return [];
    const repoArchived = archivedList[repo.id];
    if (!repoArchived) return [];
    return Object.values(repoArchived);
  }
);

export const archivedBranchesLoadedSelector = (state: RootState): boolean => {
  const repo = lastLoadedRepositorySelector(state);
  return !!repo?.id && !!state.archivedBranches.list[repo.id];
};

const noArchivedRows: ILoreBranchExtended[] = [];

// Branches page tombstone rows, minus ids live again (restored or recreated). Tombstones
// are local, so the Remote toggle doesn't apply; none are built while Archived is off.
export const archivedBranchRowsSelector = createSelector(
  [
    archivedBranchesSelector,
    lastLoadedRepositoryLocalBranchesSelector,
    lastLoadedRepositoryUsersSelector,
    (state: RootState) => branchFilterSelector(state).archived,
  ],
  (archived, live, users, showsArchived): ILoreBranchExtended[] => {
    if (!showsArchived || !archived.length) return noArchivedRows;
    return archived
      .filter(
        (branch) =>
          !(live && Object.hasOwn(live, branch.id)) &&
          branch.category !== "personal"
      )
      .map((branch) => ({
        ...branch,
        "creator-username": users?.[branch.creator]?.name,
        isArchived: true,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
);
