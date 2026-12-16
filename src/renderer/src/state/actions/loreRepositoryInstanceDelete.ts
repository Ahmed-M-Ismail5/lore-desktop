// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { ulid } from "ulid";

import type { LoreRepositoryInstanceDeleteArgs } from "@lore-vcs/sdk/types/args";
import type { LoreRepositoryInstanceDeletePhase } from "@lore-vcs/sdk/types/enums";
import type {
  LoreRepositoryInstanceDeleteBeginEvent,
  LoreRepositoryInstanceDeleteProgressEvent,
} from "@lore-vcs/sdk/types/events";

export interface LoreRepositoryInstanceDeleteRequest {
  repositoryPath: string;
}

export interface LoreRepositoryInstanceDeleteResult {
  isSwfs: boolean;
  // Phases observed in order, as Lore reports them (UNMOUNTING,
  // DEREGISTERING, DELETING_FILES — FUSE and SWFS order these differently,
  // and an ordinary instance skips unmounting). Empty if no PROGRESS event
  // arrived before COMPLETE.
  phases: LoreRepositoryInstanceDeletePhase[];
}

// Never goes to the OS Trash. Main drops its own records of the repository;
// the renderer's list entry is removed separately (removeRepository).
export const loreRepositoryInstanceDelete = createAsyncThunk<
  LoreRepositoryInstanceDeleteResult,
  LoreRepositoryInstanceDeleteRequest
>("lore/repositoryInstanceDelete", async ({ repositoryPath }) => {
  let isSwfs = false;
  const phases: LoreRepositoryInstanceDeletePhase[] = [];

  await awaitLoreInvoke<LoreRepositoryInstanceDeleteArgs>({
    args: {
      commandId: ulid(),
      loreLibCall: "repositoryInstanceDelete",
      repositoryPath,
      loreLibArgs: {},
    },
    // The reply can beat the streamed events (separate channels), so wait
    // for COMPLETE to have isSwfs/phases filled in.
    resolveOnComplete: true,
    onEvent: (event) => {
      if (event.tag === LoreEventTag.REPOSITORY_INSTANCE_DELETE_BEGIN) {
        isSwfs = Boolean(
          (event as LoreRepositoryInstanceDeleteBeginEvent).data.isSwfs
        );
      } else if (
        event.tag === LoreEventTag.REPOSITORY_INSTANCE_DELETE_PROGRESS
      ) {
        phases.push(
          (event as LoreRepositoryInstanceDeleteProgressEvent).data.phase
        );
      }
    },
    errorFallback: "Failed to delete the repository instance",
  });

  return { isSwfs, phases };
});
