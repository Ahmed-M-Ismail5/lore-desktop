// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import {
  isCopyComplete,
  isRemoteCopyCoveredByLocal,
  walkStartForCopy,
} from "./branchCopyWalk";
import { isEmptyOrZeros } from "./isEmptyOrZeros";

import type { BranchCopy, RevisionBuckets } from "./branchCopyWalk";

export interface IUnfinishedCopyWalk {
  copy: BranchCopy;
  location: LoreBranchLocation;
  start: string;
  bound: number | undefined;
  nextUnknown: string | undefined;
}

export const unfinishedCopyWalks = (
  revisions: RevisionBuckets,
  copies: ReadonlyArray<{ copy: BranchCopy; location: LoreBranchLocation }>,
  localCopiesById: Record<string, BranchCopy | undefined>,
  unloadedRevisionTimestamps: Record<string, number>
): IUnfinishedCopyWalk[] => {
  const walks: IUnfinishedCopyWalk[] = [];
  for (const { copy, location } of copies) {
    if (isCopyComplete(revisions, location, copy)) continue;
    if (
      location === LoreBranchLocation.REMOTE &&
      isRemoteCopyCoveredByLocal(revisions, localCopiesById[copy.id], copy)
    ) {
      continue;
    }
    const start = walkStartForCopy(revisions, location, copy);
    if (!start) continue;
    const loaded =
      revisions.local[copy.id]?.[start] ?? revisions.remote[copy.id]?.[start];
    const next = loaded ? loaded.parent[0] : start;
    const nextTimestamp = next ? unloadedRevisionTimestamps[next] : undefined;
    walks.push({
      copy,
      location,
      start,
      bound: nextTimestamp ?? (loaded?.metadata.timestamp || undefined),
      nextUnknown:
        nextTimestamp === undefined && next && !isEmptyOrZeros(next)
          ? next
          : undefined,
    });
  }
  return walks;
};

export const newestBound = (walks: readonly IUnfinishedCopyWalk[]): number => {
  let newest = -Infinity;
  for (const { bound } of walks) {
    if (bound !== undefined && bound > newest) newest = bound;
  }
  return newest;
};
