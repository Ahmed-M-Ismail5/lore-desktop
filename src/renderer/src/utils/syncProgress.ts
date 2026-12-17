// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import type {
  LoreEvent,
  LoreRevisionSyncProgressEventData,
} from "@lore-vcs/sdk/types/events";

export type SyncPhase =
  | "resolving"
  | "discovering"
  | "writing"
  | "uploading"
  | "finishing";

// What a running count with no known total is counting; picks the toast's
// "N files staged" / "N revisions loaded" wording.
export type ProgressCountKind = "staged" | "unstaged" | "reset" | "revisions";

export interface SyncProgress {
  phase: SyncPhase;
  // 0-100, and absent whenever the phase has no usable total — which is what
  // the toast renders as an indeterminate bar.
  value?: number;
  filesDone?: number;
  filesTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  processed?: number;
  countKind?: ProgressCountKind;
}

// Caps renderer dispatches (each re-renders the toast and mirrors it over IPC)
// when several Core ticks land in one 50 ms IPC batch.
export const PROGRESS_REPORT_INTERVAL_MS = 250;

// Where a sync starts: the target revision is still being resolved, so there is
// nothing to measure yet.
export const initialSyncProgress: SyncProgress = { phase: "resolving" };

// Phases only ever move forward. A branchSwitch streams its target resolution
// and its file realization through the same command, so a trailing
// REVISION_SYNC_TARGET must not drag a bar that is already writing back to
// discovery.
const phaseRank: Record<SyncPhase, number> = {
  resolving: 0,
  discovering: 1,
  writing: 2,
  uploading: 2,
  finishing: 3,
};

function toPercent(done: number, total: number): number {
  return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
}

// Bytes measure remaining work better than file counts (one 2 GB asset vs
// thousands of tiny files); with neither total there is no honest percentage.
export function measuredPercent(
  bytesDone: number,
  bytesTotal: number,
  itemsDone: number,
  itemsTotal: number
): number | undefined {
  if (bytesTotal > 0) return toPercent(bytesDone, bytesTotal);
  if (itemsTotal > 0) return toPercent(itemsDone, itemsTotal);
  return undefined;
}

function realizationValue(
  data: LoreRevisionSyncProgressEventData
): number | undefined {
  return measuredPercent(
    data.bytesUpdate,
    data.bytesUpdateTotal,
    data.fileUpdate + data.fileDelete,
    data.fileUpdateTotal + data.fileDeleteTotal
  );
}

function isSameProgress(a: SyncProgress, b: SyncProgress): boolean {
  return (
    a.phase === b.phase &&
    a.value === b.value &&
    a.filesDone === b.filesDone &&
    a.filesTotal === b.filesTotal &&
    a.bytesDone === b.bytesDone &&
    a.bytesTotal === b.bytesTotal &&
    a.processed === b.processed &&
    a.countKind === b.countKind
  );
}

export function advance(
  current: SyncProgress,
  candidate: SyncProgress
): SyncProgress {
  if (phaseRank[candidate.phase] < phaseRank[current.phase]) return current;

  // Within one phase a bar never retreats: realization switches between the
  // byte and file metrics as totals are discovered, and the two disagree. The
  // whole measurement is held together — holding the percentage but taking the
  // candidate's counts would render an 80% bar labelled "8 of 20 files".
  const holdsMeasurement =
    candidate.phase === current.phase &&
    current.value !== undefined &&
    (candidate.value === undefined || candidate.value < current.value);
  const measured = holdsMeasurement ? current : candidate;

  const next: SyncProgress = { phase: candidate.phase };
  if (measured.value !== undefined) next.value = measured.value;
  if (measured.filesDone !== undefined) next.filesDone = measured.filesDone;
  if (measured.filesTotal !== undefined) next.filesTotal = measured.filesTotal;
  if (measured.bytesDone !== undefined) next.bytesDone = measured.bytesDone;
  if (measured.bytesTotal !== undefined) next.bytesTotal = measured.bytesTotal;
  if (measured.processed !== undefined) next.processed = measured.processed;
  if (measured.countKind !== undefined) next.countKind = measured.countKind;

  // Identity doubles as the "nothing observable changed" signal, so callers can
  // use it to throttle their dispatches.
  return isSameProgress(current, next) ? current : next;
}

