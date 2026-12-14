// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Unit tests for the revisions cohort batcher
// (src/renderer/src/plugins/domains/revisionsCohortBatcher.ts).
// Exercises cohort coalescing, the result window, equal-timestamp boundary,
// abort/cancel, and per-branch dedup.

import { configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreLoadRepository } from "../../state/actions/loreLoadRepository";
import branchesReducer from "../../state/slices/branchesSlice";
import repositoriesReducer, {
  removeRepository,
} from "../../state/slices/repositoriesSlice";
import revisionsReducer, {
  loreRevisionHistoryEntries,
} from "../../state/slices/revisionsSlice";
import usersReducer from "../../state/slices/usersSlice";
import {
  __resetReadScopesForTests,
  closeReadScope,
  openReadScope,
} from "../../utils/loreReadCancellation";
import {
  __resetRepositoryWritesForTests,
  beginRepositoryWrite,
  REPOSITORY_WRITE_INACTIVITY_MS,
} from "../../utils/repositoryWrites";

import type {
  CohortBatcherDeps,
  RevisionsCohortBatcher,
} from "../domains/revisionsCohortBatcher";
import type { Revision } from "@lore-vcs/desktop-plugins-sdk";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type * as ReduxToolkit from "@reduxjs/toolkit";

// ---------------------------------------------------------------------------
// Thunk mock — prevent IPC round-trips; record dispatch args
// ---------------------------------------------------------------------------

// revisionHistoryImpl is the per-test fetch body: resolve (optionally
// dispatching streamed entries) or reject. Defaults in beforeEach.
const { revisionHistorySpy, revisionHistoryImpl } = vi.hoisted(() => ({
  revisionHistorySpy: vi.fn(),
  revisionHistoryImpl: vi.fn(),
}));

vi.mock("../../state/actions/loreRevisionHistory", async () => {
  // The REAL createAsyncThunk, so dispatch() returns a thunk promise with
  // .unwrap() and a failing fetch surfaces as a rejected action rather than
  // a raw throw — a hand-rolled vi.fn masks the missing-unwrap bug.
  const { createAsyncThunk } =
    await vi.importActual<typeof ReduxToolkit>("@reduxjs/toolkit");

  const thunk = createAsyncThunk(
    "lore/revisionHistory",
    async (args: unknown) => {
      revisionHistorySpy(args);
      return (await revisionHistoryImpl(args)) as { stoppedAtCache: boolean };
    }
  );

  // Neuter the lifecycle matchers so the test store's slices don't react to
  // pending/fulfilled/rejected. Safe: createAsyncThunk dispatches through
  // closed-over action creators, not these exported properties.
  const neverMatch = () => false;
  Object.assign(thunk, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreRevisionHistory: thunk, DEFAULT_REVISIONS_LIST: 25 };
});

// Import the batcher AFTER mocks are installed.
const {
  HISTORY_WALK_CONCURRENCY,
  HISTORY_WALK_INACTIVITY_TIMEOUT_MS,
  HISTORY_WALK_LOCK_WINDOW_MS,
  HISTORY_WALK_LOCK_YIELD_MS,
  HISTORY_WALK_PROGRESS_POLL_MS,
  createRevisionsCohortBatcher,
} = await import("../domains/revisionsCohortBatcher");
const QUEUED = HISTORY_WALK_CONCURRENCY * 3;

// ---------------------------------------------------------------------------
// Store factory + helpers
// ---------------------------------------------------------------------------

const REPO_ID = "repo-1";
const REPO_PATH = "/tmp/repo-1";

function makeStore() {
  return configureStore({
    reducer: {
      repositories: repositoriesReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
    },
    middleware: (gdm) => gdm({ serializableCheck: false }),
    enhancers: (gde) => gde({ autoBatch: false }),
  });
}

type Store = ReturnType<typeof makeStore>;

function seedRepository(store: Store): void {
  store.dispatch(
    loreLoadRepository.fulfilled(
      {
        id: REPO_ID,
        repositoryPath: REPO_PATH,
        repositoryName: "repo-1",
        orgName: null,
        serverUrl: null,
        statusRevision: {
          branch: "",
          revision: "abc123",
        } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[0]["statusRevision"],
        statusFiles: [],
      } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
      "req-1",
      { path: REPO_PATH } as unknown as Parameters<
        typeof loreLoadRepository.fulfilled
      >[2]
    )
  );
}

// Seed a branch entry into the branches slice so the batcher can resolve
// the tip hash. Creates a new store with the branch entry pre-loaded,
// then replays the repository seed into it.
function makeStoreWithBranches(
  branches: Array<{
    branchId: string;
    latest: string;
    location?: "local" | "remote";
  }>
): Store {
  const branchList: Record<
    string,
    {
      local: Record<string, unknown>;
      remote: Record<string, unknown>;
      isListingBranches: boolean;
    }
  > = {};
  branchList[REPO_ID] = {
    local: {},
    remote: {},
    isListingBranches: false,
  };
  for (const b of branches) {
    const loc = b.location ?? "local";
    branchList[REPO_ID][loc][b.branchId] = {
      id: b.branchId,
      name: b.branchId,
      category: "",
      latest: b.latest,
      location: loc === "local" ? 0 : 1,
      stack: [],
      creator: "tester",
      created: 0,
      isCurrent: false,
      archived: false,
    };
  }
  return configureStore({
    reducer: {
      repositories: repositoriesReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
    },
    preloadedState: {
      branches: {
        path: null,
        list: branchList as ReturnType<typeof branchesReducer>["list"],
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      },
    },
    middleware: (gdm) => gdm({ serializableCheck: false }),
    enhancers: (gde) => gde({ autoBatch: false }),
  });
}

function dispatchRevisionEntry(
  store: Store,
  branch: string,
  revision: string,
  title = "msg",
  revisionNumber = 1,
  timestamp = 1700000000000,
  parent: [string, string] = ["", ""]
): void {
  const event: Partial<LoreRevisionHistoryEntryEventData> = {
    revision,
    revisionNumber,
    parent,
  } as unknown as LoreRevisionHistoryEntryEventData;
  store.dispatch(
    loreRevisionHistoryEntries({
      entries: [
        {
          event,
          metadata: {
            repositoryId: REPO_ID,
            branch,
            timestamp,
            title,
            message: title,
            "committed-by": "tester",
            "created-by": "tester",
            "reviewed-by": "",
            "merged-by": "",
            "change-request": "",
            "status-checks": "",
          },
        },
      ],
    } as unknown as Parameters<typeof loreRevisionHistoryEntries>[0])
  );
}

function identity(r: Revision): Revision {
  return r;
}

function makeDeps(store: Store): CohortBatcherDeps {
  return {
    dispatch: store.dispatch as CohortBatcherDeps["dispatch"],
    getState: store.getState as CohortBatcherDeps["getState"],
    getRepo: () => {
      const state = store.getState();
      const repo =
        state.repositories.list[state.repositories.lastLoadedRepositoryHash];
      if (!repo?.id || !repo?.repositoryPath) return null;
      return { id: repo.id, repositoryPath: repo.repositoryPath };
    },
    projectRevision: identity,
    log: { warn: vi.fn() },
  };
}

