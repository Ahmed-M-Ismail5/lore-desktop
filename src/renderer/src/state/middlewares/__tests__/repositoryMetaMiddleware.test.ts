// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for the repo-metadata watcher refresh.
//
// A change under the .lore/.urc metadata dir (e.g. a CLI commit on the same
// repo) reloads repository status and the current branch's revision list. The
// refresh is suppressed while an in-app commit or branch switch is in flight,
// since those drive their own refresh and write to .lore as they run.
//
// @vitest-environment jsdom

import { fromOperationRef } from "@renderer/observability/operationRefs";
import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreFileStage } from "../../actions/loreFileStage";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreMarkDirty } from "../../actions/loreMarkDirty";
import { loreRevisionHistory } from "../../actions/loreRevisionHistory";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  markBranchRevisionsStale,
  pruneStaleBranchRevisions,
} from "../../slices/revisionsSlice";
import { repositoryMetaMiddleware } from "../repositoryMetaMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../actions/loreLoadRepository", () => {
  // The middleware inspects the fulfilled action's args, so the mock needs it.
  const fulfilled = (_payload: unknown, requestId: string, arg: unknown) => ({
    type: "lore/loadRepository/fulfilled",
    meta: { requestId, arg },
  });
  fulfilled.match = (a: { type?: string }) =>
    a?.type === "lore/loadRepository/fulfilled";
  const rejected = {
    match: (a: { type?: string }) => a?.type === "lore/loadRepository/rejected",
  };
  const pending = {
    match: (a: { type?: string }) => a?.type === "lore/loadRepository/pending",
  };
  return {
    loreLoadRepository: Object.assign(
      vi.fn((arg) => ({ type: "lore/loadRepository/mock", arg })),
      { fulfilled, rejected, pending }
    ),
  };
});

vi.mock("../../actions/loreRevisionHistory", () => {
  // anyRevisionFetchUnconfirmed inspects each settled fetch with
  // loreRevisionHistory.rejected.match, so the mock must carry it.
  const rejected = {
    match: (a: { type?: string }) =>
      a?.type === "lore/revisionHistory/rejected",
  };
  return {
    loreRevisionHistory: Object.assign(
      vi.fn((arg) => ({ type: "lore/revisionHistory/mock", arg })),
      { rejected }
    ),
  };
});

