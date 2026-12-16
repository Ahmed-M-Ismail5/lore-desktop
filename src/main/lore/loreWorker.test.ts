// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkerInbound, WorkerOutbound } from "@shared/loreWorker";

// The worker module runs its side effects (logConfigure, parentPort listener)
// at import time, so each test imports it fresh against new mocks.
const { logConfigureMock, loreCallMock } = vi.hoisted(() => ({
  logConfigureMock: vi.fn(),
  loreCallMock: vi.fn(),
}));

const { refusedSdkMock, shutdownMock } = vi.hoisted(() => ({
  refusedSdkMock: vi.fn(),
  shutdownMock: vi.fn(),
}));

vi.mock("@lore-vcs/sdk", () => ({
  lore: {
    logConfigure: logConfigureMock,
    repositoryStatus: (...args: unknown[]) => loreCallMock(...args),
    storageGetFile: (...args: unknown[]) => refusedSdkMock(...args),
    storagePutFile: (...args: unknown[]) => refusedSdkMock(...args),
    repositoryDelete: (...args: unknown[]) => refusedSdkMock(...args),
    shutdown: (...args: unknown[]) => shutdownMock(...args),
  },
}));

type Listener = (e: { data: WorkerInbound }) => void;

let posted: WorkerOutbound[] = [];
let listener: Listener | undefined;
let exitCode: number | undefined;

function installParentPort() {
  posted = [];
  listener = undefined;
  exitCode = undefined;
  Object.defineProperty(process, "parentPort", {
    value: {
      postMessage: (msg: WorkerOutbound) => posted.push(msg),
      on: (_event: string, cb: Listener) => {
        listener = cb;
      },
    },
    configurable: true,
  });
}

function send(msg: WorkerInbound) {
  listener?.({ data: msg });
}

async function importWorker() {
  vi.resetModules();
  await import("./loreWorker");
}

function invokeArgs() {
  return {
    commandId: "cmd-1",
    loreLibCall: "repositoryStatus",
    loreLibArgs: { scan: true },
    repositoryPath: "/repo",
  } as unknown as Extract<WorkerInbound, { type: "invoke" }>["args"];
}