// Wrap deps.dispatch so the thunk promise's real `.abort()` is still called
// but also recorded. Keeps the real createAsyncThunk semantics the mock above
// deliberately preserves — a fake thenable would mask them.
function makeDepsWithAbortSpy(target: Store): {
  deps: CohortBatcherDeps;
  abortSpy: ReturnType<typeof vi.fn>;
} {
  const abortSpy = vi.fn();
  const base = makeDeps(target);
  const dispatch = ((action: unknown) => {
    const result = (base.dispatch as unknown as (a: unknown) => unknown)(
      action
    );
    const thunk = result as { abort?: (reason?: string) => void };
    if (typeof thunk.abort === "function") {
      const realAbort = thunk.abort.bind(thunk);
      thunk.abort = (reason?: string) => {
        abortSpy(reason);
        realAbort(reason);
      };
    }
    return result;
  }) as unknown as CohortBatcherDeps["dispatch"];
  return { deps: { ...base, dispatch }, abortSpy };
}

// Hold the fetch in flight so an abort lands after dispatch, not before the
// microtask flush (which the request-level short-circuit would swallow).
function holdFetchInFlight(): () => void {
  let release: () => void = () => {};
  const inFlight = new Promise<{ stoppedAtCache: boolean }>((resolve) => {
    release = () => resolve({ stoppedAtCache: false });
  });
  revisionHistoryImpl.mockImplementation(() => inFlight);
  return release;
}

// Drain the microtask flush + dispatch so the abort listeners are attached.
function afterDispatch(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Make the fetch reject for one branch only; every other branch resolves.
function failBranch(branchId: string, message: string): void {
  revisionHistoryImpl.mockImplementation((args: { branch?: string }) =>
    args.branch === branchId
      ? Promise.reject(new Error(message))
      : Promise.resolve({ stoppedAtCache: false })
  );
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let batcher: RevisionsCohortBatcher;
let store: Store;

beforeEach(() => {
  revisionHistorySpy.mockClear();
  revisionHistoryImpl.mockReset();
  revisionHistoryImpl.mockResolvedValue({ stoppedAtCache: false });
  store = makeStore();
  seedRepository(store);
});

afterEach(() => {
  batcher?.dispose();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("revisionsCohortBatcher — cohort coalescing", () => {
  it("N same-tick calls with identical opts produce exactly ONE fetch per unique branch", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // Pre-seed revisions so the batcher has data to return.
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);
    dispatchRevisionEntry(store, "b2", "rev-2", "msg", 1, 1700000001000);

    // Enqueue 4 requests in the same tick: 2 for b1, 2 for b2, same opts.
    const p1 = batcher.request("b1", { length: 25 });
    const p2 = batcher.request("b1", { length: 25 });
    const p3 = batcher.request("b2", { length: 25 });
    const p4 = batcher.request("b2", { length: 25 });

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    // All resolve with correct branchId.
    expect(r1.branchId).toBe("b1");
    expect(r2.branchId).toBe("b1");
    expect(r3.branchId).toBe("b2");
    expect(r4.branchId).toBe("b2");

    // Only 2 fetches (one per unique branch), not 4.
    expect(revisionHistorySpy).toHaveBeenCalledTimes(2);
  });

  it("distinct opts produce separate cohorts with separate fetches", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    // Same branch, different opts → different cohorts.
    const p1 = batcher.request("b1", { length: 25 });
    const p2 = batcher.request("b1", { length: 50 });

    await Promise.all([p1, p2]);

    // 2 fetches — one per cohort.
    expect(revisionHistorySpy).toHaveBeenCalledTimes(2);
  });

  it("date difference produces separate cohorts", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const p1 = batcher.request("b1", { length: 25, date: 1700000000000 });
    const p2 = batcher.request("b1", { length: 25, date: 1600000000000 });

    await Promise.all([p1, p2]);

    expect(revisionHistorySpy).toHaveBeenCalledTimes(2);
  });

  it("revision difference produces separate cohorts", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const p1 = batcher.request("b1", { length: 25, revision: "rev-a" });
    const p2 = batcher.request("b1", { length: 25, revision: "rev-b" });

    await Promise.all([p1, p2]);

    expect(revisionHistorySpy).toHaveBeenCalledTimes(2);
  });
});

describe("revisionsCohortBatcher — result window", () => {
  // Warm-slice helper: the persisted slice already holds `count` revisions
  // before the request, as it would after several sessions of paging.
  function seedWarmSlice(count: number, baseTs = 1700000000000): void {
    for (let i = 0; i < count; i++) {
      dispatchRevisionEntry(
        store,
        "b1",
        `rev-${i}`,
        "msg",
        count - i,
        baseTs - i * 1000
      );
    }
  }

  it("warm slice longer than `length` returns exactly the newest `length` entries", async () => {
    seedWarmSlice(60);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", { length: 50 });

    // Not all 60 persisted entries — only the requested window.
    expect(result.revisions).toHaveLength(50);
    // Newest first, contiguous from the head of the slice.
    expect(result.revisions.map((r) => r.revision)).toEqual(
      Array.from({ length: 50 }, (_, i) => `rev-${i}`)
    );
  });

  it("date window keeps only ts >= date and is NOT capped by length", async () => {
    // 10 entries, ts 1700000000000 down to 1700000000000 - 9000.
    seedWarmSlice(10);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // Floor 4 steps down → rev-0..rev-4 qualify (5 entries) despite length=2.
    const floor = 1700000000000 - 4000;
    const result = await batcher.request("b1", { length: 2, date: floor });

    expect(result.revisions).toHaveLength(5);
    expect(result.revisions.map((r) => r.revision)).toEqual([
      "rev-0",
      "rev-1",
      "rev-2",
      "rev-3",
      "rev-4",
    ]);
    for (const rev of result.revisions) {
      expect(rev.metadata.timestamp).toBeGreaterThanOrEqual(floor);
    }
  });

  it("omitted length caps the window at DEFAULT_REVISIONS_LIST", async () => {
    const { DEFAULT_REVISIONS_LIST: DEFAULT_LIMIT } =
      await import("../../state/actions/loreRevisionHistory");

    seedWarmSlice(DEFAULT_LIMIT + 17);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", {});

    expect(result.revisions).toHaveLength(DEFAULT_LIMIT);
  });

  it("entries with a non-numeric timestamp survive the date window", async () => {
    dispatchRevisionEntry(store, "b1", "rev-2", "msg", 2, 1700000002000);
    // A malformed/legacy entry: the timestamp is a string, not a number.
    // Keeping it is deliberate — windowing must never silently drop data.
    // Note the value would fall BELOW the floor if it were coerced, so this
    // only passes because the guard skips non-numeric timestamps outright.
    dispatchRevisionEntry(
      store,
      "b1",
      "rev-bad",
      "msg",
      1,
      "1700000001000" as unknown as number
    );

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", {
      length: 25,
      date: 1700000002000,
    });

    expect(result.revisions.map((r) => r.revision)).toEqual([
      "rev-2",
      "rev-bad",
    ]);
  });

  it("revision window starts at the anchor hash, capped at the length", async () => {
    // rev-0 (newest) .. rev-9 (oldest), revisionNumber 10..1.
    seedWarmSlice(10);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", {
      length: 3,
      revision: "rev-4",
    });

    expect(result.revisions.map((r) => r.revision)).toEqual([
      "rev-4",
      "rev-5",
      "rev-6",
    ]);
  });

  it("revision window still applies the date floor, uncapped", async () => {
    seedWarmSlice(10);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // From rev-2 downward, floor at rev-6's ts → rev-2..rev-6 (5), length 2.
    const result = await batcher.request("b1", {
      length: 2,
      revision: "rev-2",
      date: 1700000000000 - 6000,
    });

    expect(result.revisions.map((r) => r.revision)).toEqual([
      "rev-2",
      "rev-3",
      "rev-4",
      "rev-5",
      "rev-6",
    ]);
  });

  it("an unknown revision hash falls back to the tip-anchored window", async () => {
    seedWarmSlice(10);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", {
      length: 2,
      revision: "not-in-slice",
    });

    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-0", "rev-1"]);
  });

  it("the fail-soft path returns a windowed result too", async () => {
    failBranch("b1", "corrupt ancestor");

    seedWarmSlice(40);

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const result = await batcher.request("b1", { length: 10 });

    expect(result.revisions).toHaveLength(10);
  });
});