vi.mock("../../slices/revisionsSlice", () => ({
  markBranchRevisionsStale: vi.fn((arg) => ({
    type: "revisions/markStale",
    arg,
  })),
  pruneStaleBranchRevisions: vi.fn((arg) => ({ type: "revisions/prune", arg })),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

function makeStoreApi(
  overrides: {
    isSwitchingBranch?: boolean;
    isCommitting?: boolean;
    selectedBranchId?: string | null;
    dispatchImpl?: (action: unknown) => unknown;
  } = {}
) {
  const {
    isSwitchingBranch = false,
    isCommitting = false,
    selectedBranchId = "branch-1",
    dispatchImpl = () => Promise.resolve(),
  } = overrides;
  const dispatch = vi.fn(dispatchImpl);
  const storeApi = {
    getState: vi.fn(
      () =>
        ({
          branches: { isSwitchingBranch, selectedBranchId },
          revisions: { isCommitting },
        }) as unknown as RootState
    ),
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

type MetaCallback = () => Promise<void> | void;
type Recorded = { kind: string; operationId?: string; outcome?: string };

let openedKeys: string[] = [];
let recorded: Recorded[] = [];

// Scoped statusArgs keep it from counting as an own repo-wide read.
const loadedAction = {
  type: "lore/loadRepository/fulfilled",
  meta: { requestId: "session-load", arg: { statusArgs: { paths: ["x"] } } },
};

function install(
  storeApi: MiddlewareAPI<AppDispatch, RootState>,
  options: { loaded?: boolean } = {}
) {
  let captured: MetaCallback | undefined;
  (window as unknown as { api: unknown }).api = {
    onRepositoryMetaChange: (cb: MetaCallback) => {
      captured = cb;
    },
    openObservabilityOperation: async ({ key }: { key: string }) => {
      openedKeys.push(key);
      return true;
    },
    recordObservability: (payload: Recorded) => {
      recorded.push(payload);
    },
  };
  const next = vi.fn((a) => a);
  const invoke = repositoryMetaMiddleware(storeApi)(next);
  if (options.loaded ?? true) invoke(loadedAction);
  return { metaCallback: () => captured!, invoke };
}

const setLocalOnly = () =>
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
    id: "repo-1",
    repositoryPath: "/repo",
    isLocalOnly: true,
  } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);

describe("repositoryMetaMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openedKeys = [];
    recorded = [];
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      id: "repo-1",
      repositoryPath: "/repo",
      isLocalOnly: false,
    } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);
  });

  it("reloads status and revisions on a metadata change", async () => {
    const { storeApi } = makeStoreApi();
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      activate: false,
      background: true,
      noBlock: true,
      statusArgs: { staged: true },
      operation: expect.any(String),
      operationSettledByCaller: true,
    });
    expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
    expect(loreRevisionHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        globalArgs: { local: true, remote: false, noBlock: true },
      })
    );
  });

  // The local read starts at the local tip, so newer server rows would be
  // pruned as unconfirmed.
  it("keeps server revisions: adds local rows without pruning", async () => {
    const { storeApi } = makeStoreApi();
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(markBranchRevisionsStale).not.toHaveBeenCalled();
    expect(pruneStaleBranchRevisions).not.toHaveBeenCalled();
  });

  it("prunes rows the local read no longer confirms on a local-only repo", async () => {
    setLocalOnly();
    const { storeApi } = makeStoreApi();
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(markBranchRevisionsStale).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      branchId: "branch-1",
    });
    expect(pruneStaleBranchRevisions).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      branchId: "branch-1",
    });
  });

  // A branch switch cancels this repo's in-flight revision reads. Pruning then
  // would delete every revision the cancelled stream had not yet re-confirmed,
  // and a mid-stream cancel leaves a non-empty partial set, so the slice's
  // empty-set bail does not catch it.
  it("does not prune when a revision fetch was cancelled", async () => {
    setLocalOnly();
    const { storeApi } = makeStoreApi({
      dispatchImpl: (action) =>
        (action as { type?: string })?.type === "lore/revisionHistory/mock"
          ? Promise.resolve({
              type: "lore/revisionHistory/rejected",
              error: { name: "AbortError" },
            })
          : Promise.resolve(),
    });
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
    expect(pruneStaleBranchRevisions).not.toHaveBeenCalled();
  });

  it("never fetches remote history on a metadata change", async () => {
    const { storeApi } = makeStoreApi();
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
    expect(loreRevisionHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        globalArgs: { local: true, remote: false, noBlock: true },
      })
    );
  });

  it("suppresses the refresh while an in-app commit is in flight", async () => {
    const { storeApi } = makeStoreApi({ isCommitting: true });
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreLoadRepository).not.toHaveBeenCalled();
    expect(loreRevisionHistory).not.toHaveBeenCalled();
  });

  it("suppresses the refresh while a branch switch is in flight", async () => {
    const { storeApi } = makeStoreApi({ isSwitchingBranch: true });
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreLoadRepository).not.toHaveBeenCalled();
    expect(loreRevisionHistory).not.toHaveBeenCalled();
  });

  it("reloads status but skips revisions when no branch is selected", async () => {
    const { storeApi } = makeStoreApi({ selectedBranchId: null });
    const { metaCallback } = install(storeApi);

    await metaCallback()();

    expect(loreLoadRepository).toHaveBeenCalled();
    expect(loreRevisionHistory).not.toHaveBeenCalled();
  });

  // The signal is debounced, so it lands after the write settled. Only writes
  // may suppress it: a read that merely happened nearby must not, or an external
  // CLI commit right after one is dropped and the tree stays stale.
  describe("own-write suppression", () => {
    const stage = () =>
      loreFileStage.fulfilled(undefined, "req", {
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        paths: ["/repo/a.txt"],
      });

    it("refreshes when only a read preceded the change", async () => {
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);

      invoke({ type: "lore/revisionHistory/fulfilled" });
      invoke({ type: "lore/branchList/fulfilled" });
      invoke({ type: "lore/revisionInfo/fulfilled" });
      await metaCallback()();

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        activate: false,
        background: true,
        noBlock: true,
        statusArgs: { staged: true },
        operation: expect.any(String),
        operationSettledByCaller: true,
      });
    });

    it("skips the refresh right after one of our writes", async () => {
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);

      invoke(stage());
      vi.mocked(loreLoadRepository).mockClear();
      await metaCallback()();

      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(markBranchRevisionsStale).not.toHaveBeenCalled();
    });

    // The watcher debounce restarts on every .lore write, and a checkDirty read
    // persists dirty flags — so the signal is timed off the read, not the action.
    // Without this the window would depend on how long a read takes.
    it("skips the refresh after a completed repo-wide read", async () => {
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);

      invoke(
        loreLoadRepository.fulfilled({} as never, "req", {
          path: "/repo",
          statusArgs: { staged: true, checkDirty: true },
        })
      );
      vi.mocked(loreLoadRepository).mockClear();
      await metaCallback()();

      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    // A scoped read refreshed only its own paths, so it cannot stand in for the
    // repo-wide signal.
    it("still refreshes after a completed scoped read", async () => {
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);

      invoke(
        loreLoadRepository.fulfilled({} as never, "req", {
          path: "/repo",
          statusArgs: { staged: true, checkDirty: true, paths: ["a.txt"] },
        })
      );
      vi.mocked(loreLoadRepository).mockClear();
      await metaCallback()();

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        activate: false,
        background: true,
        noBlock: true,
        statusArgs: { staged: true },
        operation: expect.any(String),
        operationSettledByCaller: true,
      });
    });

    it("skips the refresh for the whole of a mark-dirty run", async () => {
      vi.useFakeTimers();
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);
      const arg = { repositoryPath: "/repo", paths: ["/repo/a.txt"] };

      invoke(loreMarkDirty.pending("req", arg));
      vi.advanceTimersByTime(10_000);
      await metaCallback()();
      expect(loreLoadRepository).not.toHaveBeenCalled();

      invoke(loreMarkDirty.rejected(new Error("failed"), "req", arg));
      await metaCallback()();
      expect(loreLoadRepository).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2001);
      await metaCallback()();
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("refreshes again once the window has elapsed", async () => {
      vi.useFakeTimers();
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi);

      invoke(stage());
      vi.advanceTimersByTime(2001);
      vi.mocked(loreLoadRepository).mockClear();
      await metaCallback()();

      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        activate: false,
        background: true,
        noBlock: true,
        statusArgs: { staged: true },
        operation: expect.any(String),
        operationSettledByCaller: true,
      });
      vi.useRealTimers();
    });
  });

  // The load and the local history fetch are one background refresh, so the
  // middleware settles it once both are done.
  describe("refresh operation", () => {
    const settled = () =>
      recorded.filter((payload) => payload.kind === "operationSettled");

    const historyRefs = () =>
      vi
        .mocked(loreRevisionHistory)
        .mock.calls.map(([arg]) => (arg as { operation?: string }).operation);

    function withResults({
      load,
      history = () =>
        Promise.resolve({ type: "lore/revisionHistory/fulfilled" }),
    }: {
      load?: unknown;
      history?: () => Promise<unknown>;
    }) {
      return makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return Promise.resolve(
              load ?? { type: "lore/loadRepository/fulfilled" }
            );
          }
          if (type === "lore/revisionHistory/mock") return history();
          return undefined;
        },
      });
    }

    it("ties the history fetch to the refresh's operation", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { storeApi } = withResults({
        history: () =>
          gate.then(() => ({ type: "lore/revisionHistory/fulfilled" })),
      });
      const { metaCallback } = install(storeApi);

      const run = metaCallback()();
      await new Promise((resolve) => setTimeout(resolve, 0));

      const loadRef = (
        vi.mocked(loreLoadRepository).mock.calls[0][0] as {
          operation?: string;
        }
      ).operation;
      expect(historyRefs()).toEqual([loadRef]);
      expect(fromOperationRef(loadRef)?.id()).toBe(openedKeys[0]);

      release();
      await run;
    });

    it.each([
      ["ok", { type: "lore/loadRepository/fulfilled" }],
      [
        "error",
        {
          type: "lore/loadRepository/rejected",
          error: { name: "Error", message: "boom" },
        },
      ],
      [
        "cancelled",
        { type: "lore/loadRepository/rejected", error: { name: "AbortError" } },
      ],
    ])(
      "settles %s once, after the history fetch",
      async (outcome, loadAction) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const { storeApi } = withResults({
          load: loadAction,
          history: () =>
            gate.then(() => ({ type: "lore/revisionHistory/fulfilled" })),
        });
        const { metaCallback } = install(storeApi);

        const run = metaCallback()();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled()).toEqual([]);

        release();
        await run;

        expect(settled()).toEqual([
          expect.objectContaining({ operationId: openedKeys[0], outcome }),
        ]);
      }
    );

    it("does not settle a superseded load even when a fetch failed", async () => {
      const { storeApi } = withResults({
        load: { type: "lore/loadRepository/rejected", payload: "superseded" },
        history: () =>
          Promise.resolve({
            type: "lore/revisionHistory/rejected",
            error: { name: "Error", message: "boom" },
          }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();

      expect(settled()).toEqual([]);
    });

    it("settles with error when a history fetch failed", async () => {
      const { storeApi } = withResults({
        history: () =>
          Promise.resolve({
            type: "lore/revisionHistory/rejected",
            error: { name: "Error", message: "boom" },
          }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();

      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "error" }),
      ]);
    });

    it("settles as cancelled when a history fetch was cancelled", async () => {
      const { storeApi } = withResults({
        history: () =>
          Promise.resolve({
            type: "lore/revisionHistory/rejected",
            error: { name: "AbortError" },
          }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();

      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
    });

    it("settles after the load alone when no branch is selected", async () => {
      const { storeApi } = makeStoreApi({
        selectedBranchId: null,
        dispatchImpl: () =>
          Promise.resolve({ type: "lore/loadRepository/fulfilled" }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();

      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(settled()).toEqual([expect.objectContaining({ outcome: "ok" })]);
    });
  });
  describe("refused while another process has the repository open", () => {
    const wouldBlock = { name: "WouldBlockError", message: "busy" };
    const settled = () =>
      recorded.filter((payload) => payload.kind === "operationSettled");

    function withRefusals(refusals: { load: number; history: number }) {
      const remaining = { ...refusals };
      return makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            if (remaining.load > 0) {
              remaining.load--;
              return Promise.resolve({
                type: "lore/loadRepository/rejected",
                error: wouldBlock,
              });
            }
            return Promise.resolve({ type: "lore/loadRepository/fulfilled" });
          }
          if (type === "lore/revisionHistory/mock") {
            if (remaining.history > 0) {
              remaining.history--;
              return Promise.resolve({
                type: "lore/revisionHistory/rejected",
                error: wouldBlock,
              });
            }
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("settles as cancelled, not as an error", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();

      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
    });

    it("retries after the watch debounce, then refreshes", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 0 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS - 1);
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreLoadRepository).toHaveBeenLastCalledWith(
        expect.objectContaining({ noBlock: true })
      );
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled().map((s) => s.outcome)).toEqual(["cancelled", "ok"]);
    });

    it("f1: never activates, neither the first refresh nor a retry", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 0 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      for (const [arg] of vi.mocked(loreLoadRepository).mock.calls) {
        expect(arg).toEqual(expect.objectContaining({ activate: false }));
      }
    });

    it("retries when only the history fetch was refused", async () => {
      const { storeApi } = withRefusals({ load: 0, history: 1 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

      expect(loreRevisionHistory).toHaveBeenCalledTimes(2);
    });

    it("schedules another retry while retries keep being refused", async () => {
      const { storeApi } = withRefusals({ load: 3, history: 0 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);
      expect(loreLoadRepository).toHaveBeenCalledTimes(4);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled().map((s) => s.outcome)).toEqual([
        "cancelled",
        "cancelled",
        "cancelled",
        "ok",
      ]);
    });

    it("stops retrying once a retry fails for another reason", async () => {
      let calls = 0;
      const { storeApi } = makeStoreApi({
        selectedBranchId: null,
        dispatchImpl: () =>
          Promise.resolve({
            type: "lore/loadRepository/rejected",
            error:
              ++calls === 1 ? wouldBlock : { name: "Error", message: "boom" },
          }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("keeps the retry when a signal is dropped as our own write", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      invoke(
        loreFileStage.fulfilled(undefined, "req", {
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          paths: ["/repo/a.txt"],
        })
      );
      await metaCallback()();
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("re-arms a retry that meets an in-app operation", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback } = install(storeApi);
      const stateWith = (isSyncing: boolean) =>
        ({
          branches: { isSwitchingBranch: false, selectedBranchId: "branch-1" },
          revisions: { isCommitting: false, isSyncing },
        }) as unknown as RootState;

      await metaCallback()();
      vi.mocked(storeApi.getState).mockReturnValue(stateWith(true));
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 3);
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);

      vi.mocked(storeApi.getState).mockReturnValue(stateWith(false));
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("defers a signal's refresh while a blocking load is in flight", async () => {
      const { storeApi } = withRefusals({ load: 0, history: 0 });
      const { metaCallback, invoke } = install(storeApi);
      const watcherMeta = { requestId: "watcher", arg: { path: "/repo" } };

      invoke({ type: "lore/loadRepository/pending", meta: watcherMeta });
      await metaCallback()();
      expect(loreLoadRepository).not.toHaveBeenCalled();

      invoke({ type: "lore/loadRepository/rejected", meta: watcherMeta });
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("reports and stops when status fails for real beside a refused history", async () => {
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return Promise.resolve({
              type: "lore/loadRepository/rejected",
              error: { name: "Error", message: "boom" },
            });
          }
          return Promise.resolve({
            type: "lore/revisionHistory/rejected",
            error: wouldBlock,
          });
        },
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "error" }),
      ]);
    });

    it("reports and stops on a real history failure after a refused load", async () => {
      let loads = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return Promise.resolve(
              ++loads === 1
                ? { type: "lore/loadRepository/rejected", error: wouldBlock }
                : { type: "lore/loadRepository/fulfilled" }
            );
          }
          return Promise.resolve({
            type: "lore/revisionHistory/rejected",
            error: { name: "Error", message: "boom" },
          });
        },
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled().map((s) => s.outcome)).toEqual(["cancelled", "error"]);
    });

    it("drops the retry when the repository is closed", async () => {
      const { storeApi } = withRefusals({ load: 5, history: 5 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);
      invoke({ type: "repositories/closed" });
      // Reopened before the retry was due; the close must still end it.
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        id: "repo-1",
        repositoryPath: "/repo",
        isLocalOnly: false,
      } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("drops the retry when another repository is opened", async () => {
      const { storeApi } = withRefusals({ load: 5, history: 5 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        id: "repo-2",
        repositoryPath: "/other",
        isLocalOnly: false,
      } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("retries even right after a completed repo-wide read", async () => {
      const { storeApi } = withRefusals({ load: 0, history: 1 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      invoke(
        loreLoadRepository.fulfilled({} as never, "own-read", {
          path: "/repo",
          statusArgs: { staged: true, checkDirty: true },
        })
      );
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

      expect(loreRevisionHistory).toHaveBeenCalledTimes(2);
    });

    it("retries while a mark-dirty run is in flight", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      invoke(
        loreMarkDirty.pending("md", {
          repositoryPath: "/repo",
          paths: ["/repo/a.txt"],
        })
      );
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("ends the retries when another repository starts loading", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback, invoke } = install(storeApi);
      const switchMeta = { requestId: "switch", arg: { path: "/other" } };

      await metaCallback()();
      invoke({ type: "lore/loadRepository/pending", meta: switchMeta });
      invoke({ type: "lore/loadRepository/rejected", meta: switchMeta });
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("drops a pending retry when the repository route is left", async () => {
      const { storeApi } = withRefusals({ load: 5, history: 5 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      invoke(repositoryRouteExited());
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("f3: ignores signals after route exit until an activating load fulfils", async () => {
      const { storeApi } = withRefusals({ load: 0, history: 0 });
      const { metaCallback, invoke } = install(storeApi);
      // Clears the own-read window a completed repo-wide read opens.
      const pastOwnRead = () =>
        vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 501);

      invoke(repositoryRouteExited());
      await metaCallback()();
      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(recorded).toContainEqual({
        kind: "metaChange",
        outcome: "received",
      });

      invoke(
        loreLoadRepository.fulfilled({} as never, "background", {
          path: "/repo",
          activate: false,
        })
      );
      await pastOwnRead();
      await metaCallback()();
      expect(loreLoadRepository).not.toHaveBeenCalled();

      invoke(
        loreLoadRepository.fulfilled({} as never, "open", { path: "/repo" })
      );
      await pastOwnRead();
      await metaCallback()();
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });

    it("f4: route exit aborts an older refresh after a newer one completed", async () => {
      const abortOlder = vi.fn();
      const abortNewer = vi.fn();
      let releaseOlder!: () => void;
      let loads = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            loads++;
            if (loads === 1) {
              const older = new Promise((resolve) => {
                releaseOlder = () =>
                  resolve({ type: "lore/loadRepository/fulfilled" });
              });
              return Object.assign(older, { abort: abortOlder });
            }
            return Object.assign(
              Promise.resolve({ type: "lore/loadRepository/fulfilled" }),
              { abort: abortNewer }
            );
          }
          if (type === "lore/revisionHistory/mock") {
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback, invoke } = install(storeApi);

      const older = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      await metaCallback()();
      expect(loads).toBe(2);

      invoke(repositoryRouteExited());
      expect(abortOlder).toHaveBeenCalledTimes(1);
      expect(abortNewer).not.toHaveBeenCalled();

      releaseOlder();
      await older;
    });

    it("f5: aborts a retry in flight when the route is left, scheduling none", async () => {
      const abortHistory = vi.fn();
      let settleRetryHistory!: () => void;
      let loads = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return Promise.resolve(
              ++loads === 1
                ? { type: "lore/loadRepository/rejected", error: wouldBlock }
                : { type: "lore/loadRepository/fulfilled" }
            );
          }
          if (type === "lore/revisionHistory/mock") {
            const retryHistory = new Promise((resolve) => {
              settleRetryHistory = () =>
                resolve({
                  type: "lore/revisionHistory/rejected",
                  error: wouldBlock,
                });
            });
            return Object.assign(retryHistory, { abort: abortHistory });
          }
          return undefined;
        },
      });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loads).toBe(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);

      invoke(repositoryRouteExited());
      expect(abortHistory).toHaveBeenCalledTimes(1);
      settleRetryHistory();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loads).toBe(2);
    });

    it("lets only the latest refresh schedule a retry", async () => {
      let releaseOldLoad!: () => void;
      let loadsSoFar = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            loadsSoFar++;
            if (loadsSoFar === 1) {
              return new Promise((resolve) => {
                releaseOldLoad = () =>
                  resolve({
                    type: "lore/loadRepository/rejected",
                    error: wouldBlock,
                  });
              });
            }
            return Promise.resolve({ type: "lore/loadRepository/fulfilled" });
          }
          if (type === "lore/revisionHistory/mock") {
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback } = install(storeApi);

      const older = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      await metaCallback()();
      releaseOldLoad();
      await older;
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
    });

    it("f9: the history read is not dispatched until the status load has settled", async () => {
      let releaseLoad!: () => void;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return new Promise((resolve) => {
              releaseLoad = () =>
                resolve({ type: "lore/loadRepository/fulfilled" });
            });
          }
          if (type === "lore/revisionHistory/mock") {
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback } = install(storeApi);

      const run = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(loreRevisionHistory).not.toHaveBeenCalled();

      releaseLoad();
      await run;
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled()).toEqual([expect.objectContaining({ outcome: "ok" })]);
    });

    it("f9: a refused load dispatches no history read and retries once", async () => {
      setLocalOnly();
      const { storeApi } = withRefusals({ load: 1, history: 0 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(markBranchRevisionsStale).not.toHaveBeenCalled();
      expect(pruneStaleBranchRevisions).not.toHaveBeenCalled();
      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled().map((s) => s.outcome)).toEqual(["cancelled", "ok"]);
    });

    it("f9: a route exit while the load runs dispatches no history read", async () => {
      const abortLoad = vi.fn();
      let releaseLoad!: () => void;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            const load = new Promise((resolve) => {
              releaseLoad = () =>
                resolve({ type: "lore/loadRepository/fulfilled" });
            });
            return Object.assign(load, { abort: abortLoad });
          }
          if (type === "lore/revisionHistory/mock") {
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback, invoke } = install(storeApi);

      const run = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      invoke(repositoryRouteExited());
      expect(abortLoad).toHaveBeenCalledTimes(1);

      releaseLoad();
      await run;
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
    });

    it("f10: an in-app operation that starts while the load runs defers the history read", async () => {
      let releaseLoad!: () => void;
      let loads = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            if (++loads === 1) {
              return new Promise((resolve) => {
                releaseLoad = () =>
                  resolve({ type: "lore/loadRepository/fulfilled" });
              });
            }
            return Promise.resolve({ type: "lore/loadRepository/fulfilled" });
          }
          if (type === "lore/revisionHistory/mock") {
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback } = install(storeApi);
      const stateWith = (isSwitchingBranch: boolean) =>
        ({
          branches: { isSwitchingBranch, selectedBranchId: "branch-1" },
          revisions: { isCommitting: false, isSyncing: false },
        }) as unknown as RootState;

      const run = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      vi.mocked(storeApi.getState).mockReturnValue(stateWith(true));
      releaseLoad();
      await run;

      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(recorded).toContainEqual({
        kind: "metaChange",
        outcome: "droppedInFlight",
      });
      expect(settled()).toEqual([
        expect.objectContaining({ outcome: "cancelled" }),
      ]);
      expect(vi.getTimerCount()).toBe(1);

      vi.mocked(storeApi.getState).mockReturnValue(stateWith(false));
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      expect(settled().map((s) => s.outcome)).toEqual(["cancelled", "ok"]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("f11: a superseded refresh whose history read is refused schedules no retry", async () => {
      let refuseOlderHistory!: () => void;
      let histories = 0;
      const { storeApi } = makeStoreApi({
        dispatchImpl: (action) => {
          const type = (action as { type?: string })?.type;
          if (type === "lore/loadRepository/mock") {
            return Promise.resolve({ type: "lore/loadRepository/fulfilled" });
          }
          if (type === "lore/revisionHistory/mock") {
            if (++histories === 1) {
              return new Promise((resolve) => {
                refuseOlderHistory = () =>
                  resolve({
                    type: "lore/revisionHistory/rejected",
                    error: wouldBlock,
                  });
              });
            }
            return Promise.resolve({ type: "lore/revisionHistory/fulfilled" });
          }
          return undefined;
        },
      });
      const { metaCallback } = install(storeApi);

      const older = metaCallback()();
      await vi.advanceTimersByTimeAsync(0);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(1);
      await metaCallback()();
      refuseOlderHistory();
      await older;
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
      expect(settled().map((s) => s.outcome)).toEqual(["ok", "cancelled"]);
    });

    it("f11: retries while only history is refused, stopping once it is let through", async () => {
      const { storeApi } = withRefusals({ load: 0, history: 3 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 10);

      expect(loreLoadRepository).toHaveBeenCalledTimes(4);
      expect(loreRevisionHistory).toHaveBeenCalledTimes(4);
      expect(settled().map((s) => s.outcome)).toEqual([
        "cancelled",
        "cancelled",
        "cancelled",
        "ok",
      ]);
    });

    it("is not held by another noBlock refresh", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 1 });
      const { metaCallback, invoke } = install(storeApi);

      await metaCallback()();
      invoke({
        type: "lore/loadRepository/pending",
        meta: { requestId: "nb", arg: { path: "/repo", noBlock: true } },
      });
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("drops a pending retry when a new signal arrives", async () => {
      const { storeApi } = withRefusals({ load: 1, history: 0 });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await metaCallback()();
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);
      expect(loreLoadRepository).toHaveBeenCalledTimes(2);
    });

    it("does not retry a refresh that failed for another reason", async () => {
      const { storeApi } = makeStoreApi({
        dispatchImpl: () =>
          Promise.resolve({
            type: "lore/loadRepository/rejected",
            error: { name: "Error", message: "boom" },
          }),
      });
      const { metaCallback } = install(storeApi);

      await metaCallback()();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS * 5);

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
    });
  });
  describe("repository restored from saved state", () => {
    it("sends no Lore call for it before this session loads a repository", async () => {
      const { storeApi, dispatch } = makeStoreApi();
      const { metaCallback } = install(storeApi, { loaded: false });

      await metaCallback()();

      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a rejected load",
        {
          type: "lore/loadRepository/rejected",
          meta: { requestId: "session-load", arg: {} },
        },
      ],
      [
        "a load that does not activate",
        {
          type: "lore/loadRepository/fulfilled",
          meta: {
            requestId: "session-load",
            arg: { activate: false, statusArgs: { paths: ["x"] } },
          },
        },
      ],
    ])("still sends no Lore call for it after %s", async (_name, action) => {
      const { storeApi, dispatch } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi, { loaded: false });
      invoke(action);

      await metaCallback()();

      expect(loreLoadRepository).not.toHaveBeenCalled();
      expect(loreRevisionHistory).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("refreshes the opened repository once it is loaded", async () => {
      const { storeApi } = makeStoreApi();
      const { metaCallback, invoke } = install(storeApi, { loaded: false });
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
        id: "repo-b",
        repositoryPath: "/repo-b",
        isLocalOnly: false,
      } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);
      invoke(loadedAction);

      await metaCallback()();

      expect(loreLoadRepository).toHaveBeenCalledTimes(1);
      expect(loreLoadRepository).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/repo-b" })
      );
    });
  });
});
