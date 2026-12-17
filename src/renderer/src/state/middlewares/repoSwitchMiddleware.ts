// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  buildFileBrowserUrl,
  matchRepositoryPath,
} from "@renderer/utils/urlHelpers";
import { push } from "redux-first-history";

import { loreLoadRepository } from "../actions/loreLoadRepository";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { clearAllAlerts } from "../slices/alertBannersSlice";
import { clearAllProcesses } from "../slices/backgroundProcessesSlice";
import { resetConfirmationDialogState } from "../slices/confirmationDialogSlice";
import { resetFilesTree } from "../slices/filesTreeSlice";

import type { AppDispatch, RootState } from "../store";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";

export const repoSwitchMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) =>
  (next) =>
  (unknownAction) => {
    const fulfilledAction = loreLoadRepository.fulfilled.match(unknownAction)
      ? (unknownAction as ReturnType<typeof loreLoadRepository.fulfilled>)
      : null;

    // Skip the reset for non-activating loads (import) so the open repo's
    // processes/alerts/file tree survive.
    const isActivatingLoad =
      fulfilledAction && fulfilledAction.meta.arg.activate !== false;

    const prevRepoHash = isActivatingLoad
      ? storeApi.getState().repositories.lastLoadedRepositoryHash
      : null;

    next(unknownAction);

    if (
      isActivatingLoad &&
      prevRepoHash &&
      prevRepoHash !==
        hashRepositoryPath(fulfilledAction.payload.repositoryPath)
    ) {
      storeApi.dispatch(clearAllProcesses());
      storeApi.dispatch(resetConfirmationDialogState());
      storeApi.dispatch(clearAllAlerts());
      storeApi.dispatch(resetFilesTree());

      // The route still names the previous repository's file; without this the
      // selected path would be resolved against the new repository.
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      const pathname = state.router.location?.pathname;
      if (repository && pathname && matchRepositoryPath(pathname)) {
        storeApi.dispatch(
          push(
            buildFileBrowserUrl(
              repository.id,
              repository.statusRevision.branchName
            )
          )
        );
      }
    }
  };
