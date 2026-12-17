// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The FAILED-toast path must not fire for cancelled invokes. Branch/revision
// reads are cancellable since F3, so a branch switch rejects its superseded
// reads with an AbortError — gating the exemption to clone/scan made every
// switch flash a red "Aborted" failure toast and, 5s later, a warning banner.
// Found by driving the built app; pinned here.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { beforeEach, describe, expect, it, vi } from "vitest";

import backgroundProcessesReducer, {
  ProcessStatus,
} from "../../slices/backgroundProcessesSlice";
import {
  backgroundProcessesMiddleware,
  DEFERRED_ROW_DELAY_MS,
  ROW_LINGER_MS,
} from "../backgroundProcessesMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

const setup = () => {
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: vi.fn(
      () => ({ backgroundProcesses: { processes: [] } }) as unknown as RootState
    ),
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const invoke = backgroundProcessesMiddleware(storeApi)(vi.fn((a) => a));
  return { dispatch, invoke };
};

const rejected = (
  type: string,
  error: { name?: string; message?: string },
  requestId = "req-1"
) => ({
  type: `${type}/rejected`,
  meta: { requestId, arg: { showProgress: true } },
  error,
});

const dispatchedBanners = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls
    .map(([action]) => action)
    .filter((action) => action?.type?.includes("addAlertBanner"));

const dispatchedFailures = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls
    .map(([action]) => action)
    .filter(
      (action) =>
        action?.type?.includes("addBackgroundProcess") &&
        action.payload?.status === ProcessStatus.FAILED
    );

beforeEach(() => {
  vi.useFakeTimers();
});

describe("backgroundProcessesMiddleware — cancelled invokes", () => {
  // Every cancellable read that shows progress, plus the original two.
  const cancellable = [
    "lore/revisionHistory",
    "lore/branchList",
    "lore/repositoryScan",
    "lore/repositoryClone",
    "lore/loadRepository",
  ];

  it.each(cancellable)(
    "shows no FAILED state and no banner for a cancelled %s",
    async (type) => {
      const { dispatch, invoke } = setup();

      await invoke(rejected(type, { name: "AbortError", message: "Aborted" }));
      vi.runAllTimers();

      expect(dispatchedFailures(dispatch)).toEqual([]);
      expect(dispatchedBanners(dispatch)).toEqual([]);
    }
  );

  it("still surfaces a genuine failure as FAILED", async () => {
    const { dispatch, invoke } = setup();

    await invoke(
      rejected("lore/revisionHistory", {
        name: "Error",
        message: "connection refused",
      })
    );

    const failures = dispatchedFailures(dispatch);
    expect(failures).toHaveLength(1);
    expect(failures[0].payload.errorMessage).toBe("connection refused");
  });

  // Writes are structurally uncancellable: an AbortError on one means the
  // client gave up while the SDK kept running the write, which must surface
  // loudly rather than pass as a benign cancellation.
  it.each(["lore/revisionCommit", "lore/fileStage", "lore/branchMerge"])(
    "surfaces an aborted write %s as FAILED, not cancelled",
    async (type) => {
      const { dispatch, invoke } = setup();

      await invoke(rejected(type, { name: "AbortError", message: "Aborted" }));

      const failures = dispatchedFailures(dispatch);
      expect(failures).toHaveLength(1);
    }
  );
});

describe("backgroundProcessesMiddleware — duplicate dispatches", () => {
  // Two components dispatching the same read in one tick (the Branches tab and
  // the header's branch switcher) fail together with the same error. One shared
  // banner id lets the slice collapse them into a single warning.
  it("gives duplicate failures of the same operation one banner id", async () => {
    const { dispatch, invoke } = setup();
    const error = { name: "Error", message: "connection refused" };

    await invoke(rejected("lore/branchList", error, "req-1"));
    await invoke(rejected("lore/branchList", error, "req-2"));
    vi.runAllTimers();

    const bannerIds = dispatchedBanners(dispatch).map(
      (action) => action.payload.id
    );
    expect(bannerIds).toHaveLength(2);
    expect(new Set(bannerIds).size).toBe(1);
    expect(bannerIds[0]).not.toBe("req-1");
  });
});

