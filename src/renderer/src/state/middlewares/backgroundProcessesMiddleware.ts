// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  type Middleware,
  type MiddlewareAPI,
  type Action,
} from "@reduxjs/toolkit";
import { initialCloneProgress } from "@renderer/utils/operationProgress";
import { initialSyncProgress } from "@renderer/utils/syncProgress";
import {
  isLocalModificationsError,
  isUefnUnsupportedError,
} from "@shared/loreErrors";

import { addAlertBanner } from "../slices/alertBannersSlice";
import {
  addBackgroundProcess,
  dropLingeringBackgroundProcess,
  ProcessStatus,
  removeBackgroundProcess,
  revealBackgroundProcess,
} from "../slices/backgroundProcessesSlice";

import type { AppDispatch, RootState } from "../store";
import type { SyncProgress } from "@renderer/utils/syncProgress";

const ERROR_DISPLAY_DURATION = 5000;

// Deferred rows (showDeferredProgress) appear only after this long, so fast
// operations such as a local revisions page never flash a toast.
export const DEFERRED_ROW_DELAY_MS = 750;

// Revisions load page by page; holding a finished row this long lets the next
// page take it over instead of the toast blinking.
export const ROW_LINGER_MS = 500;
const LINGERING_TYPES = new Set(["lore/revisionHistory"]);

// The only thunks a deliberate cancel (Stop button, navigation, branch/repo
// switch) ever aborts — all reads, mirroring isCancellable's routing. Writes
// are structurally uncancellable: an AbortError on one would mean the client
// gave up while the SDK kept running the write, so it must surface as FAILED,
// not be silently reported as cancelled.
const CANCELLED_AS_SUPERSEDED_TYPES = new Set([
  "lore/repositoryClone",
  "lore/repositoryScan",
  "lore/branchList",
  "lore/revisionHistory",
  // Superseded by a newer load of another repository (latestRequestId guard)
  // - deliberate supersession, not a failure.
  "lore/loadRepository",
]);

// Thunks that stream a phase and percentage into their own row (see
// createSyncProgressReporter). Seeded at /pending so the bar is labelled from
// the first frame, and so the slice knows the row can't be shared.
const seededProgressByType: Record<string, SyncProgress> = {
  "lore/branchSwitch": initialSyncProgress,
  "lore/revisionSync": initialSyncProgress,
  "lore/repositoryClone": initialCloneProgress,
};

// Stream their own progress too, but start as the plain indeterminate bar
// until the first value lands: their first phase is not always the same.
const UNSEEDED_PROGRESS_REPORTING_TYPES = new Set([
  "lore/revisionCommit",
  "lore/branchPush",
  "lore/branchMerge",
  "lore/branchMergeAbort",
  "lore/fileReset",
]);

const messageKeyMap: Record<string, string> = {
  "lore/branchArchive": "branches.toast.archiving",
  "lore/branchMerge": "branches.toast.merging",
  "lore/branchMergeAbort": "branches.toast.abortingMerge",
  "lore/branchPush": "branches.toast.pushing",
  "lore/branchRestore": "branches.toast.restoring",
  "lore/branchSwitch": "branches.toast.switching",
  "lore/branchList": "branches.toast.fetching",
  "lore/fileStage": "filesTree.toast.staging",
  "lore/fileUnstage": "filesTree.toast.unstaging",
  "lore/fileReset": "filesTree.toast.reset",
  "lore/revisionCommit": "revisions.toast.committing",
  "lore/revisionSync": "revisions.toast.syncing",
  "lore/revisionHistory": "revisions.toast.loading",
  "lore/repositoryClone": "clone.toast.cloning",
  "lore/repositoryCreate": "createRepository.toast.creating",
  "lore/repositoryCreateAndLoad": "createRepository.toast.creating",
  "lore/loadRepository": "repositories.toast.importing",
  "lore/repositoryScan": "filesTree.toast.scanning",
};

// Labels that name their subject when the dispatch says what it is, so
// concurrent rows of one operation (several clones) can be told apart.
const getMessage = (
  baseType: string,
  arg: Record<string, unknown> | undefined
): { messageKey?: string; messageParams?: Record<string, string> } => {
  if (
    baseType === "lore/repositoryClone" &&
    typeof arg?.repositoryName === "string"
  ) {
    return {
      messageKey: "clone.toast.cloningRepository",
      messageParams: { repositoryName: arg.repositoryName },
    };
  }
  if (baseType === "lore/branchList" && arg?.location === "remote") {
    return { messageKey: "branches.toast.fetchingRemote" };
  }
  return { messageKey: messageKeyMap[baseType] };
};

type AsyncThunkActionMeta = {
  arg?: Record<string, unknown>;
  requestId: string;
};

