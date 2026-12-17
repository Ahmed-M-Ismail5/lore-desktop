// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WORKER_EXIT_GRACE_MS,
  IDLE_EVICT_MS,
  cancel,
  recycleWorkers,
  runInWorker,
  setWorkerLifecycleObserver,
  shutdownLoreWorker,
  warmupLoreWorker,
} from "./loreWorkerManager";

import type { WorkerLifecycleEvent } from "./loreWorkerManager";
import type { InvokeArguments } from "@shared/invoke";

// Fake UtilityProcess: EventEmitter + postMessage/kill/pid.
class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  postMessage = vi.fn();
  kill = vi.fn(() => true);
}

function shutdownRequests(child: FakeChild): number {
  return child.postMessage.mock.calls.filter(
    ([msg]) => (msg as { type?: string }).type === "shutdown"
  ).length;
}

const { forkMock, getChildren } = vi.hoisted(() => {
  const kids: FakeChild[] = [];
  const fork = vi.fn((..._args: unknown[]) => {
    const child = new FakeChild();
    kids.push(child);
    return child;
  });
  return { forkMock: fork, getChildren: () => kids };
});

vi.mock("electron", () => ({
  utilityProcess: { fork: (...args: unknown[]) => forkMock(...args) },
  app: { getPath: () => "/tmp/logs" },
}));

vi.mock("../utils/treeKill", () => ({
  treeKill: (child: { kill: () => void }) => child.kill(),
}));

vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// Every invoke carries a fresh main-minted id; freshness and pass-through are
// pinned in __tests__/correlationId.test.ts.
const ANY_CORRELATION_ID = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
);

// Shared-worker call: cheap, graceful cancel, worker reused across commands.
function listArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "repositoryList" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: "/repo",
    ...over,
  };
}

// Scan call: dedicated, killable worker — a graceful cancel would leave the
// native traversal running.
function scanArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
    loreLibArgs: { scan: true },
    repositoryPath: "/repo",
    ...over,
  };
}

// Non-scan status: cheap count, stays on the shared worker.
function countArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
    loreLibArgs: { scan: false },
    repositoryPath: "/repo",
    ...over,
  };
}

// revisionHistory call: killable like a clone, but every such command shares
// one long-lived worker.
function revisionArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "revisionHistory" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: "/repo",
    ...over,
  };
}

// Clone call: dedicated, killable worker.
function cloneArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: "/repo",
    ...over,
  };
}

