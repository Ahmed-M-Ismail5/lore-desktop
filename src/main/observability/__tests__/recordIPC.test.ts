// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import { OPERATION_KINDS } from "@shared/observabilityOperations";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  initObservabilityRecordIPC,
  shutdownObservabilityRecordIPC,
} from "../recordIPC";

type Listener = (event: unknown, payload: unknown) => void;

function fakeSender(id: number) {
  const destroyed: Array<() => void> = [];
  return {
    id,
    once: vi.fn((name: string, cb: () => void) => {
      if (name === "destroyed") destroyed.push(cb);
    }),
    destroy: () => destroyed.forEach((cb) => cb()),
  };
}

function setup(opts: { capacity?: number; refillPerSecond?: number } = {}) {
  let listener: Listener | undefined;
  const ipcMain = {
    on: vi.fn((channel: string, l: Listener) => {
      if (channel === ipcEvent.OBSERVABILITY_RECORD) listener = l;
      return ipcMain;
    }),
    removeListener: vi.fn(() => ipcMain),
  };
  const handlers = {
    onCommandHandled: vi.fn(),
    onRepositoryContext: vi.fn(),
    onOperationStep: vi.fn(),
    onOperationJoined: vi.fn(),
    onOperationCached: vi.fn(),
    onOperationFirstVisible: vi.fn(),
    onOperationSettled: vi.fn(),
    onOperationSuperseded: vi.fn(),
    onFirstUsable: vi.fn(),
    onStateSaveSend: vi.fn(),
    onMetaChange: vi.fn(),
    onLongTasks: vi.fn(),
  };
  const log = { warn: vi.fn() };
  let clock = 1_000;
  initObservabilityRecordIPC(
    ipcMain as unknown as Parameters<typeof initObservabilityRecordIPC>[0],
    handlers,
    { now: () => clock, log, ...opts }
  );
  const sender = fakeSender(1);
  const send = (
    payload: unknown,
    from: ReturnType<typeof fakeSender> = sender
  ) => listener?.({ sender: from }, payload);
  return {
    ipcMain,
    handlers,
    log,
    send,
    sender,
    advance: (ms: number) => {
      clock += ms;
    },
    listener: () => listener,
  };
}

afterEach(() => {
  shutdownObservabilityRecordIPC();
});

