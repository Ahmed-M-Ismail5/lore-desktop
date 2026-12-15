// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { cleanup, render } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as OperationModule from "@renderer/observability/operation";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsListing, FsNode } from "@shared/fs";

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

type FakeOperation = OperationModule.OperationHandle & {
  markFirstVisible: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
};

const opened: FakeOperation[] = [];

function makeOperation(): FakeOperation {
  let done = false;
  let resolveVisible: (visible: boolean) => void = () => undefined;
  const visible = new Promise<boolean>((resolve) => {
    resolveVisible = resolve;
  });
  return {
    ipc: (_channel: string, call: () => Promise<unknown>) => call(),
    isDone: () => done,
    whenFirstVisible: () => visible,
    settleWhenVisible: vi.fn(),
    settle: vi.fn(() => {
      done = true;
      resolveVisible(false);
    }),
    markFirstVisible: vi.fn(() => resolveVisible(true)),
  } as unknown as FakeOperation;
}

vi.mock("@renderer/observability/operation", async (importOriginal) => ({
  ...(await importOriginal<typeof OperationModule>()),
  openOperation: () => {
    const operation = makeOperation();
    opened.push(operation);
    return operation;
  },
}));

const { FilesTreeConnected } = await import("../FilesTreeConnected");

const REPO_PATH = "/repos/expand-operation";
const REPO_ID = "repo-expand-operation";

const statusRead = loreLoadRepository.fulfilled(
  {
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    repositoryName: "expand-operation",
    statusRevision: {
      repository: REPO_ID,
      branch: "b1",
      branchName: "main",
      revision: "rev-1",
      revisionNumber: 1,
      revisionLocal: "rev-1",
      revisionLocalNumber: 1,
    },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
    orgName: null,
    serverUrl: null,
  } as unknown as SliceRepository,
  "req",
  { path: REPO_PATH }
);

const DIRECTORY: FsNode = {
  name: "art",
  relativePath: "art",
  fullPath: `${REPO_PATH}/art`,
  type: "directory",
};

let frames: (() => void)[];
let tasks: (() => void)[];
let listings: Array<() => void>;

class FakeMessageChannel {
  port1 = { onmessage: null as (() => void) | null, close: vi.fn() };
  port2 = {
    postMessage: () => tasks.push(() => this.port1.onmessage?.()),
    close: vi.fn(),
  };
}

function paint() {
  act(() => {
    const pendingFrames = frames;
    frames = [];
    for (const frame of pendingFrames) frame();
    const pendingTasks = tasks;
    tasks = [];
    for (const task of pendingTasks) task();
  });
}

async function landListings() {
  await act(async () => {
    const pending = listings;
    listings = [];
    for (const resolve of pending) resolve();
  });
}

function renderAndExpand() {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });
  act(() => {
    store.dispatch(statusRead);
  });
  const view = render(
    <Provider store={store}>
      <FilesTreeConnected />
    </Provider>
  );
  const onDirectoryClick = captured[captured.length - 1].onDirectoryClick as (
    node: FsNode,
    willOpen: boolean
  ) => void;
  act(() => onDirectoryClick(DIRECTORY, true));
  return view;
}

beforeEach(() => {
  captured.length = 0;
  opened.length = 0;
  frames = [];
  tasks = [];
  listings = [];
  window.api = {
    getRepositoryFs: () =>
      new Promise<FsListing>((resolve) =>
        listings.push(() => resolve({ entries: [], totalCount: 0 }))
      ),
  } as unknown as typeof window.api;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

afterEach(() => {
  // RTK's autoBatch arms a 100 ms fallback timer that calls cancelAnimationFrame; it outlives the test when
  // an unmount's cancelAnimationFrame drops RTK's frame. Fire it while the stubs exist, or it throws after teardown.
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("FilesTreeConnected — expand operation", () => {
  it("marks after paint and leaves the operation alone on a later unmount", async () => {
    const { unmount } = renderAndExpand();
    const [operation] = opened;

    await landListings();
    paint();
    expect(operation.markFirstVisible).toHaveBeenCalledWith(false);

    // The pending entry is dropped once whenFirstVisible resolves.
    await Promise.resolve();
    unmount();
    expect(operation.settle).not.toHaveBeenCalled();
  });

  it("settles cancelled and marks nothing when unmounted before paint", async () => {
    const { unmount } = renderAndExpand();
    const [operation] = opened;

    await landListings();
    unmount();
    paint();

    expect(operation.settle).toHaveBeenCalledWith("cancelled");
    expect(operation.markFirstVisible).not.toHaveBeenCalled();
  });

  it("settles cancelled when the listing lands after unmount", async () => {
    const { unmount } = renderAndExpand();
    const [operation] = opened;

    unmount();
    await landListings();
    paint();

    expect(operation.settle).toHaveBeenCalledWith("cancelled");
    expect(operation.markFirstVisible).not.toHaveBeenCalled();
  });
});
