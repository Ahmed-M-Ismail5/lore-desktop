// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";

import { filesTreeListDirectories } from "./filesTreeListDirectories";
import {
  lastLoadedRepositoryRevisionLocalSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "../selectors/lastLoadedRepositorySelector";
import {
  requiredPathOf,
  selectMissingStagedDirectories,
  selectUnlistedStagedDirectories,
} from "../selectors/missingStagedDirectoriesSelector";
import { setDirectoryListings } from "../slices/filesTreeSlice";

import type { DirectoryListingsResult } from "./filesTreeListDirectories";
import type { RootState } from "../store";

export type StagedDirectoriesResult = DirectoryListingsResult & {
  // Directories still unlisted after this load (failed reads, or folders
  // deleted from disk that can never graft). The caller's load guard settles
  // on this so an unresolvable gap doesn't reload forever.
  stillMissing: string[];
};

// Lists only the changed directories missing from the bucket, so a re-mount
// with everything loaded is an empty delta. Ordering, batching and the
// single-mutation commit live in filesTreeListDirectories.
export const filesTreeListStagedDirectories = createAsyncThunk<
  StagedDirectoriesResult,
  void
>("filesTree/listStagedDirectories", async (_, thunkApi) => {
  const getState = thunkApi.getState as () => RootState;
  const hashId = lastLoadedRepositoryRevisionLocalSelector(getState()) ?? "";
  const missing = selectMissingStagedDirectories(getState());

  // Nothing to list, but the bucket must still be created: the tree reads it
  // and the retry link needs one to drop.
  if (missing.length === 0) {
    thunkApi.dispatch(setDirectoryListings({ hashId, listings: [] }));
    return { failedPaths: [], stillMissing: [] };
  }

  // Truncated listed folders are not re-listed: requiredPaths pages them
  // forward from their loaded offset.
  const paths = selectUnlistedStagedDirectories(getState());

  // unwrap(), not bare await: dispatching a thunk resolves with the action
  // even when it rejected, which would let a total listing failure fulfil
  // this thunk and render the tree with no listings.
  const { failedPaths } = await thunkApi
    .dispatch(
      filesTreeListDirectories({
        hashId,
        paths,
        // Changed files past the first page of their folder must still be listed.
        requiredPaths: (
          lastLoadedRepositoryStatusFilesSelector(getState()) ?? []
        )
          .map(requiredPathOf)
          .filter(Boolean),
      })
    )
    .unwrap();

  return {
    failedPaths,
    stillMissing: selectMissingStagedDirectories(getState()),
  };
});
