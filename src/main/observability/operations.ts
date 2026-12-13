// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";

import {
  isIpcStepChannel,
  isMetaChangeKind,
  isOperationKind,
  isOperationTrigger,
  isStepName,
} from "@shared/observabilityOperations";

import { branchesBucket, filesBucket, revisionsBucket } from "./buckets";
import { OBSERVABILITY_SCHEMA_VERSION } from "./types";

import type {
  OpenOperationsSnapshot,
  OperationRecord,
  OperationStep,
  SharedStoreUse,
  ViewScope,
} from "./types";
import type {
  MetaChangeKind,
  OperationKind,
  OperationOutcome,
  OperationTrigger,
} from "@shared/observabilityOperations";

// Command ids and operation keys are renderer-supplied, so anything not shaped
// like a random id stays out of records; same rule as commandTimeline.
const OPAQUE_ID = /^[0-9A-Za-z_-]{1,64}$/;

const MAX_STEPS = 64;
const SNAPSHOT_LIMIT = 10;
// Per list; an operation that starts more commands than this (Branch Explorer
// fires hundreds) would otherwise make one record unbounded.
const MAX_COMMANDS = 256;
// Command records can arrive just after their operation settled.
const OWNS_GRACE_MS = 10_000;
// Per sender, bounds the closed-key memory used for cause, supersededBy, the
// grace window and collision refusal; older keys are treated as unknown. The
// open limit (8/s plus a burst of 32) allows ~112 opens in one grace window.
const RECENT_PER_SENDER = 256;

const WRITE_KINDS: Record<string, true> = Object.assign(Object.create(null), {
  switchBranch: true,
  sync: true,
  commit: true,
});

interface Context {
  fileCount?: number;
  headRevision?: number;
  branchCount?: number;
  viewScope: ViewScope;
  sharedStore: SharedStoreUse;
}

export interface OperationRegistryDeps {
  emit(r: OperationRecord): void;
  now(): number;
  nowIso(): string;
  context(root?: string): Context;
  schedule(fn: () => void, ms: number): () => void;
  maxOpenPerSender?: number;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
}

export interface OpenRequest {
  key: unknown;
  kind: unknown;
  trigger: unknown;
  cause?: unknown;
  metaKinds?: unknown;
  repositoryRoot?: string;
}

interface Closed {
  slot: string;
  recordId: string;
  endedAt: number;
}

interface RecentRing {
  bySlot: Record<string, Closed>;
  // In close order, so the slot at next is the oldest once the ring is full.
  order: Closed[];
  next: number;
}

interface Entry {
  // Minted by main; the only operation id that reaches a record.
  id: string;
  // Sender-qualified renderer key; never recorded.
  slot: string;
  sender: string;
  kind: OperationKind;
  trigger: OperationTrigger;
  root?: string;
  start: number;
  firstVisible?: number;
  firstVisibleFallback: boolean;
  cause?: string;
  metaKinds?: MetaChangeKind[];
  started: string[];
  joined: string[];
  seenStarted: Record<string, true>;
  seenJoined: Record<string, true>;
  droppedCommands: number;
  cached: number;
  steps: OperationStep[];
  droppedSteps: number;
  cancelTimeout?: () => void;
}

