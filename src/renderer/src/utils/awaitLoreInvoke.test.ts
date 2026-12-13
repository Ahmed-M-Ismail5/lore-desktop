// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { openOperation } from "@renderer/observability/operation";

import {
  escalateSupersededCancels,
  awaitLoreInvoke,
  createAbortError,
  isCancellation,
} from "./awaitLoreInvoke";
import { subscribeToCommand } from "./loreEventDispatcher";
import { isWouldBlockError } from "./wouldBlockError";

import type { LoreEventHandler } from "./loreEventDispatcher";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type { LoreInvokeResult } from "@shared/invoke";

// awaitLoreInvoke now subscribes via the shared dispatcher's subscribeToCommand
// instead of a raw window.api.onLoreEvent listener. Mock the dispatcher so the
// test controls the handler and unsubscribe directly.
vi.mock("./loreEventDispatcher", () => {
  return { subscribeToCommand: vi.fn() };
});

function makeArgs(commandId = "cmd-1") {
  return {
    commandId,
    loreLibCall: "branchCreate" as const,
    loreLibArgs: {},
    repositoryPath: "/repo",
  };
}

function makeLoreEvent(
  tag: LoreEventTag,
  data: Record<string, unknown> = {}
): LoreEvent {
  return { tag, data } as unknown as LoreEvent;
}