// Controllable stand-in for the SDK's asyncIter(). Written as an explicit
// self-iterable iterator rather than an async generator so the test controls
// return()'s exact semantics: like the real one it settles only once the
// pending next() resolves, and it rejects when the underlying call exited
// non-zero.
function controllableStream() {
  const queue: unknown[] = [];
  let notify: (() => void) | undefined;
  let ended = false;
  let cancelled = false;
  let returnRejection: Error | undefined;

  const iterator = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    async next(): Promise<IteratorResult<unknown>> {
      for (;;) {
        if (cancelled) return { value: undefined, done: true };
        // Drain what's already queued before honouring end(), so a test can
        // push its events and close the stream in one go.
        if (queue.length > 0) return { value: queue.shift(), done: false };
        if (ended) return { value: undefined, done: true };
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    },
    async return(): Promise<IteratorResult<unknown>> {
      cancelled = true;
      // Mirrors the SDK: return() waits on the in-flight next() before its
      // finally runs, so it can't settle on a stream with nothing pending.
      await new Promise<void>((resolve) => {
        const wake = notify;
        notify = () => {
          wake?.();
          resolve();
        };
      });
      if (returnRejection) throw returnRejection;
      return { value: undefined, done: true };
    },
  };

  return {
    iterable: { asyncIter: () => iterator },
    push(event: unknown) {
      queue.push(event);
      notify?.();
      notify = undefined;
    },
    end() {
      ended = true;
      notify?.();
      notify = undefined;
    },
    rejectOnReturn(err: Error) {
      returnRejection = err;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  installParentPort();
  loreCallMock.mockReset();
  logConfigureMock.mockReset();
  shutdownMock.mockReset();
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
    return undefined as never;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loreWorker logging", () => {
  // The main process writes lore-desktop.log. Each process counts only its own
  // writes when deciding to roll, so a shared prefix corrupts rotation and the
  // SDK log can't be tagged per-instance to untangle interleaved lines.
  it("writes to its own log file, not the main process's", async () => {
    await importWorker();
    expect(logConfigureMock).toHaveBeenCalledTimes(1);
    expect(logConfigureMock.mock.calls[0][0].filePrefix).toBe("lore-worker");
  });
});

describe("loreWorker invoke", () => {
  it("streams events to the parent and synthesizes a terminal result", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    stream.push({ tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: {} });
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 0 } });
    stream.end();
    await flush();

    // Both events in one batch, ahead of the result.
    const batches = posted.filter((m) => m.type === "events");
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ commandId: "cmd-1" });
    expect(
      (batches[0] as { events: { tag: number }[] }).events.map((e) => e.tag)
    ).toEqual([LoreEventTag.REPOSITORY_STATUS_FILE, LoreEventTag.COMPLETE]);
    expect(posted.at(-1)).toEqual({
      type: "result",
      commandId: "cmd-1",
      status: 0,
      errorMessage: undefined,
    });
  });

  it("overrides repositoryPath on the global args", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({
      type: "invoke",
      correlationId: "corr-1",
      args: {
        ...invokeArgs(),
        loreGlobalArgs: { repositoryPath: "/evil" },
      } as ReturnType<typeof invokeArgs>,
    });
    await flush();

    expect(loreCallMock.mock.calls[0][0].repositoryPath).toBe("/repo");
  });

  // Main's policy strips these first; the worker builds its global args with
  // the same helper, so it drops them again even if handed unpoliced args.
  it("drops untrusted global args before calling the SDK", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({
      type: "invoke",
      correlationId: "corr-1",
      args: {
        ...invokeArgs(),
        loreGlobalArgs: {
          workingDirectory: "/elsewhere",
          trustRemote: true,
          identityToken: "id-token",
          accessToken: "access-token",
          correlationId: "renderer-corr",
          offline: true,
        },
      } as ReturnType<typeof invokeArgs>,
    });
    await flush();

    expect(loreCallMock.mock.calls[0][0]).toEqual({
      offline: true,
      correlationId: "corr-1",
      repositoryPath: "/repo",
    });
  });

  // The worker owns the repo-less reads (repositoryList, repositoryInfo,
  // repositoryClone), so this path is where "" would otherwise reach the SDK.
  it("normalizes an empty repositoryPath to undefined", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({
      type: "invoke",
      correlationId: "corr-1",
      args: { ...invokeArgs(), repositoryPath: "" } as ReturnType<
        typeof invokeArgs
      >,
    });
    await flush();

    expect(loreCallMock.mock.calls[0][0].repositoryPath).toBeUndefined();
  });

  // lore.ts strips both suffixes on the in-process path. Without the same
  // treatment here, worker-routed errors leak the Rust source location.
  it("strips both the variant and source-location suffixes from error logs", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    stream.push({
      tag: LoreEventTag.LOG,
      data: {
        level: LoreLogLevel.ERROR,
        message: "Repository already exists at src/repository/create.rs:23:1",
      },
    });
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 1 } });
    stream.end();
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.errorMessage).not.toMatch(/create\.rs/);
    expect(result.errorMessage).toContain("Repository already exists");
  });

  it("reports the ERROR-level LOG message", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    stream.push({
      tag: LoreEventTag.LOG,
      data: { level: LoreLogLevel.ERROR, message: "rich log message" },
    });
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 1 } });
    stream.end();
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.errorMessage).toBe("rich log message");
  });

  it("falls back to COMPLETE's error message when no error log was emitted", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    stream.push({
      tag: LoreEventTag.COMPLETE,
      data: { status: 111, error: { message: "No remote configured" } },
    });
    stream.end();
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.errorMessage).toBe("No remote configured");
  });

  it("keeps COMPLETE's error message when the iterator throws afterwards", async () => {
    loreCallMock.mockReturnValue({
      asyncIter: async function* () {
        yield {
          tag: LoreEventTag.COMPLETE,
          data: { status: 111, error: { message: "No remote configured" } },
        };
        throw new Error("cleanup failed");
      },
    });
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.errorMessage).toBe("No remote configured");
  });

  it("still posts a result when the stream throws", async () => {
    loreCallMock.mockReturnValue({
      // eslint-disable-next-line require-yield
      asyncIter: async function* () {
        throw new Error("stream blew up");
      },
    });
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    expect(posted.at(-1)).toEqual({
      type: "result",
      commandId: "cmd-1",
      status: 1,
      errorMessage: "stream blew up",
    });
  });
});

describe("loreWorker command allow-list", () => {
  it.each<[string, unknown]>([
    ["storageGetFile", "storageGetFile"],
    ["storagePutFile", "storagePutFile"],
    ["repositoryDelete", "repositoryDelete"],
    ["logConfigure", "logConfigure"],
    ["shutdown", "shutdown"],
    ["constructor", "constructor"],
    ["__proto__", "__proto__"],
    ["an unknown name", "notARealLoreCommand"],
    ["a non-string", { toString: () => "repositoryStatus" }],
    ["an empty name", ""],
  ])("refuses %s without calling the SDK", async (_label, loreLibCall) => {
    await importWorker();
    // Only the import-time configuration call counts as expected.
    logConfigureMock.mockClear();
    refusedSdkMock.mockClear();

    send({
      type: "invoke",
      correlationId: "corr-1",
      args: { ...invokeArgs(), loreLibCall } as ReturnType<typeof invokeArgs>,
    });
    await flush();

    expect(refusedSdkMock).not.toHaveBeenCalled();
    expect(shutdownMock).not.toHaveBeenCalled();
    expect(logConfigureMock).not.toHaveBeenCalled();
    expect(loreCallMock).not.toHaveBeenCalled();
    expect(posted).toEqual([
      {
        type: "result",
        commandId: "cmd-1",
        status: 1,
        errorMessage: "Invalid lore method",
      },
    ]);
  });
});