describe("revisionsCohortBatcher — equal-timestamp boundary", () => {
  it("revisions sharing the boundary timestamp are not skipped", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // Two revisions with the SAME timestamp.
    dispatchRevisionEntry(store, "b1", "rev-2", "msg", 2, 1700000000000);
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    // First fetch: unanchored.
    const result = await batcher.request("b1", { length: 25 });

    // Both revisions should be present (not deduplicated by timestamp).
    expect(result.revisions.length).toBe(2);
    const hashes = result.revisions.map((r) => r.revision);
    expect(hashes).toContain("rev-1");
    expect(hashes).toContain("rev-2");
  });

  it("date is an inclusive floor — revisions at the boundary are kept", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // Revision at exactly the boundary timestamp.
    dispatchRevisionEntry(store, "b1", "rev-2", "msg", 2, 1700000002000);
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000001000);

    // The SDK stops the walk at revisions created BEFORE `date`, so the
    // window is ts >= date and rev-1 (ts=1700000001000) falls outside it.
    const result = await batcher.request("b1", {
      length: 25,
      date: 1700000002000,
    });

    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-2"]);
  });
});

describe("revisionsCohortBatcher — cancel / abort", () => {
  it("cancel mid-flight aborts and rejects with AbortError", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const ac = new AbortController();

    const promise = batcher.request("b1", { length: 25 }, ac.signal);

    // Abort before the microtask flush.
    ac.abort();

    await expect(promise).rejects.toThrow();
    try {
      await promise;
    } catch (err) {
      expect((err as Error).name).toBe("AbortError");
    }
  });

  it("pre-aborted signal rejects immediately", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const ac = new AbortController();
    ac.abort();

    await expect(
      batcher.request("b1", { length: 25 }, ac.signal)
    ).rejects.toThrow();
  });

  it("abort after flush but before resolve stops emissions", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);
    dispatchRevisionEntry(store, "b2", "rev-2", "msg", 1, 1700000001000);

    const ac = new AbortController();

    // Request two branches.
    const p1 = batcher.request("b1", { length: 25 }, ac.signal);
    const p2 = batcher.request("b2", { length: 25 }, ac.signal);

    // Abort immediately — before the microtask flush.
    ac.abort();

    // Both should reject.
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
  });
});

