// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import {
  awaitLoreInvoke,
  createAbortError,
  isCancellation,
} from "@renderer/utils/awaitLoreInvoke";
import { runProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import {
  initialCloneProgress,
  nextCloneProgress,
} from "@renderer/utils/operationProgress";
import { registerProgressRowCancel } from "@renderer/utils/progressRowCancel";
import { isTransientConnectionError } from "@shared/loreErrors";
import { ulid } from "ulid";

import { ensureAuthenticated } from "./ensureAuthenticated";
import { createRowProgressReporter, progressRowIdFor } from "./progressRow";
import { setBackgroundProcessProgress } from "../slices/backgroundProcessesSlice";

import type { AppDispatch } from "../store";
import type { LoreRepositoryCloneArgs } from "@lore-vcs/sdk/types/args";

interface RepositoryCloneRequest {
  // Display name for the toast and the in-flight row; defaults to the folder name.
  repositoryName?: string;
  repositoryUrl: string;
  serverUrl: string;
  localPath: string;
  // View-filter pathspec lines (see serializeViewFilterSelections); omit or
  // pass [] to clone everything. Main turns these into `view` via
  // writeViewFile and strips any renderer-supplied `view` regardless.
  viewRules?: readonly string[];
  // Clones the revision tree without file content, to preview folders before materializing a view filter.
  bare?: boolean;
  // Branch name, `<branch>@latest`/`[branch]@<number>`, or a full revision
  // hash; omit for the default branch's tip ("Start from" in Advanced).
  revision?: string;
  showProgress?: boolean;
}

// The SDK has no resume: a dropped clone restarts from scratch. Bound the
// retries so an unreachable server still surfaces an error.
const MAX_CLONE_ATTEMPTS = 3;
const CLONE_RETRY_BACKOFF_MS = [5_000, 15_000];

// Resolves early on abort so a cancel during backoff doesn't wait it out.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true })
  );
}

export const loreRepositoryClone = createAsyncThunk<
  void,
  RepositoryCloneRequest,
  { dispatch: AppDispatch }
>(
  "lore/repositoryClone",
  async (
    {
      repositoryUrl,
      serverUrl,
      localPath,
      viewRules,
      bare,
      revision,
      showProgress,
    },
    { dispatch, signal: thunkSignal, requestId }
  ) => {
    // The row's Cancel aborts the request like an abort of the thunk itself,
    // including during a retry's backoff, when no Lore command is running.
    const rowId = progressRowIdFor({ showProgress }, requestId);
    const cancelController = new AbortController();
    const { signal } = cancelController;
    const abortClone = () => cancelController.abort();
    if (thunkSignal.aborted) abortClone();
    thunkSignal.addEventListener("abort", abortClone, { once: true });
    const releaseRowCancel = rowId
      ? registerProgressRowCancel(rowId, abortClone)
      : undefined;
    async function cloneWithRetries(): Promise<void> {
      // ensureAuthenticated takes no signal and can wait on a browser login;
      // the row's Cancel must not wait it out.
      await Promise.race([
        ensureAuthenticated(serverUrl),
        untilAborted(signal),
      ]);
      if (signal.aborted) throw createAbortError();

      // Clone runs in a killable worker (main routes repositoryClone there).
      // Abort kills that worker so the native clone actually stops. Each attempt
      // gets its own commandId since a retry is a brand-new invoke; cloneOwner
      // spans them all so main ties cleanup authority to this request alone.
      const cloneOwner = ulid();
      for (let attempt = 1; ; attempt++) {
        const cloneCommandId = ulid();
        const onAbort = () => window.api.loreCancel(cloneCommandId);
        signal.addEventListener("abort", onAbort);
        try {
          if (rowId && attempt > 1) {
            dispatch(
              setBackgroundProcessProgress({
                id: rowId,
                progress: initialCloneProgress,
              })
            );
          }
          await runProgressRowCommand(
            { commandId: cloneCommandId, ownsRow: rowId !== undefined, signal },
            () =>
              awaitLoreInvoke<LoreRepositoryCloneArgs>({
                onEvent: createRowProgressReporter(
                  dispatch,
                  rowId,
                  nextCloneProgress
                ),
                args: {
                  commandId: cloneCommandId,
                  loreLibCall: "repositoryClone",
                  repositoryPath: localPath,
                  loreLibArgs: { repositoryUrl, bare, revision },
                  viewRules,
                  metadata: { cloneOwner },
                },
              })
          );
          return;
        } catch (err) {
          // Detect abort errors from the synthesized errorMessage
          const message = err instanceof Error ? err.message : "Clone failed";
          const aborted =
            signal.aborted || message.toLowerCase().includes("abort");

          // Always remove what this attempt wrote, or the next clone (manual or
          // automatic) fails with "already exists". Not deleteRepository: it
          // refuses a killed-mid-clone directory that isn't a valid repo yet.
          let cleanupError: Error | undefined;
          try {
            await window.api.cleanupPartialClone(localPath, cloneOwner);
          } catch (cleanupErr) {
            cleanupError =
              cleanupErr instanceof Error
                ? cleanupErr
                : new Error("Cleanup failed");
            console.warn(
              "Failed to remove the partial clone directory",
              localPath,
              cleanupError
            );
          }

          // Stop stays offered while cleanup runs; a Stop then is still a cancel.
          if (aborted || signal.aborted) throw createAbortError();

          // Retrying into leftovers would only report a bare "already exists",
          // hiding both errors — surface the pair instead.
          if (cleanupError) {
            throw new Error(
              `${message} (the partial clone at ${localPath} could not be removed: ${cleanupError.message})`
            );
          }

          if (
            !isTransientConnectionError(message) ||
            attempt >= MAX_CLONE_ATTEMPTS
          ) {
            throw err;
          }

          await sleep(
            CLONE_RETRY_BACKOFF_MS[attempt - 1] ??
              CLONE_RETRY_BACKOFF_MS.at(-1)!,
            signal
          );
          if (signal.aborted) throw createAbortError();
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
    }

    try {
      await cloneWithRetries();
    } finally {
      releaseRowCancel?.();
      thunkSignal.removeEventListener("abort", abortClone);
    }
    if (rowId) {
      dispatch(
        setBackgroundProcessProgress({
          id: rowId,
          progress: { phase: "finishing" },
        })
      );
    }

    // forceCheckAuth resolves authless state on first load. Non-activating so a
    // background clone finishing doesn't switch the repo the user is in.
    try {
      await dispatch(
        loreLoadRepository({
          path: localPath,
          forceCheckAuth: true,
          activate: false,
          operation: openRepositoryOperation("user", false),
        })
      ).unwrap();
    } catch (err) {
      // Per-repository ordering can lose this to a newer load of the same
      // path (e.g. the user opening the clone before this read landed) —
      // the clone itself still succeeded, so that's not a clone failure.
      if (!isCancellation(err)) throw err;
    }
  }
);