describe("loreWorker cancel", () => {
  it("breaks the targeted command's stream and posts its result", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();
    stream.push({ tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: {} });
    await flush();

    send({ type: "cancel", commandId: "cmd-1" });
    // return() only settles once the pending next() resolves, so cancel lands
    // on the following event rather than immediately.
    stream.push({ tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: {} });
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.type).toBe("result");
    expect(result.commandId).toBe("cmd-1");
    // No COMPLETE arrived, so the failure default stands — and the result is
    // flagged cancelled so callers treat it as a supersession, not a failure.
    expect(result.status).toBe(1);
    expect(result.cancelled).toBe(true);
  });

  it("does not flag a naturally-completed command as cancelled", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 0 } });
    stream.end();
    await flush();

    const result = posted.at(-1) as Extract<WorkerOutbound, { type: "result" }>;
    expect(result.type).toBe("result");
    expect(result.status).toBe(0);
    expect(result.cancelled).toBeUndefined();
  });

  // return() runs asyncIter's finally, which throws on a non-zero exit — the
  // normal outcome for a cancelled command. Unhandled, that rejection takes the
  // whole worker down and fails every other command it owns.
  it("does not raise an unhandled rejection when return() rejects", async () => {
    const stream = controllableStream();
    stream.rejectOnReturn(new Error("LoreError: exit 1"));
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
      await flush();

      send({ type: "cancel", commandId: "cmd-1" });
      stream.push({ tag: LoreEventTag.REPOSITORY_STATUS_FILE, data: {} });
      await flush();
      await flush();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("is a no-op for an unknown commandId", async () => {
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();
    const before = posted.length;

    send({ type: "cancel", commandId: "not-running" });
    await flush();

    expect(posted).toHaveLength(before);
  });
});

describe("loreWorker shutdown", () => {
  // cancel() only reaches in-flight commands, so without this an idle worker
  // never exits and the parent burns its whole grace window before killing it.
  it("exits on an explicit shutdown message", async () => {
    await importWorker();

    send({ type: "shutdown" });

    expect(shutdownMock).toHaveBeenCalledTimes(1);
    expect(exitCode).toBe(0);
  });

  it("posts the result, then calls lore.shutdown(), then exits", async () => {
    const order: string[] = [];
    const stream = controllableStream();
    loreCallMock.mockReturnValue(stream.iterable);
    shutdownMock.mockImplementation(() => {
      order.push("lore.shutdown");
      return 0;
    });
    vi.mocked(process.exit).mockImplementation(((code?: number) => {
      exitCode = code;
      order.push(`exit ${code}`);
      return undefined as never;
    }) as never);
    await importWorker();

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 0 } });
    stream.end();
    await flush();
    order.push(posted.at(-1)?.type ?? "none");

    send({ type: "shutdown" });

    expect(order).toEqual(["result", "lore.shutdown", "exit 0"]);
    expect(posted.at(-1)).toEqual({ type: "shutdown", status: 0 });
  });

  it("reports a non-zero shutdown and stays up for the parent's kill", async () => {
    shutdownMock.mockImplementation(() => {
      throw Object.assign(new Error("Lore error"), { returnCode: 25 });
    });
    await importWorker();

    send({ type: "shutdown" });

    expect(posted).toEqual([{ type: "shutdown", status: 25 }]);
    expect(exitCode).toBeUndefined();
  });

  it("reports a shutdown that throws without a return code as non-zero", async () => {
    shutdownMock.mockImplementation(() => {
      throw new Error("boom");
    });
    await importWorker();

    send({ type: "shutdown" });

    expect(posted).toEqual([{ type: "shutdown", status: 1 }]);
    expect(exitCode).toBeUndefined();
  });

  it("refuses an invoke that arrives after shutdown started", async () => {
    shutdownMock.mockImplementation(() => {
      throw Object.assign(new Error("Lore error"), { returnCode: 25 });
    });
    await importWorker();
    send({ type: "shutdown" });

    send({ type: "invoke", args: invokeArgs(), correlationId: "corr-1" });
    await flush();

    expect(loreCallMock).not.toHaveBeenCalled();
    expect(posted.at(-1)).toEqual({
      type: "result",
      commandId: "cmd-1",
      status: 1,
      errorMessage: "Lore worker is shutting down",
    });
  });

  it("calls lore.shutdown() once for a repeated shutdown message", async () => {
    shutdownMock.mockImplementation(() => {
      throw Object.assign(new Error("Lore error"), { returnCode: 25 });
    });
    await importWorker();

    send({ type: "shutdown" });
    send({ type: "shutdown" });

    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });
});
