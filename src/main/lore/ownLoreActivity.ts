// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { resolve } from "path";

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";

import {
  isSameEpoch,
  readRepositoryEpoch,
  type RepositoryEpoch,
} from "./repositoryEpoch";

// A command's last .lore write reaches the watcher up to one debounce after it
// ends; the margin covers fs event delivery lag.
const OWN_ACTIVITY_QUIET_MS = REPOSITORY_WATCH_DEBOUNCE_MS + 500;
// Long enough that an outside change landing inside it is likely, short enough
// that the follow-up refresh (itself quicker than this) can never retrigger.
const LONG_ACTIVITY_MS = 5_000;
// A change ignored during a short period is replayed on the next window focus,
// e.g. a CLI commit followed by switching back to the app; older ones are stale.
const FOCUS_REPLAY_MAX_AGE_MS = 10 * 60_000;
// The first busy period after a replay is its refresh even if it queued first.
// Capped so a refresh the renderer skipped can't hide later, unrelated work.
const REPLAY_REFRESH_START_MS = 30_000;

interface RepositoryActivity {
  repositoryPath: string;
  running: number;
  periodStartedAt: number;
  lastEndedAt?: number;
  ignoredChange: boolean;
  ignoredInShortPeriodAt?: number;
  replayedAt?: number;
  // Started right after a replay: its own .lore writes must not be flagged,
  // or a slow refresh would replay itself again and again.
  isReplayRefresh: boolean;
  timer?: ReturnType<typeof setTimeout>;
  epoch: RepositoryEpoch | null;
  runningEpochWrites: number;
  succeededEpochWrites: number;
}

export type EpochVerdict = "outside" | "seen" | "pending" | "unavailable";
export type MissedMetaChangeReason = "replay" | "outsideWrite";

const activity: Record<string, RepositoryActivity> = Object.create(null);
let missedChangeListener:
  | ((repositoryPath: string, reason: MissedMetaChangeReason) => void)
  | null = null;

const keyOf = (repositoryPath: string) => {
  const resolved = resolve(repositoryPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const isActive = (entry: RepositoryActivity | undefined, now: number) =>
  !!entry &&
  (entry.running > 0 ||
    (entry.lastEndedAt !== undefined &&
      now - entry.lastEndedAt < OWN_ACTIVITY_QUIET_MS));

function sendReplay(entry: RepositoryActivity) {
  entry.replayedAt = Date.now();
  missedChangeListener?.(entry.repositoryPath, "replay");
}

function entryFor(repositoryPath: string, now = Date.now()) {
  const key = keyOf(repositoryPath);
  return (activity[key] ??= {
    repositoryPath,
    running: 0,
    periodStartedAt: now,
    ignoredChange: false,
    isReplayRefresh: false,
    epoch: readRepositoryEpoch(repositoryPath),
    runningEpochWrites: 0,
    succeededEpochWrites: 0,
  });
}

function reconcileEpoch(entry: RepositoryActivity): EpochVerdict {
  const current = readRepositoryEpoch(entry.repositoryPath);
  const previous = entry.epoch;
  if (!current) {
    entry.epoch = null;
    entry.succeededEpochWrites = 0;
    return "unavailable";
  }
  if (previous && isSameEpoch(previous, current)) {
    entry.succeededEpochWrites = 0;
    return "seen";
  }
  const advance =
    previous && previous.id === current.id
      ? current.counter - previous.counter
      : null;
  if (advance !== null && advance > 0n && entry.runningEpochWrites > 0) {
    return "pending";
  }
  const isOwn =
    advance !== null &&
    advance > 0n &&
    advance <= BigInt(entry.succeededEpochWrites);
  entry.epoch = current;
  entry.succeededEpochWrites = 0;
  return isOwn ? "seen" : "outside";
}

function settleWhenQuiet(entry: RepositoryActivity) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    // Every end() re-arms this timer, so nothing running means the quiet time
    // has passed; a Date.now() check fails when the timer fires 1 ms early.
    if (entry.running > 0) return;
    const ignored = entry.ignoredChange;
    entry.ignoredChange = false;
    if (!ignored) return;
    const wasLong =
      (entry.lastEndedAt ?? entry.periodStartedAt) - entry.periodStartedAt >=
      LONG_ACTIVITY_MS;
    if (wasLong) {
      entry.ignoredInShortPeriodAt = undefined;
      sendReplay(entry);
    } else {
      entry.ignoredInShortPeriodAt = Date.now();
    }
  }, OWN_ACTIVITY_QUIET_MS);
}

