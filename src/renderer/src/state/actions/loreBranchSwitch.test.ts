// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchSwitch } from "./loreBranchSwitch";
import { subscribeToCommand } from "../../utils/loreEventDispatcher";
import { registerCancellableRead } from "../../utils/loreReadCancellation";
import { setBackgroundProcessProgress } from "../slices/backgroundProcessesSlice";
import { openLocalChangesDialog } from "../slices/localChangesDialogSlice";

import type { LoreEventHandler } from "../../utils/loreEventDispatcher";
import type { RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// ref 22009: loreBranchSwitch used to resolve on BRANCH_SWITCH_END, before the
// SDK's internal state-sync (which runs up to COMPLETE) finishes. Fulfilling
// early let refreshRepositoryStatusMiddleware fire a concurrent status read
// that raced the still-finalizing switch ("Address not found"). Assert the
// thunk only settles once COMPLETE arrives.
vi.mock("../../utils/loreEventDispatcher", () => ({
  subscribeToCommand: vi.fn(),
}));

function makeEvent(tag: LoreEventTag, data: Record<string, unknown> = {}) {
  return { tag, data } as unknown as LoreEvent;
}

function makeState(): RootState {
  return {
    repositories: { list: {} },
    branches: { isSwitchingBranch: false },
  } as unknown as RootState;
}

describe("loreBranchSwitch", () => {
  let capturedHandler: LoreEventHandler | undefined;
  let mockLoreInvoke: ReturnType<typeof vi.fn>;
  let originalApi: typeof window.api;

  function emit(event: LoreEvent) {
    capturedHandler?.(event, { commandId: "cmd-1", metadata: undefined });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandler = undefined;

    (
      subscribeToCommand as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation((_commandId: string, handler: LoreEventHandler) => {
      capturedHandler = handler;
      return vi.fn();
    });

    mockLoreInvoke = vi.fn();
    originalApi = window.api;
    window.api = { loreInvoke: mockLoreInvoke } as unknown as typeof window.api;
  });

  afterEach(() => {
    window.api = originalApi;
  });

  it("does not settle on BRANCH_SWITCH_END alone", async () => {
    mockLoreInvoke.mockReturnValue(new Promise(() => {})); // never resolves on its own

    let settled = false;
    const promise = loreBranchSwitch({
      repositoryPath: "/repo",
      branch: "my-first-branch",
      repositoryId: "repo-1",
    })(vi.fn(), makeState, undefined).then((action) => {
      settled = true;
      return action;
    });

    emit(makeEvent(LoreEventTag.BRANCH_SWITCH_END));
    // Flush all pending microtasks (thunk pending -> payloadCreator ->
    // awaitLoreInvoke's internal .then chain) via a macrotask boundary.
    await new Promise((r) => setTimeout(r, 0));

    expect(settled).toBe(false);

    // Unstick the dangling invoke so the test doesn't hang.
    emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));
    await promise;
  });

  it("settles only once COMPLETE arrives on the stream", async () => {
    mockLoreInvoke.mockReturnValue(new Promise(() => {}));

    const action = loreBranchSwitch({
      repositoryPath: "/repo",
      branch: "my-first-branch",
      repositoryId: "repo-1",
    })(vi.fn(), makeState, undefined);

    emit(makeEvent(LoreEventTag.BRANCH_SWITCH_END));
    emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));

    const result = await action;
    expect(loreBranchSwitch.fulfilled.match(result)).toBe(true);
  });

  it("rejects when COMPLETE carries a non-zero status", async () => {
    // A failing COMPLETE must not resolve in-stream — the rejection comes from
    // the invoke reply, carrying the main process's error message.
    mockLoreInvoke.mockResolvedValue({
      status: 1,
      errorMessage: "Address not found",
    });

    const action = loreBranchSwitch({
      repositoryPath: "/repo",
      branch: "my-first-branch",
      repositoryId: "repo-1",
    })(vi.fn(), makeState, undefined);

    emit(makeEvent(LoreEventTag.BRANCH_SWITCH_END));
    emit(makeEvent(LoreEventTag.COMPLETE, { status: 1 }));

    const result = await action;
    if (!loreBranchSwitch.rejected.match(result)) {
      throw new Error("expected the thunk to reject");
    }
    expect(result.error.message).toBe("Address not found");
  });

  it("f26911-1: updates shown progress at most once per 250 ms, still reporting the final phase", async () => {
    vi.useFakeTimers();
    try {
      mockLoreInvoke.mockReturnValue(new Promise(() => {}));
      const dispatch = vi.fn();

      const action = loreBranchSwitch({
        repositoryPath: "/repo",
        branch: "my-first-branch",
        repositoryId: "repo-1",
        showProgress: true,
      })(dispatch, makeState, undefined);

      const writing = (done: number) =>
        makeEvent(LoreEventTag.REVISION_SYNC_PROGRESS, {
          fileUpdate: done,
          fileUpdateTotal: 100,
          fileDelete: 0,
          fileDeleteTotal: 0,
          bytesUpdate: done,
          bytesUpdateTotal: 100,
          discoveryComplete: true,
        });
      const reported = () =>
        dispatch.mock.calls
          .map(([dispatched]) => dispatched)
          .filter((dispatched) =>
            setBackgroundProcessProgress.match(dispatched)
          )
          .map((dispatched) => dispatched.payload.progress);

      for (let done = 1; done <= 20; done += 1) {
        emit(writing(done));
        vi.advanceTimersByTime(10);
      }
      expect(reported()).toEqual([
        expect.objectContaining({ phase: "writing", value: 1 }),
      ]);

      vi.advanceTimersByTime(60);
      emit(writing(30));
      expect(reported()).toHaveLength(2);
      expect(reported()[1]).toMatchObject({ phase: "writing", value: 30 });

      emit(writing(40));
      emit(makeEvent(LoreEventTag.BRANCH_SWITCH_END));
      expect(reported()).toHaveLength(3);
      expect(reported()[2]).toEqual({ phase: "finishing" });

      emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));
      await action;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("stale background work", () => {
    const scanningState = (): RootState =>
      ({
        repositories: {
          list: {
            repo: { repositoryPath: "/repo", scanCommandId: "scan-1" },
          },
        },
        branches: { isSwitchingBranch: false },
      }) as unknown as RootState;

    it("cancels this repository's in-flight status reads and scan before invoking", async () => {
      const abortStatus = vi.fn();
      registerCancellableRead("repositoryStatus", {
        abort: abortStatus,
        repositoryPath: "/repo",
        queueKey: "k",
      });
      const loreCancel = vi.fn();
      window.api = {
        loreInvoke: mockLoreInvoke,
        loreCancel,
      } as unknown as typeof window.api;
      mockLoreInvoke.mockReturnValue(new Promise(() => {}));

      const action = loreBranchSwitch({
        repositoryPath: "/repo",
        branch: "b",
        repositoryId: "repo-1",
      })(vi.fn(), scanningState, undefined);

      expect(abortStatus).toHaveBeenCalledTimes(1);
      expect(loreCancel).toHaveBeenCalledWith("scan-1");
      expect(mockLoreInvoke).toHaveBeenCalledTimes(1);

      emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));
      await action;
    });

    it("never starts a scan or status read of its own", async () => {
      const dispatch = vi.fn();
      mockLoreInvoke.mockReturnValue(new Promise(() => {}));
      const action = loreBranchSwitch({
        repositoryPath: "/repo",
        branch: "b",
        repositoryId: "repo-1",
      })(dispatch, makeState, undefined);
      emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));
      await action;

      const calls = mockLoreInvoke.mock.calls.map(([args]) => args.loreLibCall);
      expect(calls).toEqual(["branchSwitch"]);
    });

    it("completes two consecutive switches, cancelling the refresh the first left running", async () => {
      window.api = {
        loreInvoke: mockLoreInvoke,
        loreCancel: vi.fn(),
      } as unknown as typeof window.api;
      mockLoreInvoke.mockReturnValue(new Promise(() => {}));

      const run = async (branch: string) => {
        const action = loreBranchSwitch({
          repositoryPath: "/repo",
          branch,
          repositoryId: "repo-1",
        })(vi.fn(), makeState, undefined);
        emit(makeEvent(LoreEventTag.COMPLETE, { status: 0 }));
        return action;
      };

      const first = await run("one");
      expect(loreBranchSwitch.fulfilled.match(first)).toBe(true);

      // The post-switch checkDirty refresh the first switch triggered.
      const abortRefresh = vi.fn();
      registerCancellableRead("repositoryStatus", {
        abort: abortRefresh,
        repositoryPath: "/repo",
        queueKey: "k",
      });

      const second = await run("two");
      expect(loreBranchSwitch.fulfilled.match(second)).toBe(true);
      expect(abortRefresh).toHaveBeenCalledTimes(1);
    });

    it("rejects an overlapping switch without invoking the native call", async () => {
      const busyState = () =>
        ({
          repositories: { list: {} },
          branches: { isSwitchingBranch: true },
        }) as unknown as RootState;
      const dispatch = vi.fn();

      const result = await loreBranchSwitch({
        repositoryPath: "/repo",
        branch: "two",
        repositoryId: "repo-1",
      })(dispatch, busyState, undefined);

      expect(loreBranchSwitch.rejected.match(result)).toBe(true);
      expect(result.meta).toMatchObject({ condition: true });
      expect(mockLoreInvoke).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: loreBranchSwitch.pending.type })
      );
    });
  });

  it("opens localChangesDialog with blocking paths when switch fails with local modifications", async () => {
    let resolveInvoke!: (value: {
      status: number;
      errorMessage?: string;
    }) => void;
    mockLoreInvoke.mockReturnValue(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      })
    );

    const dispatch = vi.fn();
    const action = loreBranchSwitch({
      repositoryPath: "/repo",
      branch: "feature-branch",
      repositoryId: "repo-1",
      showProgress: true,
    })(dispatch, makeState, undefined);

    emit(
      makeEvent(LoreEventTag.LOG, {
        level: LoreLogLevel.ERROR,
        message:
          "File has local changes: a.txt (incoming size 9 bytes, file system size 14 bytes)",
      })
    );
    emit(
      makeEvent(LoreEventTag.LOG, {
        level: LoreLogLevel.ERROR,
        message: "Deleted file is currently modified in file system: dir/b.txt",
      })
    );
    resolveInvoke({
      status: 44,
      errorMessage: "Local modifications prevent synchronization",
    });

    const result = await action;
    expect(loreBranchSwitch.rejected.match(result)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(
      openLocalChangesDialog({
        repositoryId: "repo-1",
        repositoryPath: "/repo",
        blockingPaths: ["a.txt", "dir/b.txt"],
        hasMoreBlockingPaths: false,
        retry: {
          kind: "branchSwitch",
          repositoryId: "repo-1",
          repositoryPath: "/repo",
          branch: "feature-branch",
          force: undefined,
        },
      })
    );
  });
});

