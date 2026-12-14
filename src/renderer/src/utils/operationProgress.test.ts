// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  nextCommitProgress,
  nextMergeProgress,
  nextPushProgress,
  nextResetProgress,
  stagedFileCount,
  unstagedFileCount,
} from "./operationProgress";
import {
  createCountReporter,
  createProgressReporter,
  initialSyncProgress,
  nextDeletionAwareSyncProgress,
  nextSyncProgress,
} from "./syncProgress";

import type { ProgressFold, SyncProgress } from "./syncProgress";
import type {
  LoreFileResetCountData,
  LoreFileStageCountData,
  LoreFileUnstageCountData,
  LoreRevisionCommitCountData,
} from "@lore-vcs/sdk/types";
import type {
  LoreEvent,
  LoreRevisionSyncProgressEventData,
} from "@lore-vcs/sdk/types/events";

// Typed fixtures so a renamed SDK field fails the typecheck here.
const commitEvent = (fields: Partial<LoreRevisionCommitCountData>): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_COMMIT_PROGRESS,
    data: {
      count: {
        directoryCount: 0,
        directoryTotal: 0,
        fileCount: 0,
        fileTotal: 0,
        directoryDeleteCount: 0,
        fileModifyCount: 0,
        fileDeleteCount: 0,
        bytesTransferred: 0,
        bytesTotal: 0,
        discoveryComplete: false,
        ...fields,
      } satisfies LoreRevisionCommitCountData,
    },
  }) as unknown as LoreEvent;

const syncEvent = (
  fields: Partial<LoreRevisionSyncProgressEventData>
): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_SYNC_PROGRESS,
    data: {
      fileUpdate: 0,
      fileUpdateTotal: 0,
      fileDelete: 0,
      fileDeleteTotal: 0,
      fileAutomerge: 0,
      fileConflict: 0,
      bytesUpdate: 0,
      bytesUpdateTotal: 0,
      discoveryComplete: false,
      ...fields,
    } satisfies LoreRevisionSyncProgressEventData,
  }) as unknown as LoreEvent;

const pushBegin = (fragments: number, bytesTotal: number): LoreEvent =>
  ({
    tag: LoreEventTag.BRANCH_PUSH_FRAGMENT_BEGIN,
    data: { repository: "r", branch: "b", fragments, bytesTotal },
  }) as unknown as LoreEvent;

const pushProgress = (
  complete: number,
  count: number,
  bytesTransferred: number,
  bytesTotal: number
): LoreEvent =>
  ({
    tag: LoreEventTag.BRANCH_PUSH_FRAGMENT_PROGRESS,
    data: {
      repository: "r",
      branch: "b",
      complete,
      count,
      bytesTransferred,
      bytesTotal,
    },
  }) as unknown as LoreEvent;

const resetEvent = (fields: Partial<LoreFileResetCountData>): LoreEvent =>
  ({
    tag: LoreEventTag.FILE_RESET_PROGRESS,
    data: {
      count: {
        directoryResetCount: 0,
        directoryDeleteCount: 0,
        fileResetCount: 0,
        fileDeleteCount: 0,
        ...fields,
      } satisfies LoreFileResetCountData,
    },
  }) as unknown as LoreEvent;

const taggedEvent = (tag: LoreEventTag): LoreEvent =>
  ({ tag, data: {} }) as unknown as LoreEvent;

const foldWith = (
  fold: ProgressFold,
  events: LoreEvent[],
  from: SyncProgress = initialSyncProgress
) => events.reduce(fold, from);

