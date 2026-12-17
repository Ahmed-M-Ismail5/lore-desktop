// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { openOperation } from "@renderer/observability/operation";
import {
  fromOperationRef,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import {
  isRepositoryRouteExited,
  clearSkippedCheckDirty,
  hasSkippedCheckDirty,
  recordSkippedCheckDirty,
} from "@renderer/utils/repositoryRouteSession";
import { toRepositoryRelativePaths } from "@renderer/utils/toRepositoryRelativePaths";

import {
  isCheckDirtyWrite,
  isRepoWideWrite,
  isScopedWrite,
} from "./repositoryWriteActions";
import { loreCheckRepositoryServer } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { loreRevisionSync } from "../actions/loreRevisionSync";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type { AppDispatch, RootState } from "../store";
import type { OperationHandle } from "@renderer/observability/operation";

export const refreshRepositoryStatusMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  // A commit stages, unstages and resolves on its way to the revision, and each
  // of those reads is superseded by the commit's own repo-wide read. Counted,
  // not a boolean, so overlapping commits can't clear the guard early.
  let commitsInFlight = 0;

  // loreLoadRepository drops a read whose dispatch was superseded by a newer one
  // (its latestRequestId guard). A scoped winner would then never cover what the
  // loser was reading, so once anything else is in flight the refresh has to be
  // repo-wide — only that subsumes a loser of unknown scope.
  let readsInFlight = 0;

  // A write may settle its operation before its terminal action, which drops
  // the ref, so the handle is captured while the write is pending.
  const pendingOperations: Record<string, OperationHandle> =
    Object.create(null);

  return (next) => async (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    next(action);

    const meta = (
      unknownAction as {
        meta?: {
          requestId?: unknown;
          requestStatus?: unknown;
          arg?: { operation?: unknown };
        };
      }
    ).meta;
    let writeOperation: OperationHandle | undefined;
    if (typeof meta?.requestId === "string") {
      if (meta.requestStatus === "pending") {
        const operation = fromOperationRef(meta.arg?.operation);
        if (operation) pendingOperations[meta.requestId] = operation;
      } else {
        writeOperation =
          pendingOperations[meta.requestId] ??
          fromOperationRef(meta.arg?.operation);
        delete pendingOperations[meta.requestId];
      }
    }

    if (loreLoadRepository.pending.match(action)) {
      readsInFlight += 1;
      return;
    }
    if (
      loreLoadRepository.fulfilled.match(action) ||
      loreLoadRepository.rejected.match(action)
    ) {
      readsInFlight = Math.max(0, readsInFlight - 1);
      return;
    }

    if (loreRevisionCommit.pending.match(action)) {
      commitsInFlight += 1;
      return;
    }
    if (
      commitsInFlight > 0 &&
      (loreRevisionCommit.fulfilled.match(action) ||
        loreRevisionCommit.rejected.match(action))
    ) {
      commitsInFlight -= 1;
    }

    // Every refresh below reads local data, so only this check can tell the
    // banners whether the sync reached the server.
    if (
      loreRevisionSync.fulfilled.match(action) ||
      loreRevisionSync.rejected.match(action)
    ) {
      // A sync can settle after a repository switch; checking the newly open
      // repository would credit it with a sync it never ran.
      const syncedPath = action.meta.arg.repositoryPath;
      const activePath = lastLoadedRepositorySelector(
        storeApi.getState()
      )?.repositoryPath;
      if (activePath && syncedPath === activePath) {
        void storeApi.dispatch(loreCheckRepositoryServer({ path: activePath }));
      }
    }

    const isScoped = isScopedWrite(action);
    if (!isScoped && !isRepoWideWrite(action)) return;
    // Also swallows a merge settling mid-commit: the merge gate's release then
    // rides on the commit's own terminal repo-wide read, whose pending
    // registers as a release candidate in branchesSlice.
    if (commitsInFlight > 0) return;

    // A successful view-apply's own revisionSync (viewRules set, even to []
    // for Everything — omitted means an ordinary sync that left the view
    // alone). reconcileAppliedRepositoryView dispatches this same checkDirty
    // refresh itself, once its own rescans settle, so skip it here —
    // dispatching now would race those rescans for the same paths. A
    // rejected sync never reaches reconcileAppliedRepositoryView at all
    // (applyRepositoryView only dispatches it after the sync's own .unwrap()
    // succeeds), so a rejected view-apply still needs this refresh same as
    // any other failed write — it's the only thing left that will flush a
    // watcher batch buffered while isSyncing was true.
    if (
      loreRevisionSync.fulfilled.match(action) &&
      action.meta.arg.viewRules !== undefined
    ) {
      return;
    }

    const repository = lastLoadedRepositorySelector(storeApi.getState());

    if (isRepositoryRouteExited()) {
      if (
        repository?.repositoryPath &&
        (isCheckDirtyWrite(action) || !isScoped)
      ) {
        recordSkippedCheckDirty(repository.repositoryPath);
      }
      return;
    }

    // paths is optional on the SDK arg types; an absent one falls back to a
    // repo-wide read rather than paths:[], which means "check everything".
    // A deferred off-route recheck still pending for this repository rides on
    // this refresh, which would otherwise supersede the layout's queued replay.
    const carriesSkippedCheckDirty =
      !!repository?.repositoryPath &&
      hasSkippedCheckDirty(repository.repositoryPath);

    const scopedPaths =
      isScoped && readsInFlight === 0 && !carriesSkippedCheckDirty
        ? toRepositoryRelativePaths(
            action.meta.arg.repositoryPath,
            action.meta.arg.paths ?? []
          )
        : undefined;

    const needsCheckDirty =
      isCheckDirtyWrite(action) || carriesSkippedCheckDirty;

    // checkDirty re-examines dirty files against disk and clears the now-clean
    // ones, which commit/sync/reset can leave behind. Other writes use a plain
    // read so they don't take the exclusive write lock. After a merge, this
    // read's pending registers it as a merge-gate release candidate in
    // branchesSlice (this middleware runs post-reducer, so the candidate window
    // is already open).
    // Held until a covering checkDirty read fulfills, so a close/reopen that
    // supersedes this read still replays it on the next mount.
    const checkDirtyPath = needsCheckDirty ? repository?.repositoryPath : "";
    if (checkDirtyPath) recordSkippedCheckDirty(checkDirtyPath);
    const refresh = storeApi.dispatch(
      loreLoadRepository({
        path: repository?.repositoryPath || "",
        background: true,
        localStatus: true,
        statusArgs: {
          staged: true,
          ...(needsCheckDirty ? { checkDirty: true } : {}),
          ...(scopedPaths?.length ? { paths: scopedPaths } : {}),
        },
        operation: toOperationRef(
          openOperation("backgroundRefresh", "postWrite", {
            cause: writeOperation,
          })
        ),
      })
    );
    if (checkDirtyPath) {
      refresh
        .unwrap()
        .then(() => clearSkippedCheckDirty(checkDirtyPath))
        .catch(() => undefined);
    }
  };
};