describe("loreBranchSwitch conflict saves", () => {
  it("waits for an in-flight save, cancels its queued successor and ends the session", async () => {
    const queue = await import("../middlewares/conflictFileWriteQueue");
    const mockInvoke = vi.fn().mockResolvedValue({ status: 0 });
    const originalApi = window.api;
    window.api = { loreInvoke: mockInvoke } as unknown as typeof window.api;
    let handler: LoreEventHandler | undefined;
    (
      subscribeToCommand as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation((_id: string, h: LoreEventHandler) => {
      handler = h;
      return vi.fn();
    });
    try {
      const session = queue.getConflictWriteSession("repo-sw");
      let finishFirst!: (n: number) => void;
      const first = new Promise<number>((r) => {
        finishFirst = r;
      });
      const second = vi.fn(() => Promise.resolve(2));
      void queue.enqueueFileWrite("repo-sw", "a.txt", () => first);
      const queued = queue.enqueueFileWrite("repo-sw", "a.txt", second);

      const action = loreBranchSwitch({
        repositoryPath: "/repo",
        branch: "other",
        repositoryId: "repo-sw",
      })(vi.fn(), makeState, undefined);
      await new Promise((r) => setTimeout(r, 0));
      expect(mockInvoke).not.toHaveBeenCalled();

      finishFirst(1);
      await queued;
      await vi.waitFor(() => expect(handler).toBeDefined());
      handler!(makeEvent(LoreEventTag.COMPLETE, { status: 0 }), {
        commandId: "c",
        metadata: undefined,
      });
      await action;

      expect(second).not.toHaveBeenCalled();
      expect(queue.getConflictWriteSession("repo-sw")).toBe(session + 1);
    } finally {
      queue.resumeConflictFileWrites("repo-sw");
      window.api = originalApi;
    }
  });
});