describe("revisionsCohortBatcher — abort forwarding to the thunk", () => {
  it("aborting the only request for a branch aborts the in-flight thunk exactly once", async () => {
    const release = holdFetchInFlight();
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    const ac = new AbortController();
    const promise = batcher.request("b1", { length: 25 }, ac.signal);
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);

    ac.abort();

    await expect(promise).rejects.toThrow();
    expect(abortSpy).toHaveBeenCalledTimes(1);
    release();
  });

  it("aborting ONE of two requests for a branch does not abort the shared thunk; aborting both does", async () => {
    const release = holdFetchInFlight();
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    const first = new AbortController();
    const second = new AbortController();
    const p1 = batcher.request("b1", { length: 25 }, first.signal);
    const p2 = batcher.request("b1", { length: 25 }, second.signal);
    await afterDispatch();
    // One shared fetch for the deduped branch.
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);

    first.abort();
    await expect(p1).rejects.toThrow();
    // The second request still needs the result.
    expect(abortSpy).not.toHaveBeenCalled();

    second.abort();
    await expect(p2).rejects.toThrow();
    expect(abortSpy).toHaveBeenCalledTimes(1);
    release();
  });

  it("a request aborted before dispatch short-circuits without dispatching or aborting", async () => {
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    const ac = new AbortController();
    const promise = batcher.request("b1", { length: 25 }, ac.signal);
    ac.abort();

    await expect(promise).rejects.toThrow();
    await afterDispatch();
    expect(revisionHistorySpy).not.toHaveBeenCalled();
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it("aborting after the branch settled normally is inert — listeners were detached", async () => {
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const ac = new AbortController();
    const result = await batcher.request("b1", { length: 25 }, ac.signal);
    expect(result.branchId).toBe("b1");

    expect(() => ac.abort()).not.toThrow();
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it("an aborted branch rejects with AbortError and skips the fail-soft warn", async () => {
    const release = holdFetchInFlight();
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    // Slice data that the fail-soft path would otherwise resolve from.
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const ac = new AbortController();
    const promise = batcher.request("b1", { length: 25 }, ac.signal);
    await afterDispatch();

    ac.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(abortSpy).toHaveBeenCalledTimes(1);
    // Cancellation is not a fetch failure.
    expect(deps.log.warn).not.toHaveBeenCalled();
    release();
  });

  // closeReadScope aborts the thunk itself; no request signal ever fires.
  it("a thunk aborted by a scope close rejects with AbortError and skips the fail-soft warn", async () => {
    revisionHistoryImpl.mockRejectedValue(
      Object.assign(new Error("Aborted"), { name: "AbortError" })
    );
    const { deps } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await expect(batcher.request("b1", { limit: 25 })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(deps.log.warn).not.toHaveBeenCalled();
  });

  it("aborting one branch leaves the other branches in the cohort untouched", async () => {
    revisionHistoryImpl.mockImplementation((args: { branch?: string }) =>
      args.branch === "b-cancel"
        ? new Promise(() => {})
        : Promise.resolve({ stoppedAtCache: false })
    );

    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);

    dispatchRevisionEntry(store, "b-keep", "rev-1", "msg", 1, 1700000000000);

    const ac = new AbortController();
    const cancelled = batcher.request("b-cancel", { length: 25 }, ac.signal);
    const kept = batcher.request("b-keep", { length: 25 });

    await afterDispatch();
    ac.abort();

    await expect(cancelled).rejects.toThrow();
    const keptResult = await kept;
    expect(keptResult.branchId).toBe("b-keep");
    expect(keptResult.revisions).toHaveLength(1);
    // Only the cancelled branch's thunk was aborted.
    expect(abortSpy).toHaveBeenCalledTimes(1);
  });
});

describe("revisionsCohortBatcher — bounded dispatch", () => {
  const BRANCHES = HISTORY_WALK_CONCURRENCY * 8;
  const ids = Array.from({ length: BRANCHES }, (_, i) => `b${i}`);

  // Branch Explorer asks for every branch at once; each dispatched thunk costs
  // a pending and a rejected action when the graph is cancelled.
  it("cancelling a whole cohort costs actions for the started pool only", async () => {
    holdFetchInFlight();
    let actions = 0;
    store.subscribe(() => actions++);
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const controllers = ids.map(() => new AbortController());
    const requests = ids.map((id, i) =>
      batcher.request(id, { length: 100 }, controllers[i].signal)
    );
    await afterDispatch();

    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
    for (const c of controllers) c.abort();
    const settled = await Promise.allSettled(requests);
    await afterDispatch();

    expect(settled.every((r) => r.status === "rejected")).toBe(true);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
    expect(actions).toBeLessThanOrEqual(2 * HISTORY_WALK_CONCURRENCY);
  });

  it("starts a waiting branch as soon as a slot frees, and resolves every branch", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    revisionHistoryImpl.mockImplementation(async () => {
      await gate;
      return { stoppedAtCache: false };
    });
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = ids.map((id) => batcher.request(id, { length: 100 }));
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    release();
    const results = await Promise.all(requests);
    expect(results.map((r) => r.branchId)).toEqual(ids);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(BRANCHES);
  });
});

describe("revisionsCohortBatcher — concurrency cap and priority", () => {
  it("caps in-flight walks at a fixed bound for thousands of branches", () => {
    expect(HISTORY_WALK_CONCURRENCY).toBeGreaterThanOrEqual(4);
    expect(HISTORY_WALK_CONCURRENCY).toBeLessThanOrEqual(64);
  });

  it("never exceeds the cap with 2000 branches in one cohort", async () => {
    let inFlight = 0;
    let peak = 0;
    revisionHistoryImpl.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight--;
      return { stoppedAtCache: false };
    });
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const ids = Array.from({ length: 2000 }, (_, i) => `b${i}`);
    await Promise.all(ids.map((id) => batcher.request(id, { length: 25 })));

    expect(revisionHistorySpy).toHaveBeenCalledTimes(2000);
    expect(peak).toBeLessThanOrEqual(HISTORY_WALK_CONCURRENCY);
  });

  it("caps in-flight walks globally across concurrent mixed-option cohorts", async () => {
    let inFlight = 0;
    let peak = 0;
    revisionHistorySpy.mockImplementation(async () => {
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      await Promise.resolve();
      inFlight--;
      return { stoppedAtCache: false };
    });
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = [
      ...Array.from({ length: QUEUED }, (_, i) =>
        batcher.request(`a${i}`, { length: 25 })
      ),
      ...Array.from({ length: QUEUED }, (_, i) =>
        batcher.request(`b${i}`, { length: 50 })
      ),
      ...Array.from({ length: QUEUED }, (_, i) =>
        batcher.request(`c${i}`, { length: 25, onlyBranch: true })
      ),
    ];
    await Promise.all(requests);

    expect(revisionHistorySpy).toHaveBeenCalledTimes(QUEUED * 3);
    expect(peak).toBeLessThanOrEqual(HISTORY_WALK_CONCURRENCY);
  });

  it("starts the selected branch first even when requested last", async () => {
    holdFetchInFlight();
    const deps = makeDeps(store);
    const state = store.getState();
    batcher = createRevisionsCohortBatcher({
      ...deps,
      getState: () =>
        ({
          ...state,
          branches: { ...state.branches, selectedBranchId: "current" },
        }) as ReturnType<typeof store.getState>,
    });
    const ids = [
      ...Array.from({ length: QUEUED }, (_, i) => `b${i}`),
      "current",
    ];
    for (const id of ids)
      void batcher.request(id, { length: 25 }).catch(() => {});
    await afterDispatch();

    const firstArgs = revisionHistorySpy.mock.calls[0][0] as {
      branchKey: string;
    };
    expect(firstArgs.branchKey).toBe("current");
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
  });
});

describe("revisionsCohortBatcher — cross-cohort priority", () => {
  function withSelected(selectedBranchId: string): CohortBatcherDeps {
    const deps = makeDeps(store);
    const state = store.getState();
    return {
      ...deps,
      getState: () =>
        ({
          ...state,
          branches: { ...state.branches, selectedBranchId },
        }) as ReturnType<typeof store.getState>,
    };
  }

  it("starts the current walk first when a background cohort is requested earlier", async () => {
    holdFetchInFlight();
    batcher = createRevisionsCohortBatcher(withSelected("current"));
    const background = Array.from({ length: QUEUED }, (_, i) => `b${i}`);
    for (const id of background) {
      void batcher
        .request(id, { length: 100, onlyBranch: true })
        .catch(() => {});
    }
    void batcher
      .request("current", { length: 100, onlyBranch: false })
      .catch(() => {});
    await afterDispatch();

    const started = revisionHistorySpy.mock.calls.map(
      (call) => (call[0] as { branchKey: string }).branchKey
    );
    expect(started).toHaveLength(HISTORY_WALK_CONCURRENCY);
    expect(started).toContain("current");
    expect(started[0]).toBe("current");
  });

  it("starts a later current walk before queued background walks when slots are full", async () => {
    const release = holdFetchInFlight();
    batcher = createRevisionsCohortBatcher(withSelected("current"));
    for (let i = 0; i < QUEUED; i++) {
      void batcher
        .request(`b${i}`, { length: 100, onlyBranch: true })
        .catch(() => {});
    }
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    revisionHistoryImpl.mockImplementation(() => new Promise(() => {}));
    void batcher
      .request("current", { length: 100, onlyBranch: false })
      .catch(() => {});
    await afterDispatch();
    release();
    await afterDispatch();

    const started = revisionHistorySpy.mock.calls.map(
      (call) => (call[0] as { branchKey: string }).branchKey
    );
    expect(started[HISTORY_WALK_CONCURRENCY]).toBe("current");
  });
});