beforeEach(() => {
  forkMock.mockClear();
  getChildren().length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  // Emitting exit on every spawned worker clears the manager's module-level
  // state (sharedWorker, dedicatedWorkers, owners) so each test starts fresh.
  for (const child of getChildren()) {
    try {
      child.emit("exit", 0);
    } catch {
      /* ignore */
    }
  }
  getChildren().length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// A second command under a live id would take over the first's
// pending result and its event stream.
describe("runInWorker with an id already running", () => {
  it("refuses the second command and leaves the first one's result intact", async () => {
    const onFirst = vi.fn();
    const first = runInWorker(listArgs({ commandId: "dup" }), onFirst);
    const child = getChildren()[0];
    child.postMessage.mockClear();

    const second = await runInWorker(listArgs({ commandId: "dup" }), vi.fn());

    expect(second).toEqual({
      status: 1,
      errorMessage: "A command with this id is already running",
    });
    expect(child.postMessage).not.toHaveBeenCalled();
    child.emit("message", { type: "result", commandId: "dup", status: 0 });
    expect(await first).toEqual({ status: 0, errorMessage: undefined });
  });
});

describe("recycleWorkers", () => {
  it("asks an idle shared worker to shut down so the next call forks a fresh one", () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];
    first.emit("message", { type: "result", commandId: "a", status: 0 });

    recycleWorkers();
    expect(shutdownRequests(first)).toBe(1);
    expect(first.kill).not.toHaveBeenCalled();

    runInWorker(listArgs({ commandId: "b" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  // Killing mid-read would fail a command the user never cancelled.
  it("lets an in-flight command finish on the retired worker", async () => {
    const p = runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();
    expect(first.kill).not.toHaveBeenCalled();

    first.emit("message", { type: "result", commandId: "a", status: 0 });
    expect(await p).toEqual({ status: 0, errorMessage: undefined });
    expect(shutdownRequests(first)).toBe(1);
    expect(first.kill).not.toHaveBeenCalled();
  });

  it("routes calls made after a recycle to a new worker", () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();
    runInWorker(listArgs({ commandId: "b" }), vi.fn());

    expect(forkMock).toHaveBeenCalledTimes(2);
    const second = getChildren()[1];
    expect(second.postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: listArgs({ commandId: "b" }),
    });
    expect(first.postMessage).not.toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: listArgs({ commandId: "b" }),
    });
  });

  // cancel() resolves through ownerWorker, which still points at the retired
  // worker — a recycle must not strand a command the user then cancels.
  it("still cancels a command owned by a retired worker", async () => {
    const p = runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];
    recycleWorkers();

    cancel("a");
    expect(first.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "a",
    });

    first.emit("message", { type: "result", commandId: "a", status: 1 });
    expect(await p).toMatchObject({ cancelled: true });
    expect(first.kill).toHaveBeenCalled();
  });

  it("does nothing when no worker exists", () => {
    expect(() => recycleWorkers()).not.toThrow();
    expect(forkMock).not.toHaveBeenCalled();
  });

  it("still kills a retired worker on shutdown if its command never resolves", async () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];
    recycleWorkers();

    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(5000);
    await done;

    expect(first.kill).toHaveBeenCalled();
  });

  // revisionHistory reads go remote, so this worker keeps stale credentials
  // just as the shared one does and has to be recycled with it.
  it("asks an idle revisionHistory worker to shut down so the next read forks a fresh one", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const first = getChildren()[0];
    first.emit("message", { type: "result", commandId: "r1", status: 0 });

    recycleWorkers();
    expect(shutdownRequests(first)).toBe(1);
    expect(first.kill).not.toHaveBeenCalled();

    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  // Killing mid-walk would fail a read the user never cancelled, so the old
  // worker finishes it while new reads already go to the replacement.
  it("lets an in-flight revisionHistory read finish on the retired worker", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();
    expect(first.kill).not.toHaveBeenCalled();

    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(2);
    // The replacement, not the retired worker, must serve the new read.
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r2" }),
    });
    expect(first.postMessage).not.toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r2" }),
    });

    first.emit("message", { type: "result", commandId: "r1", status: 0 });
    expect(await p1).toEqual({ status: 0, errorMessage: undefined });
    expect(shutdownRequests(first)).toBe(1);
    expect(first.kill).not.toHaveBeenCalled();
  });

  // The #747 guarantee: cancelling every command on a revisionHistory worker
  // kills it. A retired one no longer matches the handle, so the membership
  // set is what keeps it out of the graceful-only shared-worker branch.
  it("kills a retired revisionHistory worker once every command on it is cancelled", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();
    expect(first.kill).not.toHaveBeenCalled();

    cancel("r1");
    expect(first.kill).not.toHaveBeenCalled();
    cancel("r2");
    expect(first.kill).toHaveBeenCalledTimes(1);

    first.emit("exit", 1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
    await expect(p2).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // Retirement supersedes the taint: the retired worker dies off the reap, and
  // the dropped marker must not cost it the kill the taint would have given it.
  it("retires a tainted busy revisionHistory worker and reaps it once its wanted sibling finishes", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const first = getChildren()[0];

    cancel("r1");
    expect(first.kill).not.toHaveBeenCalled();

    recycleWorkers();
    expect(first.kill).not.toHaveBeenCalled();

    first.emit("message", { type: "result", commandId: "r2", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(first.kill).toHaveBeenCalledTimes(1);

    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
  });

  // A cancel on a retired worker takes no taint (the marker is only consulted
  // for the current handle), so the reap is the only thing that can kill it.
  it("reaps a retired revisionHistory worker when its last wanted command completes", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();

    cancel("r1");
    expect(first.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "r1",
    });
    expect(first.kill).not.toHaveBeenCalled();

    // r1's own late result never arrived, so the kill must not wait for it.
    first.emit("message", { type: "result", commandId: "r2", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(first.kill).toHaveBeenCalledTimes(1);

    expect(() =>
      first.emit("message", {
        type: "result",
        commandId: "r1",
        status: 1,
        cancelled: true,
      })
    ).not.toThrow();
    expect(first.kill).toHaveBeenCalledTimes(1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // A retired shared worker has nothing left to protect once its last command
  // is cancelled, and no late result is guaranteed to arrive and reap it.
  it("kills a retired shared worker once its last command is cancelled", async () => {
    const p = runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const first = getChildren()[0];

    recycleWorkers();
    expect(first.kill).not.toHaveBeenCalled();

    cancel("a");
    expect(first.kill).toHaveBeenCalledTimes(1);

    first.emit("exit", 1);
    await expect(p).resolves.toMatchObject({ status: 1, cancelled: true });
  });
});

describe("runInWorker — shared worker (list/info/count)", () => {
  it("forks once, posts invoke, forwards events, resolves on result", async () => {
    const onEvent = vi.fn();
    const p = runInWorker(listArgs(), onEvent);
    const child = getChildren()[0];

    expect(child.postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: listArgs(),
    });

    child.emit("message", {
      type: "events",
      commandId: "cmd-1",
      events: [{ tag: 1 }],
    });
    child.emit("message", {
      type: "result",
      commandId: "cmd-1",
      status: 0,
      errorMessage: undefined,
    });

    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(await p).toEqual({ status: 0, errorMessage: undefined });
  });

  it("forwards every event of a batch in order", async () => {
    const onEvent = vi.fn();
    const p = runInWorker(listArgs(), onEvent);
    const child = getChildren()[0];

    child.emit("message", {
      type: "events",
      commandId: "cmd-1",
      events: [{ tag: 1 }, { tag: 2 }, { tag: 3 }],
    });
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;

    expect(onEvent.mock.calls.map(([event]) => event.tag)).toEqual([1, 2, 3]);
  });

  it("reuses the single worker across cheap commands", () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    runInWorker(listArgs({ commandId: "b" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a non-scan repositoryStatus on the shared worker", () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    runInWorker(countArgs({ commandId: "b" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  it("fails in-flight commands if the shared worker exits unexpectedly", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    getChildren()[0].emit("exit", 1);
    const result = await p;
    expect(result.status).toBe(1);
    expect(result.errorMessage).toMatch(/abort/i);
  });
});

describe("runInWorker — clone and scan (dedicated workers)", () => {
  it("forks a dedicated worker per clone, separate from the shared worker", () => {
    runInWorker(listArgs({ commandId: "s" }), vi.fn()); // shared worker
    runInWorker(cloneArgs({ commandId: "c1" }), vi.fn()); // dedicated
    runInWorker(cloneArgs({ commandId: "c2" }), vi.fn()); // dedicated
    expect(forkMock).toHaveBeenCalledTimes(3);
  });

  // A scan on the shared worker could only be cancelled gracefully, which stops
  // event delivery but leaves the native traversal running to completion.
  it("forks a dedicated worker for a scanning repositoryStatus", () => {
    runInWorker(listArgs({ commandId: "s" }), vi.fn()); // shared worker
    runInWorker(scanArgs({ commandId: "sc" }), vi.fn()); // dedicated
    expect(forkMock).toHaveBeenCalledTimes(2);
  });

  it("reaps the dedicated worker when the clone completes", async () => {
    const p = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(await p).toEqual({ status: 0, errorMessage: undefined });
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("asks the dedicated worker to exit when the scan completes", async () => {
    const p = runInWorker(scanArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(await p).toEqual({ status: 0, errorMessage: undefined });
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("does not kill a dedicated worker that exits within the grace window", async () => {
    const p = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;
    child.emit("exit", 0);
    vi.advanceTimersByTime(WORKER_EXIT_GRACE_MS * 2);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills a dedicated worker that outlives the grace window", async () => {
    const p = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;
    vi.advanceTimersByTime(WORKER_EXIT_GRACE_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalled();
  });
});

function branchDiffArgs(over: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "branchDiff" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: "/repo",
    ...over,
  };
}

describe("dedicated worker shutdown after its result", () => {
  it.each([
    ["status --scan", scanArgs],
    ["clone", cloneArgs],
    ["branchDiff", branchDiffArgs],
  ])(
    "%s: resolves the result, then shuts the worker down and lets it exit",
    async (_label, makeArgs) => {
      const p = runInWorker(makeArgs(), vi.fn());
      const child = getChildren()[0];

      child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
      expect(await p).toEqual({ status: 0, errorMessage: undefined });
      expect(shutdownRequests(child)).toBe(1);

      child.emit("message", { type: "shutdown", status: 0 });
      child.emit("exit", 0);
      vi.advanceTimersByTime(WORKER_EXIT_GRACE_MS * 2);

      expect(child.kill).not.toHaveBeenCalled();
    }
  );

  it("kills the worker when its shutdown returns non-zero", async () => {
    const p = runInWorker(branchDiffArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;

    child.emit("message", { type: "shutdown", status: 25 });

    expect(child.kill).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(WORKER_EXIT_GRACE_MS * 2);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("keeps its exit window when the app quits during its shutdown", async () => {
    const p = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;

    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(4500);
    expect(child.kill).not.toHaveBeenCalled();
    expect(shutdownRequests(child)).toBe(1);

    child.emit("message", { type: "shutdown", status: 0 });
    child.emit("exit", 0);
    await done;
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("gives the next command a fresh worker", async () => {
    const p = runInWorker(scanArgs(), vi.fn());
    const first = getChildren()[0];
    first.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;

    runInWorker(scanArgs({ commandId: "cmd-2" }), vi.fn());

    expect(getChildren()).toHaveLength(2);
    expect(first.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({ commandId: "cmd-2" }),
      })
    );
  });
});

describe("long-lived worker shutdown", () => {
  it("kills an idle-evicted worker whose shutdown returns non-zero", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;
    vi.advanceTimersByTime(IDLE_EVICT_MS + 1);
    expect(shutdownRequests(child)).toBe(1);

    child.emit("message", { type: "shutdown", status: 25 });

    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("kills an idle-evicted worker that does not exit within the grace window", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;
    vi.advanceTimersByTime(IDLE_EVICT_MS);
    expect(shutdownRequests(child)).toBe(1);

    vi.advanceTimersByTime(WORKER_EXIT_GRACE_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("still kills a recycled worker whose cancelled read has not resolved", () => {
    runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    cancel("cmd-1");

    recycleWorkers();

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(shutdownRequests(child)).toBe(0);
  });

  it("shuts down idle shared and revisionHistory workers at quit without a kill", async () => {
    const pList = runInWorker(listArgs({ commandId: "l1" }), vi.fn());
    const pHistory = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const [shared, history] = getChildren();
    shared.emit("message", { type: "result", commandId: "l1", status: 0 });
    history.emit("message", { type: "result", commandId: "r1", status: 0 });
    await Promise.all([pList, pHistory]);

    const done = shutdownLoreWorker();
    expect(shutdownRequests(shared)).toBe(1);
    expect(shutdownRequests(history)).toBe(1);

    shared.emit("message", { type: "shutdown", status: 0 });
    history.emit("message", { type: "shutdown", status: 0 });
    shared.emit("exit", 0);
    history.emit("exit", 0);
    await done;

    expect(shared.kill).not.toHaveBeenCalled();
    expect(history.kill).not.toHaveBeenCalled();
  });

  it("gives idle shared and revisionHistory workers the full exit window at quit", async () => {
    const pList = runInWorker(listArgs({ commandId: "l1" }), vi.fn());
    const pHistory = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const [shared, history] = getChildren();
    shared.emit("message", { type: "result", commandId: "l1", status: 0 });
    history.emit("message", { type: "result", commandId: "r1", status: 0 });
    await Promise.all([pList, pHistory]);

    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(WORKER_EXIT_GRACE_MS - 1);
    expect(shared.kill).not.toHaveBeenCalled();
    expect(history.kill).not.toHaveBeenCalled();

    shared.emit("message", { type: "shutdown", status: 0 });
    shared.emit("exit", 0);
    await vi.advanceTimersByTimeAsync(1);
    expect(history.kill).toHaveBeenCalledTimes(1);
    history.emit("exit", 1);
    await vi.runAllTimersAsync();
    await done;
    expect(shared.kill).not.toHaveBeenCalled();
  });

  it("forks fresh workers for commands after a quit-time shutdown", async () => {
    warmupLoreWorker();
    const shared = getChildren()[0];
    const done = shutdownLoreWorker();
    shared.emit("exit", 0);
    await done;

    runInWorker(listArgs(), vi.fn());
    expect(getChildren()).toHaveLength(2);
  });
});

describe("runInWorker — revisionHistory (single dedicated worker)", () => {
  // On the shared worker a cancel could only break the stream, leaving the
  // native revision walk running to completion.
  it("never routes revisionHistory to the shared worker", () => {
    runInWorker(listArgs({ commandId: "s" }), vi.fn());
    const shared = getChildren()[0];

    runInWorker(revisionArgs({ commandId: "r" }), vi.fn());

    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(shared.postMessage).not.toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r" }),
    });
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r" }),
    });
  });

  // The worker runs invokes concurrently, so one process serves any number of
  // parallel calls.
  it("runs concurrent revisionHistory commands on one worker", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());

    expect(forkMock).toHaveBeenCalledTimes(1);
    const child = getChildren()[0];
    for (const id of ["r1", "r2", "r3"]) {
      expect(child.postMessage).toHaveBeenCalledWith({
        type: "invoke",
        correlationId: ANY_CORRELATION_ID,
        args: revisionArgs({ commandId: id }),
      });
    }
  });

  it("only breaks the stream while a sibling command is still wanted", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "r1",
    });
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
  });

  it("kills the worker once every command on it is cancelled", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    expect(child.kill).not.toHaveBeenCalled();
    cancel("r2");
    expect(child.kill).toHaveBeenCalled();

    child.emit("exit", 1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
    await expect(p2).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // A sibling is still walking on it, so a new request must land there rather
  // than pay for a fresh fork.
  it("keeps a partially-cancelled worker in service for a new command", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());

    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
    expect(child.kill).not.toHaveBeenCalled();
  });

  // The graceful cancel left r1's walk running, so the worker the sibling
  // spared must die rather than be reused once that sibling is done.
  it("kills a partially-cancelled worker once its last wanted command finishes", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(child.kill).toHaveBeenCalled();

    // The handle is cleared before the kill, so this forks at once instead of
    // waiting on the dying worker's exit.
    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
  });

  // The test above cannot tell the ordering apart because the mocked kill is
  // synchronous and returns before anything can observe the handle; dispatching
  // from inside the kill is what makes the order observable.
  it("clears the worker handle before treeKill runs", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    child.kill = vi.fn(() => {
      runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());
      return true;
    });

    child.emit("message", { type: "result", commandId: "r2", status: 0 });

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
    expect(child.postMessage).not.toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
  });

  // The taint marker is dropped by this kill too, so a failed kill can't leave
  // a stale handle sitting in the set waiting for an exit that never comes.
  it("kills once when a second cancel leaves a tainted worker fully cancelled", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    cancel("r2");
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.emit("exit", 1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
    await expect(p2).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // ownerWorker still points at the dying process until its exit lands, so
  // without the terminating guard a repeated cancel would kill it again.
  it("cancel on a worker whose kill is in flight does not re-kill and still resolves cancelled", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    expect(child.kill).toHaveBeenCalledTimes(1);

    cancel("r1");
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.emit("exit", 1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // The kill resolves the command through exit, so the worker's own result for
  // it can still arrive afterwards and must not re-resolve or throw.
  it("ignores a late result after exit already resolved the cancelled command", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 1);

    expect(() =>
      child.emit("message", { type: "result", commandId: "r1", status: 0 })
    ).not.toThrow();
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  // The cancelled command posts its own late result, which erases its pending,
  // owner and cancel-requested entries — every trace of the cancel but the
  // marker the kill relies on.
  it("kills the worker when the cancelled command's own result lands first", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    child.emit("message", {
      type: "result",
      commandId: "r1",
      status: 1,
      cancelled: true,
    });
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(child.kill).toHaveBeenCalled();
  });

  // The trigger is "nothing wanted left on it", not "a sibling finished": a
  // request dispatched before that sibling's result keeps the worker alive.
  it("does NOT kill a partially-cancelled worker while a later command runs", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());

    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("message", { type: "result", commandId: "r3", status: 0 });
    expect(child.kill).toHaveBeenCalled();
  });

  // Only a cancel arms the kill; without one the worker must survive going idle
  // or every revision read pays for a fork.
  it("reuses the worker when its commands complete without a cancel", async () => {
    const p1 = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const p2 = runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    child.emit("message", { type: "result", commandId: "r1", status: 0 });
    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    await Promise.all([p1, p2]);
    expect(child.kill).not.toHaveBeenCalled();

    runInWorker(revisionArgs({ commandId: "r3" }), vi.fn());
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r3" }),
    });
  });

  it("forks a fresh worker for the next command after a kill", () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const first = getChildren()[0];
    cancel("r1");
    first.emit("exit", 1);

    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());

    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(getChildren()[1].postMessage).toHaveBeenCalledWith({
      type: "invoke",
      correlationId: ANY_CORRELATION_ID,
      args: revisionArgs({ commandId: "r2" }),
    });
  });

  // An exit nobody asked for is a crash; marking it cancelled would hide the
  // failure from callers that branch on the flag.
  it("does NOT mark a crash of the worker as cancelled", async () => {
    const p = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    getChildren()[0].emit("exit", 1);

    const result = await p;
    expect(result.status).toBe(1);
    expect(result.cancelled).toBeUndefined();
  });

  // Clone must keep its own worker even once the revisionHistory one exists.
  it("still gives repositoryClone a dedicated worker, reaped on result", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const revision = getChildren()[0];

    const p = runInWorker(cloneArgs({ commandId: "c1" }), vi.fn());
    const clone = getChildren()[1];
    expect(forkMock).toHaveBeenCalledTimes(2);

    clone.emit("message", { type: "result", commandId: "c1", status: 0 });
    expect(await p).toEqual({ status: 0, errorMessage: undefined });
    expect(clone.postMessage).toHaveBeenCalledWith({ type: "shutdown" });
    expect(revision.kill).not.toHaveBeenCalled();
  });
});