describe("backgroundProcessesMiddleware — clone rows", () => {
  const cloneAction = (phase: string, arg: Record<string, unknown>) => ({
    type: `lore/repositoryClone/${phase}`,
    meta: { requestId: "req-1", arg: { showProgress: true, ...arg } },
    ...(phase === "rejected"
      ? { error: { name: "Error", message: "permission denied" } }
      : {}),
  });

  const addedRows = (dispatch: ReturnType<typeof vi.fn>) =>
    dispatch.mock.calls
      .map(([action]) => action)
      .filter((action) => action?.type?.includes("addBackgroundProcess"))
      .map((action) => action.payload);

  it("adds one running progress row named for the repository, starting at finding files", async () => {
    const { dispatch, invoke } = setup();

    await invoke(cloneAction("pending", { repositoryName: "org/my-repo" }));

    expect(addedRows(dispatch)).toEqual([
      expect.objectContaining({
        id: "req-1",
        status: ProcessStatus.RUNNING,
        messageKey: "clone.toast.cloningRepository",
        messageParams: { repositoryName: "org/my-repo" },
        progress: { phase: "discovering" },
      }),
    ]);
  });

  it("names the repository on the failed row so concurrent clones can be told apart", async () => {
    const { dispatch, invoke } = setup();

    await invoke(cloneAction("pending", { repositoryName: "org/my-repo" }));
    await invoke(cloneAction("rejected", { repositoryName: "org/my-repo" }));

    expect(addedRows(dispatch).at(-1)).toEqual(
      expect.objectContaining({
        status: ProcessStatus.FAILED,
        messageKey: "clone.toast.cloningRepository",
        messageParams: { repositoryName: "org/my-repo" },
        errorMessage: "permission denied",
      })
    );
  });

  it("falls back to the generic label without a repository name", async () => {
    const { dispatch, invoke } = setup();

    await invoke(cloneAction("rejected", {}));

    const [row] = addedRows(dispatch);
    expect(row.messageKey).toBe("clone.toast.cloning");
    expect(row.messageParams).toBeUndefined();
  });
});

describe("backgroundProcessesMiddleware — running rows", () => {
  it("f26887-2: stamps a running row with its start, so the toast can show elapsed time", async () => {
    vi.setSystemTime(1_700_000_000_000);
    const { dispatch, invoke } = setup();

    await invoke({
      type: "lore/branchPush/pending",
      meta: { requestId: "req-1", arg: { showProgress: true } },
    });

    const row = dispatch.mock.calls
      .map(([action]) => action)
      .find((action) =>
        action?.type?.includes("addBackgroundProcess")
      )?.payload;
    expect(row.startedAt).toBe(1_700_000_000_000);
  });
});

describe("backgroundProcessesMiddleware — deferred rows", () => {
  const action = (
    type: string,
    phase: "pending" | "fulfilled" | "rejected",
    arg: Record<string, unknown>,
    requestId = "req-1"
  ) => ({
    type: `${type}/${phase}`,
    meta: { requestId, arg },
    ...(phase === "rejected"
      ? { error: { name: "Error", message: "boom" } }
      : {}),
  });

  const dispatchedOf = (dispatch: ReturnType<typeof vi.fn>, name: string) =>
    dispatch.mock.calls
      .map(([dispatched]) => dispatched)
      .filter((dispatched) => dispatched?.type?.includes(name));

  const deferred = { showDeferredProgress: true };

  it("adds a hidden row and reveals it once the delay has passed", async () => {
    const { dispatch, invoke } = setup();

    await invoke(action("lore/revisionHistory", "pending", deferred));

    expect(
      dispatchedOf(dispatch, "addBackgroundProcess")[0].payload
    ).toMatchObject({ isDeferred: true });
    vi.advanceTimersByTime(DEFERRED_ROW_DELAY_MS - 1);
    expect(dispatchedOf(dispatch, "revealBackgroundProcess")).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(
      dispatchedOf(dispatch, "revealBackgroundProcess").map((a) => a.payload)
    ).toEqual([{ id: "req-1" }]);
  });

  it("never reveals a row whose operation finished within the delay", async () => {
    const { dispatch, invoke } = setup();

    await invoke(action("lore/revisionHistory", "pending", deferred));
    await invoke(action("lore/revisionHistory", "fulfilled", deferred));
    vi.runAllTimers();

    expect(dispatchedOf(dispatch, "revealBackgroundProcess")).toEqual([]);
    expect(dispatchedOf(dispatch, "removeBackgroundProcess")).toHaveLength(1);
  });

  // Deferred reads ran with no toast before, and their callers handle the
  // failure; a new FAILED row and banner would be new error noise.
  it("settles a failed deferred request silently", async () => {
    const { dispatch, invoke } = setup();

    await invoke(action("lore/revisionHistory", "pending", deferred));
    await invoke(action("lore/revisionHistory", "rejected", deferred));
    vi.runAllTimers();

    expect(dispatchedFailures(dispatch)).toEqual([]);
    expect(dispatchedBanners(dispatch)).toEqual([]);
    expect(dispatchedOf(dispatch, "revealBackgroundProcess")).toEqual([]);
  });

  it("shows a showProgress row right away, even with the deferred flag", async () => {
    const { dispatch, invoke } = setup();

    await invoke(
      action("lore/revisionHistory", "pending", {
        showProgress: true,
        showDeferredProgress: true,
      })
    );

    const row = dispatchedOf(dispatch, "addBackgroundProcess")[0].payload;
    expect(row.isDeferred).toBeUndefined();
  });

  it("adds no row for a request asking for neither", async () => {
    const { dispatch, invoke } = setup();

    await invoke(action("lore/revisionHistory", "pending", {}));

    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    "lore/revisionCommit",
    "lore/branchPush",
    "lore/branchMerge",
    "lore/branchMergeAbort",
    "lore/fileReset",
  ])("marks a %s row as reporting its own progress, unseeded", async (type) => {
    const { dispatch, invoke } = setup();

    await invoke(action(type, "pending", { showProgress: true }));

    const row = dispatchedOf(dispatch, "addBackgroundProcess")[0].payload;
    expect(row.reportsProgress).toBe(true);
    expect(row.progress).toBeUndefined();
  });
});