export function beginOwnLoreActivity(
  repositoryPath: string,
  mayAdvanceEpoch = true
): (succeeded: boolean, reconcile?: boolean) => void {
  if (!repositoryPath) return () => {};
  const now = Date.now();
  const isNew = !activity[keyOf(repositoryPath)];
  const entry = entryFor(repositoryPath, now);
  if (!isNew && !isActive(entry, now)) {
    entry.periodStartedAt = now;
    entry.ignoredChange = false;
    entry.isReplayRefresh =
      entry.replayedAt !== undefined &&
      now - entry.replayedAt < REPLAY_REFRESH_START_MS;
    entry.replayedAt = undefined;
  }
  entry.running++;
  if (mayAdvanceEpoch) entry.runningEpochWrites++;
  const tracked = entry;
  let ended = false;
  return (succeeded, reconcile = true) => {
    if (ended) return;
    ended = true;
    tracked.running = Math.max(0, tracked.running - 1);
    tracked.lastEndedAt = Date.now();
    if (mayAdvanceEpoch) {
      tracked.runningEpochWrites = Math.max(0, tracked.runningEpochWrites - 1);
      if (succeeded) tracked.succeededEpochWrites++;
    }
    if (tracked.running === 0) settleWhenQuiet(tracked);
    if (!reconcile || activity[keyOf(tracked.repositoryPath)] !== tracked) {
      return;
    }
    if (reconcileEpoch(tracked) === "outside") {
      missedChangeListener?.(tracked.repositoryPath, "outsideWrite");
    }
  };
}

export function trackRepositoryEpoch(repositoryPath: string): void {
  const entry = entryFor(repositoryPath);
  entry.epoch ??= readRepositoryEpoch(repositoryPath);
}

export function reconcileRepositoryEpoch(repositoryPath: string): EpochVerdict {
  return reconcileEpoch(entryFor(repositoryPath));
}

// True while Desktop's own Lore commands may still be behind a .lore change.
export function isOwnLoreActivity(
  repositoryPath: string,
  now = Date.now()
): boolean {
  return isActive(activity[keyOf(repositoryPath)], now);
}

// A change whose first write came before the busy period began can't be one
// of that period's own writes, e.g. a CLI commit just before a click.
export function isCausedByOwnLoreActivity(
  repositoryPath: string,
  firstEventAt: number,
  now = Date.now()
): boolean {
  const entry = activity[keyOf(repositoryPath)];
  return isActive(entry, now) && firstEventAt >= entry!.periodStartedAt;
}

// An outside change ignored during a long busy period would otherwise wait for
// some unrelated refresh; remember it so the period's end replays one signal.
export function noteIgnoredMetaChange(repositoryPath: string) {
  const entry = activity[keyOf(repositoryPath)];
  if (entry && !entry.isReplayRefresh) entry.ignoredChange = true;
}

// Called on window focus. Bounded by the user's own focus changes, so a replay's
// refresh writing .lore can't loop.
export function replayIgnoredMetaChangesOnFocus(now = Date.now()) {
  for (const entry of Object.values(activity)) {
    const ignoredAt = entry.ignoredInShortPeriodAt;
    if (ignoredAt === undefined || isActive(entry, now)) continue;
    entry.ignoredInShortPeriodAt = undefined;
    if (now - ignoredAt < FOCUS_REPLAY_MAX_AGE_MS) sendReplay(entry);
  }
}

export function onMissedMetaChange(
  listener: (repositoryPath: string, reason: MissedMetaChangeReason) => void
): () => void {
  missedChangeListener = listener;
  return () => {
    if (missedChangeListener === listener) missedChangeListener = null;
  };
}

export function isSameLoreRepository(a: string, b: string): boolean {
  return keyOf(a) === keyOf(b);
}

export function __resetOwnLoreActivityForTests() {
  for (const key of Object.keys(activity)) {
    clearTimeout(activity[key].timer);
    delete activity[key];
  }
  missedChangeListener = null;
}
