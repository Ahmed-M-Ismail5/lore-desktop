// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  getRevisionFetchTelemetry,
  recordBranchListEnded,
  recordGraphLayoutBuilt,
  recordGraphRenderCommitted,
  recordGraphRenderStarted,
  recordLoadCompleted,
  recordRevisionFetchCompleted,
  recordRevealed,
  recordRevisionFetchStarted,
  resetRevisionFetchTelemetry,
  setRevisionFetchTelemetryEnabled,
  setRevisionFetchTelemetryLogger,
} from "./revisionFetchTelemetry";

const linesContaining = (logger: ReturnType<typeof vi.fn>, needle: string) =>
  logger.mock.calls.filter((c) => String(c[0]).includes(needle));

const emptyShapes = {
  current: 0,
  branch: 0,
  progressive: 0,
  parent: 0,
  other: 0,
};

const initialTelemetry = {
  inFlight: 0,
  peakConcurrency: 0,
  totalCompleted: 0,
  averageDurationMs: 0,
  loadMs: null,
  p50Ms: null,
  p95Ms: null,
  maxMs: null,
  branchListMs: null,
  currentMs: null,
  revealMs: null,
  postLoadCalls: 0,
  layoutBuilds: 0,
  layoutTotalMs: 0,
  layoutMaxMs: 0,
  byShape: { preLoad: emptyShapes, postLoad: emptyShapes },
};

let clock = 0;

// Durations only exist if time is controllable; reset re-stamps loadStartedAt
// from the mocked clock so phase marks are measured from 0.
const useFakeClock = () => {
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  resetRevisionFetchTelemetry();
};

const advance = (ms: number) => {
  clock += ms;
};

