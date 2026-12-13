// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isAnyOf, type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";

import { filesTreeAddToIgnore } from "../actions/filesTreeAddToIgnore";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { isLoadOfOpenRepository } from "../selectors/isLoadOfOpenRepository";
import {
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
} from "../selectors/lastLoadedRepositorySelector";

import type { AppDispatch, RootState } from "../store";

// One-way bridge: pushes the loaded repo's SDK-reported ignore and
// view-excluded paths into the main-process watcher's exclude set. Fires on
// load (fresh or refresh), scan (user edited .loreignore + rescanned), and
// add-to-ignore (so the newly ignored path stops churning the watcher before
// the next scan).
export const watcherExcludeMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  return (next) => (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    const result = next(action);

    if (
      isAnyOf(
        loreLoadRepository.fulfilled.match,
        loreRepositoryScan.fulfilled.match,
        filesTreeAddToIgnore.fulfilled.match
      )(action)
    ) {
      // A load of another repository (import, clone) would overwrite the open
      // one's excludes with the same, open-repository paths read below.
      if (
        loreLoadRepository.fulfilled.match(action) &&
        !isLoadOfOpenRepository(
          storeApi.getState(),
          action as ReturnType<typeof loreLoadRepository.fulfilled>
        )
      ) {
        return result;
      }

      const state = storeApi.getState();
      const ignoredPaths = lastLoadedRepositoryIgnoredPathsSelector(state);
      const outOfViewPaths = lastLoadedRepositoryOutOfViewPathsSelector(state);
      void window.api.setRepositoryExcludedPaths([
        ...ignoredPaths,
        ...outOfViewPaths,
      ]);
    }

    return result;
  };
};
