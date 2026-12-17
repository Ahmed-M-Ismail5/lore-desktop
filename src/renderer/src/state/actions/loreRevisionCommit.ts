// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { nextCommitProgress } from "@renderer/utils/operationProgress";
import { removeTempFiles } from "@renderer/utils/removeTempFiles";
import { ConflictResolutionSide } from "@shared/conflicts";
import { ulid } from "ulid";

import { loreBranchMergeResolve } from "./loreBranchMergeResolve";
import { loreBranchMergeResolveMine } from "./loreBranchMergeResolveMine";
import { loreBranchMergeResolveTheirs } from "./loreBranchMergeResolveTheirs";
import { loreFileStage } from "./loreFileStage";
import { loreFileUnstage } from "./loreFileUnstage";
import { createRowProgressReporter, progressRowIdFor } from "./progressRow";
import { clearEditorDivergence } from "../middlewares/conflictFileWriteQueue";

import type { RootState } from "../store";
import type { LoreRevisionCommitArgs } from "@lore-vcs/sdk/types/args";

export interface RevisionCommitMetadata {
  repositoryId: string;
}

export const loreRevisionCommit = createAsyncThunk<
  void,
  {
    repositoryPath: string;
    message: string;
    showProgress?: boolean;
    // From toOperationRef; whoever opened the operation settles it.
    operation?: string;
  } & RevisionCommitMetadata
>("lore/revisionCommit", async (request, { getState, dispatch, requestId }) => {
  const { repositoryPath, message, repositoryId, operation } = request;
  const handle = fromOperationRef(operation);
  const rowId = progressRowIdFor(request, requestId);
  const state = getState() as RootState;
  const conflictResolutions =
    state.submitFlow.conflictResolutions[repositoryId] ?? {};

  const oursPaths: string[] = [];
  const theirsPaths: string[] = [];
  const manualPaths: string[] = [];

  for (const [relativePath, resolution] of Object.entries(
    conflictResolutions
  )) {
    const absolutePath = `${repositoryPath}/${relativePath}`;

    if (resolution === ConflictResolutionSide.OURS) {
      oursPaths.push(absolutePath);
    } else if (resolution === ConflictResolutionSide.THEIRS) {
      theirsPaths.push(absolutePath);
    } else if (resolution === ConflictResolutionSide.MANUAL) {
      manualPaths.push(absolutePath);
    }
  }

  if (oursPaths.length) {
    await dispatch(
      loreBranchMergeResolveMine({
        repositoryPath,
        paths: oursPaths,
        repositoryId,
        operation,
      })
    ).unwrap();
  }

  if (theirsPaths.length) {
    await dispatch(
      loreBranchMergeResolveTheirs({
        repositoryPath,
        paths: theirsPaths,
        repositoryId,
        operation,
      })
    ).unwrap();
  }

  if (manualPaths.length) {
    await dispatch(
      loreBranchMergeResolve({
        repositoryPath,
        paths: manualPaths,
        repositoryId,
        operation,
      })
    ).unwrap();
  }

  // Clean up temp files for all files with original content backups
  const freshStateForCleanup = getState() as RootState;
  const originalContents =
    freshStateForCleanup.submitFlow.conflictOriginalContents[repositoryId] ??
    {};
  const tempPaths = Object.keys(originalContents);
  // An empty batch makes no IPC call, so it is not recorded as one.
  await (handle && tempPaths.length
    ? handle.ipc("removeTempFile", () => removeTempFiles(tempPaths))
    : removeTempFiles(tempPaths));

  // Re-read state after the awaited merge-resolve dispatches so the
  // stage/unstage reconcile reflects any staging toggles the user made
  // while those operations were in flight.
  const freshState = getState() as RootState;
  const optimisticStaging =
    freshState.submitFlow.optimisticStaging[repositoryId] ?? {};

  if (Object.keys(optimisticStaging).length) {
    const repository =
      freshState.repositories.list[hashRepositoryPath(repositoryPath)];

    const statusByPath: Record<string, boolean> = Object.create(null);
    if (repository) {
      for (const file of repository.statusFiles) {
        statusByPath[file.path] = file.flagStaged;
      }
    }

    const toStagePaths: string[] = [];
    const toUnstagePaths: string[] = [];

    for (const [relativePath, shouldBeStaged] of Object.entries(
      optimisticStaging
    )) {
      if (shouldBeStaged === undefined) continue;

      const currentlyStaged = statusByPath[relativePath] ?? false;

      if (shouldBeStaged && !currentlyStaged) {
        toStagePaths.push(`${repositoryPath}/${relativePath}`);
      } else if (!shouldBeStaged && currentlyStaged) {
        toUnstagePaths.push(`${repositoryPath}/${relativePath}`);
      }
    }

    if (toStagePaths.length) {
      await dispatch(
        loreFileStage({
          repositoryPath,
          repositoryId,
          paths: toStagePaths,
          progressRowId: rowId,
          operation,
        })
      ).unwrap();
    }

    if (toUnstagePaths.length) {
      await dispatch(
        loreFileUnstage({
          repositoryPath,
          repositoryId,
          paths: toUnstagePaths,
          progressRowId: rowId,
          operation,
        })
      ).unwrap();
    }
  }

  await awaitLoreInvoke<LoreRevisionCommitArgs>({
    onEvent: createRowProgressReporter(dispatch, rowId, nextCommitProgress),
    operation: handle,
    args: {
      commandId: ulid(),
      loreLibCall: "revisionCommit",
      repositoryPath: repositoryPath,
      loreLibArgs: {
        message,
      },
      metadata: {},
    },
    errorFallback: "Error during revision commit",
  });

  // Divergence flags must not leak into a later merge at the same paths.
  clearEditorDivergence(repositoryId);
});
