// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { isRepositoryLockWaitLog } from "@shared/loreLogRelevance";

import { branchesBucket, filesBucket, revisionsBucket } from "./buckets";
import { lockKindFromMessage } from "./lockKind";
import { OBSERVABILITY_SCHEMA_VERSION } from "./types";
import { LORE_COMMAND_NAMES } from "../lore-allowlist";

import type { HandleRegistry } from "./handleRegistry";
import type {
  BranchesBucket,
  CommandMarks,
  CommandPhases,
  CommandRecord,
  CommandsInFlightSnapshot,
  FilesBucket,
  InFlightCommandSnapshot,
  Lane,
  LockHolderCandidate,
  LockKind,
  PhaseStats,
  RevisionHistoryBurstRecord,
  RevisionsBucket,
  SharedStoreUse,
  ViewScope,
  WatchedCommand,
} from "./types";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Branch Explorer fires one revisionHistory per branch, hundreds at once (see
// isHighVolumeRead in inProgressCommands.ts); one record each would swamp the
// journal, so they are aggregated per burst instead.
const BURST_COMMAND = "revisionHistory";
// Bursts are per repository; a root-less command still needs a key.
const NO_ROOT_BURST = "__none__";

// Bounds memory if commands start and never end; a burst is one entry.
const MAX_ENTRIES = 5000;

// Kept after a command ends: a join report can arrive after a fast command
// has finished.
const RECENT_COMMANDS = 1024;

// operationId was issued by main, but the check keeps a malformed id out of records.
const OPERATION_ID = /^[0-9A-Za-z_-]{1,64}$/;

// Both processes share one epoch domain, so a renderer mark further than this
// from main's clock is broken rather than skewed.
const SKEW_WINDOW_MS = 600_000;

const WRITE_COMMANDS: Record<string, true> = Object.assign(
  Object.create(null),
  {
    repositoryClone: true,
    revisionSync: true,
    fileStage: true,
    fileStageMerge: true,
    fileStageMove: true,
    fileUnstage: true,
    branchPush: true,
  }
);

// Legitimately run for minutes on a large repository, so the stuck-command
// watchdog gives them a longer threshold than reads.
const LONG_RUNNING_COMMANDS: Record<string, true> = Object.assign(
  Object.create(null),
  WRITE_COMMANDS,
  { branchSwitch: true, revisionCommit: true },
  Object.fromEntries(
    LORE_COMMAND_NAMES.filter((name) =>
      /^(branchMerge|revisionRevert)/.test(name)
    ).map((name) => [name, true])
  )
);

// Built once so per-event work is a single keyed lookup: deliver() sees every
// progress event, and inspecting them would cost on the hottest path.
const BEGIN_PHASE: Record<number, string> = Object.create(null);
const END_PHASE: Record<number, string> = Object.create(null);
{
  const tags = LoreEventTag as unknown as Record<string, number | string>;
  for (const name of Object.keys(tags)) {
    const value = tags[name];
    if (typeof value !== "number" || !name.endsWith("_BEGIN")) continue;
    const prefix = name.slice(0, -"_BEGIN".length);
    const endValue = tags[`${prefix}_END`];
    if (typeof endValue !== "number") continue;
    const phase = prefix.toLowerCase();
    BEGIN_PHASE[value] = phase;
    END_PHASE[endValue] = phase;
  }
}

const LOCK_TEXT = /lock/i;

const SNAPSHOT_LIMIT = 10;

type RendererMark = "dispatched" | "dialogStart" | "dialogEnd" | "delivered";
type PhaseKey = keyof CommandPhases;

interface Context {
  fileCount?: number;
  headRevision?: number;
  branchCount?: number;
  viewScope: ViewScope;
  sharedStore: SharedStoreUse;
}

interface Buckets {
  files: FilesBucket;
  revisions: RevisionsBucket;
  branches: BranchesBucket;
}

export interface CommandTimelineDeps {
  emit(record: CommandRecord | RevisionHistoryBurstRecord): void;
  now(): number;
  nowIso(): string;
  context(repositoryRoot: string | undefined): Context;
  sharedStorePathOf(repositoryRoot: string | undefined): string | undefined;
  handles: HandleRegistry;
  schedule(fn: () => void, ms: number): () => void;
  handledWaitMs?: number;
  burstIdleMs?: number;
}

export interface StartInfo {
  command: string;
  lane: Lane;
  correlationId: string;
  repositoryRoot?: string;
  receivedAt: number;
  enqueuedAt?: unknown;
  requestedAt?: unknown;
  operationId?: string;
  senderId?: number;
}

interface RecentCommand {
  sender: string;
  recordId: string;
}

interface Entry {
  commandId: string;
  // Written out instead of commandId: the renderer picks commandId, so it
  // could smuggle free text such as a branch name into records.
  recordId: string;
  command: string;
  lane: Lane;
  correlationId: string;
  operationId?: string;
  root: string | undefined;
  marks: CommandMarks;
  dialogStart?: number;
  dialogEnd?: number;
  eventCount: number;
  lastEventAt?: number;
  errorCode?: string;
  lockError: boolean;
  lockWaitWarned?: { atMs: number; lockKind: LockKind };
  lockHolderCandidates?: LockHolderCandidate[];
  inFlightAtDispatch: number;
  writePhases?: Record<string, number>;
  openPhases?: Record<string, number>;
  cancelRequested: boolean;
  ended: boolean;
  status: number;
  cancelled: boolean;
  refused: boolean;
  cancelEmitTimer?: () => void;
  cache?: "cold" | "warm";
  burst?: Burst;
  // Identifies the entry to the watchdog without handing it an id or the root.
  watchToken: object;
}

interface Burst {
  key: string;
  firstStart: number;
  lastEnd: number;
  count: number;
  inFlight: number;
  peak: number;
  phases: Partial<Record<PhaseKey, number[]>>;
  errors: number;
  cancelled: number;
  buckets: Buckets;
  // undefined before the first member; null once members disagree or one had none.
  operationId?: string | null;
  cancelIdle?: () => void;
}

function finite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function rendererMark(v: unknown, received: number): number | undefined {
  const at = finite(v);
  if (at === undefined || at < received - SKEW_WINDOW_MS) return undefined;
  // Must not place the request after main received it.
  return Math.min(at, received);
}

function burstKeyOf(root: string | undefined): string {
  return root ?? NO_ROOT_BURST;
}

function span(from: number | undefined, to: number | undefined) {
  return from === undefined || to === undefined
    ? undefined
    : Math.max(0, to - from);
}

function errorCodeName(code: unknown): string | undefined {
  if (typeof code !== "number") return undefined;
  const names = LoreErrorCode as unknown as Record<number, string | undefined>;
  return names[code] ?? String(code);
}

function nearestRank(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

function inFlightPhaseOf(m: CommandMarks): InFlightCommandSnapshot["phase"] {
  if (m.dispatched === undefined) return "queued";
  return m.firstEvent === undefined ? "waiting" : "streaming";
}

function phasesOf(e: Entry): CommandPhases {
  const m = e.marks;
  const phases: CommandPhases = {};
  const set = (key: PhaseKey, value: number | undefined) => {
    if (value !== undefined) phases[key] = value;
  };
  set("queueMs", span(m.enqueued, m.requested));
  set("ipcMs", span(m.requested, m.received));
  // A refused command never reached Lore, so only the renderer-side phases
  // describe it.
  if (e.refused) return phases;
  const dialogMs = span(e.dialogStart, e.dialogEnd);
  set("dialogMs", dialogMs);
  const policy = span(m.received, m.dispatched);
  set(
    "policyMs",
    policy === undefined ? undefined : Math.max(0, policy - (dialogMs ?? 0))
  );
  set("loreMs", span(m.dispatched, m.completed));
  set("deliveryMs", span(m.completed, m.delivered));
  set("handlingMs", span(m.delivered, m.handled));
  return phases;
}

export function createCommandTimeline(deps: CommandTimelineDeps) {
  const handledWaitMs = deps.handledWaitMs ?? 2000;
  const burstIdleMs = deps.burstIdleMs ?? 500;
  const entries: Record<string, Entry> = Object.create(null);
  const seenCommandRoots: Record<string, true> = Object.create(null);
  // Roots this timeline has seen, so handles on other repositories sharing a
  // store can be found without the registry exposing every root.
  const knownRoots: Record<string, true> = Object.create(null);
  let inFlight = 0;
  // Keyed by repository path, which is user-controlled.
  const bursts: Record<string, Burst> = Object.create(null);
  let burstCount = 0;
  let nonBurstEntries = 0;
  let dropped = 0;
  // Keyed by the renderer's commandId, which is renderer-controlled.
  const recent: Record<string, RecentCommand> = Object.create(null);
  // A ring in start order, so the oldest is evicted first.
  const recentOrder: Array<{ commandId: string; recordId: string }> = [];
  let recentNext = 0;

  function safeEmit(record: CommandRecord | RevisionHistoryBurstRecord) {
    try {
      deps.emit(record);
    } catch {
      // Diagnostics must never break the command they observe.
    }
  }

  function guard(fn: () => void) {
    try {
      fn();
    } catch {
      // Same: a recorder fault must not reach invokeClaimed.
    }
  }

  function bucketsFor(root: string | undefined): Buckets & Context {
    const ctx = deps.context(root);
    return {
      ...ctx,
      files: filesBucket(ctx.fileCount),
      revisions: revisionsBucket(ctx.headRevision),
      branches: branchesBucket(ctx.branchCount),
    };
  }

  function sharesLock(
    a: string | undefined,
    b: string | undefined,
    storeOfB: string | undefined
  ): boolean {
    if (!a) return false;
    if (a === b) return true;
    return storeOfB !== undefined && deps.sharedStorePathOf(a) === storeOfB;
  }

  function candidatesFor(self: Entry): LockHolderCandidate[] {
    const now = deps.now();
    const root = self.root;
    const store = deps.sharedStorePathOf(root);
    const selfDispatched = self.marks.dispatched ?? now;
    const candidates: LockHolderCandidate[] = [];

    for (const id of Object.keys(entries)) {
      const other = entries[id];
      if (other === self || other.ended) continue;
      if (!sharesLock(other.root, root, store)) continue;
      const since = other.marks.dispatched ?? other.marks.received;
      // Cancelling on the shared worker stops the events, not the native
      // call, so the call may still hold the lock.
      if (other.cancelRequested && other.lane === "shared-worker") {
        candidates.push({
          kind: "cancelledCall",
          command: other.command,
          lane: other.lane,
          ageMs: Math.max(0, now - since),
        });
      } else if (
        other.marks.dispatched !== undefined &&
        other.marks.dispatched < selfDispatched
      ) {
        candidates.push({
          kind: "command",
          command: other.command,
          lane: other.lane,
          ageMs: Math.max(0, now - other.marks.dispatched),
        });
      }
    }

    for (const handleRoot of Object.keys(knownRoots)) {
      if (!sharesLock(handleRoot, root, store)) continue;
      for (const h of deps.handles.list(handleRoot)) {
        candidates.push({
          kind: h.kind === "store" ? "storeHandle" : "treeHandle",
          command: h.command,
          lane: h.lane,
          ageMs: Math.max(0, now - h.openedAt),
        });
      }
    }

    return candidates;
  }

  // Only on lock evidence: the cached list goes into the CommandRecord, which
  // may be sent.
  function captureCandidates(self: Entry) {
    if (self.lockHolderCandidates) return;
    self.lockHolderCandidates = candidatesFor(self);
  }

  function recordOf(e: Entry, cache: "cold" | "warm"): CommandRecord {
    const ctx = bucketsFor(e.root);
    const writePhases = e.writePhases ?? {};
    const record: CommandRecord = {
      kind: "command",
      schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
      timestamp: deps.nowIso(),
      commandId: e.recordId,
      correlationId: e.correlationId,
      operationId: e.operationId ?? null,
      command: e.command,
      lane: e.lane,
      marks: { ...e.marks },
      phases: phasesOf(e),
      writePhases: Object.keys(writePhases).map((name) => ({
        name,
        durationMs: writePhases[name],
      })),
      eventCount: e.eventCount,
      inFlightAtDispatch: e.inFlightAtDispatch,
      files: ctx.files,
      revisions: ctx.revisions,
      branches: ctx.branches,
      viewScope: ctx.viewScope,
      sharedStore: ctx.sharedStore,
      cache,
      status: e.status,
      cancelled: e.cancelled,
    };
    if (e.lockWaitWarned) record.lockWaitWarned = { ...e.lockWaitWarned };
    if (e.lockHolderCandidates) {
      record.lockHolderCandidates = e.lockHolderCandidates;
    }
    if (e.errorCode !== undefined) record.errorCode = e.errorCode;
    if (e.refused) record.refused = true;
    return record;
  }

  function remember(commandId: string, sender: string, recordId: string) {
    const evicted = recentOrder[recentNext];
    // A reused commandId owns a newer slot; only that slot may evict it.
    if (evicted && recent[evicted.commandId]?.recordId === evicted.recordId) {
      delete recent[evicted.commandId];
    }
    recentOrder[recentNext] = { commandId, recordId };
    recentNext = (recentNext + 1) % RECENT_COMMANDS;
    recent[commandId] = { sender, recordId };
  }

  function cacheStateOf(e: Entry): "cold" | "warm" {
    const key = `${e.command}\u0000${e.root ?? ""}`;
    if (seenCommandRoots[key]) return "warm";
    seenCommandRoots[key] = true;
    return "cold";
  }

  function emitCommand(e: Entry) {
    // A timer that fires after handled() already emitted must not emit again.
    if (entries[e.commandId] !== e) return;
    e.cancelEmitTimer?.();
    delete entries[e.commandId];
    nonBurstEntries = Math.max(0, nonBurstEntries - 1);
    safeEmit(recordOf(e, e.cache ?? "warm"));
  }

  function clampHandled(e: Entry) {
    const floor = e.marks.delivered ?? e.marks.completed;
    if (e.marks.handled !== undefined && floor !== undefined) {
      e.marks.handled = Math.max(e.marks.handled, floor);
    }
  }

  function closeBurst(b: Burst) {
    if (bursts[b.key] !== b || b.inFlight > 0) return;
    delete bursts[b.key];
    burstCount = Math.max(0, burstCount - 1);
    const phases: Partial<Record<PhaseKey, PhaseStats>> = {};
    for (const key of Object.keys(b.phases) as PhaseKey[]) {
      const sorted = [...(b.phases[key] ?? [])].sort((x, y) => x - y);
      if (sorted.length === 0) continue;
      phases[key] = {
        p50: nearestRank(sorted, 50),
        p95: nearestRank(sorted, 95),
        max: sorted[sorted.length - 1],
      };
    }
    const record: RevisionHistoryBurstRecord = {
      kind: "revisionHistoryBurst",
      schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
      timestamp: deps.nowIso(),
      count: b.count,
      peakConcurrency: b.peak,
      durationMs: Math.max(0, b.lastEnd - b.firstStart),
      phases,
      files: b.buckets.files,
      revisions: b.buckets.revisions,
      branches: b.buckets.branches,
      errors: b.errors,
      cancelled: b.cancelled,
    };
    if (b.operationId) record.operationId = b.operationId;
    safeEmit(record);
  }

  function joinBurst(e: Entry) {
    const key = burstKeyOf(e.root);
    let burst = bursts[key];
    if (!burst) {
      const { files, revisions, branches } = bucketsFor(e.root);
      burst = {
        key,
        firstStart: e.marks.received,
        lastEnd: e.marks.received,
        count: 0,
        inFlight: 0,
        peak: 0,
        phases: {},
        errors: 0,
        cancelled: 0,
        buckets: { files, revisions, branches },
      };
      bursts[key] = burst;
      burstCount++;
    }
    burst.cancelIdle?.();
    burst.cancelIdle = undefined;
    burst.count++;
    burst.inFlight++;
    burst.peak = Math.max(burst.peak, burst.inFlight);
    // A burst names an operation only when every member came from it.
    if (burst.operationId === undefined) {
      burst.operationId = e.operationId ?? null;
    } else if (burst.operationId !== e.operationId) {
      burst.operationId = null;
    }
    e.burst = burst;
  }

  // TODO: burst members leave at end without waiting for handled, so a burst
  // carries no handlingMs (ref 26760)
  function leaveBurst(e: Entry) {
    delete entries[e.commandId];
    const b = e.burst;
    if (!b) return;
    b.inFlight = Math.max(0, b.inFlight - 1);
    b.lastEnd = Math.max(b.lastEnd, e.marks.completed ?? deps.now());
    const phases = phasesOf(e);
    for (const [key, value] of Object.entries(phases) as [PhaseKey, number][]) {
      (b.phases[key] ??= []).push(value);
    }
    if (e.cancelled) b.cancelled++;
    else if (e.status !== 0) b.errors++;
    if (b.inFlight === 0) {
      b.cancelIdle = deps.schedule(() => closeBurst(b), burstIdleMs);
    }
  }

  return {
    start(commandId: string, info: StartInfo): string | undefined {
      let recordId: string | undefined;
      guard(() => {
        if (entries[commandId]) return;
        const isBurst = info.command === BURST_COMMAND;
        const opensEntry = !isBurst || !bursts[burstKeyOf(info.repositoryRoot)];
        // Only the observation is dropped; the command itself still runs.
        if (opensEntry && nonBurstEntries + burstCount >= MAX_ENTRIES) {
          dropped++;
          return;
        }
        const received = info.receivedAt;
        const requested = rendererMark(info.requestedAt, received);
        const enqueued = rendererMark(info.enqueuedAt, received);
        const marks: CommandMarks = { received };
        if (enqueued !== undefined) marks.enqueued = enqueued;
        if (requested !== undefined) marks.requested = requested;
        const entry: Entry = {
          commandId,
          recordId: randomUUID(),
          command: info.command,
          lane: info.lane,
          correlationId: info.correlationId,
          root: info.repositoryRoot,
          marks,
          eventCount: 0,
          lockError: false,
          inFlightAtDispatch: 0,
          cancelRequested: false,
          ended: false,
          status: 0,
          cancelled: false,
          refused: false,
          watchToken: {},
        };
        if (
          typeof info.operationId === "string" &&
          OPERATION_ID.test(info.operationId)
        ) {
          entry.operationId = info.operationId;
        }
        if (WRITE_COMMANDS[info.command]) {
          entry.writePhases = Object.create(null);
          entry.openPhases = Object.create(null);
        }
        entries[commandId] = entry;
        inFlight++;
        if (info.repositoryRoot) knownRoots[info.repositoryRoot] = true;
        if (isBurst) joinBurst(entry);
        else nonBurstEntries++;
        if (info.senderId !== undefined) {
          remember(commandId, String(info.senderId), entry.recordId);
        }
        recordId = entry.recordId;
      });
      return recordId;
    },

    mark(commandId: string, mark: RendererMark): void {
      guard(() => {
        const e = entries[commandId];
        if (!e) return;
        const now = deps.now();
        switch (mark) {
          case "dispatched":
            e.marks.dispatched = now;
            // Others only: the command itself is always in flight here.
            e.inFlightAtDispatch = Math.max(0, inFlight - 1);
            break;
          case "dialogStart":
            e.dialogStart = now;
            break;
          case "dialogEnd":
            e.dialogEnd = now;
            break;
          case "delivered":
            e.marks.delivered = now;
            break;
        }
      });
    },

    event(commandId: string, event: LoreEvent): void {
      guard(() => {
        const e = entries[commandId];
        if (!e || e.ended) return;
        const now = deps.now();
        e.eventCount++;
        e.lastEventAt = now;
        if (e.marks.firstEvent === undefined) e.marks.firstEvent = now;

        if (event.tag === LoreEventTag.COMPLETE) {
          e.marks.completed = now;
          if (event.data.status !== 0) {
            e.errorCode = errorCodeName(event.data.error?.errorCode);
            if (LOCK_TEXT.test(event.data.error?.message ?? "")) {
              e.lockError = true;
            }
          }
          return;
        }
        if (event.tag === LoreEventTag.LOG) {
          if (!e.lockWaitWarned && isRepositoryLockWaitLog(event)) {
            e.lockWaitWarned = {
              atMs: now,
              lockKind: lockKindFromMessage(
                event.data.message ?? "",
                e.root,
                deps.sharedStorePathOf(e.root)
              ),
            };
            captureCandidates(e);
          }
          return;
        }
        if (!e.writePhases || !e.openPhases) return;
        const begin = BEGIN_PHASE[event.tag];
        if (begin !== undefined) {
          e.openPhases[begin] = now;
          return;
        }
        const end = END_PHASE[event.tag];
        if (end === undefined) return;
        const startedAt = e.openPhases[end];
        if (startedAt === undefined) return;
        delete e.openPhases[end];
        e.writePhases[end] =
          (e.writePhases[end] ?? 0) + Math.max(0, now - startedAt);
      });
    },

    cancelRequested(commandId: string): void {
      guard(() => {
        const e = entries[commandId];
        if (e) e.cancelRequested = true;
      });
    },

    end(
      commandId: string,
      result: { status: number; cancelled: boolean; refused?: boolean }
    ): void {
      guard(() => {
        const e = entries[commandId];
        if (!e || e.ended) return;
        e.ended = true;
        inFlight = Math.max(0, inFlight - 1);
        e.marks.completed ??= deps.now();
        e.status = result.status;
        e.cancelled = result.cancelled;
        e.refused = !!result.refused;
        if (
          result.status !== 0 &&
          (e.lockError || LOCK_TEXT.test(e.errorCode ?? ""))
        ) {
          captureCandidates(e);
        }
        if (e.command === BURST_COMMAND) {
          leaveBurst(e);
          return;
        }
        e.cache = cacheStateOf(e);
        if (e.refused || e.marks.handled !== undefined) {
          clampHandled(e);
          emitCommand(e);
          return;
        }
        e.cancelEmitTimer = deps.schedule(
          () => guard(() => emitCommand(e)),
          handledWaitMs
        );
      });
    },

    handled(commandId: string, handledAt: unknown): void {
      guard(() => {
        const e = entries[commandId];
        const at = finite(handledAt);
        if (!e || at === undefined || e.command === BURST_COMMAND) return;
        const now = deps.now();
        if (Math.abs(at - now) > SKEW_WINDOW_MS) return;
        e.marks.handled = Math.min(at, now);
        clampHandled(e);
        if (e.ended) emitCommand(e);
      });
    },

    // Only the sender that started a command may name it, so one renderer
    // cannot attach another's command to its operation.
    recordIdFor(
      senderId: number | string,
      commandId: string
    ): string | undefined {
      const known = recent[commandId];
      return known && known.sender === String(senderId)
        ? known.recordId
        : undefined;
    },

    // Quit cannot wait for handled marks or a burst's idle timer, so this
    // emits now what those timers would have. Running commands are left out.
    flush(): void {
      for (const id of Object.keys(entries)) {
        const e = entries[id];
        if (e.ended && !e.burst) guard(() => emitCommand(e));
      }
      for (const key of Object.keys(bursts)) {
        const b = bursts[key];
        if (b.inFlight > 0) continue;
        guard(() => {
          b.cancelIdle?.();
          closeBurst(b);
        });
      }
    },

    inFlightCount(): number {
      return inFlight;
    },

    // For freeze records: names and phases only, never the root or an id.
    inFlightSnapshot(): CommandsInFlightSnapshot {
      const now = deps.now();
      const running = Object.values(entries)
        .filter((e) => !e.ended)
        .sort((a, b) => a.marks.received - b.marks.received);
      return {
        total: running.length,
        commands: running.slice(0, SNAPSHOT_LIMIT).map((e) => ({
          command: e.command,
          lane: e.lane,
          phase: inFlightPhaseOf(e.marks),
          ageMs: Math.max(0, Math.round(now - e.marks.received)),
          lockWaitWarned: !!e.lockWaitWarned,
        })),
      };
    },

    // For the stuck-command watchdog: like inFlightSnapshot, never the root or
    // an id. details() is lazy, as candidates and buckets cost a lookup, and
    // leaves the entry untouched so the CommandRecord is unchanged.
    watchInFlight(): WatchedCommand[] {
      const now = deps.now();
      return Object.values(entries)
        .filter((e) => !e.ended)
        .sort((a, b) => a.marks.received - b.marks.received)
        .map((e) => {
          const wallMs = Math.max(0, Math.round(now - e.marks.received));
          // A closed dialog's time was the user's, as in policyMs.
          const dialogMs = span(e.dialogStart, e.dialogEnd) ?? 0;
          const watched: WatchedCommand = {
            token: e.watchToken,
            command: e.command,
            lane: e.lane,
            longRunning: !!LONG_RUNNING_COMMANDS[e.command],
            dialogOpen:
              e.dialogStart !== undefined &&
              (e.dialogEnd === undefined || e.dialogEnd < e.dialogStart),
            ageMs: Math.max(0, wallMs - Math.round(dialogMs)),
            wallMs,
            phase: inFlightPhaseOf(e.marks),
            eventCount: e.eventCount,
            details: () => {
              const { files, revisions, branches } = bucketsFor(e.root);
              return {
                lockHolderCandidates: candidatesFor(e),
                files,
                revisions,
                branches,
              };
            },
          };
          if (e.lockWaitWarned) {
            const { atMs, lockKind } = e.lockWaitWarned;
            watched.lockWaitWarned = { atMs, lockKind };
          }
          if (
            e.dialogStart !== undefined &&
            e.dialogEnd !== undefined &&
            e.dialogEnd >= e.dialogStart
          ) {
            watched.closedDialog = { start: e.dialogStart, end: e.dialogEnd };
          }
          if (e.lastEventAt !== undefined) {
            watched.sinceLastEventMs = Math.max(
              0,
              Math.round(now - e.lastEventAt)
            );
          }
          return watched;
        });
    },

    droppedCount(): number {
      return dropped;
    },
  };
}
