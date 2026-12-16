// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hiResNow } from "@renderer/utils/hiResNow";
import {
  isWriteOperationKind,
  OPERATION_READ_TIMEOUT_MS,
  OPERATION_WRITE_TIMEOUT_MS,
} from "@shared/observabilityOperations";

import type {
  IpcStepChannel,
  MetaChangeKind,
  OperationKind,
  OperationTrigger,
  StepName,
} from "@shared/observabilityOperations";

type SettleOutcome = "ok" | "error" | "cancelled";

type OperationStep =
  | { type: "step"; name: StepName; durationMs: number; startOffsetMs: number }
  | {
      type: "ipc";
      channel: IpcStepChannel;
      durationMs: number;
      startOffsetMs: number;
      ok: boolean;
    };

type OperationRecordPayload =
  | { kind: "operationStep"; operationId: string; step: OperationStep }
  | { kind: "operationJoined"; operationId: string; commandId: string }
  | { kind: "operationCached"; operationId: string }
  | {
      kind: "operationFirstVisible";
      operationId: string;
      at: number;
      fallback: boolean;
    }
  | {
      kind: "operationSettled";
      operationId: string;
      outcome: SettleOutcome;
      at: number;
    }
  | { kind: "operationSuperseded"; operationId: string; by: string };

interface OpenOperationRequest {
  key: string;
  kind: OperationKind;
  trigger: OperationTrigger;
  cause?: string;
  metaKinds?: MetaChangeKind[];
}

// Local view of the preload bridge: every member is optional because an older
// preload, a plugin host or a test may lack it.
interface OperationBridge {
  openObservabilityOperation?: (
    request: OpenOperationRequest
  ) => Promise<boolean>;
  recordObservability?: (payload: OperationRecordPayload) => void;
}

export interface OperationHandle {
  readonly kind: OperationKind | undefined;
  readonly trigger: OperationTrigger | undefined;
  id(): string | undefined;
  step<T>(name: StepName, fn: () => T): T;
  ipc<T>(channel: IpcStepChannel, call: () => Promise<T>): Promise<T>;
  joined(commandId: string): void;
  cached(): void;
  markFirstVisible(fallback?: boolean): void;
  settle(outcome: SettleOutcome): void;
  supersededBy(other: OperationHandle): void;
  isDone(): boolean;
  whenFirstVisible(): Promise<boolean>;
  settleWhenVisible(outcome: SettleOutcome, timeoutMs?: number): void;
}

// A record is emitted at settle, so an "ok" settle waits this long for a late
// first-visible mark that would otherwise be lost.
const SETTLE_WHEN_VISIBLE_TIMEOUT_MS = 5000;

function bridge(): OperationBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.api as unknown as OperationBridge | undefined;
}