describe("record channel", () => {
  it("delivers a valid commandHandled payload", () => {
    const t = setup();
    t.send({
      kind: "commandHandled",
      commandId: "01HXYZ_a-b",
      handledAt: 12.5,
    });
    expect(t.handlers.onCommandHandled).toHaveBeenCalledWith(
      "01HXYZ_a-b",
      12.5
    );
  });

  it("delivers valid repositoryContext fields and ignores extra keys", () => {
    const t = setup();
    t.send({
      kind: "repositoryContext",
      fileCount: 10,
      headRevision: 0,
      branchCount: 3,
      root: "/etc",
    });
    expect(t.handlers.onRepositoryContext).toHaveBeenCalledWith({
      fileCount: 10,
      headRevision: 0,
      branchCount: 3,
    });
  });

  it("keeps the valid repositoryContext fields and drops the invalid ones", () => {
    const t = setup();
    t.send({ kind: "repositoryContext", fileCount: 5, branchCount: -1 });
    expect(t.handlers.onRepositoryContext).toHaveBeenCalledWith({
      fileCount: 5,
    });
  });

  it.each([
    ["an unknown kind", { kind: "other", commandId: "a", handledAt: 1 }],
    ["a missing commandId", { kind: "commandHandled", handledAt: 1 }],
    ["a missing handledAt", { kind: "commandHandled", commandId: "a" }],
    [
      "a non-finite handledAt",
      { kind: "commandHandled", commandId: "a", handledAt: Infinity },
    ],
    [
      "a NaN handledAt",
      { kind: "commandHandled", commandId: "a", handledAt: NaN },
    ],
    [
      "a string handledAt",
      { kind: "commandHandled", commandId: "a", handledAt: "1" },
    ],
    [
      "an empty commandId",
      { kind: "commandHandled", commandId: "", handledAt: 1 },
    ],
    [
      "a too-long commandId",
      { kind: "commandHandled", commandId: "a".repeat(65), handledAt: 1 },
    ],
    [
      "a commandId with bad characters",
      { kind: "commandHandled", commandId: "../x", handledAt: 1 },
    ],
    ["a repositoryContext with no valid fields", { kind: "repositoryContext" }],
    [
      "a non-integer count",
      { kind: "repositoryContext", fileCount: 1.5, branchCount: "2" },
    ],
    ["a count over the cap", { kind: "repositoryContext", fileCount: 1e9 + 1 }],
    ["an array", [{ kind: "commandHandled", commandId: "a", handledAt: 1 }]],
    ["null", null],
    ["undefined", undefined],
    ["a huge string", "x".repeat(1_000_000)],
    ["a number", 42],
  ])("drops %s without throwing", (_label, payload) => {
    const t = setup();
    expect(() => t.send(payload)).not.toThrow();
    expect(t.handlers.onCommandHandled).not.toHaveBeenCalled();
    expect(t.handlers.onRepositoryContext).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledTimes(1);
  });

  it("accepts a commandId of exactly 64 characters", () => {
    const t = setup();
    t.send({ kind: "commandHandled", commandId: "a".repeat(64), handledAt: 1 });
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(1);
  });

  it("does not throw for an event without a sender", () => {
    const t = setup();
    expect(() =>
      t.listener()?.(undefined, {
        kind: "commandHandled",
        commandId: "a",
        handledAt: 1,
      })
    ).not.toThrow();
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(1);
  });

  it("drops payloads past capacity and refills over time", () => {
    const t = setup({ capacity: 3, refillPerSecond: 2 });
    const payload = { kind: "commandHandled", commandId: "a", handledAt: 1 };
    for (let i = 0; i < 5; i++) t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(3);
    expect(t.log.warn).toHaveBeenCalledTimes(1);
    expect(String(t.log.warn.mock.calls[0][0])).toContain("rate limited");

    t.advance(500);
    t.send(payload);
    t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(4);

    t.advance(10_000);
    for (let i = 0; i < 5; i++) t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(7);
  });

  it("uses the default capacity of 300", () => {
    const t = setup();
    const payload = { kind: "commandHandled", commandId: "a", handledAt: 1 };
    for (let i = 0; i < 301; i++) t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(300);
  });

  it("limits each sender independently", () => {
    const t = setup({ capacity: 2, refillPerSecond: 1 });
    const other = fakeSender(2);
    const payload = { kind: "commandHandled", commandId: "a", handledAt: 1 };
    for (let i = 0; i < 4; i++) t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(2);
    t.send(payload, other);
    t.send(payload, other);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(4);
  });

  it("forgets a sender's state when it is destroyed", () => {
    const t = setup({ capacity: 1, refillPerSecond: 0 });
    const payload = { kind: "commandHandled", commandId: "a", handledAt: 1 };
    t.send(payload);
    t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(1);
    expect(t.sender.once).toHaveBeenCalledWith(
      "destroyed",
      expect.any(Function)
    );
    t.sender.destroy();
    t.send(payload);
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(2);
  });

  it("tolerates a sender whose once throws", () => {
    const t = setup();
    const sender = {
      id: 7,
      once: () => {
        throw new Error("gone");
      },
    };
    expect(() =>
      t.listener()?.(
        { sender },
        { kind: "commandHandled", commandId: "a", handledAt: 1 }
      )
    ).not.toThrow();
    expect(t.handlers.onCommandHandled).toHaveBeenCalledTimes(1);
  });

  it("contains a handler that throws", () => {
    const t = setup();
    t.handlers.onCommandHandled.mockImplementation(() => {
      throw new Error("boom");
    });
    t.handlers.onRepositoryContext.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() =>
      t.send({ kind: "commandHandled", commandId: "a", handledAt: 1 })
    ).not.toThrow();
    expect(() =>
      t.send({ kind: "repositoryContext", fileCount: 1 })
    ).not.toThrow();
    expect(t.log.warn).toHaveBeenCalled();
  });

  it("warns at most once per sender per 60 s, with no payload contents", () => {
    const t = setup();
    const secret = "/Users/someone/secret-project";
    t.send({ kind: "commandHandled", commandId: secret, handledAt: 1 });
    t.send({ kind: secret });
    t.send(secret);
    expect(t.log.warn).toHaveBeenCalledTimes(1);

    t.advance(60_000);
    t.send({ kind: "repositoryContext", note: secret });
    expect(t.log.warn).toHaveBeenCalledTimes(2);

    t.send({ kind: "x" }, fakeSender(9));
    expect(t.log.warn).toHaveBeenCalledTimes(3);

    const logged = JSON.stringify(t.log.warn.mock.calls);
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("someone");
  });

  it("registers on the record channel and shutdown removes the listener", () => {
    const t = setup();
    const listener = t.listener();
    expect(t.ipcMain.on).toHaveBeenCalledWith(
      ipcEvent.OBSERVABILITY_RECORD,
      listener
    );
    shutdownObservabilityRecordIPC();
    expect(t.ipcMain.removeListener).toHaveBeenCalledWith(
      ipcEvent.OBSERVABILITY_RECORD,
      listener
    );
    shutdownObservabilityRecordIPC();
    expect(t.ipcMain.removeListener).toHaveBeenCalledTimes(1);
  });
});

