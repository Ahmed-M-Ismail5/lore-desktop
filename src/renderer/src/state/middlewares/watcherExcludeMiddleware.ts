// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isAnyOf, type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";

import { filesTreeAddToIgnore } from "../actions/filesTreeAddToIgnore";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { repositoryRouteExited } from "../actions/repositoryRouteExited";
import { isLoadOfOpenRepository } from "../selectors/isLoadOfOpenRepository";
import {
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositorySelector,
} from "../selectors/lastLoadedRepositorySelector";

import type { AppDispatch, RootState } from "../store";

const isSameList = (a: readonly string[], b: readonly string[]): boolean =>
  a === b || (a.length === b.length && a.every((path, i) => path === b[i]));

// One-way bridge: pushes the loaded repo's SDK-reported ignore and
// view-excluded paths into the main-process watcher's exclude set. Fires on
// load (fresh or refresh), scan (user edited .loreignore + rescanned), and
// add-to-ignore (so the newly ignored path stops churning the watcher before
// the next scan).
export const watcherExcludeMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  // Main keeps the last set it was sent, so an unchanged one is not re-sent.
  let lastSent: {
    repositoryPath: string | undefined;
    ignoredPaths: readonly string[];
    outOfViewPaths: readonly string[];
  } | null = null;

  return (next) => (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    const result = next(action);

    // Leaving the repo tears the main-process watcher down; a reopen starts
    // with an empty exclude set that must be re-sent.
    if (repositoryRouteExited.match(action)) lastSent = null;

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
      const repositoryPath =
        lastLoadedRepositorySelector(state)?.repositoryPath;
      if (
        lastSent &&
        lastSent.repositoryPath === repositoryPath &&
        isSameList(lastSent.ignoredPaths, ignoredPaths) &&
        isSameList(lastSent.outOfViewPaths, outOfViewPaths)
      ) {
        return result;
      }
      lastSent = { repositoryPath, ignoredPaths, outOfViewPaths };
      const sent = lastSent;
      void Promise.resolve(
        window.api.setRepositoryExcludedPaths([
          ...ignoredPaths,
          ...outOfViewPaths,
        ])
      ).catch(() => {
        if (lastSent === sent) lastSent = null;
      });
    }

    return result;
  };
};
