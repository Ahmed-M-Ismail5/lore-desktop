// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { beginRepositoryWrite } from "@renderer/utils/repositoryWrites";
import { ulid } from "ulid";

import { loreBranchSwitch } from "./loreBranchSwitch";
import { repositoryIsLocalOnlySelector } from "../selectors/repositoryIsLocalOnlySelector";

import type { RootState } from "../store";
import type { LoreBranchCreateArgs } from "@lore-vcs/sdk/types/args";

interface BranchCreateMetadata {
  repositoryId: string;
}

interface BranchCreateRequest {
  repositoryPath: string;
  branch: string;
  baseBranch?: string;
  // Passing an archived branch's id re-creates that branch instead of
  // starting a new one; lore has no separate unarchive call.
  id?: string;
  // Forwarded to the base-branch switch; whoever opened it settles it.
  operation?: string;
}

export const loreBranchCreate = createAsyncThunk<
  void,
  BranchCreateRequest & BranchCreateMetadata,
  { state: RootState }
>(
  "lore/branchCreate",
  async (
    { repositoryPath, branch, baseBranch, id, repositoryId, operation },
    { dispatch, getState }
  ) => {
    // Spans the base switch and the create, so an unload deferred past route
    // exit cannot land between them.
    const write = beginRepositoryWrite({ untimed: true });
    try {
      // Local-only repos have no server to reach; run offline.
      const isLocalOnly = repositoryIsLocalOnlySelector(
        getState(),
        repositoryPath
      );

      if (baseBranch) {
        await dispatch(
          loreBranchSwitch({
            repositoryId: repositoryId,
            repositoryPath,
            branch: baseBranch,
            // Switching to the base can be a full sync; only toast it if long.
            showDeferredProgress: true,
            operation,
          })
        ).unwrap();
      }
      await awaitLoreInvoke<LoreBranchCreateArgs>({
        args: {
          commandId: ulid(),
          loreLibCall: "branchCreate",
          repositoryPath,
          loreGlobalArgs: isLocalOnly ? { offline: true } : undefined,
          loreLibArgs: id ? { branch, id } : { branch },
          metadata: {
            repositoryId,
          },
        },
        successTags: [LoreEventTag.BRANCH_CREATE],
      });
    } finally {
      write.end();
    }
  }
);
