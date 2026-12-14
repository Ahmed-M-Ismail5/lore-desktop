// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";
import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";

import { anyRevisionFetchUnconfirmed } from "./anyRevisionFetchUnconfirmed";
import { revisionFetchOutcome } from "./refreshRevisionsMiddleware";
import { isRepositoryWrite } from "./repositoryWriteActions";
import { createSessionLoadedRepository } from "./sessionLoadedRepository";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreMarkDirty } from "../actions/loreMarkDirty";
import { loreRevisionHistory } from "../actions/loreRevisionHistory";
import { repositoryRouteExited } from "../actions/repositoryRouteExited";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import {
  markBranchRevisionsStale,
  pruneStaleBranchRevisions,
} from "../slices/revisionsSlice";

import type { AppDispatch, RootState } from "../store";
import type { RepositoryMetaChange } from "@shared/fs";

// The repo metadata (.lore/.urc) changed on disk without an in-app action that
// triggered it — typically a commit/sync made from the CLI while the same repo
// is open here. Re-read status so committed files stop showing as modified, and
// reload the current branch's revision list so the new revision appears.

// The signal is debounced, so it describes the repository as of up to that long
// ago; the margin covers fs event delivery lag on top of it.
const OWN_WRITE_WINDOW_MS = REPOSITORY_WATCH_DEBOUNCE_MS + 500;

// Optional: an older preload or a test bridge may lack it.
const recordMetaChange = (
  outcome: "received" | "droppedOwnWrite" | "droppedInFlight"
): void => {
  window.api.recordObservability?.({ kind: "metaChange", outcome });
};

const isRefused = (result: PromiseSettledResult<unknown>): boolean =>
  result.status === "rejected"
    ? isWouldBlockError(result.reason)
    : isWouldBlockError((result.value as { error?: unknown } | null)?.error);

// Undefined for a superseded load: supersession already closed the operation.
// Dispatch promises resolve with the final action, so a failure or
// cancellation arrives as a rejected action.
function metaRefreshOutcome(
  load: PromiseSettledResult<unknown>,
  fetches: PromiseSettledResult<unknown>[]
): ReturnType<typeof revisionFetchOutcome> | undefined {
  const fetchOutcome = revisionFetchOutcome(
    fetches.filter((fetch) => !isRefused(fetch))
  );
  // A refusal is no verdict: a real failure beside it still wins.
  const refusedOr = (outcome: typeof fetchOutcome) =>
    outcome === "ok" && fetches.some(isRefused) ? "cancelled" : outcome;
  if (isRefused(load)) return fetchOutcome === "error" ? "error" : "cancelled";
  if (load.status === "rejected") {
    return isCancellation(load.reason) ? "cancelled" : "error";
  }
  if (loreLoadRepository.rejected.match(load.value)) {
    const rejected = load.value as ReturnType<
      typeof loreLoadRepository.rejected
    >;
    if (rejected.payload === "superseded") return undefined;
    return isCancellation(rejected.error) ? "cancelled" : "error";
  }
  return refusedOr(fetchOutcome);
}

const inAppOperationInFlight = (state: RootState): boolean =>
  state.branches.isSwitchingBranch ||
  state.branches.isMergingBranch ||
  state.revisions.isCommitting ||
  state.revisions.isSyncing;

const isCompletedRepoWideRead = (action: unknown): boolean =>
  loreLoadRepository.fulfilled.match(action) &&
  !(action as ReturnType<typeof loreLoadRepository.fulfilled>).meta.arg
    .statusArgs?.paths?.length;

