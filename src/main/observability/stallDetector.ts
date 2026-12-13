// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { monitorEventLoopDelay } from "perf_hooks";

import type { FreezeContext, MainStallRecord } from "./types";

const DEFAULT_THRESHOLD_MS = 1000;
const TICK_MS = 250;
const MIN_THRESHOLD_MS = 100;
const MAX_THRESHOLD_MS = 60_000;
// Protects the journal from a loop that stalls continuously.
const MAX_RECORDS_PER_WINDOW = 30;
const RATE_WINDOW_MS = 60_000;
const HISTOGRAM_RESOLUTION_MS = 20;
const NS_PER_MS = 1e6;

export interface LoopDelayHistogram {
  readonly max: number;
  percentile(p: number): number;
  reset(): void;
  enable(): boolean | void;
  disable(): boolean | void;
}

export interface StallDetectorDeps {
  emit(record: MainStallRecord): void;
  now(): number;
  nowIso(): string;
  context(): FreezeContext;
  thresholdMs?: number;
  every?(fn: () => void, ms: number): () => void;
  histogram?: LoopDelayHistogram;
}

export function parseStallThresholdMs(
  raw: string | undefined
): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value >= MIN_THRESHOLD_MS && value <= MAX_THRESHOLD_MS
    ? value
    : undefined;
}

function defaultEvery(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms);
  // The detector must not keep main alive at quit.
  timer.unref?.();
  return () => clearInterval(timer);
}

function nsToMs(ns: number): number {
  return Number.isFinite(ns) ? Math.round(ns / NS_PER_MS) : 0;
}

export function createStallDetector(deps: StallDetectorDeps) {
  const thresholdMs = deps.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  const every = deps.every ?? defaultEvery;
  const histogram =
    deps.histogram ??
    monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS });
  let cancel: (() => void) | undefined;
  let expectedAt = 0;
  let windowStart = -Infinity;
  let recordedInWindow = 0;
  let suppressed = 0;

  function record(lateMs: number, at: number) {
    if (at - windowStart >= RATE_WINDOW_MS) {
      windowStart = at;
      recordedInWindow = 0;
    }
    if (recordedInWindow >= MAX_RECORDS_PER_WINDOW) {
      suppressed++;
      return;
    }
    recordedInWindow++;
    const max = nsToMs(histogram.max);
    const p99 = nsToMs(histogram.percentile(99));
    histogram.reset();
    const context = deps.context();
    deps.emit({
      kind: "mainStall",
      schemaVersion: 1,
      timestamp: deps.nowIso(),
      lateMs: Math.round(lateMs),
      thresholdMs,
      loopDelayMaxMs: max,
      loopDelayP99Ms: p99,
      suppressed,
      commandsInFlight: context.commandsInFlight,
      openOperations: context.openOperations,
    });
    suppressed = 0;
  }

  function tick() {
    try {
      const at = deps.now();
      const lateMs = at - expectedAt;
      // Measured from this firing, as the interval reschedules from when it ran.
      expectedAt = at + TICK_MS;
      if (lateMs > thresholdMs) record(lateMs, at);
    } catch {
      // Diagnostics must never break main.
    }
  }

  return {
    thresholdMs,

    start(): void {
      if (cancel) return;
      histogram.enable();
      expectedAt = deps.now() + TICK_MS;
      cancel = every(tick, TICK_MS);
    },

    stop(): void {
      if (!cancel) return;
      cancel();
      cancel = undefined;
      histogram.disable();
    },
  };
}
