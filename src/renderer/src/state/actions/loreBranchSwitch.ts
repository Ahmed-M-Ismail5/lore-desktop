// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { replaceActiveOperation } from "@renderer/observability/activeOperations";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { cancelReadsForBranchSwitch } from "@renderer/utils/cancelReadsForBranchSwitch";
import { nextSyncProgress } from "@renderer/utils/syncProgress";
import { ulid } from "ulid";

import {
  createLocalChangesCollector,
  maybeOpenLocalChangesDialog,
} from "./localChangesCollector";
import { createRowProgressReporter } from "./progressRow";
import {
  suspendConflictFileWrites,
  endConflictWriteSession,
  resumeConflictFileWrites,
} from "../middlewares/conflictFileWriteQueue";
import { repositoryIsLocalOnlySelector } from "../selectors/repositoryIsLocalOnlySelector";

import type { LocalChangesRetryAction } from "../slices/localChangesDialogSlice";
import type { RootState } from "../store";
import type { LoreBranchSwitchArgs } from "@lore-vcs/sdk/types/args";

interface BranchSwitchMetadata {
  repositoryId: string;
}

interface BranchSwitchRequest {
  repositoryPath: string;
  branch: string;
  force?: boolean;
  showProgress?: boolean;
  // See ProgressRowRequest.
  showDeferredProgress?: boolean;
  // From toOperationRef; whoever opened the operation settles it.
  operation?: string;
  localChangesRetryOverride?: LocalChangesRetryAction;
  suppressLocalChangesDialog?: boolean;
}

export const loreBranchSwitch = createAsyncThunk<
  void,
  BranchSwitchRequest & BranchSwitchMetadata,
  { state: RootState }
>(
  "lore/branchSwitch",
  async (
    {
      repositoryPath,
      branch,
      force,
      repositoryId,
      showProgress,
      showDeferredProgress,
      operation: operationRef,
      localChangesRetryOverride,
      suppressLocalChangesDialog,
    },
    { dispatch, getState, requestId }
  ) => {
    const operation = fromOperationRef(operationRef);
    // Only a switch of its own competes for the slot: a sync's nested switch
    // carries the sync's handle.
    if (operation?.kind === "switchBranch") {
      replaceActiveOperation("switchBranch", operation)?.supersededBy(
        operation
      );
    }

    // Switching branches supersedes this repository's in-flight reads and
    // scans: they'd keep streaming the old branch into state the user is
    // leaving while holding queue keys and the repository lock the switch needs.
    cancelReadsForBranchSwitch(getState().repositories.list, repositoryPath);

    // branchSwitch acquires the remote resolving the target; skip it offline for local-only repos.
    const isLocalOnly = repositoryIsLocalOnlySelector(
      getState(),
      repositoryPath
    );

    // The row exists only when asked for. Throttled so a switch does not
    // re-render the toast on every Core tick; phase changes, including the
    // final one, still report at once.
    const progressReporter = createRowProgressReporter(
      dispatch,
      showProgress || showDeferredProgress ? requestId : undefined,
      nextSyncProgress
    );
    const localChanges = createLocalChangesCollector();

    // A conflict save landing after the switch would overwrite the destination
    // branch's file; the checkout path cannot tell the branches apart.
    const inFlightWrites = suspendConflictFileWrites(repositoryId);
    if (inFlightWrites.length) await Promise.all(inFlightWrites);
    let switched = false;
    try {
      await awaitLoreInvoke<LoreBranchSwitchArgs>({
        onEvent: (event) => {
          localChanges.onEvent(event);
          progressReporter?.(event);
        },
        operation,
        // Resolve on COMPLETE, not BRANCH_SWITCH_END: the SDK keeps
        // synchronizing state after BRANCH_SWITCH_END, and fulfilling early let
        // a concurrent status read (dispatched off this thunk's .fulfilled, see
        // refreshRepositoryStatusMiddleware) race that in-flight sync and fail
        // with "Address not found" (ref 22009).
        resolveOnComplete: true,
        args: {
          commandId: ulid(),
          loreLibCall: "branchSwitch",
          repositoryPath,
          loreLibArgs: { branch },
          loreGlobalArgs: { force, ...(isLocalOnly ? { offline: true } : {}) },
          metadata: {
            repositoryId,
          },
        },
      });
      switched = true;
    } catch (error) {
      maybeOpenLocalChangesDialog(
        dispatch,
        error,
        localChanges,
        localChangesRetryOverride ?? {
          kind: "branchSwitch",
          repositoryId,
          repositoryPath,
          branch,
          force,
        },
        showProgress && !suppressLocalChangesDialog
      );
      throw error;
    } finally {
      if (switched) endConflictWriteSession(repositoryId);
      resumeConflictFileWrites(repositoryId);
    }
  },
  {
    condition: (_request, { getState }) =>
      !getState().branches.isSwitchingBranch,
  }
);