describe("cancel", () => {
  it("breaks the stream gracefully for a shared-worker command", () => {
    runInWorker(listArgs(), vi.fn());
    cancel("cmd-1");
    const child = getChildren()[0];
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "cmd-1",
    });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills the dedicated worker for a clone command", () => {
    runInWorker(cloneArgs(), vi.fn());
    cancel("cmd-1");
    const child = getChildren()[0];
    expect(child.kill).toHaveBeenCalled();
    expect(child.postMessage).not.toHaveBeenCalledWith({
      type: "cancel",
      commandId: "cmd-1",
    });
  });

  // A process that has not spawned has nothing for kill() to signal.
  it("kills a clone worker cancelled before it spawned once it spawns", async () => {
    const result = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    child.pid = undefined;
    let killedAfterSpawn = false;
    child.kill.mockImplementation(() => {
      if (child.pid === undefined) return false;
      killedAfterSpawn = true;
      return true;
    });
    cancel("cmd-1");
    child.pid = 4242;
    child.emit("spawn");
    expect(killedAfterSpawn).toBe(true);
    child.emit("exit", 1);
    await expect(result).resolves.toMatchObject({
      status: 1,
      cancelled: true,
    });
  });

  // The kill is best-effort: a worker that survives it and finishes the clone
  // must still settle the command, as a cancel.
  it("settles a cancel-killed clone as cancelled when its result arrives without an exit", async () => {
    const result = runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    cancel("cmd-1");
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await expect(result).resolves.toMatchObject({
      status: 1,
      cancelled: true,
    });
  });

  // Killing is the only cancel that actually stops the native traversal.
  it("kills the dedicated worker for a scan command", () => {
    runInWorker(scanArgs(), vi.fn());
    cancel("cmd-1");
    const child = getChildren()[0];
    expect(child.kill).toHaveBeenCalled();
    expect(child.postMessage).not.toHaveBeenCalledWith({
      type: "cancel",
      commandId: "cmd-1",
    });
  });

  // A graceful cancel leaves the native read holding the repository lock, so a
  // branch switch queued behind it would hang.
  it("kills the shared worker when its only command is a cancelled status read", async () => {
    const p = runInWorker(countArgs(), vi.fn());
    const child = getChildren()[0];
    cancel("cmd-1");
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 1);
    await expect(p).resolves.toMatchObject({ status: 1, cancelled: true });

    runInWorker(countArgs({ commandId: "cmd-2" }), vi.fn());
    expect(getChildren()).toHaveLength(2);
  });

  it("kills the shared worker for a branchSwitch status cancel", () => {
    runInWorker(countArgs(), vi.fn());
    cancel("cmd-1", "branchSwitch");
    expect(getChildren()[0].kill).toHaveBeenCalledTimes(1);
  });

  it("keeps the warm shared worker for a superseded status cancel", async () => {
    const p = runInWorker(countArgs(), vi.fn());
    const child = getChildren()[0];
    cancel("cmd-1", "superseded");
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "cmd-1",
    });
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("message", {
      type: "result",
      commandId: "cmd-1",
      status: 1,
      cancelled: true,
    });
    await expect(p).resolves.toMatchObject({ cancelled: true });

    runInWorker(countArgs({ commandId: "cmd-2" }), vi.fn());
    expect(getChildren()).toHaveLength(1);
  });

  it("does not let a superseded status cancel escalate an unrelated cancel", () => {
    runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    runInWorker(listArgs({ commandId: "other" }), vi.fn());
    runInWorker(listArgs({ commandId: "third" }), vi.fn());
    const child = getChildren()[0];

    cancel("s1", "superseded");
    cancel("other");

    expect(child.kill).not.toHaveBeenCalled();
  });

  it("escalates a superseded status cancel when it is re-cancelled for a branch switch", () => {
    runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    const child = getChildren()[0];

    cancel("s1", "superseded");
    expect(child.kill).not.toHaveBeenCalled();
    cancel("s1", "branchSwitch");

    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("spares the shared worker while another command on it is still wanted", () => {
    runInWorker(countArgs(), vi.fn());
    runInWorker(listArgs({ commandId: "other" }), vi.fn());
    cancel("cmd-1");
    expect(getChildren()[0].kill).not.toHaveBeenCalled();
  });

  it("kills the shared worker when a status read is cancelled first and its sibling second", async () => {
    const p1 = runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    const p2 = runInWorker(listArgs({ commandId: "other" }), vi.fn());
    const child = getChildren()[0];

    cancel("s1");
    expect(child.kill).not.toHaveBeenCalled();
    cancel("other");
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.emit("exit", 1);
    await expect(p1).resolves.toMatchObject({ status: 1, cancelled: true });
    await expect(p2).resolves.toMatchObject({ status: 1, cancelled: true });
  });

  it("kills the shared worker once a sibling finishes after a status read was cancelled", async () => {
    runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    const p2 = runInWorker(listArgs({ commandId: "other" }), vi.fn());
    const child = getChildren()[0];

    cancel("s1");
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("message", { type: "result", commandId: "other", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("retires the shared worker from new reads after a status cancel spares a sibling", async () => {
    runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    const p2 = runInWorker(listArgs({ commandId: "other" }), vi.fn());
    const first = getChildren()[0];

    cancel("s1");
    const p3 = runInWorker(listArgs({ commandId: "new" }), vi.fn());
    expect(getChildren()).toHaveLength(2);
    const second = getChildren()[1];
    expect(second.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "invoke" })
    );
    expect(first.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: "invoke",
        args: expect.objectContaining({ commandId: "new" }),
      })
    );

    first.emit("message", { type: "result", commandId: "other", status: 0 });
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(second.kill).not.toHaveBeenCalled();

    second.emit("message", { type: "result", commandId: "new", status: 0 });
    await expect(p3).resolves.toEqual({ status: 0, errorMessage: undefined });
    expect(second.kill).not.toHaveBeenCalled();
  });

  it("is a no-op for an unknown command", () => {
    runInWorker(listArgs(), vi.fn());
    cancel("does-not-exist");
    const child = getChildren()[0];
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.postMessage).not.toHaveBeenCalledWith({
      type: "cancel",
      commandId: "does-not-exist",
    });
  });

  // The cancelled flag is what lets callers tell a supersession from a
  // failure — errorMessage fingerprinting is forbidden.
  it("marks the result cancelled after a graceful cancel, even if the worker's result isn't flagged", async () => {
    const resultPromise = runInWorker(listArgs(), vi.fn());
    cancel("cmd-1");
    // Graceful cancel: the result arrives at the call's natural end; the
    // worker may have missed the cancel race, so the flag is manager-side too.
    getChildren()[0].emit("message", {
      type: "result",
      commandId: "cmd-1",
      status: 1,
    });
    await expect(resultPromise).resolves.toMatchObject({
      status: 1,
      cancelled: true,
    });
  });

  it("passes through the worker's own cancelled flag", async () => {
    const resultPromise = runInWorker(listArgs(), vi.fn());
    getChildren()[0].emit("message", {
      type: "result",
      commandId: "cmd-1",
      status: 1,
      cancelled: true,
    });
    await expect(resultPromise).resolves.toMatchObject({
      status: 1,
      cancelled: true,
    });
  });

  it("marks the result cancelled when a cancel-kill resolves via the exit handler", async () => {
    const resultPromise = runInWorker(cloneArgs(), vi.fn());
    cancel("cmd-1");
    getChildren()[0].emit("exit", 1);
    await expect(resultPromise).resolves.toMatchObject({
      status: 1,
      cancelled: true,
      errorMessage: "aborted (worker terminated)",
    });
  });

  it("does NOT mark a genuine crash as cancelled", async () => {
    const resultPromise = runInWorker(listArgs(), vi.fn());
    getChildren()[0].emit("exit", 1);
    const result = await resultPromise;
    expect(result.status).toBe(1);
    expect(result.cancelled).toBeUndefined();
  });
});