describe("revisionsCohortBatcher — repository switch", () => {
  it("drops queued walks of the replaced repository while slots are full", async () => {
    const release = holdFetchInFlight();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = Array.from({ length: QUEUED }, (_, i) =>
      batcher.request(`b${i}`, { length: 100 })
    );
    const settled = Promise.allSettled(requests);
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: "repo-2",
          repositoryPath: "/tmp/repo-2",
          repositoryName: "repo-2",
          orgName: null,
          serverUrl: null,
          statusRevision: { branch: "", revision: "def456" },
          statusFiles: [],
        } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
        "req-2",
        { path: "/tmp/repo-2" } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[2]
      )
    );
    release();
    const results = await settled;
    await afterDispatch();

    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(QUEUED);
  });

  it("drops queued walks when switching to a clone sharing the repository id", async () => {
    const release = holdFetchInFlight();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = Array.from({ length: QUEUED }, (_, i) =>
      batcher.request(`b${i}`, { length: 100 })
    );
    const settled = Promise.allSettled(requests);
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: REPO_ID,
          repositoryPath: "/tmp/repo-1-clone",
          repositoryName: "repo-1",
          orgName: null,
          serverUrl: null,
          statusRevision: { branch: "", revision: "def456" },
          statusFiles: [],
        } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
        "req-2",
        { path: "/tmp/repo-1-clone" } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[2]
      )
    );
    release();
    const results = await settled;
    await afterDispatch();

    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(QUEUED);
  });

  it("rejects a stale request coalesced with a live same-branch request", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const stale = batcher.request("b0", { length: 100 });
    const staleSettled = Promise.allSettled([stale]);

    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: "repo-2",
          repositoryPath: "/tmp/repo-2",
          repositoryName: "repo-2",
          orgName: null,
          serverUrl: null,
          statusRevision: { branch: "", revision: "def456" },
          statusFiles: [],
        } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
        "req-2",
        { path: "/tmp/repo-2" } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[2]
      )
    );
    const live = batcher.request("b0", { length: 100 });
    const liveSettled = Promise.allSettled([live]);

    const [[staleResult], [liveResult]] = await Promise.all([
      staleSettled,
      liveSettled,
    ]);
    expect(staleResult.status).toBe("rejected");
    expect((staleResult as PromiseRejectedResult).reason.name).toBe(
      "AbortError"
    );
    expect(liveResult.status).toBe("fulfilled");
  });

  it("cancels the shared walk when the only live request aborts and the coalesced one is stale", async () => {
    const release = holdFetchInFlight();
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);
    const stale = batcher.request("b0", { length: 100 });
    const staleSettled = Promise.allSettled([stale]);

    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: "repo-2",
          repositoryPath: "/tmp/repo-2",
          repositoryName: "repo-2",
          orgName: null,
          serverUrl: null,
          statusRevision: { branch: "", revision: "def456" },
          statusFiles: [],
        } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
        "req-2",
        { path: "/tmp/repo-2" } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[2]
      )
    );
    const ac = new AbortController();
    const live = batcher.request("b0", { length: 100 }, ac.signal);
    const liveSettled = Promise.allSettled([live]);
    await afterDispatch();
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    expect(abortSpy).not.toHaveBeenCalled();

    ac.abort();
    const [[staleResult], [liveResult]] = await Promise.all([
      staleSettled,
      liveSettled,
    ]);

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(staleResult.status).toBe("rejected");
    expect(liveResult.status).toBe("rejected");
    release();
  });

  it("rejects stale requests when the repository is cleared before the flush", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const request = batcher.request("b0", { length: 100 });
    const settled = Promise.allSettled([request]);

    store.dispatch(
      removeRepository(store.getState().repositories.lastLoadedRepositoryHash)
    );
    const [result] = await settled;

    expect(result.status).toBe("rejected");
    expect((result as PromiseRejectedResult).reason.name).toBe("AbortError");
    expect(revisionHistorySpy).not.toHaveBeenCalled();
  });
});

describe("revisionsCohortBatcher — one item per branch", () => {
  it("returns exactly one result per requested branch", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);
    dispatchRevisionEntry(store, "b2", "rev-2", "msg", 1, 1700000001000);
    dispatchRevisionEntry(store, "b3", "rev-3", "msg", 1, 1700000002000);

    const results = await Promise.all([
      batcher.request("b1", { length: 25 }),
      batcher.request("b2", { length: 25 }),
      batcher.request("b3", { length: 25 }),
    ]);

    expect(results).toHaveLength(3);
    expect(results[0].branchId).toBe("b1");
    expect(results[1].branchId).toBe("b2");
    expect(results[2].branchId).toBe("b3");
  });
});

describe("revisionsCohortBatcher — dispose", () => {
  it("rejects pending requests on dispose", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const promise = batcher.request("b1", { length: 25 });
    batcher.dispose();

    await expect(promise).rejects.toThrow("Batcher disposed");
  });

  it("settles every in-flight and queued walk when disposed under full concurrency", async () => {
    const resolvers: Array<() => void> = [];
    revisionHistoryImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ stoppedAtCache: false }));
        })
    );
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = Array.from(
      { length: HISTORY_WALK_CONCURRENCY + 4 },
      (_, i) =>
        batcher
          .request(`d${i}`, { length: 100, onlyBranch: true })
          .catch(() => {})
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    batcher.dispose();
    while (resolvers.length > 0) resolvers.shift()?.();
    await Promise.all(requests);
  });

  it("rejects new requests after dispose", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    batcher.dispose();

    await expect(batcher.request("b1", { length: 25 })).rejects.toThrow(
      "Batcher disposed"
    );
  });
});

describe("revisionsCohortBatcher — parent hash preservation", () => {
  it("preserves all-zeros genesis sentinel in parent hashes", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    const genesisParent: [string, string] = [
      "0000000000000000000000000000000000000000",
      "",
    ];
    dispatchRevisionEntry(
      store,
      "b1",
      "rev-1",
      "genesis",
      1,
      1700000000000,
      genesisParent
    );

    const result = await batcher.request("b1", { length: 25 });

    expect(result.revisions.length).toBe(1);
    // Parent hash should be preserved verbatim.
    expect(result.revisions[0].parent[0]).toBe(
      "0000000000000000000000000000000000000000"
    );
  });
});

describe("revisionsCohortBatcher — no repo loaded", () => {
  it("returns empty revisions when no repo is loaded", async () => {
    const emptyStore = makeStore();
    // No seedRepository — no repo loaded.
    batcher = createRevisionsCohortBatcher(makeDeps(emptyStore));

    const result = await batcher.request("b1", { length: 25 });

    expect(result.branchId).toBe("b1");
    expect(result.revisions).toEqual([]);
  });
});

describe("revisionsCohortBatcher — force fetch semantics", () => {
  it("paged read (date set) dispatches with force: true", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25, date: 1700000000000 });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        force: true,
        date: 1700000000000,
        branch: "b1",
        branchKey: "b1",
      })
    );
    // onlyBranch omitted → not passed to thunk (thunk default applies).
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).not.toHaveProperty("onlyBranch");
  });

  it("first-page read (no date) dispatches with force: false", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        force: false,
        branch: "b1",
        branchKey: "b1",
      })
    );
    // onlyBranch omitted → not passed to thunk (thunk default applies).
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).not.toHaveProperty("onlyBranch");
  });
});

// Which route closes the scope is the activation middleware's business; here
// the only question is that a closed scope stops the batcher walking.
describe("revisionsCohortBatcher — hidden-graph read scope", () => {
  afterEach(() => {
    __resetReadScopesForTests();
  });

  it("skips the fetch and resolves from the slice when the scope is closed", async () => {
    closeReadScope("branchExplorer");
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).not.toHaveBeenCalled();
    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-1"]);
  });

  it("fetches once the scope reopens", async () => {
    closeReadScope("branchExplorer");
    openReadScope("branchExplorer");
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { limit: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
  });

  it("fails open before any navigation has closed a scope", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { limit: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
  });
});

