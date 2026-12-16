// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  startLongTaskObserver,
  stopLongTaskObserverForTests,
} from "../longTasks";
import { openOperation, resetOpenOperationsForTests } from "../operation";

type Entry = { startTime: number; duration: number };
type Callback = (list: { getEntries(): Entry[] }) => void;

class FakeObserver {
  static supportedEntryTypes: readonly string[] = ["longtask"];
  static instances: FakeObserver[] = [];
  pending: Entry[] = [];
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(readonly callback: Callback) {
    FakeObserver.instances.push(this);
  }
  takeRecords(): Entry[] {
    const taken = this.pending;
    this.pending = [];
    return taken;
  }
  deliver(...entries: Entry[]) {
    this.callback({ getEntries: () => entries });
  }
  // Tasks starting now; delivery time does not matter to the aggregation.
  emit(...durations: number[]) {
    this.deliver(
      ...durations.map((duration) => ({
        startTime: performance.now(),
        duration,
      }))
    );
  }
}

describe("longtask: renderer observer", () => {
  let record: ReturnType<typeof vi.fn>;
  let originalApi: typeof window.api;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeObserver.instances = [];
    FakeObserver.supportedEntryTypes = ["longtask"];
    vi.stubGlobal("PerformanceObserver", FakeObserver);
    originalApi = window.api;
    record = vi.fn();
    window.api = {
      ...originalApi,
      openObservabilityOperation: vi.fn().mockResolvedValue(true),
      recordObservability: record,
    } as typeof window.api;
    resetOpenOperationsForTests();
  });

  afterEach(() => {
    stopLongTaskObserverForTests();
    window.api = originalApi;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetOpenOperationsForTests();
  });

  function start(): FakeObserver {
    startLongTaskObserver();
    expect(FakeObserver.instances).toHaveLength(1);
    const observer = FakeObserver.instances[0];
    expect(observer.observe).toHaveBeenCalledWith({ type: "longtask" });
    return observer;
  }

  it("longtask: aggregates one minute into a single payload", () => {
    const observer = start();
    observer.emit(250.4, 600);
    vi.advanceTimersByTime(30_000);
    observer.emit(300);
    vi.advanceTimersByTime(29_999);
    expect(record).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      kind: "longTasks",
      count: 3,
      totalMs: 1150,
      longestMs: 600,
      duringOperations: {},
    });

    observer.emit(400);
    vi.advanceTimersByTime(60_000);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1][0]).toMatchObject({ count: 1, totalMs: 400 });
  });

  it("longtask: ignores tasks at or under 200 ms", () => {
    const observer = start();
    observer.emit(50, 199.9, 200);
    vi.advanceTimersByTime(120_000);
    expect(record).not.toHaveBeenCalled();
    observer.emit(200.6);
    vi.advanceTimersByTime(60_000);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, totalMs: 201, longestMs: 201 })
    );
  });

  it("longtask: counts long tasks per open operation kind, never ids", () => {
    const observer = start();
    const explorer = openOperation("branchExplorer", "user");
    observer.emit(300, 300);
    vi.advanceTimersByTime(400);
    const sync = openOperation("sync", "user");
    observer.emit(300);
    vi.advanceTimersByTime(400);
    explorer.settle("ok");
    sync.supersededBy(openOperation("selectFile", "user"));
    vi.advanceTimersByTime(1);
    observer.emit(300);
    vi.advanceTimersByTime(60_000);
    const payload = record.mock.calls
      .map(([sent]) => sent)
      .find((sent) => sent.kind === "longTasks");
    expect(payload).toMatchObject({ count: 4 });
    expect(payload.duringOperations).toEqual({
      branchExplorer: 3,
      sync: 1,
      selectFile: 1,
    });
    expect(JSON.stringify(payload)).not.toContain("id");
  });

  it("longtask: attributes a task to an open branchesList operation until it settles", () => {
    const observer = start();
    const branches = openOperation("branchesList", "user");
    observer.emit(300);
    vi.advanceTimersByTime(400);
    branches.settle("ok");
    vi.advanceTimersByTime(1);
    observer.emit(300);
    vi.advanceTimersByTime(60_000);
    const payload = record.mock.calls
      .map(([sent]) => sent)
      .find((sent) => sent.kind === "longTasks");
    expect(payload).toMatchObject({ count: 2 });
    expect(payload.duringOperations).toEqual({ branchesList: 1 });
  });

  it("longtask: attributes by overlap when the entry arrives after the operation settled", async () => {
    const observer = start();
    const t0 = performance.now();
    const branches = openOperation("branchesList", "user");
    vi.advanceTimersByTime(300);
    branches.settle("ok");
    vi.advanceTimersByTime(50);
    const sync = openOperation("sync", "user");
    const pending = Promise.resolve().then(() =>
      observer.deliver({ startTime: t0 + 10, duration: 290 })
    );
    await pending;
    sync.settle("ok");
    vi.advanceTimersByTime(60_000);
    const payload = record.mock.calls
      .map(([sent]) => sent)
      .find((sent) => sent.kind === "longTasks");
    expect(payload).toMatchObject({ count: 1 });
    expect(payload.duringOperations).toEqual({ branchesList: 1 });
  });

  it("longtask: sends nothing for a minute without long tasks", () => {
    start();
    vi.advanceTimersByTime(10 * 60_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(record).not.toHaveBeenCalled();
  });

  it.each(["pagehide", "beforeunload"])(
    "longtask: flushes the partial minute on %s",
    (type) => {
      const observer = start();
      observer.emit(500);
      window.dispatchEvent(new Event(type));
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ count: 1, totalMs: 500 })
      );
      vi.advanceTimersByTime(60_000);
      window.dispatchEvent(new Event("pagehide"));
      expect(record).toHaveBeenCalledTimes(1);
    }
  );

  it("longtask: caps a task longer than main accepts", () => {
    const observer = start();
    observer.emit(900_000);
    vi.advanceTimersByTime(60_000);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        count: 1,
        totalMs: 600_000,
        longestMs: 600_000,
      })
    );
  });

  it("longtask: sends a task longer than a minute as soon as it is seen", () => {
    const observer = start();
    const t0 = performance.now();
    vi.advanceTimersByTime(90_000);
    observer.deliver({ startTime: t0, duration: 90_000 });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, totalMs: 90_000 })
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("longtask: a task started before the boundary and ending after it stays in its minute", () => {
    const observer = start();
    const t0 = performance.now();
    observer.emit(300);
    vi.advanceTimersByTime(59_999);
    observer.pending.push({ startTime: t0 + 59_900, duration: 500 });
    vi.advanceTimersByTime(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ count: 2, totalMs: 800, longestMs: 500 })
    );
    vi.advanceTimersByTime(120_000);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("longtask: a task started after the boundary opens the next minute", () => {
    const observer = start();
    const t0 = performance.now();
    observer.emit(300);
    vi.advanceTimersByTime(59_999);
    observer.pending.push(
      { startTime: t0 + 59_800, duration: 700 },
      { startTime: t0 + 60_500, duration: 250 }
    );
    vi.advanceTimersByTime(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      count: 2,
      totalMs: 1000,
    });

    vi.advanceTimersByTime(60_499);
    expect(record).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1][0]).toMatchObject({ count: 1, totalMs: 250 });
  });

  it("longtask: a batch spanning the boundary is split by start time", () => {
    const observer = start();
    const t0 = performance.now();
    vi.advanceTimersByTime(61_300);
    observer.deliver(
      { startTime: t0, duration: 300 },
      { startTime: t0 + 61_000, duration: 300 }
    );
    expect(record).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(59_699);
    expect(record).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("longtask: flush on page hide takes tasks the observer has not delivered", () => {
    const observer = start();
    observer.pending.push({ startTime: performance.now(), duration: 400 });
    window.dispatchEvent(new Event("pagehide"));
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, totalMs: 400 })
    );
  });

  it("longtask: stopping disconnects the observer and the pending minute is never sent", () => {
    const observer = start();
    observer.emit(300);
    stopLongTaskObserverForTests();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(record).not.toHaveBeenCalled();
  });

  it("longtask: starts only once", () => {
    start();
    startLongTaskObserver();
    expect(FakeObserver.instances).toHaveLength(1);
  });

  it("longtask: without longtask support, creates no observer and does not throw", () => {
    FakeObserver.supportedEntryTypes = ["mark"];
    expect(() => startLongTaskObserver()).not.toThrow();
    expect(FakeObserver.instances).toHaveLength(0);
  });

  it("longtask: without PerformanceObserver, does not throw", () => {
    vi.stubGlobal("PerformanceObserver", undefined);
    expect(() => startLongTaskObserver()).not.toThrow();
  });

  it("longtask: a throwing bridge does not escape", () => {
    record.mockImplementation(() => {
      throw new Error("bridge gone");
    });
    const observer = start();
    observer.emit(300);
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
  });
});