// Deletions write no bytes, so a byte percentage sits near 0 while files are
// removed ("0% · 3013 of 3014 files"); count files instead.
function deletionAwareValue(
  data: LoreRevisionSyncProgressEventData
): number | undefined {
  if (data.fileDeleteTotal > 0) {
    return measuredPercent(
      0,
      0,
      data.fileUpdate + data.fileDelete,
      data.fileUpdateTotal + data.fileDeleteTotal
    );
  }
  return realizationValue(data);
}

// Folds one streamed event into the progress so far. Returns `current` itself
// when the event changes nothing a user could see.
export function nextSyncProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  return foldSyncEvent(current, event, realizationValue);
}

// For merge, abort merge and reset; sync and branch switch keep
// nextSyncProgress unchanged.
export function nextDeletionAwareSyncProgress(
  current: SyncProgress,
  event: LoreEvent
): SyncProgress {
  return foldSyncEvent(current, event, deletionAwareValue);
}

function foldSyncEvent(
  current: SyncProgress,
  event: LoreEvent,
  realize: (data: LoreRevisionSyncProgressEventData) => number | undefined
): SyncProgress {
  if (event.tag === LoreEventTag.REVISION_SYNC_TARGET) {
    return advance(current, { phase: "discovering" });
  }

  if (event.tag === LoreEventTag.REVISION_SYNC_PROGRESS) {
    const { data } = event;
    // Discovery carries no counts on purpose. Its totals climb with every
    // event while the toast shows only the phase label, so keeping them would
    // be a Redux dispatch per event for something nobody renders.
    return advance(
      current,
      data.discoveryComplete
        ? {
            phase: "writing",
            value: realize(data),
            filesDone: data.fileUpdate + data.fileDelete,
            filesTotal: data.fileUpdateTotal + data.fileDeleteTotal,
          }
        : { phase: "discovering" }
    );
  }

  // Only branchSwitch emits this; the SDK keeps synchronizing state afterwards,
  // which is unmeasured work the user still waits on.
  if (event.tag === LoreEventTag.BRANCH_SWITCH_END) {
    return advance(current, { phase: "finishing" });
  }

  return current;
}

export type ProgressFold = (
  current: SyncProgress,
  event: LoreEvent
) => SyncProgress;

// Reports only visible changes, never the starting phase (seeded at /pending).
// With minIntervalMs, same-phase changes inside the window are skipped.
export function createProgressReporter(
  fold: ProgressFold,
  report: (progress: SyncProgress) => void,
  minIntervalMs = 0
): (event: LoreEvent) => void {
  let current = initialSyncProgress;
  let reported = initialSyncProgress;
  let reportedAt = -Infinity;

  return (event: LoreEvent) => {
    const next = fold(current, event);
    if (next === current) return;
    current = next;
    if (minIntervalMs > 0) {
      const now = Date.now();
      const samePhase = next.phase === reported.phase;
      if (samePhase && now - reportedAt < minIntervalMs) return;
      reportedAt = now;
    }
    reported = next;
    report(next);
  };
}

export function createSyncProgressReporter(
  report: (progress: SyncProgress) => void
): (event: LoreEvent) => void {
  return createProgressReporter(nextSyncProgress, report);
}

// Reports deltas of a growing count at most once per window, so requests
// sharing a row can sum them; flush() sends the remainder on settle. With
// trailing, a delta held back by the window is sent when it closes; cancel()
// stops that timer and must run when the caller settles or aborts.
export function createCountReporter(
  report: (delta: number) => void,
  minIntervalMs = PROGRESS_REPORT_INTERVAL_MS,
  { trailing = false }: { trailing?: boolean } = {}
): { add: (count: number) => void; flush: () => void; cancel: () => void } {
  let pending = 0;
  let reportedAt = -Infinity;
  let trailingTimer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    if (trailingTimer === undefined) return;
    clearTimeout(trailingTimer);
    trailingTimer = undefined;
  };

  const flush = () => {
    cancel();
    if (pending === 0) return;
    const delta = pending;
    pending = 0;
    report(delta);
  };

  return {
    add: (count) => {
      if (count <= 0) return;
      pending += count;
      const now = Date.now();
      const sinceReport = now - reportedAt;
      if (sinceReport < minIntervalMs) {
        if (trailing && trailingTimer === undefined) {
          trailingTimer = setTimeout(() => {
            trailingTimer = undefined;
            reportedAt = Date.now();
            flush();
          }, minIntervalMs - sinceReport);
        }
        return;
      }
      reportedAt = now;
      flush();
    },
    flush,
    cancel,
  };
}