// Builds a deferred promise whose resolve/reject are exposed for manual control.
function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("awaitLoreInvoke", () => {
  let mockSubscribeToCommand: ReturnType<typeof vi.fn>;
  let mockLoreInvoke: ReturnType<typeof vi.fn>;
  let mockLoreCancel: ReturnType<typeof vi.fn>;
  let mockUnsubscribe: ReturnType<typeof vi.fn>;
  let capturedHandler: LoreEventHandler | undefined;

  // Calls the handler recorded by subscribeToCommand, mirroring how the real
  // dispatcher delivers each event with its (event, ctx) signature.
  function emit(event: LoreEvent, commandId = "cmd-1") {
    capturedHandler?.(event, { commandId, metadata: undefined });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandler = undefined;
    mockUnsubscribe = vi.fn();

    mockSubscribeToCommand = subscribeToCommand as unknown as ReturnType<
      typeof vi.fn
    >;
    mockSubscribeToCommand.mockImplementation(
      (_commandId: string, handler: LoreEventHandler) => {
        capturedHandler = handler;
        return mockUnsubscribe;
      }
    );

    mockLoreInvoke = vi.fn();
    mockLoreCancel = vi.fn();
    window.api = {
      loreInvoke: mockLoreInvoke,
      loreCancel: mockLoreCancel,
    } as unknown as typeof window.api;
  });

  it("resolves on status 0 without onEvent/successTags", async () => {
    const result: LoreInvokeResult = { status: 0 };
    mockLoreInvoke.mockResolvedValue(result);

    const actual = await awaitLoreInvoke({ args: makeArgs() });

    expect(actual).toEqual({ status: 0 });
    // Always subscribes to the event stream, even without onEvent
    expect(mockSubscribeToCommand).toHaveBeenCalledTimes(1);
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("throws on non-zero status", async () => {
    mockLoreInvoke.mockResolvedValue({
      status: 1,
      errorMessage: "branch exists",
    });

    await expect(awaitLoreInvoke({ args: makeArgs() })).rejects.toThrow(
      "branch exists"
    );
  });

  it("names a WOULD_BLOCK refusal so callers can tell it from a failure", async () => {
    mockLoreInvoke.mockResolvedValue({
      status: LoreErrorCode.WOULD_BLOCK,
      errorMessage: "instance in use",
    });

    const error = await awaitLoreInvoke({ args: makeArgs() }).catch((e) => e);

    expect(isWouldBlockError(error)).toBe(true);
    expect(error.message).toBe("instance in use");
  });

  it("does not name other failures as WOULD_BLOCK", async () => {
    mockLoreInvoke.mockResolvedValue({ status: 1, errorMessage: "boom" });

    const error = await awaitLoreInvoke({ args: makeArgs() }).catch((e) => e);

    expect(isWouldBlockError(error)).toBe(false);
  });

  it("throws with default message when errorMessage and errorFallback are missing", async () => {
    mockLoreInvoke.mockResolvedValue({ status: 1 });

    await expect(awaitLoreInvoke({ args: makeArgs() })).rejects.toThrow(
      "Lore command failed"
    );
  });

  it("calls onEvent for each streamed event", async () => {
    const collected: LoreEvent[] = [];
    const result: LoreInvokeResult = { status: 0 };

    mockLoreInvoke.mockImplementation(async () => {
      // Simulate events arriving before the promise resolves
      emit(makeLoreEvent(LoreEventTag.BRANCH_CREATE));
      emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));
      return result;
    });

    await awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      onEvent: (e) => collected.push(e),
    });

    expect(collected).toHaveLength(2);
    expect(collected[0].tag).toBe(LoreEventTag.BRANCH_CREATE);
    expect(collected[1].tag).toBe(LoreEventTag.COMPLETE);
  });

  it("subscribes via subscribeToCommand with args.commandId", async () => {
    // commandId filtering now lives in the dispatcher, not awaitLoreInvoke.
    // Assert it delegates scoping to subscribeToCommand by passing the commandId.
    mockLoreInvoke.mockResolvedValue({ status: 0 });

    await awaitLoreInvoke({ args: makeArgs("cmd-42") });

    expect(mockSubscribeToCommand).toHaveBeenCalledTimes(1);
    expect(mockSubscribeToCommand).toHaveBeenCalledWith(
      "cmd-42",
      expect.any(Function)
    );
  });

  it("resolves early when a successTag arrives", async () => {
    // loreInvoke will resolve later, but we should resolve on BRANCH_CREATE
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      successTags: [LoreEventTag.BRANCH_CREATE],
    });

    // Emit the success tag before loreInvoke resolves
    emit(makeLoreEvent(LoreEventTag.BRANCH_CREATE));

    const actual = await promise;
    expect(actual).toEqual({ status: 0 });
    // Early resolve must NOT unsubscribe — only the loreInvoke settling does.
    expect(mockUnsubscribe).not.toHaveBeenCalled();

    // Clean up — resolve the dangling promise, which triggers the unsubscribe.
    deferred.resolve({ status: 0 });
    await deferred.promise;
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes after loreInvoke resolves (no early success)", async () => {
    mockLoreInvoke.mockResolvedValue({ status: 0 });

    await awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      onEvent: () => {},
    });

    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes and rejects when loreInvoke rejects", async () => {
    mockLoreInvoke.mockRejectedValue(new Error("IPC failure"));

    await expect(
      awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        onEvent: () => {},
      })
    ).rejects.toThrow("IPC failure");

    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("does not double-resolve when successTag fires and invoke also resolves", async () => {
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    const onEvent = vi.fn();
    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      successTags: [LoreEventTag.BRANCH_CREATE],
      onEvent,
    });

    emit(makeLoreEvent(LoreEventTag.BRANCH_CREATE));
    const result = await promise;
    expect(result).toEqual({ status: 0 });

    // Now resolve the invoke — should NOT throw or re-resolve
    deferred.resolve({ status: 0 });
    // Wait a tick to let the .then fire
    await new Promise((r) => setTimeout(r, 0));

    // onEvent was called once (for BRANCH_CREATE)
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("delivers trailing events after a successTag to onEvent", async () => {
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    const collected: LoreEvent[] = [];
    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      successTags: [LoreEventTag.BRANCH_CREATE],
      onEvent: (e) => collected.push(e),
    });

    // Success tag resolves the promise early.
    emit(makeLoreEvent(LoreEventTag.BRANCH_CREATE));
    await promise;

    // Subscription stays alive: trailing events must still reach onEvent, and
    // unsubscribe must NOT have been called yet.
    expect(mockUnsubscribe).not.toHaveBeenCalled();

    emit(makeLoreEvent(LoreEventTag.REPOSITORY_STATUS_FILE));
    emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));

    expect(collected).toHaveLength(3);
    expect(collected[0].tag).toBe(LoreEventTag.BRANCH_CREATE);
    expect(collected[1].tag).toBe(LoreEventTag.REPOSITORY_STATUS_FILE);
    expect(collected[2].tag).toBe(LoreEventTag.COMPLETE);

    // Only the loreInvoke settling unsubscribes — exactly once.
    deferred.resolve({ status: 0 });
    await deferred.promise;
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("rejects with errorFallback when status is non-zero and errorMessage is missing", async () => {
    mockLoreInvoke.mockResolvedValue({ status: 1 });

    await expect(
      awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        errorFallback: "custom fallback",
      })
    ).rejects.toThrow("custom fallback");
  });

  it("resolveOnComplete: resolves on a status-0 COMPLETE and tears down (terminal)", async () => {
    // The invoke reply travels on a separate IPC channel and can outrace the
    // streamed entries. Resolving on the in-stream COMPLETE guarantees callers
    // that read slice state on resolve see the fully-ingested stream. COMPLETE
    // is the terminal event, so it tears the subscription down immediately.
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      resolveOnComplete: true,
    });

    emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));

    expect(await promise).toEqual({ status: 0 });
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);

    // A late reply is a no-op (teardown is idempotent).
    deferred.resolve({ status: 0 });
    await deferred.promise;
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("resolveOnComplete: waits for COMPLETE even when the status-0 reply arrives first", async () => {
    // Regression: the reply can arrive before the event stream. It must NOT
    // resolve the promise — doing so reads slice state before the streamed
    // entries are ingested (the partial-history bug).
    mockLoreInvoke.mockResolvedValue({ status: 0 });

    let settled = false;
    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      resolveOnComplete: true,
    }).then((r) => {
      settled = true;
      return r;
    });

    // Let the reply's .then run first — it must neither settle nor unsubscribe.
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    expect(mockUnsubscribe).not.toHaveBeenCalled();

    // COMPLETE arrives on the stream → now it resolves and tears down.
    emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));
    expect(await promise).toEqual({ status: 0 });
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it("resolveOnComplete: a non-zero COMPLETE falls through to the invoke reply's error", async () => {
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    const promise = awaitLoreInvoke({
      args: makeArgs("cmd-1"),
      resolveOnComplete: true,
    });

    // A non-zero COMPLETE must NOT resolve early — the reply carries the
    // synthesized error message.
    emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 1 }));
    deferred.resolve({ status: 1, errorMessage: "boom" });

    await expect(promise).rejects.toThrow("boom");
  });

  it("without resolveOnComplete, a COMPLETE event does not resolve before the invoke reply", async () => {
    const deferred = makeDeferred<LoreInvokeResult>();
    mockLoreInvoke.mockReturnValue(deferred.promise);

    let settled = false;
    const promise = awaitLoreInvoke({ args: makeArgs("cmd-1") }).then((r) => {
      settled = true;
      return r;
    });

    emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false); // still awaiting the invoke reply

    deferred.resolve({ status: 0 });
    await promise;
    expect(settled).toBe(true);
  });

  describe("cancellation (signal)", () => {
    it("rejects immediately on abort without waiting for the reply", async () => {
      // The SDK has no native cancellation: a gracefully cancelled command's
      // reply only arrives when the call completes on its own. Waiting for it
      // would hold the caller (and its loreQueue key) for the full natural
      // duration — the reply here deliberately never settles.
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      const controller = new AbortController();

      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        signal: controller.signal,
      });

      controller.abort();

      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      expect(mockLoreCancel).toHaveBeenCalledWith("cmd-1");
      expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    });

    it.each(["branchSwitch", "superseded"] as const)(
      "forwards the %s abort reason to the cancel",
      async (reason) => {
        mockLoreInvoke.mockReturnValue(
          makeDeferred<LoreInvokeResult>().promise
        );
        const controller = new AbortController();
        const promise = awaitLoreInvoke({
          args: makeArgs("cmd-1"),
          signal: controller.signal,
        });

        controller.abort(reason);

        await expect(promise).rejects.toMatchObject({ name: "AbortError" });
        expect(mockLoreCancel).toHaveBeenCalledWith("cmd-1", reason);
      }
    );

    it("re-sends a superseded cancel as branchSwitch until the reply settles it", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      const controller = new AbortController();
      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        signal: controller.signal,
      });
      controller.abort("superseded");
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      mockLoreCancel.mockClear();

      escalateSupersededCancels("/other");
      expect(mockLoreCancel).not.toHaveBeenCalled();

      escalateSupersededCancels("/repo/");
      expect(mockLoreCancel).toHaveBeenCalledWith("cmd-1", "branchSwitch");

      mockLoreCancel.mockClear();
      escalateSupersededCancels("/repo");
      expect(mockLoreCancel).not.toHaveBeenCalled();
    });

    it("does not re-send a superseded cancel once the reply has arrived", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      const controller = new AbortController();
      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-2"),
        signal: controller.signal,
      });
      controller.abort("superseded");
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      deferred.resolve({ status: 1, cancelled: true });
      await Promise.resolve();
      await Promise.resolve();
      mockLoreCancel.mockClear();

      escalateSupersededCancels("/repo");

      expect(mockLoreCancel).not.toHaveBeenCalled();
    });

    it("sends no reason for an unrecognised abort reason", async () => {
      mockLoreInvoke.mockReturnValue(makeDeferred<LoreInvokeResult>().promise);
      const controller = new AbortController();
      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        signal: controller.signal,
      });

      controller.abort("whatever");

      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      expect(mockLoreCancel).toHaveBeenCalledWith("cmd-1");
    });

    it("does not invoke at all when the signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        awaitLoreInvoke({ args: makeArgs("cmd-1"), signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(mockLoreInvoke).not.toHaveBeenCalled();
      expect(mockSubscribeToCommand).not.toHaveBeenCalled();
      expect(mockLoreCancel).not.toHaveBeenCalled();
    });

    it("ignores the late reply after an abort settled the promise", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      const controller = new AbortController();

      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        signal: controller.signal,
      });
      controller.abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });

      // The zombie call completes naturally later; teardown stays idempotent.
      deferred.resolve({ status: 1, cancelled: true });
      await new Promise((r) => setTimeout(r, 0));
      expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    });

    it("rejects with an AbortError when the reply is marked cancelled (external cancel)", async () => {
      // Cancels can also be requested by commandId (registry triggers), with
      // no signal on the awaiting side. The marked reply must reject as a
      // supersession, not surface as a generic failure.
      mockLoreInvoke.mockResolvedValue({ status: 1, cancelled: true });

      await expect(
        awaitLoreInvoke({ args: makeArgs("cmd-1") })
      ).rejects.toMatchObject({ name: "AbortError" });
    });

    it("resolves a status-0 reply even when marked cancelled (work finished first)", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0, cancelled: true });

      await expect(
        awaitLoreInvoke({ args: makeArgs("cmd-1") })
      ).resolves.toMatchObject({ status: 0 });
    });

    it("resolveOnComplete: a cancelled non-zero reply rejects instead of waiting for COMPLETE", async () => {
      // A cancelled stream never emits a successful COMPLETE; the wait-for-
      // COMPLETE branch must not strand the caller.
      mockLoreInvoke.mockResolvedValue({ status: 1, cancelled: true });

      await expect(
        awaitLoreInvoke({ args: makeArgs("cmd-1"), resolveOnComplete: true })
      ).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  describe("observability marks", () => {
    let mockRecordObservability: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      mockRecordObservability = vi.fn();
      (
        window.api as unknown as { recordObservability: unknown }
      ).recordObservability = mockRecordObservability;
    });

    function handledCalls() {
      return mockRecordObservability.mock.calls.filter(
        ([payload]) => payload.kind === "commandHandled"
      );
    }

    it("sets requestedAt at or after the enqueuedAt passed in", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });
      const enqueuedAt = performance.timeOrigin + performance.now();

      await awaitLoreInvoke({ args: makeArgs(), enqueuedAt });

      const sent = mockLoreInvoke.mock.calls[0][0];
      expect(sent.enqueuedAt).toBe(enqueuedAt);
      expect(Number.isFinite(sent.requestedAt)).toBe(true);
      expect(sent.requestedAt).toBeGreaterThanOrEqual(enqueuedAt);
    });

    it("leaves the caller's args object unmodified", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });
      const args = makeArgs();

      await awaitLoreInvoke({ args, enqueuedAt: 1 });

      expect(args).toEqual(makeArgs());
    });

    it("records commandHandled once on success with an unchanged result", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });

      await expect(
        awaitLoreInvoke({ args: makeArgs("cmd-ok") })
      ).resolves.toEqual({ status: 0 });

      expect(handledCalls()).toEqual([
        [
          {
            kind: "commandHandled",
            commandId: "cmd-ok",
            handledAt: expect.any(Number),
          },
        ],
      ]);
    });

    it("records commandHandled once when a successTag resolves and the reply follows", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);

      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        successTags: [LoreEventTag.BRANCH_CREATE],
      });
      emit(makeLoreEvent(LoreEventTag.BRANCH_CREATE));
      await expect(promise).resolves.toEqual({ status: 0 });
      deferred.resolve({ status: 0 });
      await new Promise((r) => setTimeout(r, 0));

      expect(handledCalls()).toHaveLength(1);
    });

    it("records commandHandled once on a resolveOnComplete COMPLETE", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);

      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        resolveOnComplete: true,
      });
      emit(makeLoreEvent(LoreEventTag.COMPLETE, { status: 0 }));
      await expect(promise).resolves.toEqual({ status: 0 });
      deferred.resolve({ status: 0 });
      await new Promise((r) => setTimeout(r, 0));

      expect(handledCalls()).toHaveLength(1);
    });

    it("records commandHandled once on a non-zero reply with an unchanged error", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 1, errorMessage: "nope" });

      await expect(awaitLoreInvoke({ args: makeArgs() })).rejects.toThrow(
        "nope"
      );

      expect(handledCalls()).toHaveLength(1);
    });

    it("records commandHandled once when loreInvoke throws, rejecting with the same error", async () => {
      const err = new Error("ipc down");
      mockLoreInvoke.mockRejectedValue(err);

      await expect(awaitLoreInvoke({ args: makeArgs() })).rejects.toBe(err);

      expect(handledCalls()).toHaveLength(1);
    });

    it("records commandHandled once on abort, not again on the late reply", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      const controller = new AbortController();

      const promise = awaitLoreInvoke({
        args: makeArgs("cmd-1"),
        signal: controller.signal,
      });
      controller.abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      deferred.resolve({ status: 1, cancelled: true });
      await new Promise((r) => setTimeout(r, 0));

      expect(handledCalls()).toHaveLength(1);
    });

    it("records nothing when the signal is already aborted (no command ran)", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        awaitLoreInvoke({ args: makeArgs(), signal: controller.signal })
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(mockRecordObservability).not.toHaveBeenCalled();
    });

    it("works unchanged when recordObservability is missing", async () => {
      delete (window.api as unknown as { recordObservability?: unknown })
        .recordObservability;
      mockLoreInvoke.mockResolvedValue({ status: 0 });

      await expect(awaitLoreInvoke({ args: makeArgs() })).resolves.toEqual({
        status: 0,
      });
    });

    it("swallows a throwing recordObservability", async () => {
      mockRecordObservability.mockImplementation(() => {
        throw new Error("preload broke");
      });
      mockLoreInvoke.mockResolvedValue({ status: 1, errorMessage: "real" });

      await expect(awaitLoreInvoke({ args: makeArgs() })).rejects.toThrow(
        "real"
      );
    });
  });

  describe("operation", () => {
    function makeOperation(id: string | undefined): OperationHandle {
      return { id: vi.fn(() => id) } as unknown as OperationHandle;
    }

    it("invokes synchronously with operationId set to the operation's key", async () => {
      const deferred = makeDeferred<LoreInvokeResult>();
      mockLoreInvoke.mockReturnValue(deferred.promise);
      window.api = {
        ...window.api,
        openObservabilityOperation: vi.fn().mockResolvedValue(true),
        recordObservability: vi.fn(),
      } as unknown as typeof window.api;
      const operation = openOperation("sync", "user");

      const promise = awaitLoreInvoke({ args: makeArgs(), operation });

      expect(mockLoreInvoke).toHaveBeenCalledTimes(1);
      expect(mockLoreInvoke.mock.calls[0][0].operationId).toBe(operation.id());
      expect(operation.id()).toMatch(/^[0-9A-Za-z_-]{22}$/);
      deferred.resolve({ status: 0 });
      await expect(promise).resolves.toEqual({ status: 0 });
    });

    it("sends operationId when the operation has an id", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });

      await awaitLoreInvoke({
        args: makeArgs(),
        operation: makeOperation("op-1"),
      });

      expect(mockLoreInvoke.mock.calls[0][0].operationId).toBe("op-1");
    });

    it("omits operationId when the operation has no id", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });

      await awaitLoreInvoke({
        args: makeArgs(),
        operation: makeOperation(undefined),
      });

      expect(mockLoreInvoke.mock.calls[0][0]).not.toHaveProperty("operationId");
    });

    it("omits operationId without an operation, invoking synchronously", async () => {
      mockLoreInvoke.mockResolvedValue({ status: 0 });

      const promise = awaitLoreInvoke({ args: makeArgs() });

      expect(mockLoreInvoke).toHaveBeenCalledTimes(1);
      expect(mockLoreInvoke.mock.calls[0][0]).not.toHaveProperty("operationId");
      await promise;
    });

    it("does not invoke with an operation when already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      const promise = awaitLoreInvoke({
        args: makeArgs(),
        operation: makeOperation("op-1"),
        signal: controller.signal,
      });

      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      expect(mockLoreInvoke).not.toHaveBeenCalled();
    });

    it("reports the commandId to queueRun before invoking", async () => {
      const order: string[] = [];
      const reportCommandId = vi.fn(() => order.push("report"));
      mockLoreInvoke.mockImplementation(async () => {
        order.push("invoke");
        return { status: 0 };
      });

      await awaitLoreInvoke({
        args: makeArgs("cmd-q"),
        queueRun: { reportCommandId },
      });

      expect(reportCommandId).toHaveBeenCalledWith("cmd-q");
      expect(order).toEqual(["report", "invoke"]);
    });
  });
});

describe("isCancellation", () => {
  it("matches an AbortError instance", () => {
    expect(isCancellation(createAbortError())).toBe(true);
  });

  it("matches any non-null value named AbortError, as the inline check did", () => {
    const named = Object.defineProperty(() => {}, "name", {
      value: "AbortError",
    });
    expect(isCancellation(named)).toBe(true);
  });

  it("matches a serialized AbortError from a thunk unwrap", () => {
    expect(isCancellation({ name: "AbortError", message: "Aborted" })).toBe(
      true
    );
  });

  it("matches the superseded rejection value", () => {
    expect(isCancellation("superseded")).toBe(true);
  });

  it("does not match real failures or empty values", () => {
    expect(isCancellation(new Error("boom"))).toBe(false);
    expect(isCancellation({ name: "Error", message: "boom" })).toBe(false);
    expect(isCancellation("failed")).toBe(false);
    expect(isCancellation(undefined)).toBe(false);
    expect(isCancellation(null)).toBe(false);
  });
});
