// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { ulid } from "ulid";

import type { LoreBranchDiffArgs } from "@lore-vcs/sdk/types/args";

interface BranchDiffMetadata {
  repositoryId: string;
}

type BranchDiffRequest = LoreBranchDiffArgs & {
  repositoryPath: string;
  showProgress?: boolean;
  // Both tips together key the result cache; without them every call runs.
  sourceTip?: string;
  targetTip?: string;
};

interface BranchDiffResult {
  conflictsCount: number;
  changesCount: number;
}

const BRANCH_DIFF_CACHE_MAX = 16;
// Same tips give the same diff, so a reopened merge dialog skips the walk.
let diffCache: Record<string, BranchDiffResult> = Object.create(null);
const diffCacheOrder: string[] = [];

function diffCacheKey(
  repositoryId: string,
  source: string | undefined,
  target: string | undefined,
  sourceTip: string | undefined,
  targetTip: string | undefined
): string | undefined {
  if (!sourceTip || !targetTip) return undefined;
  return JSON.stringify([repositoryId, source, target, sourceTip, targetTip]);
}

function touchDiffKey(key: string): void {
  const at = diffCacheOrder.indexOf(key);
  if (at !== -1) diffCacheOrder.splice(at, 1);
  diffCacheOrder.push(key);
}

function cacheDiff(key: string, result: BranchDiffResult): void {
  touchDiffKey(key);
  if (diffCacheOrder.length > BRANCH_DIFF_CACHE_MAX) {
    const evicted = diffCacheOrder.shift();
    if (evicted !== undefined) delete diffCache[evicted];
  }
  diffCache[key] = result;
}

export function clearBranchDiffCache(): void {
  diffCache = Object.create(null);
  diffCacheOrder.length = 0;
}

export const loreBranchDiff = createAsyncThunk<
  BranchDiffResult | undefined,
  BranchDiffRequest & BranchDiffMetadata
>(
  "lore/branchDiff",
  async (
    { repositoryPath, source, target, repositoryId, sourceTip, targetTip },
    { signal }
  ) => {
    const cacheKey = diffCacheKey(
      repositoryId,
      source,
      target,
      sourceTip,
      targetTip
    );
    if (cacheKey !== undefined && cacheKey in diffCache) {
      touchDiffKey(cacheKey);
      return diffCache[cacheKey];
    }
    let conflictsCount = -1;
    // Auto-resolved changes the merge would apply; zero means a no-op merge.
    let changesCount = 0;

    await awaitLoreInvoke<LoreBranchDiffArgs>({
      // Aborting kills the worker running the diff.
      signal,
      args: {
        commandId: ulid(),
        loreLibCall: "branchDiff",
        repositoryPath,
        loreLibArgs: { source, target, autoResolve: true },
        metadata: {
          repositoryId,
        },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.BRANCH_DIFF_CONFLICT_BEGIN) {
          conflictsCount = (event.data as { conflictsCount: number })
            .conflictsCount;
        } else if (event.tag === LoreEventTag.BRANCH_DIFF_CHANGE) {
          changesCount += 1;
        }
      },
      successTags: [LoreEventTag.BRANCH_DIFF_END],
    });

    // The subscription stays alive until the invoke resolves, so a CONFLICT_BEGIN
    // at or after DIFF_END still reaches onEvent; conflictsCount is reliable here.
    const result = {
      conflictsCount: conflictsCount >= 0 ? conflictsCount : 0,
      changesCount,
    };
    if (cacheKey !== undefined) cacheDiff(cacheKey, result);
    return result;
  }
);