function isDuration(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

// Counters are fed by the renderer, so they stop rather than lose precision.
export function saturatingIncrement(n: number): number {
  return n < Number.MAX_SAFE_INTEGER ? n + 1 : Number.MAX_SAFE_INTEGER;
}

function recordableId(id: string): string {
  return OPAQUE_ID.test(id) ? id : "non-opaque";
}

function validStep(step: unknown): OperationStep | undefined {
  if (typeof step !== "object" || step === null) return undefined;
  const s = step as Record<string, unknown>;
  const { durationMs, startOffsetMs } = s;
  if (!isDuration(durationMs) || !isDuration(startOffsetMs)) return undefined;
  if (s.type === "step" && isStepName(s.name)) {
    return { type: "step", name: s.name, durationMs, startOffsetMs };
  }
  if (
    s.type === "ipc" &&
    isIpcStepChannel(s.channel) &&
    typeof s.ok === "boolean"
  ) {
    return {
      type: "ipc",
      channel: s.channel,
      durationMs,
      startOffsetMs,
      ok: s.ok,
    };
  }
  return undefined;
}

function validMetaKinds(
  v: unknown
): { ok: true; kinds?: MetaChangeKind[] } | { ok: false } {
  if (v === undefined) return { ok: true };
  if (!Array.isArray(v) || !v.every(isMetaChangeKind)) return { ok: false };
  return { ok: true, kinds: [...new Set(v)] };
}

export function createOperationRegistry(deps: OperationRegistryDeps) {
  const maxOpenPerSender = deps.maxOpenPerSender ?? 64;
  const readTimeoutMs = deps.readTimeoutMs ?? 120_000;
  const writeTimeoutMs = deps.writeTimeoutMs ?? 900_000;

  // Keyed by slotOf(sender, key): the key is renderer-controlled, and
  // qualifying it by sender keeps one window's keys out of another's reach.
  const open: Record<string, Entry> = Object.create(null);
  // One ring per sender, so one window's closes never evict another's.
  const recentBySender: Record<string, RecentRing> = Object.create(null);
  // Per sender, oldest first, so the cap can abandon the oldest.
  const openBySender: Record<string, string[]> = Object.create(null);
  let openTotal = 0;

  function guard<T>(fn: () => T, fallback: T): T {
    try {
      return fn();
    } catch {
      // Diagnostics must never break the action they observe.
      return fallback;
    }
  }

  function slotOf(senderId: string | number, key: unknown): string | undefined {
    return typeof key === "string" && OPAQUE_ID.test(key)
      ? `${String(senderId)}\u0000${key}`
      : undefined;
  }

  function entryOf(senderId: string | number, key: unknown): Entry | undefined {
    const slot = slotOf(senderId, key);
    return slot === undefined ? undefined : open[slot];
  }

  function recentOf(senderId: string | number, slot: string | undefined) {
    if (slot === undefined) return undefined;
    return recentBySender[String(senderId)]?.bySlot[slot];
  }

  function recordIdOf(
    senderId: string | number,
    slot: string | undefined
  ): string | undefined {
    if (slot === undefined) return undefined;
    return open[slot]?.id ?? recentOf(senderId, slot)?.recordId;
  }

  function inGrace(closed: Closed): boolean {
    return deps.now() - closed.endedAt <= OWNS_GRACE_MS;
  }

  function remember(sender: string, slot: string, recordId: string) {
    const ring = (recentBySender[sender] ??= {
      bySlot: Object.create(null),
      order: [],
      next: 0,
    });
    const closed: Closed = { slot, recordId, endedAt: deps.now() };
    if (ring.order.length < RECENT_PER_SENDER) {
      ring.order.push(closed);
    } else {
      const oldest = ring.order[ring.next];
      // Evicting a key still in grace would drop a late command's link; the
      // unremembered close loses only its own grace and cause translation.
      if (inGrace(oldest)) return;
      if (ring.bySlot[oldest.slot] === oldest) delete ring.bySlot[oldest.slot];
      ring.order[ring.next] = closed;
      ring.next = (ring.next + 1) % RECENT_PER_SENDER;
    }
    ring.bySlot[slot] = closed;
  }

  function clampMark(e: Entry, at: unknown): number {
    const now = deps.now();
    const value = typeof at === "number" && Number.isFinite(at) ? at : now;
    return Math.min(Math.max(value, e.start), Math.max(e.start, now));
  }

  function close(
    e: Entry,
    outcome: OperationOutcome,
    settled?: number,
    supersededBy?: string
  ) {
    if (open[e.slot] !== e) return;
    delete open[e.slot];
    openTotal = Math.max(0, openTotal - 1);
    e.cancelTimeout?.();
    const list = openBySender[e.sender];
    if (list) {
      const i = list.indexOf(e.slot);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) delete openBySender[e.sender];
    }
    remember(e.sender, e.slot, e.id);

    const ctx = deps.context(e.root);
    const marks: OperationRecord["marks"] = { start: e.start };
    if (outcome !== "superseded" && e.firstVisible !== undefined) {
      marks.firstVisible = e.firstVisible;
    }
    if (settled !== undefined) marks.settled = settled;
    const record: OperationRecord = {
      kind: "operation",
      schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
      timestamp: deps.nowIso(),
      operationId: e.id,
      operationKind: e.kind,
      trigger: e.trigger,
      marks,
      outcome,
      commands: {
        started: e.started.map(recordableId),
        joined: e.joined.map(recordableId),
        cached: e.cached,
        ...(e.droppedCommands > 0
          ? { droppedCommands: e.droppedCommands }
          : {}),
      },
      steps: e.steps,
      files: filesBucket(ctx.fileCount),
      revisions: revisionsBucket(ctx.headRevision),
      branches: branchesBucket(ctx.branchCount),
      viewScope: ctx.viewScope,
      sharedStore: ctx.sharedStore,
    };
    if (marks.firstVisible !== undefined && e.firstVisibleFallback) {
      record.firstVisibleFallback = true;
    }
    if (e.droppedSteps > 0) record.droppedSteps = e.droppedSteps;
    if (e.cause !== undefined) record.cause = e.cause;
    if (supersededBy !== undefined) record.supersededBy = supersededBy;
    if (e.metaKinds) record.metaKinds = e.metaKinds;
    try {
      deps.emit(record);
    } catch {
      // Same: a sink fault must not reach the caller.
    }
  }

  function abandon(e: Entry) {
    close(e, "abandoned");
  }

  return {
    open(senderId: string | number, req: OpenRequest): boolean {
      return guard(() => {
        const { kind, trigger } = req;
        if (!isOperationKind(kind) || !isOperationTrigger(trigger)) {
          return false;
        }
        const meta = validMetaKinds(req.metaKinds);
        if (!meta.ok) return false;
        const slot = slotOf(senderId, req.key);
        // A reused key would make cause and supersededBy ambiguous.
        if (slot === undefined || recordIdOf(senderId, slot) !== undefined) {
          return false;
        }
        const sender = String(senderId);

        const list = (openBySender[sender] ??= []);
        while (list.length >= maxOpenPerSender) {
          const oldest = open[list[0]];
          if (oldest) abandon(oldest);
          else list.shift();
        }

        const id = randomUUID();
        const entry: Entry = {
          id,
          slot,
          sender,
          kind,
          trigger,
          start: deps.now(),
          firstVisibleFallback: false,
          started: [],
          joined: [],
          seenStarted: Object.create(null),
          seenJoined: Object.create(null),
          droppedCommands: 0,
          cached: 0,
          steps: [],
          droppedSteps: 0,
        };
        if (typeof req.repositoryRoot === "string") {
          entry.root = req.repositoryRoot;
        }
        // Resolved for this sender only, so a cause can never name another
        // window's operation.
        const cause = recordIdOf(sender, slotOf(sender, req.cause));
        if (cause !== undefined) entry.cause = cause;
        if (meta.kinds) entry.metaKinds = meta.kinds;

        open[slot] = entry;
        openTotal++;
        (openBySender[sender] ??= []).push(slot);
        entry.cancelTimeout = deps.schedule(
          () => guard(() => abandon(entry), undefined),
          WRITE_KINDS[kind] ? writeTimeoutMs : readTimeoutMs
        );
        return true;
      }, false);
    },

    owns(senderId: string | number, key: string): boolean {
      return guard(() => {
        const slot = slotOf(senderId, key);
        if (slot === undefined) return false;
        if (open[slot]) return true;
        const closed = recentOf(senderId, slot);
        return !!closed && inGrace(closed);
      }, false);
    },

    recordIdFor(senderId: string | number, key: string): string | undefined {
      return guard(
        () => recordIdOf(senderId, slotOf(senderId, key)),
        undefined
      );
    },

    addCommand(
      senderId: string | number,
      key: string,
      commandId: string
    ): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e || typeof commandId !== "string") return;
        if (e.seenStarted[commandId]) return;
        // A command this operation started is not also one it joined.
        if (e.seenJoined[commandId]) {
          delete e.seenJoined[commandId];
          e.joined.splice(e.joined.indexOf(commandId), 1);
        }
        // Past the cap ids are not remembered, so the seen sets stay bounded;
        // a repeat is then counted again, overstating the drops.
        if (e.started.length >= MAX_COMMANDS) {
          e.droppedCommands = saturatingIncrement(e.droppedCommands);
          return;
        }
        e.seenStarted[commandId] = true;
        e.started.push(commandId);
      }, undefined);
    },

    addJoined(senderId: string | number, key: string, commandId: string): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e || typeof commandId !== "string") return;
        if (e.seenJoined[commandId] || e.seenStarted[commandId]) return;
        // Same bound as addCommand: a repeat past the cap is counted again.
        if (e.joined.length >= MAX_COMMANDS) {
          e.droppedCommands = saturatingIncrement(e.droppedCommands);
          return;
        }
        e.seenJoined[commandId] = true;
        e.joined.push(commandId);
      }, undefined);
    },

    addCached(senderId: string | number, key: string): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (e) e.cached = saturatingIncrement(e.cached);
      }, undefined);
    },

    addStep(senderId: string | number, key: string, step: unknown): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e) return;
        const valid = validStep(step);
        if (!valid) return;
        if (e.steps.length >= MAX_STEPS) {
          e.droppedSteps = saturatingIncrement(e.droppedSteps);
          return;
        }
        e.steps.push(valid);
      }, undefined);
    },

    markFirstVisible(
      senderId: string | number,
      key: string,
      at: number,
      fallback: boolean
    ): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e || e.firstVisible !== undefined) return;
        e.firstVisible = clampMark(e, at);
        e.firstVisibleFallback = !!fallback;
      }, undefined);
    },

    // The superseder must translate for the same sender, so a window cannot
    // name another window's operation as its superseder.
    supersede(senderId: string | number, key: string, byKey: string): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e || byKey === key) return;
        // The renderer has already let go of the source, so an untranslatable
        // superseder still closes it rather than leaving it to time out.
        const by = recordIdOf(senderId, slotOf(senderId, byKey));
        close(e, "superseded", clampMark(e, undefined), by);
      }, undefined);
    },

    settle(
      senderId: string | number,
      key: string,
      outcome: "ok" | "error" | "cancelled",
      at?: number
    ): void {
      guard(() => {
        const e = entryOf(senderId, key);
        if (!e) return;
        if (
          outcome !== "ok" &&
          outcome !== "error" &&
          outcome !== "cancelled"
        ) {
          return;
        }
        close(e, outcome, clampMark(e, at));
      }, undefined);
    },

    flushAll(): void {
      for (const slot of Object.keys(open)) {
        guard(() => abandon(open[slot]), undefined);
      }
    },

    // The window is gone, so its open operations can no longer settle.
    dropSender(senderId: string | number): void {
      const sender = String(senderId);
      for (const slot of [...(openBySender[sender] ?? [])]) {
        guard(() => {
          const e = open[slot];
          if (e) abandon(e);
        }, undefined);
      }
      delete openBySender[sender];
      delete recentBySender[sender];
    },

    openCount(): number {
      return openTotal;
    },

    // For freeze records: kind and trigger only, never the root, key or id.
    openSnapshot(): OpenOperationsSnapshot {
      const now = deps.now();
      const entries = Object.values(open).sort((a, b) => a.start - b.start);
      return {
        total: entries.length,
        operations: entries.slice(0, SNAPSHOT_LIMIT).map((e) => ({
          operationKind: e.kind,
          trigger: e.trigger,
          ageMs: Math.max(0, Math.round(now - e.start)),
        })),
      };
    },
  };
}