const OP = "op_1-A";
const DAY_MS = 24 * 60 * 60 * 1000;
const step = {
  type: "step",
  name: "readFile",
  durationMs: 5,
  startOffsetMs: 1,
};
const ipcStep = {
  type: "ipc",
  channel: "loadRepositoryFile",
  durationMs: 2,
  startOffsetMs: 0,
  ok: false,
};

describe("operation and session payloads", () => {
  it.each([
    [
      "operationStep (ipc)",
      { kind: "operationStep", operationId: OP, step: { ...ipcStep, x: 1 } },
      "onOperationStep",
      ["1", OP, ipcStep],
    ],
    [
      "operationJoined",
      { kind: "operationJoined", operationId: OP, commandId: "cmd-1" },
      "onOperationJoined",
      ["1", OP, "cmd-1"],
    ],
    [
      "operationCached",
      { kind: "operationCached", operationId: OP, path: "/etc" },
      "onOperationCached",
      ["1", OP],
    ],
    [
      "operationFirstVisible",
      { kind: "operationFirstVisible", operationId: OP, at: 5, fallback: true },
      "onOperationFirstVisible",
      ["1", OP, 5, true],
    ],
    [
      "operationSettled",
      { kind: "operationSettled", operationId: OP, outcome: "error", at: 9 },
      "onOperationSettled",
      ["1", OP, "error", 9],
    ],
    [
      "operationSuperseded",
      { kind: "operationSuperseded", operationId: OP, by: "op-2" },
      "onOperationSuperseded",
      ["1", OP, "op-2"],
    ],
    [
      "firstUsable",
      { kind: "firstUsable", at: 12, screen: "repositoryList" },
      "onFirstUsable",
      ["1", 12, "repositoryList"],
    ],
    [
      "stateSaveSend",
      { kind: "stateSaveSend", sendMs: DAY_MS },
      "onStateSaveSend",
      [DAY_MS],
    ],
    [
      "metaChange",
      { kind: "metaChange", outcome: "droppedOwnWrite" },
      "onMetaChange",
      ["droppedOwnWrite"],
    ],
  ] as const)("delivers %s", (_label, payload, handler, args) => {
    const t = setup();
    t.send(payload);
    expect(t.handlers[handler]).toHaveBeenCalledTimes(1);
    expect(t.handlers[handler]).toHaveBeenCalledWith(...args);
    expect(t.log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing operationId", { kind: "operationCached" }],
    [
      "an operationId with bad characters",
      { kind: "operationCached", operationId: "../op" },
    ],
    [
      "a too-long operationId",
      { kind: "operationCached", operationId: "a".repeat(65) },
    ],
    [
      "a bad joined commandId",
      { kind: "operationJoined", operationId: OP, commandId: "a b" },
    ],
    [
      "a bad superseding id",
      { kind: "operationSuperseded", operationId: OP, by: "" },
    ],
    [
      "an unknown step name",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...step, name: "readSecrets" },
      },
    ],
    // No step names are listed yet, so even a formerly listed one is refused.
    ["an unlisted step name", { kind: "operationStep", operationId: OP, step }],
    [
      "an unknown ipc channel",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, channel: "lore:invoke" },
      },
    ],
    [
      "an ipc step without ok",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, ok: "yes" },
      },
    ],
    [
      "an unknown step type",
      { kind: "operationStep", operationId: OP, step: { ...step, type: "x" } },
    ],
    [
      "a negative duration",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, durationMs: -1 },
      },
    ],
    [
      "an over-cap duration",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, durationMs: DAY_MS + 1 },
      },
    ],
    [
      "an over-cap start offset",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, startOffsetMs: DAY_MS + 1 },
      },
    ],
    [
      "a non-finite duration",
      {
        kind: "operationStep",
        operationId: OP,
        step: { ...ipcStep, durationMs: NaN },
      },
    ],
    ["a missing step", { kind: "operationStep", operationId: OP }],
    [
      "a non-finite firstVisible mark",
      {
        kind: "operationFirstVisible",
        operationId: OP,
        at: Infinity,
        fallback: false,
      },
    ],
    [
      "a non-boolean fallback",
      { kind: "operationFirstVisible", operationId: OP, at: 1, fallback: 1 },
    ],
    [
      "an unknown settled outcome",
      {
        kind: "operationSettled",
        operationId: OP,
        outcome: "superseded",
        at: 1,
      },
    ],
    [
      "a non-finite settled mark",
      { kind: "operationSettled", operationId: OP, outcome: "ok", at: NaN },
    ],
    ["an unknown screen", { kind: "firstUsable", at: 1, screen: "settings" }],
    [
      "a non-finite firstUsable mark",
      { kind: "firstUsable", at: -Infinity, screen: "tree" },
    ],
    ["a negative sendMs", { kind: "stateSaveSend", sendMs: -1 }],
    ["an over-cap sendMs", { kind: "stateSaveSend", sendMs: DAY_MS + 1 }],
    ["a string sendMs", { kind: "stateSaveSend", sendMs: "1" }],
    ["an unknown meta outcome", { kind: "metaChange", outcome: "dropped" }],
  ])("drops %s", (_label, payload) => {
    const t = setup();
    expect(() => t.send(payload)).not.toThrow();
    for (const handler of Object.values(t.handlers)) {
      expect(handler).not.toHaveBeenCalled();
    }
    expect(t.log.warn).toHaveBeenCalledTimes(1);
  });

  it("passes 'unknown' as the sender id when the event has no sender", () => {
    const t = setup();
    t.listener()?.(undefined, { kind: "operationCached", operationId: OP });
    expect(t.handlers.onOperationCached).toHaveBeenCalledWith("unknown", OP);
  });

  it("shares the per-sender rate limit with the existing kinds", () => {
    const t = setup({ capacity: 2, refillPerSecond: 0 });
    t.send({ kind: "commandHandled", commandId: "a", handledAt: 1 });
    t.send({ kind: "metaChange", outcome: "received" });
    t.send({ kind: "operationCached", operationId: OP });
    expect(t.handlers.onMetaChange).toHaveBeenCalledTimes(1);
    expect(t.handlers.onOperationCached).not.toHaveBeenCalled();
  });
});

