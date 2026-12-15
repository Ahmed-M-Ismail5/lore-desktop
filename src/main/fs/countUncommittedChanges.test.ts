// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { SCAN_CHECK_THRESHOLD } from "@shared/scan";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  countUncommittedChanges,
  UNCOMMITTED_CHECK_TIMEOUT_MS,
} from "./countUncommittedChanges";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { InvokeArguments, LoreInvokeResult } from "@shared/invoke";

const { runInWorker, cancel } = vi.hoisted(() => ({
  runInWorker: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("../lore/loreWorkerManager", () => ({ runInWorker, cancel }));
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const fileEvent = {
  tag: LoreEventTag.REPOSITORY_STATUS_FILE,
  data: {},
} as unknown as LoreEvent;
const otherEvent = { tag: LoreEventTag.LOG, data: {} } as unknown as LoreEvent;

const countEvent = (files: number) =>
  ({
    tag: LoreEventTag.REPOSITORY_STATUS_COUNT,
    data: { directories: 1, files },
  }) as unknown as LoreEvent;

const isCount = (args: InvokeArguments) =>
  Boolean((args.loreLibArgs as { count?: boolean }).count);
const scanCalls = () =>
  runInWorker.mock.calls.filter(([args]) => !isCount(args));

function workerEmitting(
  events: LoreEvent[],
  result: LoreInvokeResult,
  trackedFiles = 10
) {
  runInWorker.mockImplementation(
    async (args: InvokeArguments, onEvent: (event: LoreEvent) => void) => {
      if (isCount(args)) {
        onEvent(countEvent(trackedFiles));
        return { status: 0 };
      }
      events.forEach(onEvent);
      return result;
    }
  );
}

beforeEach(() => {
  runInWorker.mockReset();
  cancel.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("countUncommittedChanges", () => {
  it("counts the changed files a scan of the repository reports", async () => {
    workerEmitting([fileEvent, otherEvent, fileEvent], { status: 0 });

    expect(await countUncommittedChanges("/repos/game")).toBe(2);
    expect(scanCalls()[0][0]).toMatchObject({
      loreLibCall: "repositoryStatus",
      repositoryPath: "/repos/game",
      loreLibArgs: { staged: true, scan: true },
    });
  });

  it.each([
    ["the scan fails", { status: 1 }],
    ["the scan is cancelled", { status: 0, cancelled: true }],
  ])("is unknown when %s", async (_label, result) => {
    workerEmitting([fileEvent], result);

    expect(await countUncommittedChanges("/repos/game")).toBeNull();
  });

  it("is unknown, without scanning, above the scan size gate", async () => {
    workerEmitting([fileEvent], { status: 0 }, SCAN_CHECK_THRESHOLD + 1);

    expect(await countUncommittedChanges("/repos/game")).toBeNull();
    expect(runInWorker.mock.calls[0][0]).toMatchObject({
      loreLibCall: "repositoryStatus",
      repositoryPath: "/repos/game",
      loreLibArgs: { count: true },
    });
    expect(scanCalls()).toHaveLength(0);
  });

  it("still scans at exactly the scan size gate", async () => {
    workerEmitting([fileEvent], { status: 0 }, SCAN_CHECK_THRESHOLD);

    expect(await countUncommittedChanges("/repos/game")).toBe(1);
    expect(scanCalls()).toHaveLength(1);
  });

  it("still scans when the tracked file count fails", async () => {
    runInWorker.mockImplementation(
      async (args: InvokeArguments, onEvent: (event: LoreEvent) => void) => {
        if (isCount(args)) throw new Error("count failed");
        onEvent(fileEvent);
        return { status: 0 };
      }
    );

    expect(await countUncommittedChanges("/repos/game")).toBe(1);
  });

  it("is unknown when the worker rejects", async () => {
    runInWorker.mockRejectedValue(new Error("worker died"));

    expect(await countUncommittedChanges("/repos/game")).toBeNull();
  });

  it("gives up, and kills the scan, once it runs too long", async () => {
    vi.useFakeTimers();
    runInWorker.mockImplementation(
      async (args: InvokeArguments, onEvent: (event: LoreEvent) => void) => {
        if (!isCount(args)) return new Promise(() => {});
        onEvent(countEvent(10));
        return { status: 0 };
      }
    );

    const count = countUncommittedChanges("/repos/game");
    await vi.advanceTimersByTimeAsync(UNCOMMITTED_CHECK_TIMEOUT_MS);

    expect(await count).toBeNull();
    expect(cancel).toHaveBeenCalledWith(scanCalls()[0][0].commandId);
  });

  it("does not scan when the count it timed out returns as cancelled", async () => {
    vi.useFakeTimers();
    let finishCount!: (result: LoreInvokeResult) => void;
    runInWorker.mockImplementation((args: InvokeArguments) =>
      isCount(args)
        ? new Promise((resolve) => (finishCount = resolve))
        : Promise.resolve({ status: 0 })
    );

    const count = countUncommittedChanges("/repos/game");
    await vi.advanceTimersByTimeAsync(UNCOMMITTED_CHECK_TIMEOUT_MS);
    finishCount({ status: 0, cancelled: true });

    expect(await count).toBeNull();
    await vi.runAllTimersAsync();
    expect(scanCalls()).toHaveLength(0);
  });

  it("does not scan when the count finishes only after the timeout", async () => {
    vi.useFakeTimers();
    let finishCount!: (result: LoreInvokeResult) => void;
    runInWorker.mockImplementation(
      (args: InvokeArguments, onEvent: (event: LoreEvent) => void) =>
        isCount(args)
          ? new Promise((resolve) => {
              finishCount = (result) => {
                onEvent(countEvent(10));
                resolve(result);
              };
            })
          : Promise.resolve({ status: 0 })
    );

    const count = countUncommittedChanges("/repos/game");
    await vi.advanceTimersByTimeAsync(UNCOMMITTED_CHECK_TIMEOUT_MS);
    finishCount({ status: 0 });

    expect(await count).toBeNull();
    await vi.runAllTimersAsync();
    expect(scanCalls()).toHaveLength(0);
  });

  it("kills the count if it is what runs too long", async () => {
    vi.useFakeTimers();
    runInWorker.mockReturnValue(new Promise(() => {}));

    const count = countUncommittedChanges("/repos/game");
    await vi.advanceTimersByTimeAsync(UNCOMMITTED_CHECK_TIMEOUT_MS);

    expect(await count).toBeNull();
    expect(cancel).toHaveBeenCalledWith(runInWorker.mock.calls[0][0].commandId);
    expect(scanCalls()).toHaveLength(0);
  });
});