interface AsyncThunkAction extends Action<string> {
  payload?: unknown;
  meta: AsyncThunkActionMeta;
  error?: {
    name?: string;
    message?: string;
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isAsyncThunkAction = (action: any): action is AsyncThunkAction => {
  return (
    typeof action.type === "string" &&
    action.meta &&
    typeof action.meta.requestId === "string"
  );
};

export const backgroundProcessesMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const revealTimers: Record<
    string,
    ReturnType<typeof setTimeout>
  > = Object.create(null);
  const clearRevealTimer = (requestId: string) => {
    const timer = revealTimers[requestId];
    if (timer === undefined) return;
    clearTimeout(timer);
    delete revealTimers[requestId];
  };
  // Keyed by row id; rescheduled so a re-lingering row isn't dropped early.
  const lingerTimers: Record<
    string,
    ReturnType<typeof setTimeout>
  > = Object.create(null);
  const settleLingering = (requestId: string) => {
    const row = storeApi
      .getState()
      .backgroundProcesses.processes.find((process) =>
        process.requestIds.includes(requestId)
      );
    storeApi.dispatch(removeBackgroundProcess({ id: requestId, linger: true }));
    if (!row || row.requestIds.length > 1) return;
    const rowId = row.id;
    clearTimeout(lingerTimers[rowId]);
    lingerTimers[rowId] = setTimeout(() => {
      delete lingerTimers[rowId];
      storeApi.dispatch(dropLingeringBackgroundProcess({ rowId }));
    }, ROW_LINGER_MS);
  };

  return (next) => async (unknownAction) => {
    if (!isAsyncThunkAction(unknownAction)) {
      return next(unknownAction);
    }
    const action = unknownAction as AsyncThunkAction;
    if (!action.type.startsWith("lore/")) {
      return next(action);
    }
    const showProgress = action.meta.arg?.showProgress;
    const isDeferred = !showProgress && !!action.meta.arg?.showDeferredProgress;
    if (!showProgress && !isDeferred) {
      return next(action);
    }

    const baseType = action.type.replace(/\/(pending|fulfilled|rejected)$/, "");
    const message = getMessage(baseType, action.meta.arg);
    const { requestId } = action.meta;

    if (action.type.endsWith("/pending")) {
      storeApi.dispatch(
        addBackgroundProcess({
          id: requestId,
          baseType,
          status: ProcessStatus.RUNNING,
          startedAt: Date.now(),
          ...message,
          // Spread, not shared: immer freezes whatever lands in state.
          ...(Object.hasOwn(seededProgressByType, baseType)
            ? { progress: { ...seededProgressByType[baseType] } }
            : {}),
          ...(UNSEEDED_PROGRESS_REPORTING_TYPES.has(baseType)
            ? { reportsProgress: true }
            : {}),
          ...(isDeferred ? { isDeferred: true } : {}),
        })
      );
      if (isDeferred) {
        revealTimers[requestId] = setTimeout(() => {
          delete revealTimers[requestId];
          storeApi.dispatch(revealBackgroundProcess({ id: requestId }));
        }, DEFERRED_ROW_DELAY_MS);
      }
    }

    if (action.type.endsWith("/fulfilled")) {
      clearRevealTimer(requestId);
      if (LINGERING_TYPES.has(baseType)) {
        settleLingering(requestId);
      } else {
        storeApi.dispatch(removeBackgroundProcess({ id: requestId }));
      }
    }
    // Deferred requests had no toast before and their callers handle failure,
    // so they settle silently: no FAILED row, no banner.
    if (action.type.endsWith("/rejected") && isDeferred) {
      clearRevealTimer(requestId);
      storeApi.dispatch(removeBackgroundProcess({ id: requestId }));
    } else if (action.type.endsWith("/rejected")) {
      const errorMessage = action.error?.message ?? "";
      // A cancelled READ is supersession, not failure: no FAILED state, no
      // warning banner. Scoped to the cancellable read thunks so an aborted
      // write can never masquerade as a benign cancellation.
      const isCancelledAbort =
        action.error?.name === "AbortError" &&
        CANCELLED_AS_SUPERSEDED_TYPES.has(baseType);
      // UEFN errors get their own dialog (via uefnDialogMiddleware); skip the
      // FAILED progress indicator and warning banner for them.
      const isUefn = isUefnUnsupportedError(errorMessage);
      // Local-changes failures with parsed blocking files open their own
      // recovery dialog; skip the generic FAILED toast and warning banner.
      const isHandledLocalChanges =
        isLocalModificationsError(errorMessage) &&
        Boolean(storeApi.getState().localChangesDialog?.pending);
      storeApi.dispatch(removeBackgroundProcess({ id: action.meta.requestId }));
      if (!isCancelledAbort && !isUefn && !isHandledLocalChanges) {
        storeApi.dispatch(
          addBackgroundProcess({
            id: action.meta.requestId,
            baseType,
            status: ProcessStatus.FAILED,
            ...message,
            errorMessage,
          })
        );
        setTimeout(() => {
          storeApi.dispatch(
            removeBackgroundProcess({ id: action.meta.requestId })
          );
          storeApi.dispatch(
            addAlertBanner({
              // Keyed by operation + message rather than requestId: concurrent
              // duplicate dispatches (two components fetching the branch list
              // on mount) fail together with the same error, and per-request
              // ids would stack identical banners. The slice dedupes by id.
              id: `${baseType}:${errorMessage}`,
              status: "warning",
              message: errorMessage,
            })
          );
        }, ERROR_DISPLAY_DURATION);
      }
    }

    return next(action);
  };
};
