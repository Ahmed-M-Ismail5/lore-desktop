// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { filesTreeListDirectory } from "@renderer/state/actions/filesTreeListDirectory";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer, {
  setFilesTreeFilters,
} from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { render } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsNode } from "@shared/fs";

const captured: Array<Record<string, unknown>> = [];

vi.mock("../../../FilesTree", () => ({
  FilesTree: (props: Record<string, unknown>) => {
    captured.push(props);
    return null;
  },
}));

vi.mock("../../FilesTreeContextMenuConnected", () => ({
  FilesTreeContextMenuConnected: () => null,
}));

vi.mock("../../RepositoryViewModalConnected", () => ({
  RepositoryViewModalConnected: () => null,
}));

// filesTreeListDirectory runs for real (unmocked): jsdom has no window.api,
// but createAsyncThunk turns that into a harmless rejected action instead of
// throwing, and the slice has no rejected matcher for it anyway.
//
// filesTreeListTrackedChildren also runs for real — the slice's
// extraReducers match on its own .fulfilled creator, so a shapeless stub
// breaks store setup. Mocking one level deeper (the actual SDK call) keeps
// the real thunk's lifecycle, and the cache it populates, intact.
const loreRevisionTreeListChildrenMock = vi.fn();
const unwrapMock = vi.fn();

vi.mock("@renderer/state/actions/loreRevisionTreeListChildren", () => ({
  loreRevisionTreeListChildren: (args: unknown) => () => {
    loreRevisionTreeListChildrenMock(args);
    const promise = Promise.resolve({
      type: "fulfilled",
    }) as Promise<unknown> & { unwrap: () => Promise<unknown> };
    promise.unwrap = unwrapMock;
    return promise;
  },
}));

const { FilesTreeConnected } = await import("../FilesTreeConnected");

const REPO_PATH = "/repos/tracked-children";
const REPO_ID = "repo-tracked-children";
const REVISION = "rev-1";

const makePayload = (outOfViewPaths: string[] = []): SliceRepository =>
  ({
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    repositoryName: "tracked-children",
    statusRevision: {
      repository: REPO_ID,
      branch: "b1",
      branchName: "main",
      revision: REVISION,
      revisionNumber: 1,
      revisionLocal: REVISION,
      revisionLocalNumber: 1,
    },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths,
    orgName: null,
    serverUrl: null,
  }) as unknown as SliceRepository;

const statusRead = (outOfViewPaths: string[] = []) =>
  loreLoadRepository.fulfilled(makePayload(outOfViewPaths), "req", {
    path: REPO_PATH,
  });

// Captures every dispatched action's type — including the pending/fulfilled/
// rejected ones createAsyncThunk dispatches internally — so a test can
// assert a thunk was (or wasn't) dispatched without needing it mocked.
let dispatchedActionTypes: string[] = [];
const captureActionTypesMiddleware =
  () => (next: (action: unknown) => unknown) => (action: unknown) => {
    const type = (action as { type?: unknown } | undefined)?.type;
    if (typeof type === "string") dispatchedActionTypes.push(type);
    return next(action);
  };

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        captureActionTypesMiddleware
      ),
  });

const DIRECTORY_WITH_NODE_ID: FsNode = {
  name: "art",
  relativePath: "art",
  fullPath: `${REPO_PATH}/art`,
  type: "directory",
  isOutOfView: true,
  isDirectlyOutOfView: true,
  trackedNodeId: 42,
};

const DIRECTORY_WITHOUT_NODE_ID: FsNode = {
  name: "weapons",
  relativePath: "weapons",
  fullPath: `${REPO_PATH}/weapons`,
  type: "directory",
};

const TRACKED_ONLY_DIRECTORY: FsNode = {
  ...DIRECTORY_WITH_NODE_ID,
  isTrackedOnly: true,
};

const renderConnected = (outOfViewPaths: string[] = []) => {
  const store = makeStore();
  act(() => {
    store.dispatch(statusRead(outOfViewPaths));
  });
  render(
    <Provider store={store}>
      <FilesTreeConnected />
    </Provider>
  );
  return store;
};

const getOnDirectoryClick = () =>
  captured[captured.length - 1].onDirectoryClick as (
    node: FsNode,
    willOpen: boolean
  ) => void;

