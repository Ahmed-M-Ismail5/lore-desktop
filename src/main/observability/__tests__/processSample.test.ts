// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProcessSampler } from "../processSample";

function metric(over: Partial<Electron.ProcessMetric>): Electron.ProcessMetric {
  return {
    pid: 1,
    type: "Utility",
    creationTime: 0,
    cpu: { percentCPUUsage: 2, cumulativeCPUUsage: 0, idleWakeupsPerSecond: 0 },
    memory: { workingSetSize: 100, peakWorkingSetSize: 150 },
    sandboxed: false,
    integrityLevel: "unknown",
    ...over,
  } as Electron.ProcessMetric;
}

function setup(metrics: Electron.ProcessMetric[]) {
  const emit = vi.fn();
  const log = { warn: vi.fn() };
  const getAppMetrics = vi.fn(() => metrics);
  const sampler = createProcessSampler({
    emit,
    getAppMetrics,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    heapUsed: () => 4096,
    log,
  });
  return { sampler, emit, log, getAppMetrics };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("process sampler", () => {
  it("dod3: maps each process to its role", () => {
    const t = setup([
      metric({ pid: 1, type: "Browser" }),
      metric({ pid: 2, type: "Tab" }),
      metric({ pid: 3, type: "GPU" }),
      metric({ pid: 4, name: "lore-worker-shared" }),
      metric({ pid: 5, name: "lore-worker-dedicated" }),
      metric({ pid: 6, serviceName: "lore-worker-history" }),
      metric({
        pid: 7,
        name: "Network Service",
        serviceName: "network.mojom.NetworkService",
      }),
      metric({ pid: 8, name: "Audio Service" }),
      metric({ pid: 9, type: "Zygote" }),
      metric({ pid: 10, name: "__proto__" }),
    ]);
    t.sampler.sample();

    const record = t.emit.mock.calls[0][0];
    expect(
      record.processes.map((p: { pid: number; role: string }) => [
        p.pid,
        p.role,
      ])
    ).toEqual([
      [1, "main"],
      [2, "renderer"],
      [3, "gpu"],
      [4, "lore-worker-shared"],
      [5, "lore-worker-dedicated"],
      [6, "lore-worker-history"],
      [7, "network"],
      [8, "utility"],
      [9, "utility"],
      [10, "utility"],
    ]);
  });

  it("dod3: records CPU, working set, process count and main heap", () => {
    const t = setup([metric({ pid: 3, type: "Browser" })]);
    t.sampler.sample();

    expect(t.emit).toHaveBeenCalledWith({
      kind: "processSample",
      schemaVersion: 1,
      timestamp: "2026-12-10T00:00:00.000Z",
      processCount: 1,
      mainHeapUsedBytes: 4096,
      processes: [
        {
          role: "main",
          pid: 3,
          cpuPercent: 2,
          workingSetKB: 100,
          peakWorkingSetKB: 150,
        },
      ],
    });
  });

  it("dod3: includes private bytes only when Electron reports them", () => {
    const t = setup([
      metric({
        pid: 1,
        memory: { workingSetSize: 1, peakWorkingSetSize: 2, privateBytes: 3 },
      }),
      metric({ pid: 2 }),
    ]);
    t.sampler.sample();

    const [withPrivate, without] = t.emit.mock.calls[0][0].processes;
    expect(withPrivate.privateBytesKB).toBe(3);
    expect(without).not.toHaveProperty("privateBytesKB");
  });

  it("dod3: samples every 60 s once started and stops on shutdown", () => {
    const t = setup([metric({})]);
    t.sampler.start();
    vi.advanceTimersByTime(59_999);
    expect(t.emit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(t.emit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(t.emit).toHaveBeenCalledTimes(2);

    t.sampler.stop();
    vi.advanceTimersByTime(600_000);
    expect(t.emit).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("dod3: warns and keeps sampling when the metrics read throws", () => {
    const t = setup([]);
    t.getAppMetrics.mockImplementationOnce(() => {
      throw new Error("not ready");
    });
    t.sampler.start();
    vi.advanceTimersByTime(60_000);
    expect(t.log.warn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(t.emit).toHaveBeenCalledTimes(1);
    t.sampler.stop();
  });
});