describe("shutdownLoreWorker", () => {
  it("cancels the shared worker's in-flight command and kills it, resolving when it exits", async () => {
    runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    const done = shutdownLoreWorker();
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "cancel",
      commandId: "cmd-1",
    });
    expect(shutdownRequests(child)).toBe(0);
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 0);
    await done;
  });

  // cancel() reaches only in-flight commands. Without an explicit shutdown
  // message an idle-but-spawned shared worker is never asked to exit, so every
  // quit burns the full grace window before treeKill.
  it("asks an idle shared worker to exit instead of waiting out the grace window", async () => {
    // Spawn the shared worker, then let its only command finish so it goes idle.
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    await p;

    const done = shutdownLoreWorker();
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });

    child.emit("exit", 0);
    await done;
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills a shared worker whose shutdown returns non-zero", async () => {
    warmupLoreWorker();
    const child = getChildren()[0];
    const done = shutdownLoreWorker();
    expect(shutdownRequests(child)).toBe(1);
    expect(child.kill).not.toHaveBeenCalled();

    child.emit("message", { type: "shutdown", status: 7 });
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 1);
    await done;
  });

  it("forks a fresh shared worker for a command issued after shutdown started", async () => {
    warmupLoreWorker();
    const child = getChildren()[0];
    const done = shutdownLoreWorker();

    runInWorker(listArgs({ commandId: "late" }), vi.fn());
    expect(getChildren()).toHaveLength(2);
    expect(child.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "invoke" })
    );
    child.emit("exit", 0);
    await done;
  });

  it("force-kills the shared worker if it does not exit within the grace window", async () => {
    runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    const done = shutdownLoreWorker();
    // Grace window plus the bounded wait for the forced kill's exit.
    await vi.advanceTimersByTimeAsync(4500);
    await done;
    expect(child.kill).toHaveBeenCalled();
  });

  it("kills the revisionHistory worker with an in-flight command", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];

    const done = shutdownLoreWorker();
    // cancel-all covers every command the worker owns, so it dies immediately.
    expect(child.kill).toHaveBeenCalled();
    child.emit("exit", 0);
    await done;
  });

  it("asks an idle revisionHistory worker to exit, then force-kills it", async () => {
    const p = runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "r1", status: 0 });
    await p;

    const done = shutdownLoreWorker();
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });

    await vi.advanceTimersByTimeAsync(4500);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WORKER_EXIT_GRACE_MS + 1000);
    await done;
    expect(child.kill).toHaveBeenCalled();
  });

  it("kills a dedicated clone worker on shutdown", async () => {
    runInWorker(cloneArgs(), vi.fn());
    const child = getChildren()[0];
    const done = shutdownLoreWorker();
    expect(child.kill).toHaveBeenCalled();
    child.emit("exit", 0);
    await done;
  });

  // treeKill is best-effort, so the all-cancelled kill may never land; dropping
  // the handle must not make the process invisible to shutdown.
  it("awaits and re-kills a detached revisionHistory worker whose kill has not exited", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    cancel("r2");
    expect(child.kill).toHaveBeenCalledTimes(1);

    const done = shutdownLoreWorker();
    // Grace window plus the bounded wait for the forced kill's exit.
    await vi.advanceTimersByTimeAsync(4500);
    await done;

    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(forkMock).toHaveBeenCalledTimes(1);
  });

  // Same gap on the other detach path: the kill-on-idle reap clears the handle
  // too, so shutdown has nothing but the terminating set to find it by.
  it("awaits a worker detached by the kill-on-idle path", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    runInWorker(revisionArgs({ commandId: "r2" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    child.emit("message", { type: "result", commandId: "r2", status: 0 });
    expect(child.kill).toHaveBeenCalledTimes(1);

    const done = shutdownLoreWorker();
    // Grace window plus the bounded wait for the forced kill's exit.
    await vi.advanceTimersByTimeAsync(4500);
    await done;

    expect(child.kill).toHaveBeenCalledTimes(2);
  });

  // A kill that did land leaves nothing to wait for; holding the handle past
  // exit would burn the grace window and re-kill a dead pid on every quit.
  it("stops tracking a detached worker once it exits", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];

    cancel("r1");
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 1);

    // No timer advance: shutdown must return before the grace window.
    await shutdownLoreWorker();

    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  // reapIfRetired detaches a recycled shared worker the same way.
  it("awaits a retired shared worker whose shutdown has not exited", async () => {
    runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const child = getChildren()[0];

    recycleWorkers();
    child.emit("message", { type: "result", commandId: "a", status: 0 });
    expect(shutdownRequests(child)).toBe(1);
    expect(child.kill).not.toHaveBeenCalled();

    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(4500);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(WORKER_EXIT_GRACE_MS);
    await done;

    expect(child.kill).toHaveBeenCalled();
  });

  // Recycling an idle shared worker detaches it too, so that kill must go
  // through killDetached or a kill that does not land leaves the process
  // invisible to shutdown.
  it("awaits an idle shared worker detached by a recycle whose shutdown has not exited", async () => {
    const p = runInWorker(listArgs({ commandId: "a" }), vi.fn());
    const child = getChildren()[0];
    child.emit("message", { type: "result", commandId: "a", status: 0 });
    await p;

    recycleWorkers();
    expect(shutdownRequests(child)).toBe(1);

    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(4500);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(WORKER_EXIT_GRACE_MS);
    await done;

    expect(shutdownRequests(child)).toBe(1);
    expect(child.kill).toHaveBeenCalled();
  });

  // A busy revisionHistory worker is retired rather than killed, and the
  // retiring set is the only handle shutdown can still find it by.
  it("awaits a retired revisionHistory worker still running a read", async () => {
    runInWorker(revisionArgs({ commandId: "r1" }), vi.fn());
    const child = getChildren()[0];

    recycleWorkers();
    expect(child.kill).not.toHaveBeenCalled();

    const done = shutdownLoreWorker();
    // Grace window plus the bounded wait for the forced kill's exit.
    await vi.advanceTimersByTimeAsync(4500);
    await done;

    expect(child.kill).toHaveBeenCalled();
  });
});