describe("backgroundProcessesMiddleware — lingering revisions rows", () => {
  // A real store, so the middleware can see which row a request settles.
  const makeStore = () =>
    configureStore({
      reducer: { backgroundProcesses: backgroundProcessesReducer },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(
          backgroundProcessesMiddleware
        ),
    });

  const thunkAction = (
    type: string,
    phase: "pending" | "fulfilled",
    requestId: string
  ) => ({
    type: `${type}/${phase}`,
    meta: { requestId, arg: { showProgress: true } },
  });

  it("keeps a settled revisions row for ROW_LINGER_MS, then drops it", () => {
    const store = makeStore();
    store.dispatch(thunkAction("lore/revisionHistory", "pending", "req-1"));
    store.dispatch(thunkAction("lore/revisionHistory", "fulfilled", "req-1"));

    expect(store.getState().backgroundProcesses.processes).toHaveLength(1);
    vi.advanceTimersByTime(ROW_LINGER_MS);
    expect(store.getState().backgroundProcesses.processes).toEqual([]);
  });

  // The row lingers, is picked up, and lingers again; the first timer must
  // not cut the second linger short.
  it("restarts the linger when a picked-up row settles again", () => {
    const store = makeStore();
    store.dispatch(thunkAction("lore/revisionHistory", "pending", "req-1"));
    store.dispatch(thunkAction("lore/revisionHistory", "fulfilled", "req-1"));
    vi.advanceTimersByTime(ROW_LINGER_MS - 100);
    store.dispatch(thunkAction("lore/revisionHistory", "pending", "req-2"));
    store.dispatch(thunkAction("lore/revisionHistory", "fulfilled", "req-2"));

    vi.advanceTimersByTime(200);
    expect(store.getState().backgroundProcesses.processes).toHaveLength(1);
    vi.advanceTimersByTime(ROW_LINGER_MS);
    expect(store.getState().backgroundProcesses.processes).toEqual([]);
  });

  it("does not linger other operations", () => {
    const store = makeStore();
    store.dispatch(thunkAction("lore/branchList", "pending", "req-1"));
    store.dispatch(thunkAction("lore/branchList", "fulfilled", "req-1"));

    expect(store.getState().backgroundProcesses.processes).toEqual([]);
  });
});

describe("backgroundProcessesMiddleware — local changes dialog suppression", () => {
  it("skips FAILED toast and warning banner when localChangesDialog is pending", async () => {
    const dispatch = vi.fn();
    const storeApi = {
      dispatch,
      getState: vi.fn(
        () =>
          ({
            backgroundProcesses: { processes: [] },
            localChangesDialog: { pending: { blockingPaths: ["a.txt"] } },
          }) as unknown as RootState
      ),
    } as unknown as MiddlewareAPI<AppDispatch, RootState>;
    const invoke = backgroundProcessesMiddleware(storeApi)(vi.fn((a) => a));

    await invoke(
      rejected("lore/revisionSync", {
        name: "Error",
        message: "Local modifications prevent synchronization",
      })
    );
    vi.runAllTimers();

    expect(dispatchedFailures(dispatch)).toEqual([]);
    expect(dispatchedBanners(dispatch)).toEqual([]);
  });

  it("still surfaces local-modifications error when no dialog is pending", async () => {
    const { dispatch, invoke } = setup();

    await invoke(
      rejected("lore/revisionSync", {
        name: "Error",
        message: "Local modifications prevent synchronization",
      })
    );
    vi.runAllTimers();

    expect(dispatchedFailures(dispatch)).toHaveLength(1);
    expect(dispatchedBanners(dispatch)).toHaveLength(1);
  });
});
