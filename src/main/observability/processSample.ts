// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LORE_WORKER_ROLES } from "@shared/loreWorker";

import type {
  ProcessRole,
  ProcessSampleEntry,
  ProcessSampleRecord,
} from "./types";

const PROCESS_SAMPLE_INTERVAL_MS = 60_000;

type Log = { warn(...a: unknown[]): void };

const WORKER_ROLES: Record<string, ProcessRole> = Object.create(null);
for (const role of LORE_WORKER_ROLES) WORKER_ROLES[role] = role;

// Electron reports a utility process's fork serviceName as `name`; Chromium's
// own services carry a mojo interface as `serviceName`.
type ProcessIdentity = Pick<
  Electron.ProcessMetric,
  "type" | "name" | "serviceName"
>;

function utilityRole(metric: ProcessIdentity): ProcessRole {
  for (const label of [metric.name, metric.serviceName]) {
    if (label !== undefined && label in WORKER_ROLES)
      return WORKER_ROLES[label];
  }
  if (
    metric.serviceName === "network.mojom.NetworkService" ||
    metric.name === "Network Service"
  ) {
    return "network";
  }
  return "utility";
}

export function processRoleOf(metric: ProcessIdentity): ProcessRole {
  switch (metric.type) {
    case "Browser":
      return "main";
    case "Tab":
      return "renderer";
    case "GPU":
      return "gpu";
    case "Utility":
      return utilityRole(metric);
    default:
      return "utility";
  }
}

function entryOf(metric: Electron.ProcessMetric): ProcessSampleEntry {
  const { memory } = metric;
  return {
    role: processRoleOf(metric),
    pid: metric.pid,
    cpuPercent: metric.cpu.percentCPUUsage,
    workingSetKB: memory.workingSetSize,
    peakWorkingSetKB: memory.peakWorkingSetSize,
    ...(memory.privateBytes === undefined
      ? {}
      : { privateBytesKB: memory.privateBytes }),
  };
}

export function createProcessSampler(opts: {
  emit: (record: ProcessSampleRecord) => void;
  getAppMetrics: () => Electron.ProcessMetric[];
  nowIso: () => string;
  heapUsed?: () => number;
  log: Log;
}) {
  const heapUsed = opts.heapUsed ?? (() => process.memoryUsage().heapUsed);
  let timer: ReturnType<typeof setInterval> | undefined;

  function sample(): void {
    try {
      const processes = opts.getAppMetrics().map(entryOf);
      opts.emit({
        kind: "processSample",
        schemaVersion: 1,
        timestamp: opts.nowIso(),
        processCount: processes.length,
        mainHeapUsedBytes: heapUsed(),
        processes,
      });
    } catch (err) {
      opts.log.warn("[observability] process sample failed", err);
    }
  }

  return {
    sample,
    start(): void {
      if (timer !== undefined) return;
      timer = setInterval(sample, PROCESS_SAMPLE_INTERVAL_MS);
      // The sampler must not keep main alive at quit.
      timer.unref?.();
    },
    stop(): void {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    },
  };
}
