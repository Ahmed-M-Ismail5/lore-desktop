// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The revision-fetch effect reads the repo's current branch inside its guard but
// deliberately keeps it out of the dep list, so a branch change alone does not
// clear the bucket and refetch. exhaustive-deps wants it added and the
// eslint-disable above the deps means the linter stays quiet either way — this
// test is what catches that.
//
// @vitest-environment jsdom

import { configureStore, createAsyncThunk } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import globalReducer from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer, {
  loreRevisionHistoryEntries,
  selectRevisionsBranch,
} from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import usersReducer from "@renderer/state/slices/usersSlice";
import { render } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("virtua", () => ({
  Virtualizer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@renderer/components/RevisionHistoryItem", () => ({
  RevisionHistoryItem: () => null,
}));

// When useDeferredFetches is false, thunks reject immediately (the default
// the pre-existing tests rely on); when true, they hang until resolved.
let deferredResolvers: Array<() => void> = [];
let useDeferredFetches = false;

vi.mock("@renderer/state/actions/loreRevisionHistory", () => {
  const thunk = createAsyncThunk("lore/revisionHistory", () => {
    if (!useDeferredFetches) {
      throw new Error("no api");
    }
    return new Promise<void>((resolve) => {
      deferredResolvers.push(resolve);
    });
  });
  return { loreRevisionHistory: thunk };
});

const { RevisionsHistoryConnected } =
  await import("../RevisionsHistoryConnected");

const REPO_PATH = "/repos/refetch-cadence";
const REPO_ID = "repo-refetch-cadence";
const VIEWED_BRANCH = "branch-viewed";

const statusRead = (currentBranchId: string) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "refetch-cadence",
      statusRevision: {
        repository: REPO_ID,
        branch: currentBranchId,
        branchName: "main",
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles: [],
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

let recorded: UnknownAction[] = [];

const makeStore = () =>
  configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });

const refetches = () =>
  recorded.filter(
    (a) =>
      typeof a.type === "string" &&
      (a.type.startsWith("lore/revisionHistory") ||
        a.type.includes("markBranchRevisionsStale"))
  );

const pruneActions = () =>
  recorded.filter(
    (a) =>
      typeof a.type === "string" && a.type.includes("pruneStaleBranchRevisions")
  );

describe("RevisionsHistoryConnected refetch cadence", () => {
  beforeEach(() => {
    recorded = [];
    useDeferredFetches = false;
    deferredResolvers = [];
  });

  const setup = () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("branch-a"));
      store.dispatch(selectRevisionsBranch(VIEWED_BRANCH));
    });
    render(
      <Provider store={store}>
        <RevisionsHistoryConnected />
      </Provider>
    );
    recorded = [];
    return store;
  };

  it("does not clear and refetch when only the repo's current branch changes", () => {
    const store = setup();

    // The branch being viewed is unchanged; only the repo moved to another
    // branch. Adding currentBranchId back to the effect's deps makes this fire
    // three dispatches and blank the list the user is reading.
    act(() => {
      store.dispatch(statusRead("branch-b"));
    });

    expect(refetches()).toHaveLength(0);
  });

  it("does clear and refetch when the viewed branch changes", () => {
    const store = setup();

    act(() => {
      store.dispatch(selectRevisionsBranch("branch-other"));
    });

    expect(refetches().length).toBeGreaterThan(0);
  });

  it("does not dispatch pruneStaleBranchRevisions for the old branch when the viewed branch changes before fetches settle", async () => {
    useDeferredFetches = true;

    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("branch-a"));
      store.dispatch(selectRevisionsBranch(VIEWED_BRANCH));
    });
    render(
      <Provider store={store}>
        <RevisionsHistoryConnected />
      </Provider>
    );

    const oldResolvers = [...deferredResolvers];
    expect(oldResolvers.length).toBeGreaterThan(0);
    recorded = [];
    deferredResolvers = [];

    // Cleanup sets the old effect's cancelled flag before the new effect runs.
    act(() => {
      store.dispatch(selectRevisionsBranch("branch-new"));
    });
    recorded = [];

    // Settle the old effect's thunks; its prune must be suppressed.
    await act(async () => {
      for (const resolve of oldResolvers) resolve();
      // Flush the microtask queue so Promise.allSettled.then runs.
      await Promise.resolve();
    });

    expect(pruneActions()).toHaveLength(0);
  });

  it("does not coalesce load-more walks across different branches sharing the same cursor", async () => {
    useDeferredFetches = true;
    const store = makeStore();
    store.dispatch(statusRead("branch-a"));
    store.dispatch(selectRevisionsBranch("branch-a"));

    const seedRevision = (branchId: string) =>
      store.dispatch(
        loreRevisionHistoryEntries({
          entries: [
            {
              event: {
                revision: "rev-shared",
                revisionNumber: 1,
                parent: ["0".repeat(64), "0".repeat(64)],
              } as unknown as Parameters<
                typeof loreRevisionHistoryEntries
              >[0]["entries"][number]["event"],
              metadata: {
                repositoryId: REPO_ID,
                branch: branchId,
                branchKey: branchId,
                message: "m",
                timestamp: "1",
              } as unknown as Parameters<
                typeof loreRevisionHistoryEntries
              >[0]["entries"][number]["metadata"],
            },
          ],
        })
      );

    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 1000 });
    Object.defineProperty(scroller, "clientHeight", { value: 900 });
    Object.defineProperty(scroller, "scrollTop", { value: 100 });

    render(
      <Provider store={store}>
        <RevisionsHistoryConnected scrollElement={scroller} />
      </Provider>
    );

    // Let branch-a's initial first-page fetches finish (clearing isLoadingMore
    // and running pruneStaleBranchRevisions) before we seed the page cursor.
    await act(async () => {
      for (const resolve of deferredResolvers.splice(0)) resolve();
      await Promise.resolve();
    });
    await act(async () => {
      seedRevision("branch-a");
      await new Promise((r) => setTimeout(r, 20));
    });

    recorded = [];
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    const firstLoadMoreCount = recorded.filter(
      (a) =>
        a.type === "lore/revisionHistory/pending" &&
        (a as { meta?: { arg?: { fromRevision?: string } } }).meta?.arg
          ?.fromRevision === "rev-shared"
    ).length;
    expect(firstLoadMoreCount).toBe(2);

    // Keep branch-a's local load-more walk pending while its remote walk settles
    // (clearing isLoadingMore), then switch to branch-b with the same cursor.
    await act(async () => {
      const [, remoteResolver] = deferredResolvers;
      remoteResolver?.();
      await Promise.resolve();
    });

    act(() => {
      store.dispatch(selectRevisionsBranch("branch-b"));
    });
    await act(async () => {
      for (const resolve of deferredResolvers.splice(2)) resolve();
      await Promise.resolve();
    });
    await act(async () => {
      seedRevision("branch-b");
      await new Promise((r) => setTimeout(r, 20));
    });

    recorded = [];
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });

    const secondLoadMoreCount = recorded.filter(
      (a) =>
        a.type === "lore/revisionHistory/pending" &&
        (a as { meta?: { arg?: { fromRevision?: string } } }).meta?.arg
          ?.fromRevision === "rev-shared"
    ).length;
    expect(secondLoadMoreCount).toBe(2);
  });
});