describe("revisionsCohortBatcher — read surface", () => {
  // Without the tag these are invisible to
  // pluginPageActivationMiddleware and keep streaming into a hidden graph.
  it("tags dispatches with the branchExplorer surface so nav-away can cancel them", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { limit: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "branchExplorer" })
    );
  });
});

describe("revisionsCohortBatcher — onlyBranch semantics", () => {
  it("does NOT pass onlyBranch when omitted (thunk default applies)", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).not.toHaveProperty("onlyBranch");
  });

  it("passes onlyBranch: true verbatim to the thunk", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25, onlyBranch: true });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ onlyBranch: true })
    );
  });

  it("passes onlyBranch: false verbatim to the thunk", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 50, onlyBranch: false });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ onlyBranch: false })
    );
  });

  it("onlyBranch:true vs false same-tick requests produce separate cohorts", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const p1 = batcher.request("b1", { length: 25, onlyBranch: true });
    const p2 = batcher.request("b1", { length: 25, onlyBranch: false });

    await Promise.all([p1, p2]);

    // Two separate cohorts → two fetches for the same branch.
    expect(revisionHistorySpy).toHaveBeenCalledTimes(2);
    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ onlyBranch: true })
    );
    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ onlyBranch: false })
    );
  });
});

describe("revisionsCohortBatcher — tip-anchored dispatch", () => {
  it("tip known → dispatches with fromRevision + branchKey, no branch arg", async () => {
    const tipStore = makeStoreWithBranches([
      { branchId: "b1", latest: "abc123def456abc123def456abc123def456abc1" },
    ]);
    seedRepository(tipStore);
    batcher = createRevisionsCohortBatcher(makeDeps(tipStore));

    dispatchRevisionEntry(tipStore, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      fromRevision: "abc123def456abc123def456abc123def456abc1",
      branchKey: "b1",
      fromRevisionIsCursor: false,
    });
    expect(args).not.toHaveProperty("branch");
  });

  it("tip unknown → falls back to branch arg", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      branch: "b1",
      branchKey: "b1",
    });
    expect(args).not.toHaveProperty("fromRevision");
  });

  it("tip known → length/onlyBranch/date/force passthrough retained", async () => {
    const tipStore = makeStoreWithBranches([
      { branchId: "b1", latest: "tip-hash-0000000000000000000000000000000000" },
    ]);
    seedRepository(tipStore);
    batcher = createRevisionsCohortBatcher(makeDeps(tipStore));

    dispatchRevisionEntry(tipStore, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", {
      length: 42,
      onlyBranch: true,
      date: 1700000000000,
    });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      fromRevision: "tip-hash-0000000000000000000000000000000000",
      branchKey: "b1",
      length: 42,
      onlyBranch: true,
      force: true,
      date: 1700000000000,
    });
    expect(args).not.toHaveProperty("branch");
  });

  it("remote-only branch tip is resolved when no local entry exists", async () => {
    const tipStore = makeStoreWithBranches([
      {
        branchId: "b-remote",
        latest: "remote-tip-hash-00000000000000000000",
        location: "remote",
      },
    ]);
    seedRepository(tipStore);
    batcher = createRevisionsCohortBatcher(makeDeps(tipStore));

    dispatchRevisionEntry(
      tipStore,
      "b-remote",
      "rev-1",
      "msg",
      1,
      1700000000000
    );

    await batcher.request("b-remote", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      fromRevision: "remote-tip-hash-00000000000000000000",
      branchKey: "b-remote",
    });
    expect(args).not.toHaveProperty("branch");
  });

  it("zero-hash tip (empty branch) → falls back to branch arg, not fromRevision", async () => {
    const tipStore = makeStoreWithBranches([
      {
        branchId: "b-empty",
        latest: "0000000000000000000000000000000000000000",
      },
    ]);
    seedRepository(tipStore);
    batcher = createRevisionsCohortBatcher(makeDeps(tipStore));

    dispatchRevisionEntry(
      tipStore,
      "b-empty",
      "rev-1",
      "msg",
      1,
      1700000000000
    );

    await batcher.request("b-empty", { length: 25 });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      branch: "b-empty",
      branchKey: "b-empty",
    });
    expect(args).not.toHaveProperty("fromRevision");
  });

  it("explicit revision anchors the walk instead of the tip", async () => {
    const tipStore = makeStoreWithBranches([
      { branchId: "b1", latest: "tip-hash-0000000000000000000000000000000000" },
    ]);
    seedRepository(tipStore);
    batcher = createRevisionsCohortBatcher(makeDeps(tipStore));

    dispatchRevisionEntry(tipStore, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 25, revision: "cursor-hash" });

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).toMatchObject({
      fromRevision: "cursor-hash",
      branchKey: "b1",
      // A paged read must bypass the cached snapshot.
      force: true,
      fromRevisionIsCursor: true,
    });
    expect(args).not.toHaveProperty("branch");
  });
});

describe("revisionsCohortBatcher — per-branch fail-soft", () => {
  it("one branch rejection resolves from slice; other branches unaffected", async () => {
    failBranch("b2", "Address not found: abc123-0000");

    const deps = makeDeps(store);
    batcher = createRevisionsCohortBatcher(deps);

    // Pre-seed revisions for both branches (simulating loreMiddleware
    // ingesting streamed entries before the thunk rejects).
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);
    dispatchRevisionEntry(store, "b2", "rev-2", "partial", 1, 1700000001000);
    dispatchRevisionEntry(store, "b2", "rev-3", "partial2", 2, 1700000002000);

    // Request both branches in the same tick.
    const [r1, r2] = await Promise.all([
      batcher.request("b1", { length: 25 }),
      batcher.request("b2", { length: 25 }),
    ]);

    // b1 should resolve normally.
    expect(r1.branchId).toBe("b1");
    expect(r1.revisions.length).toBe(1);

    // b2 should resolve from the slice (NOT reject).
    expect(r2.branchId).toBe("b2");
    expect(r2.revisions.length).toBe(2);

    // Should have logged a warning for b2 via the injected log sink.
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("branch b2 fetch failed")
    );
  });

  it("failed branch with no slice data resolves with empty revisions", async () => {
    failBranch("b-empty", "Not found");

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    // No pre-seeded revisions for b-empty.
    const result = await batcher.request("b-empty", { length: 25 });

    expect(result.branchId).toBe("b-empty");
    expect(result.revisions).toEqual([]);
  });

  // Regression: a thunk that rejects only surfaces as an error through
  // .unwrap() — a bare dispatch() resolves with the rejected action, so the
  // failure went unseen.
  it("rejected thunk resolves from the slice and warns with its message", async () => {
    // Stream a full page into the slice, then fail — the live-ingest shape.
    revisionHistoryImpl.mockImplementation(() => {
      dispatchRevisionEntry(store, "b-rej", "rev-2", "m", 2, 1700000002000);
      dispatchRevisionEntry(store, "b-rej", "rev-1", "m", 1, 1700000001000);
      return Promise.reject(new Error("corrupt ancestor"));
    });

    const deps = makeDeps(store);
    batcher = createRevisionsCohortBatcher(deps);

    const result = await batcher.request("b-rej", { length: 2 });

    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-2", "rev-1"]);
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("fetch failed")
    );
    // The SerializedError's message must reach the log, not "[object Object]".
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("corrupt ancestor")
    );
  });
});

