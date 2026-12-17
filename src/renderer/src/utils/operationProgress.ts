// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import {
  advance,
  measuredPercent,
  nextDeletionAwareSyncProgress,
} from "./syncProgress";

import type { SyncProgress } from "./syncProgress";
import type {
  LoreFileStageCountData,
  LoreFileUnstageCountData,
} from "@lore-vcs/sdk/types";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Byte fields are omitted rather than zero when there is no byte total, so the
// toast falls back to the phase label instead of "0 B of 0 B".
function bytesFields(
  done: number,
  total: number
): Pick<SyncProgress, "bytesDone" | "bytesTotal"> {
  return total > 0 ? { bytesDone: done, bytesTotal: total } : {};
}

export function nextCommitProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  // On a server-connected repository COMPLETE can trail COMMIT_END by
  // minutes of unmeasured work; holding the last percentage reads as stuck.
  if (event.tag === LoreEventTag.REVISION_COMMIT_END) {
    return advance(current, { phase: "finishing" });
  }
  if (event.tag !== LoreEventTag.REVISION_COMMIT_PROGRESS) return current;
  const { count } = event.data;
  // Totals climb during discovery, so it carries no counts; a stale discovery
  // tick after writing has begun is dropped by the phase rank.
  if (!count.discoveryComplete) {
    return advance(current, { phase: "discovering" });
  }
  return advance(current, {
    phase: "writing",
    value: measuredPercent(
      count.bytesTransferred,
      count.bytesTotal,
      count.fileCount,
      count.fileTotal
    ),
    filesDone: count.fileCount,
    filesTotal: count.fileTotal,
    ...bytesFields(count.bytesTransferred, count.bytesTotal),
  });
}

// Fragments are the unit of upload but mean nothing to a user, so they only
// stand in for the percentage when there is no byte total.
export function nextPushProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  if (event.tag === LoreEventTag.BRANCH_PUSH_FRAGMENT_BEGIN) {
    const { bytesTotal, fragments } = event.data;
    return advance(current, {
      phase: "uploading",
      value: measuredPercent(0, bytesTotal, 0, fragments),
      ...bytesFields(0, bytesTotal),
    });
  }
  if (event.tag === LoreEventTag.BRANCH_PUSH_FRAGMENT_PROGRESS) {
    const { bytesTransferred, bytesTotal, complete, count } = event.data;
    return advance(current, {
      phase: "uploading",
      value: measuredPercent(bytesTransferred, bytesTotal, complete, count),
      ...bytesFields(bytesTransferred, bytesTotal),
    });
  }
  return current;
}

// Seeded at the clone's /pending and again before each retry: a retry starts
// from scratch, and advance() never moves a phase back.
export const initialCloneProgress: SyncProgress = { phase: "discovering" };

// A clone streams one command; its totals are only meaningful once discovery
// is complete, and CLONE_END is followed by opening the new repository.
export function nextCloneProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  if (event.tag === LoreEventTag.REPOSITORY_CLONE_END) {
    return advance(current, { phase: "finishing" });
  }
  if (event.tag !== LoreEventTag.REPOSITORY_CLONE_PROGRESS) return current;
  const { count } = event.data;
  if (!count.discoveryComplete) {
    return advance(current, { phase: "discovering" });
  }
  return advance(current, {
    phase: "writing",
    value: measuredPercent(
      count.bytesTransferred,
      count.bytesTotal,
      count.fileComplete,
      count.fileCount
    ),
    filesDone: count.fileComplete,
    filesTotal: count.fileCount,
    ...bytesFields(count.bytesTransferred, count.bytesTotal),
  });
}

// Merge realizes files like a sync, then commits when nothing conflicts; the
// commit's own counts restart, so it shows as the closing phase.
export function nextMergeProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  if (event.tag === LoreEventTag.REVISION_COMMIT_BEGIN) {
    return advance(current, { phase: "finishing" });
  }
  return nextDeletionAwareSyncProgress(current, event);
}

// Reset reports a running count, then realizes restored content like a sync;
// advance() keeps the measured percentage over a later count.
export function nextResetProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  if (event.tag === LoreEventTag.FILE_RESET_PROGRESS) {
    const { fileResetCount, fileDeleteCount } = event.data.count;
    const processed = fileResetCount + fileDeleteCount;
    if (processed === 0) return current;
    return advance(current, {
      phase: "writing",
      processed,
      countKind: "reset",
    });
  }
  return nextDeletionAwareSyncProgress(current, event);
}

// Directories are left out: the toast says "files", and the SDK counts a
// directory alongside everything it contains.
export function stagedFileCount(count: LoreFileStageCountData): number {
  return (
    count.fileModifyCount +
    count.fileAddCount +
    count.fileDeleteCount +
    count.fileMoveCount
  );
}

export function unstagedFileCount(count: LoreFileUnstageCountData): number {
  return count.fileUnstagedCount + count.fileDiscardedCount;
}
