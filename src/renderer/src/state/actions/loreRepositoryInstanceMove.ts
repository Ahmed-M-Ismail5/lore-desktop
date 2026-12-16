// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { ulid } from "ulid";

import type { LoreRepositoryInstanceMoveArgs } from "@lore-vcs/sdk/types/args";

export interface LoreRepositoryInstanceMoveRequest {
  repositoryPath: string;
  targetPath: string;
}

export interface LoreRepositoryInstanceMoveResult {
  targetPath: string;
}

// Only drives the Lore call: main authorizes the target and, after the move,
// re-points the loaded repository (onInstanceMoved in index.ts).
export const loreRepositoryInstanceMove = createAsyncThunk<
  LoreRepositoryInstanceMoveResult,
  LoreRepositoryInstanceMoveRequest
>("lore/repositoryInstanceMove", async ({ repositoryPath, targetPath }) => {
  await awaitLoreInvoke<LoreRepositoryInstanceMoveArgs>({
    args: {
      commandId: ulid(),
      loreLibCall: "repositoryInstanceMove",
      repositoryPath,
      loreLibArgs: { targetPath },
    },
    errorFallback: "Failed to move the repository instance",
  });

  return { targetPath };
});