const turnOnShowOutOfView = async (
  store: ReturnType<typeof makeStore>
): Promise<void> => {
  await act(async () => {
    store.dispatch(
      setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
    );
    // Lets the real filesTreeListTrackedChildren thunk's microtask chain
    // (pending -> the mocked SDK call -> fulfilled) settle so the cache it
    // writes is visible to the next assertion/dispatch.
    await Promise.resolve();
  });
};

beforeEach(() => {
  captured.length = 0;
  dispatchedActionTypes = [];
  loreRevisionTreeListChildrenMock.mockReset();
  unwrapMock.mockReset();
  unwrapMock.mockResolvedValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("FilesTreeConnected — tracked-children fetch (ref 25958 full fix)", () => {
  it("fetches the root's tracked children once showOutOfView turns on", async () => {
    const store = renderConnected();

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();

    await turnOnShowOutOfView(store);

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryPath: REPO_PATH,
        repository: REPO_ID,
        revision: REVISION,
        parentNodeId: 0,
      })
    );
    expect(store.getState().filesTree.trackedChildren[REVISION]).toEqual({
      "": [],
    });
  });

  it("does not fetch while showOutOfView is off", () => {
    renderConnected();

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  it("does not re-fetch the root once already fetched for this revision, even toggling off and back on", async () => {
    const store = renderConnected();

    await turnOnShowOutOfView(store);
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: false })
      );
    });
    await turnOnShowOutOfView(store);

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);
  });

  // A ref marking the revision "fetched" at dispatch time (not on success)
  // would strand a failed root request forever, with no toggle-off/on able
  // to retry it since the ref already said "done."
  it("retries the root fetch after a failure, on a later toggle off/on", async () => {
    const store = renderConnected();

    unwrapMock.mockRejectedValueOnce(new Error("boom"));
    await turnOnShowOutOfView(store);
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);
    expect(
      store.getState().filesTree.trackedChildren[REVISION]
    ).toBeUndefined();

    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: false })
      );
    });
    unwrapMock.mockResolvedValueOnce([]);
    await turnOnShowOutOfView(store);

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(2);
    expect(store.getState().filesTree.trackedChildren[REVISION]).toEqual({
      "": [],
    });
  });

  it("fetches a directory's tracked children on expand when it has a trackedNodeId", async () => {
    const store = renderConnected(["art"]);
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    await act(async () => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
      await Promise.resolve();
    });

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 42 })
    );
    expect(store.getState().filesTree.trackedChildren[REVISION]?.art).toEqual(
      []
    );
  });

  it("does not fetch a directory with no known trackedNodeId yet", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITHOUT_NODE_ID, true);
    });

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  // A trackedNodeId alone isn't enough: after the root fetch, every
  // directory has one. Without outOfViewPaths naming this directory (or
  // something nested under it), a tracked fetch here can only ever come
  // back empty, so it must not fire.
  it("does not fetch a directory's tracked children on expand when outOfViewPaths names nothing under it", async () => {
    const store = renderConnected(["other-dir/hidden"]);
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    await act(async () => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
      await Promise.resolve();
    });

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  it("does not fetch on expand while showOutOfView is off", () => {
    renderConnected();

    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
    });

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  it("does not fetch on collapse", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, false);
    });

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  it("does not re-fetch an already-cached nested path on a second expand", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);

    await act(async () => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
      await Promise.resolve();
    });
    loreRevisionTreeListChildrenMock.mockClear();

    // Collapse, then re-expand — the cache (not the open/closed toggle)
    // is what gates the fetch.
    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, false);
    });
    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
    });

    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalled();
  });

  // FilesTree only calls onDirectoryClick on an opening node when it isn't
  // yet fetched, so a directory expanded before the toggle turned on never
  // reaches that click-driven path again — the backfill effect has to pick
  // it up without any click at all.
  it("backfills an already disk-fetched directory's tracked children once it gains a trackedNodeId, with no click", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead(["weapons/hidden"]));
    });
    act(() => {
      store.dispatch(
        filesTreeListDirectory.fulfilled(
          {
            entries: [
              {
                name: "weapons",
                relativePath: "weapons",
                fullPath: `${REPO_PATH}/weapons`,
                type: "directory",
                isFetched: true,
                children: [],
              },
            ],
            totalCount: 1,
          },
          "req-seed",
          { hashId: REVISION, path: "/" }
        )
      );
    });
    render(
      <Provider store={store}>
        <FilesTreeConnected />
      </Provider>
    );

    unwrapMock
      .mockResolvedValueOnce([
        { name: "weapons", nodeId: 9, type: "directory", size: 0 },
      ])
      .mockResolvedValueOnce([]);

    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
      );
      // Two chained async thunks: root resolves, the selector re-decorates
      // with weapons' new trackedNodeId, the backfill effect re-runs and
      // dispatches weapons' own fetch, which then resolves in turn.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 9 })
    );
    expect(
      store.getState().filesTree.trackedChildren[REVISION]?.weapons
    ).toEqual([]);
  });

  // Without outOfViewPaths naming anything under "weapons", the backfill
  // effect must not fetch it even once it gains a trackedNodeId — a
  // trackedNodeId alone no longer implies there's anything to find there.
  it("does not backfill a disk-fetched directory's tracked children when outOfViewPaths names nothing under it", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead(["other-dir/hidden"]));
    });
    act(() => {
      store.dispatch(
        filesTreeListDirectory.fulfilled(
          {
            entries: [
              {
                name: "weapons",
                relativePath: "weapons",
                fullPath: `${REPO_PATH}/weapons`,
                type: "directory",
                isFetched: true,
                children: [],
              },
            ],
            totalCount: 1,
          },
          "req-seed",
          { hashId: REVISION, path: "/" }
        )
      );
    });
    render(
      <Provider store={store}>
        <FilesTreeConnected />
      </Provider>
    );

    unwrapMock.mockResolvedValueOnce([
      { name: "weapons", nodeId: 9, type: "directory", size: 0 },
    ]);

    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only the root fetch happened — never one scoped to "weapons".
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);
    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 9 })
    );
  });

  // A failed attempt must not be retried on every unrelated tree update —
  // only a fresh dispatch (a new click, or fetchTrackedChildren's own
  // clear-on-attempt) gets to try again.
  it("does not retry a failed tracked fetch from the backfill effect on an unrelated re-render", async () => {
    const store = renderConnected(["art"]);
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    unwrapMock.mockRejectedValueOnce(new Error("boom"));
    await act(async () => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
      await Promise.resolve();
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);
    expect(
      store.getState().filesTree.trackedChildren[REVISION]?.art
    ).toBeUndefined();

    // An unrelated filesTree change (another directory's disk listing
    // landing) re-runs the backfill effect; "art" must not be retried by
    // it since the attempt above already failed.
    await act(async () => {
      store.dispatch(
        filesTreeListDirectory.fulfilled(
          { entries: [], totalCount: 0 },
          "req-unrelated",
          {
            hashId: REVISION,
            path: "/elsewhere",
          }
        )
      );
      await Promise.resolve();
    });

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);
  });

  // Opening the fallback stub (isFetched: false, no trackedNodeId yet)
  // while the root fetch is still in flight can't dispatch anything at
  // click time, and nothing else re-opens the row once the real node (with
  // a nodeId) replaces it — unless the click's intent is remembered and
  // replayed.
  it("replays an open made before a node's trackedNodeId was known, once it arrives", async () => {
    const store = renderConnected(["art"]);
    const ART_FALLBACK: FsNode = {
      name: "art",
      relativePath: "art",
      fullPath: `${REPO_PATH}/art`,
      type: "directory",
      isFetched: false,
      isOutOfView: true,
      isDirectlyOutOfView: true,
    };

    let resolveRoot: ((value: unknown) => void) | undefined;
    unwrapMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRoot = resolve;
        })
    );

    act(() => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
      );
    });

    // Opens before the root fetch (still pending) has given "art" a
    // trackedNodeId — nothing to fetch with yet, but the intent to open it
    // must be remembered.
    act(() => {
      getOnDirectoryClick()(ART_FALLBACK, true);
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1); // root only

    unwrapMock.mockResolvedValueOnce([]); // art's own (now-replayed) fetch
    await act(async () => {
      resolveRoot?.([{ name: "art", nodeId: 42, type: "directory", size: 0 }]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 42 })
    );
  });

  // The "already cached" check only updates on fulfillment, so it can't by
  // itself stop a second dispatch for a path whose first request is still
  // pending.
  it("does not fire a second tracked request for the same path while the first is still pending", async () => {
    const store = renderConnected(["art"]);
    await turnOnShowOutOfView(store);
    loreRevisionTreeListChildrenMock.mockClear();

    let resolveWeapons: ((value: unknown) => void) | undefined;
    unwrapMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWeapons = resolve;
        })
    );

    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);

    // A second attempt at the same path (a re-click, or the backfill effect
    // re-triggering off an unrelated filesTree change) while the first is
    // still unresolved must not start a competing request.
    act(() => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWeapons?.([]);
      await Promise.resolve();
    });
  });

  it("does not dispatch a disk listing for a tracked-only node", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);
    dispatchedActionTypes.length = 0;

    // filesTreeListDirectory runs for real when dispatched — jsdom's
    // missing window.api rejects it asynchronously, so flush that too.
    await act(async () => {
      getOnDirectoryClick()(TRACKED_ONLY_DIRECTORY, true);
      await Promise.resolve();
    });

    expect(dispatchedActionTypes).not.toContain(
      "filesTree/listDirectory/pending"
    );
  });

  it("still dispatches a disk listing for an ordinary (not tracked-only) node", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);
    dispatchedActionTypes.length = 0;

    await act(async () => {
      getOnDirectoryClick()(DIRECTORY_WITH_NODE_ID, true);
      await Promise.resolve();
    });

    expect(dispatchedActionTypes).toContain("filesTree/listDirectory/pending");
  });

  it("clears desiredOpenPaths on a revision change, so an old open intent can't fetch the new revision's same-named path", async () => {
    const store = renderConnected();
    await turnOnShowOutOfView(store);

    // Opens "art" on the old revision before it has a trackedNodeId — just
    // records the intent, nothing to fetch with yet.
    act(() => {
      getOnDirectoryClick()(
        { ...TRACKED_ONLY_DIRECTORY, trackedNodeId: undefined },
        true
      );
    });

    // Switch revisions without ever closing "art".
    const OTHER_REVISION = "rev-2";
    await act(async () => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            ...makePayload(),
            statusRevision: {
              repository: REPO_ID,
              branch: "b1",
              branchName: "main",
              revision: OTHER_REVISION,
              revisionNumber: 2,
              revisionLocal: OTHER_REVISION,
              revisionLocalNumber: 2,
            },
          } as unknown as SliceRepository,
          "req-2",
          { path: REPO_PATH }
        )
      );
    });

    unwrapMock.mockResolvedValueOnce([
      { name: "art", nodeId: 99, type: "directory", size: 0 },
    ]);
    loreRevisionTreeListChildrenMock.mockClear();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The new revision's root fetch (seeding "art" with nodeId 99) must not
    // immediately cascade into fetching "art" itself just because the old
    // revision's open intent for the same name was never cleared.
    expect(loreRevisionTreeListChildrenMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 99 })
    );
  });

  // A completion from an old revision's request could
  // clear the pending guard for a new revision's same-named path, letting a
  // duplicate request through.
  it("does not let an old revision's completion clear a new revision's in-flight guard for the same path", async () => {
    const store = renderConnected();

    let resolveOldRoot: ((value: unknown) => void) | undefined;
    unwrapMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldRoot = resolve;
        })
    );
    act(() => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
      );
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(1);

    // Switch revisions while the old revision's root request ("rev-1:"") is
    // still pending. The new revision's own root fetch, for the identically
    // keyed path (""), also stays pending.
    let resolveNewRoot: ((value: unknown) => void) | undefined;
    unwrapMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNewRoot = resolve;
        })
    );
    await act(async () => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            ...makePayload(),
            statusRevision: {
              repository: REPO_ID,
              branch: "b1",
              branchName: "main",
              revision: "rev-2",
              revisionNumber: 2,
              revisionLocal: "rev-2",
              revisionLocalNumber: 2,
            },
          } as unknown as SliceRepository,
          "req-2",
          { path: REPO_PATH }
        )
      );
      await Promise.resolve();
    });
    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(2);

    // The old revision's request settles. If the pending guard were keyed
    // by path alone (not revision + path), this would incorrectly clear
    // the guard for "rev-2"'s still-pending identical path too.
    await act(async () => {
      resolveOldRoot?.([]);
      await Promise.resolve();
    });

    // rev-2's own root request is still unresolved — toggling (standing in
    // for any unrelated re-render that re-evaluates the root effect) must
    // not see a falsely-cleared guard and fire a third, duplicate request.
    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: false })
      );
    });
    await act(async () => {
      store.dispatch(
        setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true })
      );
    });

    expect(loreRevisionTreeListChildrenMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveNewRoot?.([]);
      await Promise.resolve();
    });
  });
});