describe("longtask: longTasks payloads", () => {
  const valid = {
    kind: "longTasks",
    count: 3,
    totalMs: 900,
    longestMs: 400,
    duringOperations: { branchExplorer: 2, sync: 1 },
  };

  it("longtask: delivers a valid payload with its sender, dropping extra keys", () => {
    const t = setup();
    t.send({ ...valid, path: "/secret/repo", extra: 1 });
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(1);
    const [sender, minute] = t.handlers.onLongTasks.mock.calls[0];
    expect(sender).toBe(t.sender);
    expect(minute).toEqual({
      count: 3,
      totalMs: 900,
      longestMs: 400,
      duringOperations: { branchExplorer: 2, sync: 1 },
    });
    expect(Object.keys(minute)).toEqual([
      "count",
      "totalMs",
      "longestMs",
      "duringOperations",
    ]);
  });

  it("longtask: accepts the field limits", () => {
    const t = setup();
    t.send({
      ...valid,
      count: 10_000,
      totalMs: 600_000,
      longestMs: 600_000,
      duringOperations: {},
    });
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a zero count", { count: 0 }],
    ["a fractional count", { count: 1.5 }],
    ["a negative count", { count: -1 }],
    ["an over-cap count", { count: 10_001 }],
    ["a string count", { count: "3" }],
    ["a fractional totalMs", { totalMs: 900.5 }],
    ["an over-cap totalMs", { totalMs: 600_001, longestMs: 400 }],
    ["a negative totalMs", { totalMs: -1 }],
    ["a missing totalMs", { totalMs: undefined }],
    ["a longestMs above totalMs", { longestMs: 901 }],
    ["a fractional longestMs", { longestMs: 400.5 }],
    ["a NaN count", { count: NaN }],
    ["an infinite count", { count: Infinity }],
    ["a NaN totalMs", { totalMs: NaN }],
    ["an infinite totalMs", { totalMs: Infinity }],
    ["a NaN longestMs", { longestMs: NaN }],
    ["a negative longestMs", { longestMs: -1 }],
    ["a missing longestMs", { longestMs: undefined }],
    ["missing operation counts", { duringOperations: undefined }],
    ["an array of operation counts", { duringOperations: [1] }],
    ["null operation counts", { duringOperations: null }],
    ["an unknown operation kind", { duringOperations: { "/repo/path": 1 } }],
    ["a prototype key", { duringOperations: JSON.parse('{"__proto__": 1}') }],
    ["a per-kind count above count", { duringOperations: { sync: 4 } }],
    ["a fractional per-kind count", { duringOperations: { sync: 0.5 } }],
    ["a string per-kind count", { duringOperations: { sync: "1" } }],
  ])("longtask: rejects %s", (_label, override) => {
    const t = setup();
    t.send({ ...valid, ...override });
    expect(t.handlers.onLongTasks).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledTimes(1);
    expect(String(t.log.warn.mock.calls[0][0])).toContain("malformed");
  });

  it("longtask: shares the per-sender rate limit", () => {
    const t = setup({ capacity: 2, refillPerSecond: 0 });
    t.send({ kind: "metaChange", outcome: "received" });
    t.send(valid);
    t.send(valid);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(1);
    expect(String(t.log.warn.mock.calls[0][0])).toContain("rate limited");
  });

  it("longtask: limits reports per sender to three, refilling two a minute", () => {
    const t = setup();
    const other = fakeSender(2);
    for (let i = 0; i < 4; i++) t.send(valid);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(3);
    expect(String(t.log.warn.mock.calls[0][0])).toContain(
      "long tasks rate limited"
    );

    t.send({ kind: "metaChange", outcome: "received" });
    t.send({ kind: "stateSaveSend", sendMs: 5 });
    expect(t.handlers.onMetaChange).toHaveBeenCalledTimes(1);
    expect(t.handlers.onStateSaveSend).toHaveBeenCalledTimes(1);

    t.send(valid, other);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(4);
    expect(t.handlers.onLongTasks.mock.calls[3][0]).toBe(other);

    t.advance(29_000);
    t.send(valid);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(4);
    t.advance(1_000);
    t.send(valid);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(5);
  });

  it("longtask: a malformed report spends a long tasks token, since the limit is taken before parsing", () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.send({ ...valid, count: 0 });
    expect(String(t.log.warn.mock.calls[0][0])).toContain("malformed");
    t.send(valid);
    expect(t.handlers.onLongTasks).not.toHaveBeenCalled();
    t.advance(30_000);
    t.send(valid);
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(1);
  });

  it("longtask: a report past the long tasks limit is turned away without being parsed", () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.send(valid);
    const parsed = vi.fn(() => 3);
    t.send({
      ...valid,
      get count() {
        return parsed();
      },
    });
    expect(parsed).not.toHaveBeenCalled();
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(3);
    expect(t.log.warn).toHaveBeenCalledTimes(1);
    expect(String(t.log.warn.mock.calls[0][0])).toContain(
      "long tasks rate limited"
    );
  });

  it("longtask: rejects an operation map of thousands of keys", () => {
    const t = setup();
    const huge: Record<string, number> = {};
    for (let i = 0; i < 5_000; i++) huge[`kind${i}`] = 1;
    t.send({ ...valid, duringOperations: huge });
    expect(t.handlers.onLongTasks).not.toHaveBeenCalled();
    expect(String(t.log.warn.mock.calls[0][0])).toContain("malformed");
  });

  it("longtask: stops reading the operation map at the first unknown key", () => {
    const t = setup();
    const read = vi.fn(() => 1);
    const during = { notAKind: 1 } as Record<string, number>;
    Object.defineProperty(during, "sync", { enumerable: true, get: read });
    t.send({ ...valid, duringOperations: during });
    expect(read).not.toHaveBeenCalled();
    expect(t.handlers.onLongTasks).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledTimes(1);
    expect(String(t.log.warn.mock.calls[0][0])).toContain("malformed");
  });

  it("longtask: accepts a count for every operation kind", () => {
    const t = setup();
    const every = Object.fromEntries(OPERATION_KINDS.map((k) => [k, 1]));
    t.send({ ...valid, duringOperations: every });
    expect(t.handlers.onLongTasks).toHaveBeenCalledTimes(1);
    expect(t.handlers.onLongTasks.mock.calls[0][1].duringOperations).toEqual(
      every
    );
  });
});