export const repositoryMetaMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const sessionLoaded = createSessionLoadedRepository(storeApi.getState);
  let lastOwnWriteAt = 0;
  // Mark-dirty writes .lore once per chunk but settles once, after the last
  // chunk, so a slow run would outlast the window from its earlier writes.
  let markDirtyRunsInFlight = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryRepositoryPath: string | undefined;

  const dropRetry = (): void => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryRepositoryPath = undefined;
  };

  const activatingLoads = new Set<string>();
  // Only the latest refresh may retry; endLifecycle bumps it too.
  let generation = 0;
  const inFlight = new Set<{ abort?: () => void }>();
  let inFlightPath: string | undefined;
  // lastLoadedRepositoryHash outlives the route and refresh never activates,
  // so only an activating load may resume it.
  let routeExited = false;

  // An aborted load cannot reach activation, so cannot reopen the repo left.
  const endLifecycle = (): void => {
    generation++;
    dropRetry();
    for (const dispatched of inFlight) dispatched.abort?.();
    inFlight.clear();
    inFlightPath = undefined;
  };

  const scheduleRetry = (
    change: RepositoryMetaChange | null,
    repositoryPath: string
  ): void => {
    dropRetry();
    retryRepositoryPath = repositoryPath;
    retryTimer = setTimeout(() => {
      const stillOpen =
        lastLoadedRepositorySelector(storeApi.getState())?.repositoryPath ===
        retryRepositoryPath;
      retryTimer = undefined;
      retryRepositoryPath = undefined;
      if (stillOpen) void refresh(change, true);
    }, REPOSITORY_WATCH_DEBOUNCE_MS);
  };

  const refresh = async (
    change: RepositoryMetaChange | null,
    isRetry: boolean
  ): Promise<void> => {
    if (routeExited) return;
    // Our own writes touch .lore too, and each already drives its own refresh.
    // The in-flight flags below cannot catch them: the signal arrives after the
    // action settled, so it is compared against a timestamp instead. A retry
    // answers a refused read, not a signal, so it skips this.
    if (
      !isRetry &&
      (markDirtyRunsInFlight > 0 ||
        Date.now() - lastOwnWriteAt < OWN_WRITE_WINDOW_MS)
    ) {
      recordMetaChange("droppedOwnWrite");
      return;
    }

    const state = storeApi.getState();
    const repository = sessionLoaded.current();
    const repositoryPath = repository?.repositoryPath;
    if (!repositoryPath) return;

    // An in-app commit/sync/branch-switch/merge already drives its own refresh
    // and writes to .lore as it runs. Skip so we don't race its multi-step work
    // with a redundant read. A retry re-arms instead: the operation refreshes
    // only on success, and may queue behind the external one.
    if (inAppOperationInFlight(state)) {
      recordMetaChange("droppedInFlight");
      if (isRetry) scheduleRetry(change, repositoryPath);
      return;
    }

    // A blocking activating load would supersede ours, leaving no retry.
    if (activatingLoads.size > 0) {
      scheduleRetry(change, repositoryPath);
      return;
    }

    dropRetry();
    const refreshGeneration = ++generation;
    inFlightPath = repositoryPath;
    // Per refresh, so an older one still in flight stays abortable.
    const ownHandles: { abort?: () => void }[] = [];
    const track = <T>(dispatched: T): T => {
      inFlight.add(dispatched as { abort?: () => void });
      ownHandles.push(dispatched as { abort?: () => void });
      return dispatched;
    };

    // One operation for the status load and the history fetch, so the load
    // must not settle it on its own.
    const operation = openOperation("backgroundRefresh", "metaChange", {
      metaKinds: change?.kinds,
    });
    const operationRef = toOperationRef(operation);
    // noBlock: queueing behind an external pull/push would grab the repository
    // between its steps and stall it. The reads use separate workers, so
    // overlapping them would have one refuse the other.
    const load = track(
      storeApi.dispatch(
        loreLoadRepository({
          path: repositoryPath,
          // Must not reopen the repository in main once it is left.
          activate: false,
          background: true,
          noBlock: true,
          statusArgs: { staged: true },
          operation: operationRef,
          operationSettledByCaller: true,
        })
      )
    );

    const repositoryId = repository?.id;
    const branchId = state.branches.selectedBranchId;
    const [loadResult] = await Promise.allSettled([load]);
    // An in-app operation begun during the load cancelled the history reads it
    // found; one started now would escape that and race it.
    const deferred =
      refreshGeneration === generation &&
      inAppOperationInFlight(storeApi.getState());
    if (deferred) recordMetaChange("droppedInFlight");
    let fetchResults: PromiseSettledResult<unknown>[] = [];
    // A refused load is retried whole, history included.
    if (
      repositoryId &&
      branchId &&
      refreshGeneration === generation &&
      !deferred &&
      !isRefused(loadResult)
    ) {
      // A local read starts at the local tip, so on a repo with a server it can't
      // confirm newer server rows; pruning would delete them. Only add rows there.
      const canPrune = repository.isLocalOnly === true;
      if (canPrune) {
        storeApi.dispatch(markBranchRevisionsStale({ repositoryId, branchId }));
      }

      // Local history only: a .lore change is a local event, and a forced remote
      // walk here competed for the repository lock on every signal.
      fetchResults = await Promise.allSettled([
        track(
          storeApi.dispatch(
            loreRevisionHistory({
              globalArgs: { local: true, remote: false, noBlock: true },
              background: true,
              repositoryId,
              branch: branchId,
              path: repositoryPath,
              force: true,
              // Only this branch's own revisions, not parent ancestry.
              onlyBranch: true,
              operation: operationRef,
            })
          )
        ),
      ]);

      if (canPrune && !anyRevisionFetchUnconfirmed(fetchResults)) {
        storeApi.dispatch(
          pruneStaleBranchRevisions({ repositoryId, branchId })
        );
      }
    }

    for (const handle of ownHandles) inFlight.delete(handle);
    if (inFlight.size === 0) inFlightPath = undefined;
    if (refreshGeneration !== generation) {
      operation.settle("cancelled");
      return;
    }
    // The operation refreshes only on success, so keep a retry armed.
    if (deferred) {
      operation.settle("cancelled");
      scheduleRetry(change, repositoryPath);
      return;
    }
    const outcome = metaRefreshOutcome(loadResult, fetchResults);
    if (outcome) operation.settle(outcome);

    // An external operation's last .lore write can come well before it lets go
    // of the repository, with no signal after. Refusals never delay it.
    if (outcome !== "error" && [loadResult, ...fetchResults].some(isRefused)) {
      scheduleRetry(change, repositoryPath);
    }
  };

  window.api.onRepositoryMetaChange(async (change) => {
    recordMetaChange("received");
    await refresh(change, false);
  });

  const trackActivatingLoad = (action: unknown): void => {
    if (loreLoadRepository.pending.match(action)) {
      const { requestId, arg } = (
        action as ReturnType<typeof loreLoadRepository.pending>
      ).meta;
      if (arg.activate !== false && !arg.noBlock) {
        activatingLoads.add(requestId);
        const trackedPath = retryRepositoryPath ?? inFlightPath;
        if (trackedPath !== undefined && arg.path !== trackedPath) {
          endLifecycle();
        }
      }
    } else if (
      loreLoadRepository.fulfilled.match(action) ||
      loreLoadRepository.rejected.match(action)
    ) {
      activatingLoads.delete(
        (action as { meta: { requestId: string } }).meta.requestId
      );
    }
  };

  return (next) => (action) => {
    const result = next(action);
    sessionLoaded.observe(action);
    if (repositoryRouteExited.match(action)) {
      routeExited = true;
      endLifecycle();
    }
    if (
      loreLoadRepository.fulfilled.match(action) &&
      (action as ReturnType<typeof loreLoadRepository.fulfilled>).meta.arg
        .activate !== false
    ) {
      routeExited = false;
    }
    const trackedPath = retryRepositoryPath ?? inFlightPath;
    if (
      trackedPath !== undefined &&
      lastLoadedRepositorySelector(storeApi.getState())?.repositoryPath !==
        trackedPath
    ) {
      endLifecycle();
    }
    trackActivatingLoad(action);
    if (loreMarkDirty.pending.match(action)) markDirtyRunsInFlight++;
    if (
      loreMarkDirty.fulfilled.match(action) ||
      loreMarkDirty.rejected.match(action)
    ) {
      markDirtyRunsInFlight = Math.max(0, markDirtyRunsInFlight - 1);
      lastOwnWriteAt = Date.now();
    }
    // A completed repo-wide read also counts: the signal describes an older
    // state, so it has nothing left to contribute. Scoped reads do not — they
    // refreshed only their own paths.
    if (isRepositoryWrite(action) || isCompletedRepoWideRead(action)) {
      lastOwnWriteAt = Date.now();
    }
    return result;
  };
};