describe("revisionFetchTelemetry", () => {
  // Telemetry is off by default, so every test here opts in first.
  beforeEach(() => {
    setRevisionFetchTelemetryEnabled(true);
    resetRevisionFetchTelemetry();
    setRevisionFetchTelemetryLogger(() => {});
  });

  // Disable before restoring mocks: it clears module state without a clock read,
  // so the next test's enable starts from a known-empty, real-clock baseline.
  afterEach(() => {
    setRevisionFetchTelemetryEnabled(false);
    vi.restoreAllMocks();
  });

  it("tracks peak concurrency as the high-water mark of in-flight fetches", () => {
    recordRevisionFetchStarted("a");
    recordRevisionFetchStarted("b");
    recordRevisionFetchStarted("c");
    expect(getRevisionFetchTelemetry()).toMatchObject({
      inFlight: 3,
      peakConcurrency: 3,
    });

    recordRevisionFetchCompleted("a");
    recordRevisionFetchCompleted("b");
    // Peak stays at the observed maximum even as in-flight drops.
    expect(getRevisionFetchTelemetry()).toMatchObject({
      inFlight: 1,
      peakConcurrency: 3,
    });

    recordRevisionFetchStarted("d");
    expect(getRevisionFetchTelemetry()).toMatchObject({
      inFlight: 2,
      peakConcurrency: 3,
    });
  });

  it("counts completions and never lets in-flight go negative on unknown ids", () => {
    recordRevisionFetchStarted("a");
    recordRevisionFetchCompleted("a");
    recordRevisionFetchCompleted("never-started");

    expect(getRevisionFetchTelemetry()).toMatchObject({
      inFlight: 0,
      totalCompleted: 1,
    });
  });

  it("ignores a duplicate start for the same command id", () => {
    recordRevisionFetchStarted("a");
    recordRevisionFetchStarted("a");
    expect(getRevisionFetchTelemetry().inFlight).toBe(1);
  });

  it("logs when parallelism reaches a new peak, not on every start", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordRevisionFetchStarted("a"); // peak 1 -> log
    recordRevisionFetchStarted("b"); // peak 2 -> log
    recordRevisionFetchCompleted("a"); // in-flight 1, peak unchanged
    recordRevisionFetchStarted("c"); // in-flight 2, peak unchanged -> no peak log

    const peakLogs = linesContaining(logger, "parallelism rose to");
    expect(peakLogs).toHaveLength(2);
    expect(peakLogs[1][0]).toContain("parallelism rose to 2");
  });

  it("throttles peak logs to power-of-two milestones on large bursts", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    for (let i = 0; i < 64; i += 1) {
      recordRevisionFetchStarted(`cmd-${i}`);
    }

    const peakLogs = linesContaining(logger, "parallelism rose to");
    expect(peakLogs).toHaveLength(7);
    expect(peakLogs.map((l) => l[0])).toEqual(
      [1, 2, 4, 8, 16, 32, 64].map(
        (n) =>
          `[branch-visualizer] revision-history parallelism rose to ${n} (id=cmd-${n - 1})`
      )
    );
    expect(getRevisionFetchTelemetry().peakConcurrency).toBe(64);
  });

  it("reset clears all counters", () => {
    recordRevisionFetchStarted("a");
    recordRevisionFetchStarted("b");
    resetRevisionFetchTelemetry();
    expect(getRevisionFetchTelemetry()).toEqual(initialTelemetry);
  });

  it("no longer logs a line per completion", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordRevisionFetchStarted("a");
    recordRevisionFetchCompleted("a");

    expect(linesContaining(logger, "revision-history complete")).toHaveLength(
      0
    );
  });

  it("logs load complete once per cycle, re-armed by reset", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordLoadCompleted();
    recordLoadCompleted();
    recordLoadCompleted();
    expect(linesContaining(logger, "load complete")).toHaveLength(1);

    resetRevisionFetchTelemetry();
    recordLoadCompleted();
    expect(linesContaining(logger, "load complete")).toHaveLength(2);
  });

  it("logs no tail line when in-flight drains with zero post-load starts", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordRevisionFetchStarted("a");
    recordLoadCompleted();
    recordRevisionFetchCompleted("a");

    expect(linesContaining(logger, "tail complete")).toHaveLength(0);
  });

  it("logs one tail line per post-load burst", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordRevisionFetchStarted("a");
    recordLoadCompleted();
    recordRevisionFetchCompleted("a");

    recordRevisionFetchStarted("b", "progressive");
    recordRevisionFetchCompleted("b");
    expect(linesContaining(logger, "tail complete")).toHaveLength(1);

    recordRevisionFetchStarted("c", "parent");
    recordRevisionFetchCompleted("c");
    const tailLogs = linesContaining(logger, "tail complete");
    expect(tailLogs).toHaveLength(2);
    // Re-armed: the second burst reports only its own call, not the first's.
    expect(tailLogs[1][0]).toContain(
      "calls=1 byShape={current:0,branch:0,progressive:0,parent:1,other:0}"
    );
  });

  it("reports post-load renders and layout builds in the tail line, re-armed per burst", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);
    useFakeClock();

    recordLoadCompleted();
    recordRevisionFetchStarted("a", "parent");

    recordGraphRenderStarted();
    advance(55);
    recordGraphLayoutBuilt(12);
    recordGraphRenderCommitted();
    recordGraphRenderStarted();
    advance(60);
    recordGraphLayoutBuilt(10);
    recordGraphRenderCommitted();
    recordRevisionFetchCompleted("a");

    recordRevisionFetchStarted("b", "parent");
    recordRevisionFetchCompleted("b");

    const tailLogs = linesContaining(logger, "tail complete");
    expect(tailLogs[0][0]).toContain(
      "renders=2 renderTotalMs=115 renderMaxMs=60 layoutBuilds=2 layoutTotalMs=22"
    );
    expect(tailLogs[1][0]).toContain(
      "renders=0 renderTotalMs=0 renderMaxMs=0 layoutBuilds=0 layoutTotalMs=0"
    );
  });

  it("drops renders and layout builds that happen between bursts", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);
    useFakeClock();

    recordLoadCompleted();
    recordGraphRenderStarted();
    advance(30);
    recordGraphLayoutBuilt(5);
    recordGraphRenderCommitted();
    recordRevisionFetchStarted("a", "parent");
    recordRevisionFetchCompleted("a");

    expect(linesContaining(logger, "tail complete")[0][0]).toContain(
      "renders=0 renderTotalMs=0 renderMaxMs=0 layoutBuilds=0 layoutTotalMs=0"
    );
  });

  it("ignores lag measured before a burst starts", () => {
    vi.useFakeTimers();
    let clockMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);
    setRevisionFetchTelemetryEnabled(false);
    setRevisionFetchTelemetryEnabled(true);
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordLoadCompleted();
    clockMs = 700;
    vi.advanceTimersByTime(100);
    recordRevisionFetchStarted("a", "parent");
    recordRevisionFetchCompleted("a");
    vi.useRealTimers();

    expect(linesContaining(logger, "tail complete")[0][0]).toContain(
      "lagMaxMs=0"
    );
  });

  it("ignores renders committed before load completes", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);
    useFakeClock();

    recordGraphRenderStarted();
    advance(40);
    recordGraphRenderCommitted();
    recordLoadCompleted();
    recordRevisionFetchStarted("a", "parent");
    recordRevisionFetchCompleted("a");

    expect(linesContaining(logger, "tail complete")[0][0]).toContain(
      "renders=0 renderTotalMs=0"
    );
  });

  it("records the worst event-loop lag after load completes", () => {
    vi.useFakeTimers();
    let clockMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);
    setRevisionFetchTelemetryEnabled(false);
    setRevisionFetchTelemetryEnabled(true);
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordLoadCompleted();
    recordRevisionFetchStarted("a", "parent");
    clockMs = 350;
    vi.advanceTimersByTime(100);
    clockMs = 450;
    vi.advanceTimersByTime(100);
    recordRevisionFetchCompleted("a");
    vi.useRealTimers();

    expect(linesContaining(logger, "tail complete")[0][0]).toContain(
      "lagMaxMs=250"
    );
  });

  it("buckets starts by shape on either side of load completion", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordRevisionFetchStarted("a", "current");
    recordRevisionFetchStarted("b", "branch");
    recordRevisionFetchStarted("c", "branch");
    recordRevisionFetchStarted("d");
    recordLoadCompleted();
    recordRevisionFetchStarted("e", "progressive");
    recordRevisionFetchStarted("f", "parent");

    expect(getRevisionFetchTelemetry()).toMatchObject({
      loadMs: expect.any(Number),
      postLoadCalls: 2,
      byShape: {
        preLoad: { current: 1, branch: 2, progressive: 0, parent: 0, other: 1 },
        postLoad: {
          current: 0,
          branch: 0,
          progressive: 1,
          parent: 1,
          other: 0,
        },
      },
    });
    expect(linesContaining(logger, "load complete")[0][0]).toContain(
      "calls=4 peak=4 avgDurationMs=0 byShape={current:1,branch:2,progressive:0,parent:0,other:1}"
    );
  });

  it("reports nearest-rank percentiles over pre-load durations", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);
    useFakeClock();

    for (const id of ["a", "b", "c", "d"]) recordRevisionFetchStarted(id);
    for (const id of ["a", "b", "c", "d"]) {
      advance(10);
      recordRevisionFetchCompleted(id);
    }
    recordLoadCompleted();

    // Samples 10/20/30/40: p50 -> rank 2 (20), p95 -> rank 4 (40).
    expect(getRevisionFetchTelemetry()).toMatchObject({
      p50Ms: 20,
      p95Ms: 40,
      maxMs: 40,
    });
    expect(linesContaining(logger, "load complete")[0][0]).toContain(
      "p50Ms=20 p95Ms=40 maxMs=40"
    );
  });

  it("excludes post-load starts from the duration distribution", () => {
    useFakeClock();

    recordRevisionFetchStarted("a");
    advance(10);
    recordRevisionFetchCompleted("a");
    recordLoadCompleted();

    recordRevisionFetchStarted("b", "progressive");
    advance(500);
    recordRevisionFetchCompleted("b");

    expect(getRevisionFetchTelemetry()).toMatchObject({
      p50Ms: 10,
      p95Ms: 10,
      maxMs: 10,
    });
  });

  it("marks branchListMs on the first call only, re-armed by reset", () => {
    useFakeClock();

    advance(100);
    recordBranchListEnded();
    advance(50);
    recordBranchListEnded();
    expect(getRevisionFetchTelemetry().branchListMs).toBe(100);

    resetRevisionFetchTelemetry();
    expect(getRevisionFetchTelemetry().branchListMs).toBeNull();
  });

  it("marks currentMs when the first current-shape fetch completes", () => {
    useFakeClock();

    recordRevisionFetchStarted("a", "current");
    recordRevisionFetchStarted("b", "current");
    advance(15);
    recordRevisionFetchCompleted("a");
    advance(30);
    recordRevisionFetchCompleted("b");

    expect(getRevisionFetchTelemetry().currentMs).toBe(15);
  });

  it("marks revealMs on the first call only, re-armed by reset", () => {
    useFakeClock();

    advance(80);
    recordRevealed();
    advance(40);
    recordRevealed();
    expect(getRevisionFetchTelemetry().revealMs).toBe(80);

    resetRevisionFetchTelemetry();
    expect(getRevisionFetchTelemetry().revealMs).toBeNull();
  });

  it("reports revealMs on the load complete line", () => {
    useFakeClock();
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    advance(25);
    recordRevealed();
    advance(75);
    recordLoadCompleted();

    expect(linesContaining(logger, "load complete")[0][0]).toContain(
      "revealMs=25"
    );
  });

  it("prints - for phase marks and percentiles with no samples", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordLoadCompleted();

    expect(linesContaining(logger, "load complete")[0][0]).toContain(
      "p50Ms=- p95Ms=- maxMs=- branchListMs=- currentMs=- revealMs=-"
    );
  });

  it("accumulates layout build count, total and max from rounded durations", () => {
    recordGraphLayoutBuilt(12.4);
    recordGraphLayoutBuilt(30.6);
    recordGraphLayoutBuilt(5);

    expect(getRevisionFetchTelemetry()).toMatchObject({
      layoutBuilds: 3,
      layoutTotalMs: 48,
      layoutMaxMs: 31,
    });
  });

  it("reports layout counters on the load complete line", () => {
    const logger = vi.fn();
    setRevisionFetchTelemetryLogger(logger);

    recordGraphLayoutBuilt(10);
    recordGraphLayoutBuilt(40);
    recordLoadCompleted();

    expect(linesContaining(logger, "load complete")[0][0]).toContain(
      "layoutBuilds=2 layoutTotalMs=50 layoutMaxMs=40"
    );
  });

  it("keeps counting layout builds after load completion", () => {
    recordGraphLayoutBuilt(10);
    recordLoadCompleted();
    recordGraphLayoutBuilt(20);

    expect(getRevisionFetchTelemetry()).toMatchObject({
      layoutBuilds: 2,
      layoutTotalMs: 30,
      layoutMaxMs: 20,
    });
  });

  it("reset clears the layout counters", () => {
    recordGraphLayoutBuilt(99);
    resetRevisionFetchTelemetry();

    expect(getRevisionFetchTelemetry()).toMatchObject({
      layoutBuilds: 0,
      layoutTotalMs: 0,
      layoutMaxMs: 0,
    });
  });
});

