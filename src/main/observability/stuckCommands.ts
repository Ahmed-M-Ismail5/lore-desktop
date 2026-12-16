// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { SIDECAR_MIN_WALL_MS } from "./inflightSidecar";

import type { SidecarCommand } from "./inflightSidecar";
import type {
  StuckCommandRecord,
  StuckLevel,
  UnfinishedCommandRecord,
  WatchedCommand,
} from "./types";

const TICK_MS = 10_000;
const READ_THRESHOLD_MS = 30_000;
const LONG_RUNNING_THRESHOLD_MS = 300_000;
// Highest first, so a tick that skips levels records only the highest.
const LEVELS: StuckLevel[] = [4, 2, 1];
// A stuck burst of reads must not flood the journal; the rest are recorded on
// later ticks, since their levels stay unrecorded.
const MAX_RECORDS_PER_TICK = 20;
// Waits on a person in a browser, not on Lore.
const EXCLUDED_COMMANDS: Record<string, true> = Object.assign(
  Object.create(null),
  { authLoginInteractive: true }
);
interface Sleep {
  start: number;
  end: number;
}

export interface StuckCommandsDeps {
  emit(record: StuckCommandRecord | UnfinishedCommandRecord): void;
  // The timeline's clock, so a command's start and a sleep compare directly.
  now(): number;
  nowIso(): string;
  inFlight(): WatchedCommand[];
  sidecar?: { write(commands: SidecarCommand[]): void };
  every?(fn: () => void, ms: number): () => void;
}

function defaultEvery(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms);
  // The watchdog must not keep main alive at quit.
  timer.unref?.();
  return () => clearInterval(timer);
}

function thresholdOf(c: WatchedCommand): number {
  return c.longRunning ? LONG_RUNNING_THRESHOLD_MS : READ_THRESHOLD_MS;
}

export function createStuckCommands(deps: StuckCommandsDeps) {
  const every = deps.every ?? defaultEvery;
  // Keyed by the timeline's per-command token, so no id is needed; entries go
  // with the command.
  const levels = new WeakMap<object, StuckLevel>();
  let cancel: (() => void) | undefined;
  // The timeline's clock keeps counting while the machine sleeps, so a command
  // in flight across a sleep would otherwise look stuck on the first tick after
  // wake. Sleeps are taken off its age.
  let suspendedAt: number | undefined;
  let sleeps: Sleep[] = [];

  // Sleep inside the command's span, without the part that overlapped its
  // closed dialog: ageMs already leaves that out. A sleep still in progress
  // (a quit before resume) counts up to now.
  function sleptMsOf(c: WatchedCommand, now: number): number {
    const start = now - c.wallMs;
    const all =
      suspendedAt === undefined
        ? sleeps
        : [...sleeps, { start: suspendedAt, end: now }];
    let slept = 0;
    for (const sleep of all) {
      const from = Math.max(start, sleep.start);
      const to = Math.min(now, sleep.end);
      if (to <= from) continue;
      slept += to - from;
      if (c.closedDialog) {
        const dialogFrom = Math.max(from, c.closedDialog.start);
        const dialogTo = Math.min(to, c.closedDialog.end);
        if (dialogTo > dialogFrom) slept -= dialogTo - dialogFrom;
      }
    }
    return Math.round(slept);
  }

  // A sleep that ended before every command in flight started no longer
  // affects any age; nothing a running command overlaps is dropped.
  function pruneSleeps(commands: WatchedCommand[], now: number) {
    const oldestStart = commands.reduce(
      (oldest, c) => Math.min(oldest, now - c.wallMs),
      now
    );
    sleeps = sleeps.filter((sleep) => sleep.end > oldestStart);
  }

  function contextOf(c: WatchedCommand, now: number) {
    const sleptMs = sleptMsOf(c, now);
    const context = {
      schemaVersion: 1,
      timestamp: deps.nowIso(),
      command: c.command,
      lane: c.lane,
      thresholdMs: thresholdOf(c),
      ageMs: Math.max(0, c.ageMs - sleptMs),
      wallMs: c.wallMs,
      sleptMs,
      phase: c.phase,
      eventCount: c.eventCount,
      ...(c.sinceLastEventMs === undefined
        ? {}
        : { sinceLastEventMs: c.sinceLastEventMs }),
      ...c.details(),
    } as const;
    return c.lockWaitWarned
      ? { ...context, lockWaitWarned: c.lockWaitWarned }
      : context;
  }

  // Persists every command in flight for at least SIDECAR_MIN_WALL_MS,
  // including those the watchdog excludes, with only the abandoned-command fields.
  function writeSidecar(commands: WatchedCommand[]): void {
    if (!deps.sidecar) return;
    try {
      const at = deps.now();
      const entries: SidecarCommand[] = [];
      for (const c of commands) {
        if (c.wallMs < SIDECAR_MIN_WALL_MS) continue;
        const entry: SidecarCommand = {
          command: c.command,
          lane: c.lane,
          phase: c.phase,
          ageMs: Math.max(0, c.ageMs - sleptMsOf(c, at)),
          startedAt: Math.round(at - c.wallMs),
          lockWaitWarned: !!c.lockWaitWarned,
        };
        const highestLevel = levels.get(c.token);
        if (highestLevel !== undefined) entry.highestLevel = highestLevel;
        entries.push(entry);
      }
      deps.sidecar.write(entries);
    } catch {
      // Diagnostics must never break main.
    }
  }

  function tick() {
    let commands: WatchedCommand[] = [];
    try {
      // A tick can run on wake before the resume event arrives, when the sleep
      // is not known yet.
      if (suspendedAt !== undefined) return;
      const now = deps.now();
      commands = deps.inFlight();
      pruneSleeps(commands, now);
      let recorded = 0;
      for (const c of commands) {
        if (recorded >= MAX_RECORDS_PER_TICK) break;
        // The wait is the user's while a dialog is open.
        if (EXCLUDED_COMMANDS[c.command] || c.dialogOpen) continue;
        const thresholdMs = thresholdOf(c);
        const reached = levels.get(c.token) ?? 0;
        const ageMs = c.ageMs - sleptMsOf(c, now);
        const level = LEVELS.find(
          (l) => l > reached && ageMs >= l * thresholdMs
        );
        if (level === undefined) continue;
        levels.set(c.token, level);
        recorded++;
        deps.emit({ ...contextOf(c, now), kind: "stuckCommand", level });
      }
    } catch {
      // Diagnostics must never break main.
    }
    // After the levels above, so the file holds this tick's highest level.
    writeSidecar(commands);
  }

  return {
    start(): void {
      if (cancel) return;
      cancel = every(tick, TICK_MS);
    },

    stop(): void {
      cancel?.();
      cancel = undefined;
    },

    suspend(): void {
      try {
        suspendedAt ??= deps.now();
      } catch {
        // Diagnostics must never break main.
      }
    },

    resume(): void {
      try {
        if (suspendedAt === undefined) return;
        sleeps.push({ start: suspendedAt, end: deps.now() });
        suspendedAt = undefined;
      } catch {
        // Diagnostics must never break main.
      }
    },

    recordUnfinished(): void {
      let now: number;
      try {
        now = deps.now();
      } catch {
        return;
      }
      for (const c of deps.inFlight()) {
        try {
          const record: UnfinishedCommandRecord = {
            ...contextOf(c, now),
            kind: "unfinishedCommand",
          };
          const highestLevel = levels.get(c.token);
          if (highestLevel !== undefined) record.highestLevel = highestLevel;
          deps.emit(record);
        } catch {
          // Same: one bad command must not lose the others.
        }
      }
    },
  };
}