describe("nextCommitProgress", () => {
  it("shows discovery without counts while totals are still climbing", () => {
    expect(
      foldWith(nextCommitProgress, [
        commitEvent({ fileCount: 3, fileTotal: 9 }),
      ])
    ).toEqual({ phase: "discovering" });
  });

  it("measures by bytes once discovery is complete", () => {
    expect(
      foldWith(nextCommitProgress, [
        commitEvent({
          fileCount: 1,
          fileTotal: 4,
          bytesTransferred: 600,
          bytesTotal: 1000,
          discoveryComplete: true,
        }),
      ])
    ).toEqual({
      phase: "writing",
      value: 60,
      filesDone: 1,
      filesTotal: 4,
      bytesDone: 600,
      bytesTotal: 1000,
    });
  });

  it("falls back to file counts without a byte total", () => {
    expect(
      foldWith(nextCommitProgress, [
        commitEvent({ fileCount: 1, fileTotal: 4, discoveryComplete: true }),
      ]).value
    ).toBe(25);
  });

  // ref 24858: a stale discovery_complete=0 can arrive after writing began.
  it("ignores a stale discovery tick once writing has begun", () => {
    const writing = foldWith(nextCommitProgress, [
      commitEvent({ fileCount: 2, fileTotal: 4, discoveryComplete: true }),
    ]);
    expect(nextCommitProgress(writing, commitEvent({}))).toBe(writing);
  });

  it("returns the same object for unrelated events", () => {
    expect(
      nextCommitProgress(
        initialSyncProgress,
        taggedEvent(LoreEventTag.COMPLETE)
      )
    ).toBe(initialSyncProgress);
  });

  // Observed on a server-connected repo: COMPLETE came 158 s after COMMIT_END.
  it("finishes on COMMIT_END instead of holding the last percentage", () => {
    const writing = foldWith(nextCommitProgress, [
      commitEvent({
        fileCount: 8005,
        fileTotal: 8006,
        discoveryComplete: true,
      }),
    ]);
    expect(
      nextCommitProgress(writing, taggedEvent(LoreEventTag.REVISION_COMMIT_END))
    ).toEqual({ phase: "finishing" });
  });
});

describe("nextPushProgress", () => {
  it("starts uploading at 0% with the byte total from the begin event", () => {
    expect(foldWith(nextPushProgress, [pushBegin(10, 2000)])).toEqual({
      phase: "uploading",
      value: 0,
      bytesDone: 0,
      bytesTotal: 2000,
    });
  });

  it("measures by bytes, not fragments", () => {
    expect(
      foldWith(nextPushProgress, [
        pushBegin(10, 2000),
        pushProgress(9, 10, 500, 2000),
      ])
    ).toEqual({
      phase: "uploading",
      value: 25,
      bytesDone: 500,
      bytesTotal: 2000,
    });
  });

  it("uses fragments only when there is no byte total, with no byte detail", () => {
    expect(foldWith(nextPushProgress, [pushProgress(3, 4, 0, 0)])).toEqual({
      phase: "uploading",
      value: 75,
    });
  });

  it("is indeterminate when there is nothing to upload", () => {
    expect(foldWith(nextPushProgress, [pushBegin(0, 0)])).toEqual({
      phase: "uploading",
    });
  });
});

describe("nextMergeProgress", () => {
  it("realizes merged files like a sync, then finishes on the commit", () => {
    const writing = foldWith(nextMergeProgress, [
      syncEvent({ fileUpdate: 1, fileUpdateTotal: 2, discoveryComplete: true }),
    ]);
    expect(writing).toEqual({
      phase: "writing",
      value: 50,
      filesDone: 1,
      filesTotal: 2,
    });
    expect(
      nextMergeProgress(
        writing,
        taggedEvent(LoreEventTag.REVISION_COMMIT_BEGIN)
      )
    ).toEqual({ phase: "finishing" });
  });
});

// Observed aborting a merge that had brought in a 3,000-file folder: deletions
// write no bytes, so a byte percentage read "0% · 3013 of 3014 files".
describe("percentage when files are deleted", () => {
  const abortTick = syncEvent({
    fileUpdate: 13,
    fileUpdateTotal: 14,
    fileDelete: 3000,
    fileDeleteTotal: 3000,
    bytesUpdate: 0,
    bytesUpdateTotal: 2048,
    discoveryComplete: true,
  });

  it("uses file counts for abort merge, merge and reset", () => {
    expect(
      nextDeletionAwareSyncProgress(initialSyncProgress, abortTick)
    ).toEqual({
      phase: "writing",
      value: 100,
      filesDone: 3013,
      filesTotal: 3014,
    });
    expect(foldWith(nextMergeProgress, [abortTick]).value).toBe(100);
    expect(foldWith(nextResetProgress, [abortTick]).value).toBe(100);
  });

  it("keeps bytes when nothing is deleted", () => {
    expect(
      nextDeletionAwareSyncProgress(
        initialSyncProgress,
        syncEvent({
          fileUpdate: 9,
          fileUpdateTotal: 10,
          bytesUpdate: 100,
          bytesUpdateTotal: 1000,
          discoveryComplete: true,
        })
      ).value
    ).toBe(10);
  });

  it("leaves sync and branch switch on the byte percentage", () => {
    expect(nextSyncProgress(initialSyncProgress, abortTick).value).toBe(0);
  });
});

