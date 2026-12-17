// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { enqueueLoreCall } from "@renderer/utils/loreQueue";
import { repositoryStatusKey } from "@renderer/utils/repositoryStatusKey";
import { ulid } from "ulid";

import type { LoreRepositoryStatusArgs } from "@lore-vcs/sdk/types/args";
import type { LoreRepositoryStatusCountEvent } from "@lore-vcs/sdk/types/events";

export interface LoreRepositoryCountRequest {
  repositoryPath: string;
  repositoryId: string;
  // Absolute paths to count under; omitted counts the whole repository.
  paths?: string[];
  // Ref of the operation this count runs for (toOperationRef).
  operation?: string;
}

export interface LoreRepositoryCountResult {
  repositoryPath: string;
  repositoryId: string;
  directories: number;
  files: number;
}

// Counts directories/files in the tracked tree via
// repositoryStatus({ count: true }). Reads the tree (not the FS), so it is
// cheap even on huge repos. Gates auto-scan (SCAN_AUTO_THRESHOLD) and
// user-triggered checks (SCAN_CHECK_THRESHOLD).
export const loreRepositoryCount = createAsyncThunk<
  LoreRepositoryCountResult,
  LoreRepositoryCountRequest
>(
  "lore/repositoryCount",
  async ({ repositoryPath, repositoryId, paths, operation: operationRef }) => {
    const operation = fromOperationRef(operationRef);
    const statusArgs: LoreRepositoryStatusArgs = paths
      ? { count: true, paths }
      : { count: true };

    const commandId = ulid();
    const counts = await enqueueLoreCall<{
      directories: number;
      files: number;
    }>(
      repositoryStatusKey(repositoryPath, statusArgs),
      async (context) => {
        let countEvent: LoreRepositoryStatusCountEvent | null = null;
        await awaitLoreInvoke<LoreRepositoryStatusArgs>({
          enqueuedAt: context?.enqueuedAt,
          queueRun: context?.run,
          operation,
          args: {
            commandId,
            loreLibCall: "repositoryStatus",
            repositoryPath,
            loreGlobalArgs: { local: true },
            loreLibArgs: statusArgs,
          },
          onEvent: (event) => {
            if (event.tag === LoreEventTag.REPOSITORY_STATUS_COUNT) {
              countEvent = event as LoreRepositoryStatusCountEvent;
            }
          },
          errorFallback: "Error during repository count",
        });
        const data = (countEvent as LoreRepositoryStatusCountEvent | null)
          ?.data;
        return { directories: data?.directories ?? 0, files: data?.files ?? 0 };
      },
      // minIntervalMs: 0 — counts must never be served stale; in-flight dedup only.
      {
        minIntervalMs: 0,
        force: false,
        scope: repositoryPath,
        operation,
        activity: {
          id: commandId,
          command: "repositoryStatus",
          repositoryPath,
          trigger: "background",
        },
      }
    );

    return {
      repositoryPath,
      repositoryId,
      directories: counts.directories,
      files: counts.files,
    };
  }
);
