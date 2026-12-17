// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { nextMergeProgress } from "@renderer/utils/operationProgress";
import { ulid } from "ulid";

import { createRowProgressReporter, progressRowIdFor } from "./progressRow";
import { clearEditorDivergence } from "../middlewares/conflictFileWriteQueue";
import { repositoryIsLocalOnlySelector } from "../selectors/repositoryIsLocalOnlySelector";

import type { RootState } from "../store";
import type { LoreBranchMergeStartArgs } from "@lore-vcs/sdk/types/args";

interface BranchMergeMetadata {
  repositoryId: string;
}

type BranchMergeRequest = LoreBranchMergeStartArgs & {
  repositoryPath: string;
  showProgress?: boolean;
};

export const loreBranchMerge = createAsyncThunk<
  void,
  BranchMergeRequest & BranchMergeMetadata,
  { state: RootState }
>(
  "lore/branchMerge",
  async (
    { repositoryPath, branch, message, repositoryId, showProgress },
    { dispatch, getState, requestId }
  ) => {
    // branchMergeStart acquires the remote; skip it offline for local-only repos.
    const isLocalOnly = repositoryIsLocalOnlySelector(
      getState(),
      repositoryPath
    );

    clearEditorDivergence(repositoryId);

    await awaitLoreInvoke<LoreBranchMergeStartArgs>({
      onEvent: createRowProgressReporter(
        dispatch,
        progressRowIdFor({ showProgress }, requestId),
        nextMergeProgress
      ),
      args: {
        commandId: ulid(),
        loreLibCall: "branchMergeStart",
        repositoryPath,
        loreGlobalArgs: isLocalOnly ? { offline: true } : undefined,
        loreLibArgs: { branch, message },
        metadata: { repositoryId },
      },
      successTags: [LoreEventTag.BRANCH_MERGE_START_END],
    });
  }
);