describe("revisionsCohortBatcher — absent length = unbounded", () => {
  it("dispatches WITHOUT length when none is provided (unbounded)", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", {});

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).not.toHaveProperty("length");
  });

  it("forwards an explicit length verbatim", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 50 });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ length: 50 })
    );
  });

  it("forwards a large explicit length verbatim (no ceiling)", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b1", { length: 9999 });

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({ length: 9999 })
    );
  });
});

describe("revisionsCohortBatcher — injected log.warn on fail-soft", () => {
  it("calls deps.log.warn when a per-branch fetch rejects", async () => {
    failBranch("b-warn", "test error");

    const deps = makeDeps(store);
    batcher = createRevisionsCohortBatcher(deps);

    dispatchRevisionEntry(store, "b-warn", "rev-1", "msg", 1, 1700000000000);

    await batcher.request("b-warn", { length: 25 });

    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("branch b-warn fetch failed")
    );
  });
});

describe("revisionsCohortBatcher — per-branch early resolution", () => {
  it("a fast branch resolves before a slow branch in the same cohort settles", async () => {
    // b-slow's fetch stays in flight until released by hand.
    let releaseSlow: () => void = () => {};
    const slowFetch = new Promise<{ stoppedAtCache: boolean }>((resolve) => {
      releaseSlow = () => resolve({ stoppedAtCache: false });
    });

    revisionHistoryImpl.mockImplementation((args: { branch?: string }) =>
      args.branch === "b-slow"
        ? slowFetch
        : Promise.resolve({ stoppedAtCache: false })
    );

    batcher = createRevisionsCohortBatcher(makeDeps(store));

    dispatchRevisionEntry(store, "b-fast", "rev-1", "msg", 1, 1700000000000);
    dispatchRevisionEntry(store, "b-slow", "rev-2", "msg", 1, 1700000001000);

    const settleOrder: string[] = [];
    const fast = batcher.request("b-fast", { length: 25 }).then((r) => {
      settleOrder.push("b-fast");
      return r;
    });
    const slow = batcher.request("b-slow", { length: 25 }).then((r) => {
      settleOrder.push("b-slow");
      return r;
    });

    // A macrotask tick drains every pending microtask, so b-fast's whole
    // resolve chain completes here. With a per-cohort Promise.all barrier
    // it would still be waiting on b-slow.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settleOrder).toEqual(["b-fast"]);

    const fastResult = await fast;
    expect(fastResult.branchId).toBe("b-fast");
    expect(fastResult.revisions.length).toBe(1);

    releaseSlow();
    const slowResult = await slow;
    expect(slowResult.branchId).toBe("b-slow");
    expect(settleOrder).toEqual(["b-fast", "b-slow"]);
  });
});

describe("revisionsCohortBatcher — walk inactivity deadline", () => {
  const ids = Array.from(
    { length: HISTORY_WALK_CONCURRENCY + 2 },
    (_, i) => `h${i}`
  );

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out hung walks, resolves fail-soft, logs, and starts queued walks", async () => {
    revisionHistoryImpl.mockImplementation((args: { branchKey: string }) =>
      ids.indexOf(args.branchKey) < HISTORY_WALK_CONCURRENCY
        ? new Promise(() => {})
        : Promise.resolve({ stoppedAtCache: false })
    );
    dispatchRevisionEntry(store, ids[0], "rev-h0", "msg", 1, 1700000000000);
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);
    const requests = ids.map((id) =>
      batcher.request(id, { length: 100 }).then(
        (r) => ({ ok: true as const, r }),
        (e: Error) => ({ ok: false as const, e })
      )
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    await vi.advanceTimersByTimeAsync(HISTORY_WALK_INACTIVITY_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_YIELD_MS);
    const settled = await Promise.all(requests);

    expect(revisionHistorySpy).toHaveBeenCalledTimes(ids.length);
    for (const [i, s] of settled.entries()) {
      expect(s.ok).toBe(true);
      if (s.ok) {
        expect(s.r.branchId).toBe(ids[i]);
        expect(s.r.revisions.map((r) => r.revision)).toEqual(
          i === 0 ? ["rev-h0"] : []
        );
      }
    }
    const warns = (deps.log.warn as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => String(c[0])
    );
    expect(warns).toHaveLength(HISTORY_WALK_CONCURRENCY);
    expect(warns[0]).toContain("branch h0");
    expect(warns[0]).toContain("elapsed");
    expect(warns[0]).toContain("last event");
    expect(abortSpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);
  });

  it("ignores a late result after the timeout", async () => {
    let finish: () => void = () => {};
    revisionHistoryImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ stoppedAtCache: false });
        })
    );
    const { deps } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);
    const outcomes: string[] = [];
    void batcher.request("late", { length: 100 }).then(
      () => outcomes.push("resolved"),
      () => outcomes.push("rejected")
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_INACTIVITY_TIMEOUT_MS);
    expect(outcomes).toEqual(["resolved"]);

    finish();
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_INACTIVITY_TIMEOUT_MS);
    expect(outcomes).toEqual(["resolved"]);
    expect(deps.log.warn).toHaveBeenCalledTimes(1);
  });

  it("resolves fail-soft with partial revisions streamed before stalling", async () => {
    revisionHistoryImpl.mockImplementation(() => new Promise(() => {}));
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);
    let settled: { branchId: string; revisions: Revision[] } | undefined;
    const request = batcher.request("stall", { length: 100 });
    void request.then((r) => {
      settled = r;
    });
    await vi.advanceTimersByTimeAsync(1);

    await vi.advanceTimersByTimeAsync(HISTORY_WALK_PROGRESS_POLL_MS / 2);
    dispatchRevisionEntry(store, "stall", "rev-2", "msg", 2, 1700000002000);
    dispatchRevisionEntry(store, "stall", "rev-1", "msg", 1, 1700000001000);

    await vi.advanceTimersByTimeAsync(
      HISTORY_WALK_INACTIVITY_TIMEOUT_MS - HISTORY_WALK_PROGRESS_POLL_MS
    );
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2 * HISTORY_WALK_PROGRESS_POLL_MS);
    const result = await request;
    expect(result.branchId).toBe("stall");
    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-2", "rev-1"]);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(deps.log.warn).toHaveBeenCalledTimes(1);
  });

  it("does not time out when wall-clock time jumps between polls", async () => {
    revisionHistoryImpl.mockImplementation(() => new Promise(() => {}));
    const { deps, abortSpy } = makeDepsWithAbortSpy(store);
    batcher = createRevisionsCohortBatcher(deps);
    let outcome = "pending";
    const request = batcher.request("sleep", { length: 100 });
    void request.then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected")
    );
    await vi.advanceTimersByTimeAsync(1);

    const idlePollsBeforeSleep = 5;
    await vi.advanceTimersByTimeAsync(
      idlePollsBeforeSleep * HISTORY_WALK_PROGRESS_POLL_MS
    );
    expect(outcome).toBe("pending");

    vi.setSystemTime(Date.now() + HISTORY_WALK_INACTIVITY_TIMEOUT_MS * 2);
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_PROGRESS_POLL_MS);
    expect(outcome).toBe("pending");
    expect(deps.log.warn).not.toHaveBeenCalled();
    expect(abortSpy).not.toHaveBeenCalled();

    const totalIdlePolls = Math.ceil(
      HISTORY_WALK_INACTIVITY_TIMEOUT_MS / HISTORY_WALK_PROGRESS_POLL_MS
    );
    const remainingBeforeLast = totalIdlePolls - idlePollsBeforeSleep - 2;
    await vi.advanceTimersByTimeAsync(
      remainingBeforeLast * HISTORY_WALK_PROGRESS_POLL_MS
    );
    expect(outcome).toBe("pending");

    await vi.advanceTimersByTimeAsync(HISTORY_WALK_PROGRESS_POLL_MS);
    await request;
    expect(outcome).toBe("resolved");
    expect(deps.log.warn).toHaveBeenCalledTimes(1);
    expect(abortSpy).toHaveBeenCalledTimes(1);
  });

  it("does not cut off a walk that keeps emitting events", async () => {
    let finish: () => void = () => {};
    revisionHistoryImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ stoppedAtCache: false });
        })
    );
    const deps = makeDeps(store);
    batcher = createRevisionsCohortBatcher(deps);
    const request = batcher.request("busy", { length: 100 });
    let outcome = "pending";
    void request.then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected")
    );
    await vi.advanceTimersByTimeAsync(1);

    const tick = HISTORY_WALK_INACTIVITY_TIMEOUT_MS / 2;
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(tick);
      dispatchRevisionEntry(store, "busy", `rev-${i}`, "msg", i + 1);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("pending");
    expect(deps.log.warn).not.toHaveBeenCalled();

    finish();
    await request;
    expect(outcome).toBe("resolved");
  });
});

