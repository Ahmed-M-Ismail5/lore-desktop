// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createStallDetector, parseStallThresholdMs } from "../stallDetector";

import type { LoopDelayHistogram } from "../stallDetector";
import type { FreezeContext, MainStallRecord } from "../types";

const CONTEXT: FreezeContext = {
  commandsInFlight: {
    total: 1,
    commands: [
      {
        command: "revisionSync",
        lane: "dedicated-worker",
        phase: "waiting",
        ageMs: 4000,
        lockWaitWarned: true,
      },
    ],
  },
  openOperations: {
    total: 1,
    operations: [{ operationKind: "sync", trigger: "user", ageMs: 4100 }],
  },
};

function fakeHistogram(maxMs = 1200, p99Ms = 900) {
  return {
    max: maxMs * 1e6,
    percentile: vi.fn(() => p99Ms * 1e6),
    reset: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
  } satisfies LoopDelayHistogram;
}

function harness(
  opts: { thresholdMs?: number; emit?: (r: MainStallRecord) => void } = {}
) {
  let t = 0;
  let tick: (() => void) | undefined;
  const cancel = vi.fn(() => {
    tick = undefined;
  });
  const records: MainStallRecord[] = [];
  const histogram = fakeHistogram();
  const context = vi.fn(() => CONTEXT);
  const detector = createStallDetector({
    emit: opts.emit ?? ((r) => records.push(r)),
    now: () => t,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    context,
    histogram,
    every: (fn, ms) => {
      expect(ms).toBe(250);
      tick = fn;
      return cancel;
    },
    thresholdMs: opts.thresholdMs,
  });
  // Fires the interval after `ms` of wall time, on time or late.
  const fireAfter = (ms: number) => {
    t += ms;
    tick?.();
  };
  return { detector, records, histogram, context, cancel, fireAfter };
}

describe("stall detection", () => {
  it("dod1: records nothing while every firing is on time", () => {
    const h = harness();
    h.detector.start();
    for (let i = 0; i < 100; i++) h.fireAfter(250);
    h.fireAfter(1250);
    expect(h.records).toEqual([]);
    expect(h.context).not.toHaveBeenCalled();
  });

  it("dod1: records a late firing with lateMs, loop delay and context", () => {
    const h = harness();
    h.detector.start();
    h.fireAfter(250);
    h.fireAfter(250 + 1500);
    expect(h.records).toEqual([
      {
        kind: "mainStall",
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        lateMs: 1500,
        thresholdMs: 1000,
        loopDelayMaxMs: 1200,
        loopDelayP99Ms: 900,
        suppressed: 0,
        ...CONTEXT,
      },
    ]);
    expect(h.histogram.percentile).toHaveBeenCalledWith(99);
    expect(h.histogram.reset).toHaveBeenCalledTimes(1);
    // The next firing is measured from the late one, not the missed slot.
    h.fireAfter(250);
    expect(h.records).toHaveLength(1);
  });

  it("dod1: with the default threshold, 1000 ms late records nothing and 1001 ms late records one", () => {
    const h = harness();
    h.detector.start();
    h.fireAfter(250 + 1000);
    expect(h.records).toHaveLength(0);
    h.fireAfter(250 + 1001);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({ lateMs: 1001, thresholdMs: 1000 });
  });

  it("dod1: honours the threshold option", () => {
    const h = harness({ thresholdMs: 200 });
    h.detector.start();
    h.fireAfter(250 + 200);
    expect(h.records).toHaveLength(0);
    h.fireAfter(250 + 201);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({ lateMs: 201, thresholdMs: 200 });
  });

  it("dod1: caps records at 30 a minute and counts the rest as suppressed", () => {
    const h = harness();
    h.detector.start();
    // 40 stalls 1.25 s late each, inside one minute.
    for (let i = 0; i < 40; i++) h.fireAfter(1500);
    expect(h.records).toHaveLength(30);
    expect(h.records.every((r) => r.suppressed === 0)).toBe(true);
    // Into the next minute: the first record carries the suppressed count.
    for (let i = 0; i < 50; i++) h.fireAfter(250);
    h.fireAfter(1500);
    expect(h.records).toHaveLength(31);
    expect(h.records[30].suppressed).toBe(10);
    h.fireAfter(1500);
    expect(h.records[31].suppressed).toBe(0);
  });

  it("dod1: stops the timer and disables the histogram on shutdown", () => {
    const h = harness();
    h.detector.start();
    expect(h.histogram.enable).toHaveBeenCalledTimes(1);
    h.detector.stop();
    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(h.histogram.disable).toHaveBeenCalledTimes(1);
    h.fireAfter(5000);
    expect(h.records).toEqual([]);
    h.detector.stop();
    expect(h.histogram.disable).toHaveBeenCalledTimes(1);
  });

  it("dod1: a throwing context or sink never escapes the timer", () => {
    const h = harness();
    h.context.mockImplementation(() => {
      throw new Error("down");
    });
    h.detector.start();
    expect(() => h.fireAfter(2000)).not.toThrow();
  });

  it("dod1: a throwing emit never escapes the timer, and detection keeps running", () => {
    const emitted: MainStallRecord[] = [];
    const emit = vi.fn((r: MainStallRecord) => {
      if (emit.mock.calls.length === 1) throw new Error("journal down");
      emitted.push(r);
    });
    const h = harness({ emit });
    h.detector.start();
    expect(() => h.fireAfter(250 + 1500)).not.toThrow();
    expect(h.cancel).not.toHaveBeenCalled();
    h.fireAfter(250 + 1500);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emitted).toEqual([expect.objectContaining({ lateMs: 1500 })]);
  });
});

describe("threshold override", () => {
  it.each([
    ["100", 100],
    ["2500", 2500],
    ["60000", 60000],
    [" 1500 ", 1500],
  ])("dod1: accepts %j", (raw, expected) => {
    expect(parseStallThresholdMs(raw)).toBe(expected);
  });

  it.each([
    [undefined],
    [""],
    ["99"],
    ["60001"],
    ["0"],
    ["-500"],
    ["1e3"],
    ["1500.5"],
    ["abc"],
    ["1000ms"],
  ])("dod1: ignores %j", (raw) => {
    expect(parseStallThresholdMs(raw)).toBeUndefined();
  });
});

describe("induced stall", () => {
  it("dod1: records a stall when the event loop blocks for 1.3 s", async () => {
    const records: MainStallRecord[] = [];
    const detector = createStallDetector({
      emit: (r) => records.push(r),
      now: () => performance.now(),
      nowIso: () => new Date().toISOString(),
      context: () => CONTEXT,
    });
    let recordsBeforeStall = 0;
    detector.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      recordsBeforeStall = records.length;
      const until = performance.now() + 1300;
      while (performance.now() < until) {
        // Busy wait: the stall under test.
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      detector.stop();
    }
    // At least one: GC or a loaded machine can add other late firings.
    const induced = records
      .slice(recordsBeforeStall)
      .filter((r) => r.lateMs >= 1000);
    expect(induced.length).toBeGreaterThanOrEqual(1);
    expect(induced[0].commandsInFlight).toEqual(CONTEXT.commandsInFlight);
  }, 15_000);
});
