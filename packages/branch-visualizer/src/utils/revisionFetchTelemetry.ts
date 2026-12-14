// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Opt-in concurrency telemetry for REVISION_HISTORY fetches. Answers the
// open question "why do we see at most N revision-history calls in parallel
// while fetching all revision histories" — the ceiling is imposed below the
// visualizer (host stream pool), invisible from Redux alone. Tracks the live
// in-flight count, the observed peak, and per-command durations so the ceiling
// is measurable from the client.
//
// Two summary lines replace per-completion logging (900+ lines per load):
// `load complete` when every branch is loaded (carrying revealMs, the earlier
// spinner→graph transition on the current branch), and `tail complete` for each
// post-load burst that drains to zero (progressive/parent resolution work that
// lands after the graph is already visible).

// Disabled by default, with no environment dependency: the embedding app owns
// the switch via setRevisionFetchTelemetryEnabled. While off, every recorder
// no-ops — no counters, timer reads, duration buffering or logger calls — and
// getRevisionFetchTelemetry reports the initial state.
let telemetryEnabled = false;

type TelemetryLogger = (message: string) => void;

let logger: TelemetryLogger = (message) => console.info(message);

export type RevisionFetchShape =
  | "current"
  | "branch"
  | "progressive"
  | "parent"
  | "other";

// Fixed emit order so byShape rows are diffable across measurement runs.
const SHAPES: readonly RevisionFetchShape[] = [
  "current",
  "branch",
  "progressive",
  "parent",
  "other",
];

type ShapeCounts = Record<RevisionFetchShape, number>;

const emptyShapeCounts = (): ShapeCounts => ({
  current: 0,
  branch: 0,
  progressive: 0,
  parent: 0,
  other: 0,
});

const formatShapeCounts = (counts: ShapeCounts): string =>
  `{${SHAPES.map((shape) => `${shape}:${counts[shape]}`).join(",")}}`;

interface IInFlightCall {
  startedAt: number;
  preLoad: boolean;
  shape: RevisionFetchShape;
}

// Command ids are opaque host-supplied strings — null-prototype guards lookups
// against prototype-name collisions.
const inFlightCalls: Record<string, IInFlightCall> = Object.create(null);
let inFlightCount = 0;
let peakConcurrency = 0;
let totalCompleted = 0;
let totalDurationMs = 0;

// Completed durations for calls that STARTED pre-load; the distribution behind
// p50/p95/max. Calls still in flight at load-complete are absent by design.
let preLoadDurationsMs: number[] = [];

let loadStartedAt: number | null = null;
let loadCompletedAt: number | null = null;
let loadComplete = false;
let preLoadCalls = 0;
let preLoadShapes = emptyShapeCounts();

// Cumulative for the load cycle; cleared only by resetRevisionFetchTelemetry.
let postLoadCalls = 0;
let postLoadShapes = emptyShapeCounts();

// Phase marks relative to loadStartedAt; each first-wins within a load cycle.
let branchListMs: number | null = null;
let currentMs: number | null = null;
let revealMs: number | null = null;

// Graph layout rebuild cost; cumulative for the load cycle. Builds continue
// after load-complete (progressive load), so the `load complete` line reports
// these as of that moment only.
let layoutBuilds = 0;
let layoutTotalMs = 0;
let layoutMaxMs = 0;

// Re-armed after every `tail complete` so each post-load burst reports alone.
let tailStartedAt: number | null = null;
let tailCalls = 0;
let tailShapes = emptyShapeCounts();

let tailRenders = 0;
let tailRenderTotalMs = 0;
let tailRenderMaxMs = 0;
let tailLayoutBuilds = 0;
let tailLayoutTotalMs = 0;
let tailLongTasks = 0;
let tailLongTaskMs = 0;
let tailLagMaxMs = 0;

let renderStartedAt: number | null = null;

const LAG_SAMPLE_INTERVAL_MS = 100;
let longTaskObserver: PerformanceObserver | null = null;
let lagTimer: ReturnType<typeof setInterval> | null = null;
let lastLagTickAt = 0;

const now = (): number =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

const resetTailRenderStats = (): void => {
  tailRenders = 0;
  tailRenderTotalMs = 0;
  tailRenderMaxMs = 0;
  tailLayoutBuilds = 0;
  tailLayoutTotalMs = 0;
  tailLongTasks = 0;
  tailLongTaskMs = 0;
  tailLagMaxMs = 0;
  renderStartedAt = null;
};

const startMainThreadSampling = (): void => {
  if (typeof PerformanceObserver !== "undefined") {
    try {
      longTaskObserver = new PerformanceObserver((list) => {
        if (tailStartedAt === null) return;
        for (const entry of list.getEntries()) {
          tailLongTasks += 1;
          tailLongTaskMs += entry.duration;
        }
      });
      longTaskObserver.observe({ entryTypes: ["longtask"] });
    } catch {
      longTaskObserver = null;
    }
  }
  lastLagTickAt = now();
  lagTimer = setInterval(() => {
    const tickAt = now();
    const lagMs = tickAt - lastLagTickAt - LAG_SAMPLE_INTERVAL_MS;
    lastLagTickAt = tickAt;
    if (tailStartedAt !== null && lagMs > tailLagMaxMs) tailLagMaxMs = lagMs;
  }, LAG_SAMPLE_INTERVAL_MS);
};