function send(payload: OperationRecordPayload): void {
  try {
    bridge()?.recordObservability?.(payload);
  } catch {
    // Observability is best-effort.
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

// 16 random bytes as base64url, 22 characters. getRandomValues, unlike
// randomUUID, does not need a secure context.
function generateKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// The key is cleared once main rejects the open; main drops records for an
// unbound key anyway, so this only saves the sends.
interface HandleState {
  key: string | undefined;
  // The timeline the open was recorded in; unset once released or never
  // recorded.
  timeline?: OperationTimeline;
  interval?: OpenInterval;
  releaseTimer?: ReturnType<typeof setTimeout>;
}

// Times are performance.now(), the clock of PerformanceEntry.startTime;
// hiResNow adds timeOrigin and must not be compared with them.
interface OpenInterval {
  kind: OperationKind;
  openedAt: number;
  // When main abandons the operation. A busy renderer can run the release
  // timer late, so attribution never reaches past this.
  deadline: number;
  closedAt?: number;
}

interface OperationTimeline {
  open: OpenInterval[];
  // Ordered by closedAt, so the oldest are pruned from the front.
  closed: OpenInterval[];
}

// Long tasks are delivered shortly after they end; closed intervals only need
// to outlive that delay.
const CLOSED_INTERVAL_RETENTION_MS = 120_000;
const MAX_CLOSED_INTERVALS = 1000;

let timeline: OperationTimeline = { open: [], closed: [] };

function pruneClosed(target: OperationTimeline, now: number): void {
  const cutoff = now - CLOSED_INTERVAL_RETENTION_MS;
  let drop = Math.max(0, target.closed.length - MAX_CLOSED_INTERVALS);
  while (
    drop < target.closed.length &&
    (target.closed[drop].closedAt ?? now) < cutoff
  ) {
    drop++;
  }
  if (drop > 0) target.closed.splice(0, drop);
}

function countOpen(kind: OperationKind, state: HandleState): void {
  // Main abandons an unsettled operation at this timeout; counting it longer
  // would attribute later long tasks to it.
  const timeoutMs = isWriteOperationKind(kind)
    ? OPERATION_WRITE_TIMEOUT_MS
    : OPERATION_READ_TIMEOUT_MS;
  const openedAt = performance.now();
  const interval: OpenInterval = {
    kind,
    openedAt,
    deadline: openedAt + timeoutMs,
  };
  timeline.open.push(interval);
  state.timeline = timeline;
  state.interval = interval;
  const timer = setTimeout(() => releaseCount(state, true), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  state.releaseTimer = timer;
}

// A refused open is discarded: main never recorded the operation, so no long
// task is attributed to it. The refusal can arrive after the handle settled, so
// a kept interval stays referenced until then.
function releaseCount(state: HandleState, keepInterval: boolean): void {
  const { timeline: target, interval } = state;
  if (!target || !interval) return;
  clearTimeout(state.releaseTimer);
  state.releaseTimer = undefined;
  const now = performance.now();
  if (interval.closedAt === undefined) {
    const index = target.open.indexOf(interval);
    if (index >= 0) target.open.splice(index, 1);
    if (keepInterval) {
      const closedAt = Math.min(now, interval.deadline);
      interval.closedAt = closedAt;
      // A late release closes at its deadline, possibly before intervals
      // already listed; pruning walks from the front, so order by closedAt.
      let at = target.closed.length;
      while (at > 0 && (target.closed[at - 1].closedAt ?? 0) > closedAt) at--;
      target.closed.splice(at, 0, interval);
    }
  } else if (!keepInterval) {
    const index = target.closed.indexOf(interval);
    if (index >= 0) target.closed.splice(index, 1);
  }
  if (!keepInterval) {
    state.timeline = undefined;
    state.interval = undefined;
  }
  pruneClosed(target, now);
}

// Kinds with an operation open at any point in [start, end], on the
// performance.now() clock; an operation still open counts as open until now,
// or until main's deadline for it if that came first.
export function operationKindsOverlapping(
  start: number,
  end: number
): OperationKind[] {
  pruneClosed(timeline, performance.now());
  const kinds: Partial<Record<OperationKind, true>> = {};
  for (const list of [timeline.open, timeline.closed]) {
    for (const { kind, openedAt, closedAt, deadline } of list) {
      if (
        openedAt <= end &&
        Math.min(closedAt ?? Infinity, deadline) >= start
      ) {
        kinds[kind] = true;
      }
    }
  }
  return Object.keys(kinds) as OperationKind[];
}

// Replaces the timeline, so releases of handles from earlier tests do not
// reach the new one.
export function resetOpenOperationsForTests(): void {
  timeline = { open: [], closed: [] };
}

function createHandle(
  kind: OperationKind | undefined,
  trigger: OperationTrigger | undefined,
  state: HandleState,
  openedAt: number
): OperationHandle {
  // Set once settled or superseded; later records would land on an operation
  // main has already closed.
  let done = false;
  let firstVisibleMarked = false;
  let visibleWaiters: ((visible: boolean) => void)[] = [];
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let settleOnVisible = false;

  const resolveVisibleWaiters = (visible: boolean): void => {
    const waiters = visibleWaiters;
    visibleWaiters = [];
    for (const resolve of waiters) resolve(visible);
  };

  const finish = (): void => {
    done = true;
    releaseCount(state, true);
    settleOnVisible = false;
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    settleTimer = undefined;
    resolveVisibleWaiters(false);
  };

  const settle = (outcome: SettleOutcome): void => {
    if (done) return;
    const at = hiResNow();
    post((operationId) => ({
      kind: "operationSettled",
      operationId,
      outcome,
      at,
    }));
    finish();
  };

  const post = (build: (id: string) => OperationRecordPayload): void => {
    if (state.key !== undefined) send(build(state.key));
  };

  const record = (step: OperationStep): void => {
    if (done) return;
    post((operationId) => ({ kind: "operationStep", operationId, step }));
  };

  return {
    kind,
    trigger,
    id: () => state.key,

    step<T>(name: StepName, fn: () => T): T {
      const start = hiResNow();
      const finish = (): void => {
        record({
          type: "step",
          name,
          durationMs: hiResNow() - start,
          startOffsetMs: start - openedAt,
        });
      };
      let result: T;
      try {
        result = fn();
      } catch (err) {
        finish();
        throw err;
      }
      if (isPromiseLike(result)) {
        // Observe without replacing: the caller gets the very promise fn made.
        result.then(finish, finish);
      } else {
        finish();
      }
      return result;
    },

    async ipc<T>(channel: IpcStepChannel, call: () => Promise<T>): Promise<T> {
      const start = hiResNow();
      const finish = (ok: boolean): void => {
        record({
          type: "ipc",
          channel,
          durationMs: hiResNow() - start,
          startOffsetMs: start - openedAt,
          ok,
        });
      };
      try {
        const value = await call();
        finish(true);
        return value;
      } catch (err) {
        finish(false);
        throw err;
      }
    },

    joined(commandId: string): void {
      if (done) return;
      post((operationId) => ({
        kind: "operationJoined",
        operationId,
        commandId,
      }));
    },

    cached(): void {
      if (done) return;
      post((operationId) => ({ kind: "operationCached", operationId }));
    },

    markFirstVisible(fallback = false): void {
      if (done || firstVisibleMarked) return;
      firstVisibleMarked = true;
      const at = hiResNow();
      post((operationId) => ({
        kind: "operationFirstVisible",
        operationId,
        at,
        fallback,
      }));
      resolveVisibleWaiters(true);
      if (settleOnVisible) settle("ok");
    },

    settle,

    supersededBy(other: OperationHandle): void {
      if (done) return;
      finish();
      const by = other.id();
      if (by === undefined) return;
      post((operationId) => ({ kind: "operationSuperseded", operationId, by }));
    },

    isDone: () => done,

    whenFirstVisible(): Promise<boolean> {
      if (firstVisibleMarked) return Promise.resolve(true);
      if (done) return Promise.resolve(false);
      return new Promise((resolve) => visibleWaiters.push(resolve));
    },

    settleWhenVisible(
      outcome: SettleOutcome,
      timeoutMs = SETTLE_WHEN_VISIBLE_TIMEOUT_MS
    ): void {
      if (done) return;
      if (outcome !== "ok" || firstVisibleMarked) {
        settle(outcome);
        return;
      }
      if (settleOnVisible) return;
      settleOnVisible = true;
      settleTimer = setTimeout(() => settle("ok"), timeoutMs);
    },
  };
}

function requestOpen(request: OpenOperationRequest, state: HandleState): void {
  const goInert = (): void => {
    state.key = undefined;
    releaseCount(state, false);
  };
  try {
    const open = bridge()?.openObservabilityOperation;
    if (typeof open !== "function") {
      goInert();
      return;
    }
    open(request).then((accepted) => {
      if (!accepted) goInert();
    }, goInert);
  } catch {
    goInert();
  }
}

export function openOperation(
  kind: OperationKind,
  trigger: OperationTrigger,
  opts?: { cause?: OperationHandle; metaKinds?: MetaChangeKind[] }
): OperationHandle {
  const openedAt = hiResNow();
  const key = generateKey();
  const state: HandleState = { key };
  countOpen(kind, state);
  const request: OpenOperationRequest = { key, kind, trigger };
  const cause = opts?.cause?.id();
  if (cause !== undefined) request.cause = cause;
  if (opts?.metaKinds) request.metaKinds = opts.metaKinds;
  // Not awaited: main binds the key on this message, and IPC from one frame
  // arrives in order, so it precedes every record sent with the key.
  requestOpen(request, state);
  return createHandle(kind, trigger, state, openedAt);
}

// Shared by every caller, so the additions are constant rather than stateful:
// one caller's settle must not change what another reads.
export const NOOP_OPERATION: OperationHandle = {
  ...createHandle(undefined, undefined, { key: undefined }, 0),
  isDone: () => false,
  whenFirstVisible: () => Promise.resolve(false),
  settleWhenVisible: () => undefined,
};