// A fresh module instance per test: the statically imported one above is left
// enabled/disabled by the suite's hooks, which would mask the default state.
const freshTelemetry = async () => {
  vi.resetModules();
  return import("./revisionFetchTelemetry");
};

describe("revisionFetchTelemetry when disabled", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("records nothing, logs nothing and reads no clock until enabled", async () => {
    const telemetry = await freshTelemetry();
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const performanceNow = vi.spyOn(performance, "now");

    // Default logger path first: nothing may reach the console either.
    telemetry.resetRevisionFetchTelemetry();
    telemetry.recordRevisionFetchStarted("a", "current");
    telemetry.recordRevisionFetchStarted("b", "branch");
    expect(consoleInfo).not.toHaveBeenCalled();

    const logger = vi.fn();
    telemetry.setRevisionFetchTelemetryLogger(logger);

    telemetry.recordGraphLayoutBuilt(50);
    telemetry.recordBranchListEnded();
    telemetry.recordRevealed();
    telemetry.recordRevisionFetchStarted("c", "progressive");
    telemetry.recordRevisionFetchCompleted("a");
    telemetry.recordLoadCompleted();
    telemetry.recordRevisionFetchCompleted("c");
    telemetry.resetRevisionFetchTelemetry();

    expect(logger).not.toHaveBeenCalled();
    expect(performanceNow).not.toHaveBeenCalled();
    expect(telemetry.getRevisionFetchTelemetry()).toEqual(initialTelemetry);
  });

  it("collects once enabled", async () => {
    const telemetry = await freshTelemetry();
    telemetry.setRevisionFetchTelemetryLogger(() => {});

    telemetry.setRevisionFetchTelemetryEnabled(true);
    telemetry.recordRevisionFetchStarted("a", "current");
    telemetry.recordGraphLayoutBuilt(10);

    expect(telemetry.getRevisionFetchTelemetry()).toMatchObject({
      inFlight: 1,
      peakConcurrency: 1,
      layoutBuilds: 1,
      byShape: { preLoad: { ...emptyShapes, current: 1 } },
    });
  });

  it("drops collected state on disable and stops collecting", async () => {
    const telemetry = await freshTelemetry();
    const logger = vi.fn();
    telemetry.setRevisionFetchTelemetryLogger(logger);

    telemetry.setRevisionFetchTelemetryEnabled(true);
    telemetry.recordRevisionFetchStarted("a", "current");
    telemetry.recordGraphLayoutBuilt(10);

    telemetry.setRevisionFetchTelemetryEnabled(false);
    expect(telemetry.getRevisionFetchTelemetry()).toEqual(initialTelemetry);

    logger.mockClear();
    const performanceNow = vi.spyOn(performance, "now");

    telemetry.recordRevisionFetchStarted("b", "branch");
    telemetry.recordRevealed();
    telemetry.recordLoadCompleted();
    telemetry.recordRevisionFetchCompleted("a");

    expect(logger).not.toHaveBeenCalled();
    expect(performanceNow).not.toHaveBeenCalled();
    expect(telemetry.getRevisionFetchTelemetry()).toEqual(initialTelemetry);
  });

  it("re-enabling opens a clean cycle, not the previous one", async () => {
    const telemetry = await freshTelemetry();
    telemetry.setRevisionFetchTelemetryLogger(() => {});

    telemetry.setRevisionFetchTelemetryEnabled(true);
    telemetry.recordRevisionFetchStarted("a", "current");
    telemetry.recordRevisionFetchStarted("b", "branch");
    telemetry.setRevisionFetchTelemetryEnabled(false);
    telemetry.setRevisionFetchTelemetryEnabled(true);

    expect(telemetry.getRevisionFetchTelemetry()).toEqual(initialTelemetry);
  });
});