describe("revisionsCohortBatcher — lock yield windows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains active walks to zero and yields after HISTORY_WALK_LOCK_WINDOW_MS", async () => {
    const resolvers: Array<() => void> = [];
    revisionHistoryImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ stoppedAtCache: false }));
        })
    );
    const ids = Array.from(
      { length: HISTORY_WALK_CONCURRENCY + 4 },
      (_, i) => `y${i}`
    );
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const requests = ids.map((id) => batcher.request(id, { length: 100 }));
    await vi.advanceTimersByTimeAsync(1);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    // Advance past the lock window, then finish the first walk: no new walk
    // should launch while the remaining in-flight walks drain to zero.
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_WINDOW_MS);
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    // Finish the rest of the first wave; queued walks wait for the yield pause.
    while (resolvers.length > 0) resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_YIELD_MS - 1);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(HISTORY_WALK_CONCURRENCY);

    // Once the yield pause completes, the remaining walks launch and finish.
    await vi.advanceTimersByTimeAsync(1);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(ids.length);
    while (resolvers.length > 0) resolvers.shift()?.();
    await Promise.all(requests);
  });

  it("holds a selected-branch walk queued during the drain until after the yield, then launches it first", async () => {
    const resolvers: Array<() => void> = [];
    revisionHistoryImpl.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ stoppedAtCache: false }));
        })
    );
    const base = makeDeps(store);
    const state = store.getState();
    batcher = createRevisionsCohortBatcher({
      ...base,
      getState: () =>
        ({
          ...state,
          branches: { ...state.branches, selectedBranchId: "selected" },
        }) as ReturnType<typeof store.getState>,
    });
    const ids = Array.from(
      { length: HISTORY_WALK_CONCURRENCY + 2 },
      (_, i) => `y${i}`
    );
    const requests = ids.map((id) =>
      batcher.request(id, { length: 100, onlyBranch: true })
    );
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_WINDOW_MS);
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    const launched = revisionHistorySpy.mock.calls.length;

    const selected = batcher.request("selected", {
      length: 100,
      onlyBranch: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(launched);

    while (resolvers.length > 0) resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_YIELD_MS - 1);
    expect(revisionHistorySpy).toHaveBeenCalledTimes(launched);

    await vi.advanceTimersByTimeAsync(1);
    const keys = revisionHistorySpy.mock.calls.map(
      (call) => (call[0] as { branchKey: string }).branchKey
    );
    expect(keys[launched]).toBe("selected");

    for (let i = 0; i < 5; i++) {
      while (resolvers.length > 0) resolvers.shift()?.();
      await vi.advanceTimersByTimeAsync(HISTORY_WALK_LOCK_YIELD_MS);
    }
    await Promise.all([...requests, selected]);
  });
});

describe("revisionsCohortBatcher — repository write preemption", () => {
  afterEach(() => {
    __resetReadScopesForTests();
    __resetRepositoryWritesForTests();
    vi.useRealTimers();
  });

  it("starts held walks once a write that never settles goes quiet past the deadline", async () => {
    vi.useFakeTimers();
    beginRepositoryWrite();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = batcher.request("b1", { length: 25 });
    await vi.advanceTimersByTimeAsync(REPOSITORY_WRITE_INACTIVITY_MS - 1);
    expect(revisionHistorySpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
  });

  it("holds new walks while a write is in flight and starts them once it settles", async () => {
    const write = beginRepositoryWrite();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = batcher.request("b1", { length: 25 });
    await Promise.resolve();
    await Promise.resolve();
    expect(revisionHistorySpy).not.toHaveBeenCalled();

    write.end();
    await result;
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
  });

  it("starts walks that were queued behind several overlapping writes only after the last one", async () => {
    const first = beginRepositoryWrite();
    const second = beginRepositoryWrite();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = batcher.request("b1", { length: 25 });
    first.end();
    await Promise.resolve();
    await Promise.resolve();
    expect(revisionHistorySpy).not.toHaveBeenCalled();

    second.end();
    await result;
    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
  });

  it("does not hold a hidden graph's queued walks behind a write", async () => {
    closeReadScope("branchExplorer");
    beginRepositoryWrite();
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = await batcher.request("b1", { length: 25 });

    expect(revisionHistorySpy).not.toHaveBeenCalled();
    expect(result.revisions.map((r) => r.revision)).toEqual(["rev-1"]);
  });

  it("stops queued walks once the graph is hidden", async () => {
    batcher = createRevisionsCohortBatcher(makeDeps(store));
    const write = beginRepositoryWrite();
    dispatchRevisionEntry(store, "b1", "rev-1", "msg", 1, 1700000000000);

    const result = batcher.request("b1", { length: 25 });
    await Promise.resolve();
    await Promise.resolve();
    closeReadScope("branchExplorer");
    write.end();
    await result;

    expect(revisionHistorySpy).not.toHaveBeenCalled();
  });
});
