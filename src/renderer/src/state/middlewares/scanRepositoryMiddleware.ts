// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { openOperation } from "@renderer/observability/operation";
import {
  fromOperationRef,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import {
  scansStartedCount,
  trackRunningScan,
} from "@renderer/utils/runningScans";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import { SCAN_AUTO_THRESHOLD } from "@shared/scan";

import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRepositoryCount } from "../actions/loreRepositoryCount";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { isLoadOfOpenRepository } from "../selectors/isLoadOfOpenRepository";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import {
  setRepositoryFileCount,
  setRepositoryScanState,
} from "../slices/repositoriesSlice";

import type { ScanReason } from "../actions/loreRepositoryScan";
import type { AppDispatch, RootState } from "../store";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";
import type { OperationHandle } from "@renderer/observability/operation";

// Decides between auto-scan and the "Scan now" banner after a repo loads.
// The tracked-tree count runs once per repo and is persisted as fileCount;
// subsequent loads skip the count. Repos over SCAN_AUTO_THRESHOLD only scan
// when the user clicks "Scan now"; smaller repos auto-scan as before.
export const scanRepositoryMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  // A refresh load settles its operation before its fulfilled action, which
  // drops the ref, so the handle is captured while the load is pending.
  const loadOperations: Record<string, OperationHandle> = Object.create(null);

  // Tracked here, not via scanState: a load settling mid-count overwrites it.
  // The value is the scan total when the count began.
  const countingRepositories: Record<string, number> = Object.create(null);
  const endScanTracking: Record<string, () => void> = Object.create(null);

  return (next) => async (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    next(action);

    // Ends only after the reducer stored the result: a waiting scan that
    // started earlier would take over scanCommandId and drop that result.
    if (loreRepositoryScan.pending.match(action)) {
      endScanTracking[action.meta.requestId] = trackRunningScan(
        action.meta.arg.repositoryPath
      );
      return;
    }
    if (
      loreRepositoryScan.fulfilled.match(action) ||
      loreRepositoryScan.rejected.match(action)
    ) {
      endScanTracking[action.meta.requestId]?.();
      delete endScanTracking[action.meta.requestId];
      return;
    }

    if (loreLoadRepository.pending.match(action)) {
      const pending = action as ReturnType<typeof loreLoadRepository.pending>;
      const operation = fromOperationRef(pending.meta.arg.operation);
      if (operation) loadOperations[pending.meta.requestId] = operation;
      return;
    }
    if (loreLoadRepository.rejected.match(action)) {
      const rejected = action as ReturnType<typeof loreLoadRepository.rejected>;
      delete loadOperations[rejected.meta.requestId];
      return;
    }

    if (!loreLoadRepository.fulfilled.match(action)) {
      return;
    }

    const fulfilled = action as ReturnType<typeof loreLoadRepository.fulfilled>;
    const loadOperation =
      loadOperations[fulfilled.meta.requestId] ??
      fromOperationRef(fulfilled.meta.arg.operation);
    delete loadOperations[fulfilled.meta.requestId];

    // A load of another repository (import, clone) would count or scan the
    // open one: lastLoadedRepository still resolves to it.
    if (!isLoadOfOpenRepository(storeApi.getState(), fulfilled)) {
      return;
    }

    // Read from the store rather than action.payload — payload's type is
    // erased by the middleware's generic action cast.
    const repository = lastLoadedRepositorySelector(storeApi.getState());
    const repositoryPath = repository?.repositoryPath;
    const repositoryId = repository?.id;
    if (!repositoryPath || !repositoryId) {
      return;
    }

    // Opened only once a count or scan is dispatched. The scan inherits the
    // trigger of the load that caused it, and falls back to "user" when there's
    // no load operation.
    let refresh: OperationHandle | undefined;
    const refreshOperation = (): OperationHandle => {
      refresh ??= openOperation(
        "backgroundRefresh",
        loadOperation?.trigger ?? "user",
        {
          cause: loadOperation,
        }
      );
      return refresh;
    };
    const dispatchScan = (reason: ScanReason): void => {
      const operation = refreshOperation();
      const scan = storeApi.dispatch(
        loreRepositoryScan({
          reason,
          repositoryPath,
          repositoryId,
          operation: toOperationRef(operation),
        })
      );
      // Promise.resolve: a mocked dispatch may return a plain action.
      void Promise.resolve(scan).then(
        (result) => operation.settle(scanOutcome(result)),
        () => operation.settle("error")
      );
    };

    // Gate ONLY the FS scan during conflict: loreRepositoryScan overwrites
    // statusFiles and reconciliation strips flagConflict, losing it on reopen.
    // Counting and large-repo classification below must still run — they never
    // touch statusFiles (loreRepositoryCount reads counts only), so a first
    // open with conflicts still gets counted and marked large as before.
    const hasConflict = getStatusFilesSummary(
      repository.statusFiles
    ).hasConflict;

    // Fresh open passes no statusArgs; refresh reloads pass statusArgs.
    const isFreshOpen = !fulfilled.meta.arg.statusArgs;
    // A new scan would take over scanCommandId and discard the running one's
    // result; edits made meanwhile reach the file watcher, whose refresh keeps
    // checkDirty.
    const scanInFlight = repository.scanCommandId !== undefined;

    // Known fileCount from a previous load: skip counting. The threshold check
    // is an if/else so the auto-scan dispatch lives strictly inside the
    // small-repo branch — a big repo can never reach it.
    if (repository.fileCount !== undefined) {
      if (repository.fileCount > SCAN_AUTO_THRESHOLD) {
        // Big repo: never auto-scan. A refresh load (e.g. after a
        // revert/stage/commit) carries the prior "scanned" state forward in the
        // slice. Don't re-gate it back to "unscanned" — that would resurface the
        // "hasn't been scanned yet" banner even though we already scanned. Only
        // show the banner when the repo hasn't been scanned in this session.
        if (!scanInFlight && repository.scanState !== "scanned") {
          storeApi.dispatch(
            setRepositoryScanState({ repositoryPath, scanState: "unscanned" })
          );
        }
      } else if (
        !hasConflict &&
        !scanInFlight &&
        (isFreshOpen || repository.scanState !== "scanned")
      ) {
        // Small repo: scan on a fresh open to pick up edits/new files made while
        // the repo was closed. Refresh reloads skip (already "scanned") so the
        // commit button doesn't flip off mid-flow; the file watcher's checkDirty
        // refresh covers live edits.
        // Skipped while a conflict is present (scan would strip flagConflict);
        // a later conflict-free open picks up the auto-scan.
        dispatchScan(
          isFreshOpen
            ? "repository-open"
            : `repository-refresh (was ${repository.scanState ?? "unset"})`
        );
      }
      return;
    }

    // First time for this repo: count, then decide. "counting" drives the
    // "checking repository size" banner while the count is in flight.
    const runningCountStartedWith = countingRepositories[repositoryPath];
    if (runningCountStartedWith !== undefined) {
      // A load resets scanState; restore "counting" unless a scan has taken over.
      if (scansStartedCount(repositoryPath) === runningCountStartedWith) {
        storeApi.dispatch(
          setRepositoryScanState({ repositoryPath, scanState: "counting" })
        );
      }
      return;
    }
    const scansBeforeCount = scansStartedCount(repositoryPath);
    countingRepositories[repositoryPath] = scansBeforeCount;
    storeApi.dispatch(
      setRepositoryScanState({ repositoryPath, scanState: "counting" })
    );

    const countOperation = refreshOperation();
    let count: number;
    try {
      const result = await storeApi
        .dispatch(
          loreRepositoryCount({
            repositoryPath,
            repositoryId,
            operation: toOperationRef(countOperation),
          })
        )
        .unwrap();
      count = result.files;

      // Persist so future loads skip the count.
      storeApi.dispatch(
        setRepositoryFileCount({ repositoryPath, fileCount: count })
      );

      console.log(
        `[scan] repository ${repositoryId} count: ${result.files} files, ` +
          `${result.directories} directories ` +
          `(threshold ${SCAN_AUTO_THRESHOLD}; ` +
          `${count > SCAN_AUTO_THRESHOLD ? "manual scan" : "auto-scan"})`
      );
    } catch {
      // Count failed: fall back to "unscanned" so the user can still opt in.
      storeApi.dispatch(
        setRepositoryScanState({ repositoryPath, scanState: "unscanned" })
      );
      countOperation.settle("error");
      return;
    } finally {
      delete countingRepositories[repositoryPath];
    }

    // A scan running before or started during the count (even one that has
    // finished) owns scanState; auto-scanning now would discard its result.
    if (
      scanInFlight ||
      scansStartedCount(repositoryPath) !== scansBeforeCount
    ) {
      countOperation.settle("ok");
      return;
    }

    if (count > SCAN_AUTO_THRESHOLD) {
      // Big repo: never auto-scan, surface the "Scan now" banner instead.
      storeApi.dispatch(
        setRepositoryScanState({ repositoryPath, scanState: "unscanned" })
      );
      countOperation.settle("ok");
    } else if (!hasConflict) {
      // Small repo: auto-scan unless a conflict is present (scan would strip
      // flagConflict); a later conflict-free open picks up the auto-scan.
      dispatchScan("after-count");
    } else {
      countOperation.settle("ok");
    }
  };
};

// A cancelled scan rejects with an AbortError (loreRepositoryScan).
function scanOutcome(result: unknown): "ok" | "error" | "cancelled" {
  const settled = result as {
    meta?: { requestStatus?: unknown };
    error?: { name?: unknown };
  } | null;
  if (settled?.meta?.requestStatus !== "rejected") return "ok";
  return settled.error?.name === "AbortError" ? "cancelled" : "error";
}
