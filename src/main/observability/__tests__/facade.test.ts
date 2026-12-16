// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest";

import { installedProvider } from "../installedProvider";
import { createObservability } from "../observability";

import type { ObservabilityProvider } from "../provider";
import type { JournalDropRecord, ObservabilityRecord } from "../types";

const record: JournalDropRecord = {
  kind: "journalDrop",
  schemaVersion: 1,
  timestamp: new Date(0).toISOString(),
  dropped: 3,
};

function fakeProvider(remote: boolean) {
  return {
    capabilities: { remote, crashUpload: false },
    startSession: vi.fn(),
    endSession: vi.fn(),
    event: vi.fn(),
    metric: vi.fn(),
    reportError: vi.fn(),
    record: vi.fn(),
    crashReporterOptions: vi.fn(() => undefined),
    setEnabled: vi.fn(),
    flush: vi.fn(() => Promise.resolve()),
    shutdown: vi.fn(() => Promise.resolve()),
  } satisfies ObservabilityProvider;
}

function setup(opts: { remote: boolean; consent: boolean }) {
  const journal = { append: vi.fn() };
  const provider = fakeProvider(opts.remote);
  const log = { warn: vi.fn() };
  let consent = opts.consent;
  const observability = createObservability({
    journal,
    provider,
    isConsentGranted: () => consent,
    log,
  });
  return {
    journal,
    provider,
    log,
    observability,
    setGranted: (granted: boolean) => {
      consent = granted;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("consent gate", () => {
  it("journals but does not forward when consent is off", () => {
    const { journal, provider, observability } = setup({
      remote: true,
      consent: false,
    });
    observability.record(record);
    expect(journal.append).toHaveBeenCalledWith(record);
    expect(provider.record).not.toHaveBeenCalled();
  });

  it("journals and forwards when consent is on", () => {
    const { journal, provider, observability } = setup({
      remote: true,
      consent: true,
    });
    observability.record(record);
    expect(journal.append).toHaveBeenCalledWith(record);
    expect(provider.record).toHaveBeenCalledWith(record);
  });

  it("never forwards to a provider without remote capability", () => {
    const { journal, provider, observability } = setup({
      remote: false,
      consent: true,
    });
    observability.record(record);
    expect(journal.append).toHaveBeenCalledWith(record);
    expect(provider.record).not.toHaveBeenCalled();
  });

  it("reads consent on every record", () => {
    const { provider, observability, setGranted } = setup({
      remote: true,
      consent: true,
    });
    observability.record(record);
    setGranted(false);
    observability.record(record);
    expect(provider.record).toHaveBeenCalledTimes(1);
  });
});

describe("consent off", () => {
  it("disables the provider synchronously, once", () => {
    const { provider, observability } = setup({ remote: true, consent: true });
    observability.setConsent(false);
    expect(provider.setEnabled).toHaveBeenCalledTimes(1);
    expect(provider.setEnabled).toHaveBeenCalledWith(false);
  });

  it("swallows a throwing setEnabled", () => {
    const { provider, observability, log } = setup({
      remote: true,
      consent: true,
    });
    provider.setEnabled.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => observability.setConsent(false)).not.toThrow();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe("validation", () => {
  it.each<[string, unknown]>([
    ["unknown kind", { ...record, kind: "nope" }],
    ["prototype kind", { ...record, kind: "toString" }],
    ["wrong schema version", { ...record, schemaVersion: 2 }],
    ["null", null],
    ["a string", "command"],
    ["an array", []],
  ])("drops %s without throwing", (_label, bad) => {
    const { journal, provider, observability, log } = setup({
      remote: true,
      consent: true,
    });
    expect(() =>
      observability.record(bad as ObservabilityRecord)
    ).not.toThrow();
    expect(journal.append).not.toHaveBeenCalled();
    expect(provider.record).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("warns about malformed records at most once per minute", () => {
    vi.useFakeTimers();
    const { observability, log } = setup({ remote: true, consent: true });
    const bad = { ...record, kind: "nope" } as unknown as ObservabilityRecord;
    observability.record(bad);
    observability.record(bad);
    expect(log.warn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    observability.record(bad);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe("provider failures", () => {
  it("catches a throwing provider.record and still journals", () => {
    const { journal, provider, observability, log } = setup({
      remote: true,
      consent: true,
    });
    provider.record.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => observability.record(record)).not.toThrow();
    expect(() => observability.record(record)).not.toThrow();
    expect(journal.append).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("still forwards when the journal throws", () => {
    const { journal, provider, observability } = setup({
      remote: true,
      consent: true,
    });
    journal.append.mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => observability.record(record)).not.toThrow();
    expect(provider.record).toHaveBeenCalledWith(record);
  });

  it("does not await the provider inside record", () => {
    const { provider, observability } = setup({ remote: true, consent: true });
    provider.record.mockImplementation(() => new Promise<void>(() => {}));
    expect(observability.record(record)).toBeUndefined();
  });

  it("never rejects from flush or shutdown", async () => {
    const { provider, observability } = setup({ remote: true, consent: true });
    provider.flush.mockRejectedValue(new Error("offline"));
    provider.shutdown.mockImplementation(() => {
      throw new Error("sync throw");
    });
    await expect(observability.flush(10)).resolves.toBeUndefined();
    await expect(observability.shutdown(10)).resolves.toBeUndefined();
    expect(provider.flush).toHaveBeenCalledWith(10);
    expect(provider.shutdown).toHaveBeenCalledWith(10);
  });
});

describe("default provider", () => {
  it("uses the installed provider when none is given", () => {
    const journal = { append: vi.fn() };
    const observability = createObservability({
      journal,
      isConsentGranted: () => true,
    });
    // A distributor build replaces installedProvider, so assert it is the one
    // used rather than what this build's copy happens to report.
    expect(observability.capabilities).toEqual(installedProvider.capabilities);
    observability.record(record);
    expect(journal.append).toHaveBeenCalledWith(record);
  });
});

describe("local-only kinds", () => {
  const lifecycle: ObservabilityRecord = {
    kind: "workerLifecycle",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    role: "lore-worker-shared",
    event: "spawn",
    pid: 1234,
    cause: "warmup",
    spawnCount: 1,
  };
  const sample: ObservabilityRecord = {
    kind: "processSample",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    processCount: 1,
    mainHeapUsedBytes: 100,
    processes: [
      {
        role: "main",
        pid: 1,
        cpuPercent: 0,
        workingSetKB: 1,
        peakWorkingSetKB: 1,
      },
    ],
  };

  const freezeContext = {
    commandsInFlight: {
      total: 1,
      commands: [
        {
          command: "revisionSync",
          lane: "dedicated-worker",
          phase: "waiting",
          ageMs: 1500,
          lockWaitWarned: false,
        },
      ],
    },
    openOperations: {
      total: 1,
      operations: [{ operationKind: "sync", trigger: "user", ageMs: 1600 }],
    },
  } as const;
  const stall: ObservabilityRecord = {
    kind: "mainStall",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    lateMs: 1300,
    thresholdMs: 1000,
    loopDelayMaxMs: 1310,
    loopDelayP99Ms: 1300,
    suppressed: 0,
    ...freezeContext,
  };
  const unresponsive: ObservabilityRecord = {
    kind: "windowUnresponsive",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    windowKind: "main",
    event: "unresponsive",
    ...freezeContext,
  };
  const responsive: ObservabilityRecord = {
    kind: "windowUnresponsive",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    windowKind: "main",
    event: "responsive",
    durationMs: 4200,
  };

  const waitContext = {
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    command: "revisionSync",
    lane: "dedicated-worker",
    thresholdMs: 300_000,
    ageMs: 310_000,
    wallMs: 310_000,
    phase: "waiting",
    lockWaitWarned: { atMs: 5000, lockKind: "repository" },
    lockHolderCandidates: [
      { kind: "command", command: "branchList", lane: "in-process", ageMs: 9 },
    ],
    files: "<1k",
    revisions: "<1k",
    branches: "<10",
  } as const;
  const stuckCommand: ObservabilityRecord = {
    ...waitContext,
    kind: "stuckCommand",
    level: 1,
  };
  const unfinishedCommand: ObservabilityRecord = {
    ...waitContext,
    kind: "unfinishedCommand",
    highestLevel: 1,
  };
  const abandonedCommand: ObservabilityRecord = {
    kind: "abandonedCommand",
    schemaVersion: 1,
    timestamp: "2026-12-12T00:00:00.000Z",
    command: "sync",
    lane: "dedicated-worker",
    phase: "waiting",
    ageMs: 42_000,
    startedAt: 1_765_000_000_000,
    lockWaitWarned: false,
    previousSessionEndedApproxAt: "2026-12-11T08:00:00.000Z",
  };

  const processGone: ObservabilityRecord = {
    kind: "processGone",
    schemaVersion: 1,
    timestamp: new Date(0).toISOString(),
    processRole: "renderer",
    windowKind: "main",
    reason: "crashed",
    exitCode: 1,
    clean: false,
    expectedExit: false,
  };

  it.each([
    ["dod2: worker lifecycle", lifecycle],
    ["dod3: process sample", sample],
    ["dod1: main stall", stall],
    ["dod2: window unresponsive", unresponsive],
    ["dod2: window responsive", responsive],
    ["stuck: stuck command", stuckCommand],
    ["stuck: unfinished command", unfinishedCommand],
    [
      "longtask: renderer long tasks",
      {
        kind: "rendererLongTasks",
        schemaVersion: 1,
        timestamp: new Date(0).toISOString(),
        windowKind: "main",
        thresholdMs: 200,
        count: 2,
        totalMs: 700,
        longestMs: 450,
        duringOperations: { branchExplorer: 2 },
      } satisfies ObservabilityRecord,
    ],
    ["abandoned: abandoned command", abandonedCommand],
    ["gone: process gone", processGone],
  ])(
    "%s records reach the journal but never the provider, even with consent and a remote provider",
    (_name, r) => {
      const { journal, provider, observability } = setup({
        remote: true,
        consent: true,
      });
      observability.record(r);
      expect(journal.append).toHaveBeenCalledWith(r);
      expect(provider.record).not.toHaveBeenCalled();
    }
  );
});