describe("nextResetProgress", () => {
  it("shows a running count of reset files", () => {
    expect(
      foldWith(nextResetProgress, [
        resetEvent({ fileResetCount: 3, fileDeleteCount: 1 }),
      ])
    ).toEqual({ phase: "writing", processed: 4, countKind: "reset" });
  });

  it("ignores a count of directories only", () => {
    expect(
      nextResetProgress(
        initialSyncProgress,
        resetEvent({ directoryResetCount: 2 })
      )
    ).toBe(initialSyncProgress);
  });

  it("lets a measured sync replace the count and keeps it over a later count", () => {
    const measured = foldWith(nextResetProgress, [
      resetEvent({ fileResetCount: 2 }),
      syncEvent({ fileUpdate: 1, fileUpdateTotal: 4, discoveryComplete: true }),
    ]);
    expect(measured).toEqual({
      phase: "writing",
      value: 25,
      filesDone: 1,
      filesTotal: 4,
    });
    expect(nextResetProgress(measured, resetEvent({ fileResetCount: 5 }))).toBe(
      measured
    );
  });
});

describe("file counts", () => {
  it("counts staged files but not directories", () => {
    const count: LoreFileStageCountData = {
      directoryModifyCount: 5,
      directoryAddCount: 5,
      directoryDeleteCount: 5,
      directoryMoveCount: 5,
      fileModifyCount: 1,
      fileAddCount: 2,
      fileDeleteCount: 3,
      fileMoveCount: 4,
      totalCount: 30,
    };
    expect(stagedFileCount(count)).toBe(10);
  });

  it("counts unstaged and discarded files", () => {
    const count: LoreFileUnstageCountData = {
      directoryUnstagedCount: 5,
      directoryDiscardedCount: 5,
      fileUnstagedCount: 2,
      fileDiscardedCount: 3,
      totalCount: 15,
    };
    expect(unstagedFileCount(count)).toBe(5);
  });
});

describe("createProgressReporter throttling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const writing = (fileCount: number) =>
    commitEvent({ fileCount, fileTotal: 10, discoveryComplete: true });

  it("reports at most once per window within a phase", () => {
    const report = vi.fn();
    const onEvent = createProgressReporter(nextCommitProgress, report, 250);

    onEvent(writing(1));
    onEvent(writing(2));
    onEvent(writing(3));
    vi.advanceTimersByTime(250);
    onEvent(writing(4));

    expect(report.mock.calls.map(([p]) => p.filesDone)).toEqual([1, 4]);
  });

  it("always reports a phase change, even inside the window", () => {
    const report = vi.fn();
    const onEvent = createProgressReporter(nextCommitProgress, report, 250);

    onEvent(commitEvent({}));
    onEvent(writing(1));

    expect(report.mock.calls.map(([p]) => p.phase)).toEqual([
      "discovering",
      "writing",
    ]);
  });

  it("reports nothing for events that change nothing", () => {
    const report = vi.fn();
    const onEvent = createProgressReporter(nextCommitProgress, report, 250);

    onEvent(taggedEvent(LoreEventTag.COMPLETE));

    expect(report).not.toHaveBeenCalled();
  });

  it("reports every change when unthrottled, as the sync reporter does", () => {
    const report = vi.fn();
    const onEvent = createProgressReporter(nextCommitProgress, report);

    onEvent(writing(1));
    onEvent(writing(2));

    expect(report).toHaveBeenCalledTimes(2);
  });
});

describe("createCountReporter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("batches deltas inside the window and flushes the remainder", () => {
    const report = vi.fn();
    const counter = createCountReporter(report, 250);

    counter.add(1);
    counter.add(1);
    counter.add(1);
    vi.advanceTimersByTime(250);
    counter.add(1);
    counter.add(1);
    counter.flush();

    expect(report.mock.calls.map(([delta]) => delta)).toEqual([1, 3, 1]);
  });

  it("flushes nothing when nothing is pending", () => {
    const report = vi.fn();
    const counter = createCountReporter(report, 250);

    counter.add(0);
    counter.flush();

    expect(report).not.toHaveBeenCalled();
  });
});