describe("idle eviction of long-lived workers", () => {
  function finish(child: FakeChild, commandId = "cmd-1") {
    child.emit("message", { type: "result", commandId, status: 0 });
  }

  it("shuts down an idle shared worker after the idle window and forks fresh next time", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    finish(child);
    await p;
    vi.advanceTimersByTime(IDLE_EVICT_MS + 1);
    expect(shutdownRequests(child)).toBe(1);
    expect(child.kill).not.toHaveBeenCalled();

    const onEvent = vi.fn();
    const p2 = runInWorker(listArgs({ commandId: "cmd-2" }), onEvent);
    expect(getChildren()).toHaveLength(2);
    const replacement = getChildren()[1];
    expect(replacement.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "invoke",
        args: expect.objectContaining({ commandId: "cmd-2" }),
      })
    );
    expect(child.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({ commandId: "cmd-2" }),
      })
    );
    const event = { kind: "test" };
    replacement.emit("message", {
      type: "events",
      commandId: "cmd-2",
      events: [event],
    });
    expect(onEvent).toHaveBeenCalledWith(event);
    finish(replacement, "cmd-2");
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
  });

  it("does not kill a worker that took a new command inside the window, and re-arms the idle timer", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    finish(child);
    await p;
    vi.advanceTimersByTime(IDLE_EVICT_MS - 10);
    const p2 = runInWorker(listArgs({ commandId: "cmd-2" }), vi.fn());
    vi.advanceTimersByTime(IDLE_EVICT_MS * 2);
    expect(shutdownRequests(child)).toBe(0);
    expect(getChildren()).toHaveLength(1);

    finish(child, "cmd-2");
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
    vi.advanceTimersByTime(IDLE_EVICT_MS - 1);
    expect(shutdownRequests(child)).toBe(0);
    vi.advanceTimersByTime(2);
    expect(shutdownRequests(child)).toBe(1);
  });

  it("evicts an idle revisionHistory worker", async () => {
    const p = runInWorker(revisionArgs(), vi.fn());
    const child = getChildren()[0];
    finish(child);
    await p;
    vi.advanceTimersByTime(IDLE_EVICT_MS + 1);
    expect(shutdownRequests(child)).toBe(1);
    expect(child.kill).not.toHaveBeenCalled();

    const p2 = runInWorker(revisionArgs({ commandId: "cmd-2" }), vi.fn());
    expect(getChildren()).toHaveLength(2);
    const replacement = getChildren()[1];
    expect(replacement.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "invoke",
        args: expect.objectContaining({ commandId: "cmd-2" }),
      })
    );
    finish(replacement, "cmd-2");
    await expect(p2).resolves.toEqual({ status: 0, errorMessage: undefined });
  });

  it("leaves no pending timer once the worker exits", async () => {
    const p = runInWorker(listArgs(), vi.fn());
    const child = getChildren()[0];
    finish(child);
    await p;
    child.emit("exit", 0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("worker roles and lifecycle", () => {
  let events: WorkerLifecycleEvent[];
  beforeEach(() => {
    events = [];
    setWorkerLifecycleObserver((e) => events.push(e));
  });
  afterEach(() => {
    setWorkerLifecycleObserver(undefined);
  });

  let nextPid = 1000;
  function spawned(index = getChildren().length - 1): FakeChild {
    const child = getChildren()[index];
    child.pid = nextPid++;
    child.emit("spawn");
    return child;
  }
  function serviceNameOf(call: number): unknown {
    const options = forkMock.mock.calls[call][2] as { serviceName?: unknown };
    return options.serviceName;
  }
  function exits() {
    return events.filter((e) => e.type === "exit");
  }

  it("dod1: forks each kind of worker with its role as serviceName", () => {
    void runInWorker(listArgs({ commandId: "a" }), vi.fn());
    void runInWorker(scanArgs({ commandId: "b" }), vi.fn());
    void runInWorker(cloneArgs({ commandId: "c" }), vi.fn());
    void runInWorker(revisionArgs({ commandId: "d" }), vi.fn());

    expect([0, 1, 2, 3].map(serviceNameOf)).toEqual([
      "lore-worker-shared",
      "lore-worker-dedicated",
      "lore-worker-dedicated",
      "lore-worker-history",
    ]);
  });

  it("dod1: forks the warmup worker as the shared role", () => {
    warmupLoreWorker();
    expect(serviceNameOf(0)).toBe("lore-worker-shared");
  });

  it("dod2: reports a spawn with role, pid and the command that caused it", () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();

    expect(events).toEqual([
      {
        type: "spawn",
        role: "lore-worker-history",
        pid: child.pid,
        cause: "revisionHistory",
        spawnCount: expect.any(Number),
      },
    ]);
  });

  it("dod2: reports warmup as the cause of the boot-time shared worker", () => {
    warmupLoreWorker();
    spawned();
    expect(events[0]).toMatchObject({
      type: "spawn",
      role: "lore-worker-shared",
      cause: "warmup",
    });
  });

  it("dod2: counts spawns per role", () => {
    void runInWorker(scanArgs({ commandId: "d1" }), vi.fn());
    spawned();
    void runInWorker(listArgs({ commandId: "s1" }), vi.fn());
    const shared = spawned();
    void runInWorker(revisionArgs({ commandId: "h1" }), vi.fn());
    const history = spawned();
    // The long-lived workers must go before their role forks again.
    shared.emit("exit", 0);
    history.emit("exit", 0);
    void runInWorker(cloneArgs({ commandId: "d2" }), vi.fn());
    spawned();
    void runInWorker(listArgs({ commandId: "s2" }), vi.fn());
    spawned();
    void runInWorker(revisionArgs({ commandId: "h2" }), vi.fn());
    spawned();

    const countsOf = (role: string) =>
      events.flatMap((e) =>
        e.type === "spawn" && e.role === role ? [e.spawnCount] : []
      );
    for (const role of [
      "lore-worker-dedicated",
      "lore-worker-shared",
      "lore-worker-history",
    ]) {
      const [first, second] = countsOf(role);
      expect(countsOf(role)).toHaveLength(2);
      expect(second).toBe(first + 1);
    }
  });

  it("dod2: reports an exit the manager did not ask for as a crash, with code and lifetime", () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    vi.advanceTimersByTime(1234);
    child.emit("exit", 3);

    expect(exits()).toEqual([
      {
        type: "exit",
        role: "lore-worker-shared",
        workerKey: expect.any(Number),
        pid: child.pid,
        exitCode: 3,
        reason: "crash",
        lifetimeMs: 1234,
        commandsLost: 1,
      },
    ]);
  });

  it("dod2: reports a dedicated worker killed after its one result as completed", () => {
    void runInWorker(cloneArgs(), vi.fn());
    const child = spawned();
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });
    child.emit("exit", 0);

    expect(exits()).toMatchObject([
      {
        role: "lore-worker-dedicated",
        exitCode: 0,
        reason: "completed",
        commandsLost: 0,
      },
    ]);
  });

  it("dod2: reports a dedicated worker whose post-result kill exits nonzero as completed", () => {
    void runInWorker(scanArgs(), vi.fn());
    const child = spawned();
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(child.postMessage).toHaveBeenCalledWith({ type: "shutdown" });
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      {
        role: "lore-worker-dedicated",
        exitCode: 1,
        reason: "completed",
        commandsLost: 0,
      },
    ]);
  });

  it("dod2: reports a worker that exits before it spawns, without a pid", () => {
    void runInWorker(listArgs(), vi.fn());
    getChildren()[0].emit("exit", 7);

    expect(events).toHaveLength(1);
    const [exit] = events;
    expect(exit).toMatchObject({
      type: "exit",
      role: "lore-worker-shared",
      exitCode: 7,
      reason: "crash",
      commandsLost: 1,
    });
    expect(exit.type === "exit" && exit.pid).toBeUndefined();
    expect(exit.type === "exit" && exit.lifetimeMs).toBeGreaterThanOrEqual(0);
  });

  it("dod2: reports an idle eviction as idle", () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    vi.advanceTimersByTime(IDLE_EVICT_MS + 1);
    expect(shutdownRequests(child)).toBe(1);
    child.emit("exit", 0);

    expect(exits()).toMatchObject([
      {
        role: "lore-worker-history",
        reason: "idle",
        lifetimeMs: IDLE_EVICT_MS + 1,
        commandsLost: 0,
      },
    ]);
  });

  it("gone: counts only the owned, uncancelled commands a dying worker loses", () => {
    void runInWorker(listArgs({ commandId: "kept" }), vi.fn());
    const child = spawned();
    void runInWorker(listArgs({ commandId: "cancelled" }), vi.fn());
    void runInWorker(listArgs({ commandId: "finished" }), vi.fn());
    child.emit("message", { type: "result", commandId: "finished", status: 0 });
    cancel("cancelled");
    child.emit("exit", 9);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "crash", commandsLost: 1 },
    ]);
  });

  it("gone: reports no commands lost by a worker that exits idle", () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    child.emit("exit", 4);

    expect(exits()).toMatchObject([{ commandsLost: 0 }]);
  });

  it("gone: reports no commands lost when every owned command was cancelled", () => {
    void runInWorker(scanArgs(), vi.fn());
    const child = spawned();
    cancel("cmd-1");
    child.emit("exit", 1);

    expect(exits()).toMatchObject([{ reason: "cancel-kill", commandsLost: 0 }]);
  });

  it("dod2: reports a cancelled dedicated worker as cancel-kill", () => {
    void runInWorker(scanArgs(), vi.fn());
    const child = spawned();
    cancel("cmd-1");
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-dedicated", exitCode: 1, reason: "cancel-kill" },
    ]);
  });

  it("dod2: reports a history worker killed once all its commands are cancelled as cancel-kill", () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();
    cancel("cmd-1");
    expect(child.kill).toHaveBeenCalled();
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-history", reason: "cancel-kill" },
    ]);
  });

  it("dod2: reports a shared worker killed for a cancelled status read as cancel-kill", () => {
    void runInWorker(countArgs(), vi.fn());
    const child = spawned();
    cancel("cmd-1");
    expect(child.kill).toHaveBeenCalled();
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "cancel-kill" },
    ]);
  });

  it("dod2: reports a worker retired by a credential change as recycle", () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    recycleWorkers();
    expect(shutdownRequests(child)).toBe(1);
    child.emit("exit", 0);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "recycle" },
    ]);
  });

  it("dod2: reports a retired worker shut down once its last read finishes as recycle", () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();
    recycleWorkers();
    expect(shutdownRequests(child)).toBe(0);
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(shutdownRequests(child)).toBe(1);
    child.emit("exit", 0);

    expect(exits()).toMatchObject([
      { role: "lore-worker-history", reason: "recycle" },
    ]);
  });

  it("merge: reports a shared worker retired by a cancelled status read as cancel-kill once its sibling finishes", () => {
    void runInWorker(countArgs({ commandId: "s1" }), vi.fn());
    void runInWorker(listArgs({ commandId: "other" }), vi.fn());
    const child = spawned();
    cancel("s1");
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("message", { type: "result", commandId: "other", status: 0 });
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "cancel-kill" },
    ]);
  });

  it("merge: reports a busy shared worker retired by recycleWorkers as recycle once its read finishes", () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    recycleWorkers();
    expect(shutdownRequests(child)).toBe(0);
    child.emit("message", { type: "result", commandId: "cmd-1", status: 0 });
    expect(shutdownRequests(child)).toBe(1);
    child.emit("exit", 0);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "recycle" },
    ]);
  });

  function exitRequests() {
    return events.filter((e) => e.type === "exitRequested");
  }

  it.each([
    [
      "idle",
      "lore-worker-history",
      () => {
        void runInWorker(revisionArgs(), vi.fn());
        const child = spawned();
        child.emit("message", {
          type: "result",
          commandId: "cmd-1",
          status: 0,
        });
        vi.advanceTimersByTime(IDLE_EVICT_MS + 1);
        return child;
      },
    ],
    [
      "cancel-kill",
      "lore-worker-dedicated",
      () => {
        void runInWorker(scanArgs(), vi.fn());
        const child = spawned();
        cancel("cmd-1");
        return child;
      },
    ],
    [
      "recycle",
      "lore-worker-shared",
      () => {
        void runInWorker(listArgs(), vi.fn());
        const child = spawned();
        child.emit("message", {
          type: "result",
          commandId: "cmd-1",
          status: 0,
        });
        recycleWorkers();
        return child;
      },
    ],
    [
      "completed",
      "lore-worker-dedicated",
      () => {
        void runInWorker(cloneArgs(), vi.fn());
        const child = spawned();
        child.emit("message", {
          type: "result",
          commandId: "cmd-1",
          status: 0,
        });
        return child;
      },
    ],
    [
      "shutdown",
      "lore-worker-shared",
      () => {
        warmupLoreWorker();
        const child = spawned();
        void shutdownLoreWorker();
        return child;
      },
    ],
  ] as const)(
    "gone: emits exitRequested for a %s kill before the worker exits",
    (reason, role, kill) => {
      const child = kill();
      expect(exitRequests()).toEqual([
        { type: "exitRequested", role, workerKey: expect.any(Number), reason },
      ]);
      expect(exits()).toEqual([]);
      child.emit("exit", 0);
      expect(exitRequests()).toHaveLength(1);
      expect(exits()).toMatchObject([
        { role, reason, workerKey: exitRequests()[0].workerKey },
      ]);
    }
  );

  it("gone: gives each worker its own key on exitRequested and exit", () => {
    void runInWorker(cloneArgs({ commandId: "clone" }), vi.fn());
    const first = spawned();
    void runInWorker(scanArgs({ commandId: "scan" }), vi.fn());
    const second = spawned();
    expect(second).not.toBe(first);
    cancel("clone");
    cancel("scan");
    second.emit("exit", 1);
    first.emit("exit", 1);

    const [firstKey, secondKey] = exitRequests().map((e) => e.workerKey);
    expect(firstKey).not.toBe(secondKey);
    expect(exits().map((e) => e.workerKey)).toEqual([secondKey, firstKey]);
  });

  it("gone: emits no exitRequested for a crash", () => {
    void runInWorker(listArgs(), vi.fn());
    spawned().emit("exit", 9);

    expect(exitRequests()).toEqual([]);
    expect(exits()).toMatchObject([{ reason: "crash" }]);
  });

  it("dod2: reports every worker stopped by shutdown as shutdown", async () => {
    warmupLoreWorker();
    const shared = spawned();
    void runInWorker(cloneArgs({ commandId: "clone" }), vi.fn());
    const dedicated = spawned();
    const done = shutdownLoreWorker();
    // The clone's cancel during shutdown is a kill.
    expect(dedicated.kill).toHaveBeenCalled();
    shared.emit("exit", 0);
    dedicated.emit("exit", 1);
    await done;

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "shutdown" },
      { role: "lore-worker-dedicated", reason: "shutdown" },
    ]);
  });

  it("dod2: reports a worker force-killed after the shutdown grace window as shutdown", async () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(child.kill).toHaveBeenCalled();
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", reason: "shutdown" },
    ]);
  });

  it("dod2: records a force-killed worker's exit before shutdown resolves", async () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    let resolved = false;
    let resolvedAtExit: boolean | undefined;
    setWorkerLifecycleObserver((e) => {
      if (e.type === "exit") resolvedAtExit = resolved;
      events.push(e);
    });
    const done = shutdownLoreWorker().then(() => {
      resolved = true;
    });

    // The worker ignores the shutdown, so the grace window ends in a kill.
    await vi.advanceTimersByTimeAsync(4000);
    expect(child.kill).toHaveBeenCalled();
    expect(resolved).toBe(false);
    child.emit("exit", 1);
    await done;

    expect(resolvedAtExit).toBe(false);
    expect(exits()).toMatchObject([
      { role: "lore-worker-shared", exitCode: 1, reason: "shutdown" },
    ]);
  });

  it("dod2: resolves shutdown 500 ms after a force kill whose exit never comes", async () => {
    void runInWorker(listArgs(), vi.fn());
    spawned();
    let resolved = false;
    const done = shutdownLoreWorker().then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(4499);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(resolved).toBe(true);
  });

  it("dod2: keeps the reason a dying worker was killed for when shutdown re-kills it", async () => {
    void runInWorker(revisionArgs(), vi.fn());
    const child = spawned();
    cancel("cmd-1");
    const done = shutdownLoreWorker();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    child.emit("exit", 1);

    expect(exits()).toMatchObject([
      { role: "lore-worker-history", reason: "cancel-kill" },
    ]);
  });

  it("dod2: reports one exit per worker", () => {
    void runInWorker(listArgs(), vi.fn());
    const child = spawned();
    child.emit("exit", 0);
    child.emit("exit", 0);
    expect(exits()).toHaveLength(1);
  });

  it("dod2: still fails the worker's commands when the observer throws", async () => {
    setWorkerLifecycleObserver(() => {
      throw new Error("observer bug");
    });
    const p = runInWorker(listArgs(), vi.fn());
    spawned().emit("exit", 1);
    expect((await p).status).toBe(1);
  });
});
