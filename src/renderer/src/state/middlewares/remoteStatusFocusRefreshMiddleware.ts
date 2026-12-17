// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";

import { createSessionLoadedRepository } from "./sessionLoadedRepository";
import { loreCheckRepositoryServer } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { repositoryRouteExited } from "../actions/repositoryRouteExited";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type { AppDispatch, RootState } from "../store";

export const REMOTE_STATUS_MAX_AGE_MS = 5 * 60_000;

const isWriteInFlight = (state: RootState): boolean =>
  state.branches.isSwitchingBranch ||
  state.branches.isMergingBranch ||
  state.revisions.isCommitting ||
  state.revisions.isSyncing ||
  (lastLoadedRepositorySelector(state)?.reconcilingCount ?? 0) > 0;

// File-change and post-write status reads use local data only, so they cannot
// notice a signed-out session. A session that only edits, stages and commits
// would never see the signed-out banner; one server check on focus restores it.
export const remoteStatusFocusRefreshMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const sessionLoaded = createSessionLoadedRepository(storeApi.getState);
  const lastServerCheckAt: Record<string, number> = Object.create(null);
  let routeExited = false;
  // Per repository: a check for one the user left must not hold off another.
  const checksPending: Record<string, number> = Object.create(null);

  const checkIfStale = () => {
    const repository = sessionLoaded.current();
    if (
      routeExited ||
      !repository ||
      (checksPending[repository.repositoryPath] ?? 0) > 0 ||
      repository.isLocalOnly ||
      isWriteInFlight(storeApi.getState())
    ) {
      return;
    }
    const { repositoryPath } = repository;
    const lastReadAt = lastServerCheckAt[repositoryPath];
    if (
      lastReadAt !== undefined &&
      Date.now() - lastReadAt < REMOTE_STATUS_MAX_AGE_MS
    ) {
      return;
    }
    // Stamped at dispatch, so a failing server is retried at most once per
    // window rather than on every focus.
    lastServerCheckAt[repositoryPath] = Date.now();
    void storeApi.dispatch(loreCheckRepositoryServer({ path: repositoryPath }));
  };

  const settleCheck = (path: string) => {
    if ((checksPending[path] ?? 0) <= 1) delete checksPending[path];
    else checksPending[path] -= 1;
  };

  window.addEventListener("focus", checkIfStale);

  return (next) => (action) => {
    const result = next(action);
    sessionLoaded.observe(action);
    if (repositoryRouteExited.match(action)) {
      routeExited = true;
    } else if (loreCheckRepositoryServer.pending.match(action)) {
      const { path } = action.meta.arg;
      checksPending[path] = (checksPending[path] ?? 0) + 1;
    } else if (loreCheckRepositoryServer.rejected.match(action)) {
      settleCheck(action.meta.arg.path);
    } else if (loreCheckRepositoryServer.fulfilled.match(action)) {
      const { path, outcome } = action.payload;
      settleCheck(path);
      // Refused before reaching the server; the next focus may try again.
      if (outcome === "refused") delete lastServerCheckAt[path];
      else lastServerCheckAt[path] = Date.now();
    } else if (loreLoadRepository.fulfilled.match(action)) {
      // A remote load succeeds even when the server is unreachable, so it does
      // not count as a server check.
      const { meta } = action as ReturnType<
        typeof loreLoadRepository.fulfilled
      >;
      if (meta.arg.activate !== false) routeExited = false;
    }
    return result;
  };
};