const stopMainThreadSampling = (): void => {
  longTaskObserver?.disconnect();
  longTaskObserver = null;
  if (lagTimer !== null) clearInterval(lagTimer);
  lagTimer = null;
};

const averageDurationMs = (): number =>
  totalCompleted > 0 ? Math.round(totalDurationMs / totalCompleted) : 0;

// Nearest-rank on the sorted sample: no interpolation, so every reported value
// is an actually-observed duration.
const percentileMs = (percentile: number): number | null => {
  if (preLoadDurationsMs.length === 0) return null;
  const sorted = [...preLoadDurationsMs].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
};

const maxDurationMs = (): number | null =>
  preLoadDurationsMs.length > 0 ? Math.max(...preLoadDurationsMs) : null;

const orDash = (value: number | null): string =>
  value === null ? "-" : String(value);

export const recordGraphLayoutBuilt = (durationMs: number): void => {
  if (!telemetryEnabled) return;
  const rounded = Math.round(durationMs);
  layoutBuilds += 1;
  layoutTotalMs += rounded;
  if (rounded > layoutMaxMs) layoutMaxMs = rounded;
  if (loadComplete) {
    tailLayoutBuilds += 1;
    tailLayoutTotalMs += rounded;
  }
};

export const recordGraphRenderStarted = (): void => {
  if (!telemetryEnabled) return;
  renderStartedAt = now();
};

export const recordGraphRenderCommitted = (): void => {
  if (!telemetryEnabled || renderStartedAt === null) return;
  const durationMs = Math.round(now() - renderStartedAt);
  renderStartedAt = null;
  if (!loadComplete) return;
  tailRenders += 1;
  tailRenderTotalMs += durationMs;
  if (durationMs > tailRenderMaxMs) tailRenderMaxMs = durationMs;
};

// Power-of-two milestones cap peak logging at O(log N) lines on repos with
// thousands of branches instead of emitting one IPC log per branch.
const isPeakLogMilestone = (peak: number): boolean =>
  peak <= 2 || (peak & (peak - 1)) === 0;

export const recordRevisionFetchStarted = (
  commandId: string,
  shape: RevisionFetchShape = "other"
): void => {
  if (!telemetryEnabled) return;
  if (commandId in inFlightCalls) return;
  inFlightCalls[commandId] = {
    startedAt: now(),
    preLoad: !loadComplete,
    shape,
  };
  inFlightCount += 1;
  if (inFlightCount > peakConcurrency) {
    peakConcurrency = inFlightCount;
    if (isPeakLogMilestone(peakConcurrency)) {
      logger(
        `[branch-visualizer] revision-history parallelism rose to ${peakConcurrency} (id=${commandId})`
      );
    }
  }

  if (!loadComplete) {
    preLoadCalls += 1;
    preLoadShapes[shape] += 1;
    return;
  }

  if (tailStartedAt === null) {
    resetTailRenderStats();
    tailStartedAt = now();
  }
  postLoadCalls += 1;
  postLoadShapes[shape] += 1;
  tailCalls += 1;
  tailShapes[shape] += 1;
};

export const recordRevisionFetchCompleted = (commandId: string): void => {
  if (!telemetryEnabled) return;
  const call = inFlightCalls[commandId];
  if (call === undefined) return;
  delete inFlightCalls[commandId];
  inFlightCount -= 1;
  totalCompleted += 1;
  const completedAt = now();
  const durationMs = Math.round(completedAt - call.startedAt);
  totalDurationMs += durationMs;
  if (call.preLoad) preLoadDurationsMs.push(durationMs);
  if (
    call.shape === "current" &&
    currentMs === null &&
    loadStartedAt !== null
  ) {
    currentMs = Math.round(completedAt - loadStartedAt);
  }

  if (
    loadComplete &&
    inFlightCount === 0 &&
    tailCalls > 0 &&
    tailStartedAt !== null
  ) {
    logger(
      `[branch-visualizer] tail complete tailMs=${Math.round(
        now() - tailStartedAt
      )} calls=${tailCalls} byShape=${formatShapeCounts(
        tailShapes
      )} renders=${tailRenders} renderTotalMs=${tailRenderTotalMs} renderMaxMs=${tailRenderMaxMs} layoutBuilds=${tailLayoutBuilds} layoutTotalMs=${tailLayoutTotalMs} longTasks=${tailLongTasks} longTaskMs=${Math.round(
        tailLongTaskMs
      )} lagMaxMs=${Math.round(tailLagMaxMs)}`
    );
    tailStartedAt = null;
    tailCalls = 0;
    tailShapes = emptyShapeCounts();
    resetTailRenderStats();
  }
};

