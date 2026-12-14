// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { fromOperationRef } from "@renderer/observability/operationRefs";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { enqueueLoreCall } from "@renderer/utils/loreQueue";
import { ulid } from "ulid";

import type { LoreBranchInfoArgs } from "@lore-vcs/sdk/types/args";
import type {
  LoreBranchInfoEventData,
  LoreEvent,
} from "@lore-vcs/sdk/types/events";

export interface BranchInfoRefreshArgs {
  repositoryId: string;
  path: string;
  branch: string;
  operation?: string;
}

// Re-reads one branch so a commit or merge need not relist every branch.
// Always offline: only the locally known tip is wanted, and a remote round
// trip would cost more than the listing it replaces.
export const loreBranchInfoRefresh = createAsyncThunk<
  LoreBranchInfoEventData | null,
  BranchInfoRefreshArgs
>(
  "lore/branchInfoRefresh",
  async ({ path, branch, operation: operationRef }) => {
    const operation = fromOperationRef(operationRef);
    return enqueueLoreCall<LoreBranchInfoEventData | null>(
      `branchInfoRefresh:${path}:${branch}`,
      async (context) => {
        let info: LoreBranchInfoEventData | null = null;
        await awaitLoreInvoke<LoreBranchInfoArgs>({
          enqueuedAt: context?.enqueuedAt,
          queueRun: context?.run,
          operation,
          resolveOnComplete: true,
          onEvent: (event: LoreEvent) => {
            if (event.tag === LoreEventTag.BRANCH_INFO) info = event.data;
          },
          args: {
            commandId: ulid(),
            loreLibCall: "branchInfo",
            loreGlobalArgs: { offline: true },
            loreLibArgs: { branch },
            repositoryPath: path,
          },
        });
        return info;
      },
      { scope: path, priority: "foreground", operation }
    );
  }
);
