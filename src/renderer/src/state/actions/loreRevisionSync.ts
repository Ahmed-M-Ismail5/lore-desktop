// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { createSyncProgressReporter } from "@renderer/utils/syncProgress";
import { ulid } from "ulid";

import {
  createLocalChangesCollector,
  maybeOpenLocalChangesDialog,
} from "./localChangesCollector";
import { loreBranchSwitch } from "./loreBranchSwitch";
import {
  isRevisionSyncBranchUnreachable,
  revisionSyncSwitchBranchName,
} from "./revisionSyncSwitchBranch";
import { repositoryIsLocalOnlySelector } from "../selectors/repositoryIsLocalOnlySelector";
import { setBackgroundProcessProgress } from "../slices/backgroundProcessesSlice";

import type { RootState } from "../store";
import type { LoreRevisionSyncArgs } from "@lore-vcs/sdk/types/args";

export interface RevisionSyncMetadata {
  repositoryId: string;
}

type LoreRevisionSyncRequest = Omit<LoreRevisionSyncArgs, "view"> & {
  repositoryPath: string;
  repositoryId?: string;
  revision?: string;
  branchId?: string;
  force?: boolean;
  reset?: boolean;
  showProgress?: boolean;
  // View-filter pathspec lines (see serializeViewFilterSelections). Omit to
  // leave the view untouched; pass [] to explicitly clear it to Everything
  // (zero rules) — the two are not the same. Main turns these into `view`
  // via writeViewFile and strips any renderer-supplied `view` regardless.
  viewRules?: readonly string[];
  // From toOperationRef; whoever opened the operation settles it.
  operation?: string;
};

export const loreRevisionSync = createAsyncThunk<
  void,
  LoreRevisionSyncRequest & RevisionSyncMetadata,
  { state: RootState }
>(
  "lore/revisionSync",
  async (
    {
      repositoryPath,
      repositoryId,
      revision,
      branchId,
      force,
      reset,
      viewRules,
      showProgress,
      operation,
    },
    { dispatch, getState, requestId }
  ) => {
    const state = getState();
    if (isRevisionSyncBranchUnreachable(state, repositoryId, branchId)) {
      throw new Error(
        `Cannot sync to revision: branch ${branchId} is not in the branch list`
      );
    }

    const syncRetry = {
      kind: "sync" as const,
      repositoryId,
      repositoryPath,
      revision,
      branchId,
      force,
      reset,
      viewRules: viewRules ? [...viewRules] : undefined,
    };

    // A revision on another branch: forced switch to that branch first.
    const switchBranchName = revisionSyncSwitchBranchName(
      state,
      repositoryId,
      branchId
    );
    if (switchBranchName && repositoryId) {
      await dispatch(
        loreBranchSwitch({
          repositoryPath,
          repositoryId,
          branch: switchBranchName,
          force: true,
          showProgress: true,
          operation,
          localChangesRetryOverride: showProgress ? syncRetry : undefined,
          suppressLocalChangesDialog: !showProgress,
        })
      ).unwrap();
    }

    // revisionSync acquires the remote resolving the target; skip it offline for local-only repos.
    const isLocalOnly = repositoryIsLocalOnlySelector(
      getState(),
      repositoryPath
    );

    const progressReporter = showProgress
      ? createSyncProgressReporter((progress) =>
          dispatch(setBackgroundProcessProgress({ id: requestId, progress }))
        )
      : undefined;
    const localChanges = createLocalChangesCollector();

    try {
      await awaitLoreInvoke<LoreRevisionSyncArgs>({
        // Reported against this thunk's own requestId, so the switch above keeps
        // its own toast row and progress rather than sharing this one.
        onEvent: (event) => {
          localChanges.onEvent(event);
          progressReporter?.(event);
        },
        operation: fromOperationRef(operation),
        args: {
          commandId: ulid(),
          loreLibCall: "revisionSync",
          repositoryPath: repositoryPath,
          loreLibArgs: {
            revision,
            reset,
          },
          viewRules,
          loreGlobalArgs: { force, ...(isLocalOnly ? { offline: true } : {}) },
          metadata: {
            repositoryId,
          },
        },
        errorFallback: "Error during revision sync",
      });
    } catch (error) {
      maybeOpenLocalChangesDialog(
        dispatch,
        error,
        localChanges,
        syncRetry,
        showProgress
      );
      throw error;
    }
  }
);