// Both BRANCH_LIST streams (local + remote) have terminated. Idempotent per
// load cycle so the caller can fire it on every END once both are seen.
export const recordBranchListEnded = (): void => {
  if (!telemetryEnabled) return;
  if (branchListMs !== null || loadStartedAt === null) return;
  branchListMs = Math.round(now() - loadStartedAt);
};

// The spinner→graph reveal: the current branch's revisions are in and the graph
// is shown while the rest stream in. Idempotent per load cycle.
export const recordRevealed = (): void => {
  if (!telemetryEnabled) return;
  if (revealMs !== null || loadStartedAt === null) return;
  revealMs = Math.round(now() - loadStartedAt);
};

// All branches loaded. Idempotent per load cycle so the caller can be a plain
// effect on the "all loaded" flag without tracking the previous value.
export const recordLoadCompleted = (): void => {
  if (!telemetryEnabled) return;
  if (loadComplete || loadStartedAt === null) return;
  loadComplete = true;
  loadCompletedAt = now();
  logger(
    `[branch-visualizer] load complete totalMs=${Math.round(
      loadCompletedAt - loadStartedAt
    )} calls=${preLoadCalls} peak=${peakConcurrency} avgDurationMs=${averageDurationMs()} byShape=${formatShapeCounts(
      preLoadShapes
    )} p50Ms=${orDash(percentileMs(50))} p95Ms=${orDash(
      percentileMs(95)
    )} maxMs=${orDash(maxDurationMs())} branchListMs=${orDash(
      branchListMs
    )} currentMs=${orDash(currentMs)} revealMs=${orDash(
      revealMs
    )} layoutBuilds=${layoutBuilds} layoutTotalMs=${layoutTotalMs} layoutMaxMs=${layoutMaxMs}`
  );
};

export interface IRevisionFetchTelemetry {
  inFlight: number;
  peakConcurrency: number;
  totalCompleted: number;
  averageDurationMs: number;
  loadMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  branchListMs: number | null;
  currentMs: number | null;
  revealMs: number | null;
  postLoadCalls: number;
  layoutBuilds: number;
  layoutTotalMs: number;
  layoutMaxMs: number;
  byShape: { preLoad: ShapeCounts; postLoad: ShapeCounts };
}

export const getRevisionFetchTelemetry = (): IRevisionFetchTelemetry => ({
  inFlight: inFlightCount,
  peakConcurrency,
  totalCompleted,
  averageDurationMs: averageDurationMs(),
  loadMs:
    loadCompletedAt !== null && loadStartedAt !== null
      ? Math.round(loadCompletedAt - loadStartedAt)
      : null,
  p50Ms: percentileMs(50),
  p95Ms: percentileMs(95),
  maxMs: maxDurationMs(),
  branchListMs,
  currentMs,
  revealMs,
  postLoadCalls,
  layoutBuilds,
  layoutTotalMs,
  layoutMaxMs,
  byShape: { preLoad: { ...preLoadShapes }, postLoad: { ...postLoadShapes } },
});

// stampLoadStart false leaves loadStartedAt null so a clear can run without
// reading the clock — phase marks then stay unarmed until the next reset.
const clearState = (stampLoadStart: boolean): void => {
  for (const key of Object.keys(inFlightCalls)) {
    delete inFlightCalls[key];
  }
  inFlightCount = 0;
  peakConcurrency = 0;
  totalCompleted = 0;
  totalDurationMs = 0;
  preLoadDurationsMs = [];
  branchListMs = null;
  currentMs = null;
  revealMs = null;
  loadStartedAt = stampLoadStart ? now() : null;
  loadCompletedAt = null;
  loadComplete = false;
  preLoadCalls = 0;
  preLoadShapes = emptyShapeCounts();
  postLoadCalls = 0;
  postLoadShapes = emptyShapeCounts();
  layoutBuilds = 0;
  layoutTotalMs = 0;
  layoutMaxMs = 0;
  tailStartedAt = null;
  tailCalls = 0;
  tailShapes = emptyShapeCounts();
  resetTailRenderStats();
};

// Start of a new load cycle (dispatched on visualizer mount / branch list).
export const resetRevisionFetchTelemetry = (): void => {
  if (!telemetryEnabled) return;
  clearState(true);
};

// The caller's switch — collection is off until this turns it on. Enabling opens
// a clean cycle; disabling drops the collected state so a later enable can never
// report numbers from a previous session.
export const setRevisionFetchTelemetryEnabled = (enabled: boolean): void => {
  if (enabled === telemetryEnabled) return;
  telemetryEnabled = enabled;
  clearState(enabled);
  if (enabled) startMainThreadSampling();
  else stopMainThreadSampling();
};

// Redirect telemetry output (default: console.info). Consumers embedding the
// visualizer route it to their own logger/metrics sink; tests capture it.
export const setRevisionFetchTelemetryLogger = (
  next: TelemetryLogger
): void => {
  logger = next;
};
