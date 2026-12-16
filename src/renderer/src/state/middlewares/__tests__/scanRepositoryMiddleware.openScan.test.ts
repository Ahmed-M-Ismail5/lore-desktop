// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { repositoryLoadReadsDone } from "../../actions/repositoryLoadReadsDone";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "../../slices/repositoriesSlice";
import { scanRepositoryMiddleware } from "../scanRepositoryMiddleware";

import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_PATH = "/repo";
const REPO_ID = "repo-1";
const REPO_KEY = hashRepositoryPath(REPO_PATH);

const awaitLoreInvokeMock = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () => {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  },
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

const scanEvents: LoreEvent[] = [
  {
    tag: LoreEventTag.REPOSITORY_STATUS_FILE,
    data: { path: "added.txt", flagAdded: true },
  },
  {
    tag: LoreEventTag.FILTER_EXCLUDE,
    data: { path: "build.log", reason: false },
  },
  { tag: LoreEventTag.FILTER_EXCLUDE, data: { path: "Art", reason: true } },
] as unknown as LoreEvent[];

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      router: () => ({ location: { pathname: `/repository/${REPO_ID}` } }),
      filesTree: () => ({ list: {} }),
    },
    preloadedState: {
      repositories: {
        ...repositoriesInitialState,
        list: {
          [REPO_KEY]: {
            id: REPO_ID,
            repositoryPath: REPO_PATH,
            statusRevision: { branch: "main" },
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
            fileCount: 5,
          } as unknown as SliceRepository,
        },
      },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        scanRepositoryMiddleware
      ),
  });

const scanCalls = () =>
  awaitLoreInvokeMock.mock.calls.filter(
    ([options]: [AwaitLoreInvokeOptions<{ scan?: boolean }>]) =>
      options.args.loreLibArgs?.scan
  );

describe("open scan through the real reducer and middleware", () => {
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        scanEvents.forEach((event) => options.onEvent?.(event));
        return { status: 0 };
      }
    );
    (window as unknown as { api: unknown }).api = new Proxy(
      {},
      { get: () => vi.fn(async () => true) }
    );
  });

  it("[open-scan] keeps the scan's results over the load's stale read, with no second scan", async () => {
    const store = makeStore();

    store.dispatch(
      repositoryLoadReadsDone({
        requestId: "req-1",
        repositoryPath: REPO_PATH,
        repositoryId: REPO_ID,
        hasConflict: false,
      })
    );
    await vi.waitFor(() =>
      expect(store.getState().repositories.list[REPO_KEY].scanState).toBe(
        "scanned"
      )
    );
    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: REPO_ID,
          repositoryPath: REPO_PATH,
          statusRevision: { branch: "main" },
          statusFiles: [],
          ignoredPaths: [],
          outOfViewPaths: [],
          fileCount: 5,
        } as unknown as SliceRepository,
        "req-1",
        { path: REPO_PATH }
      )
    );
    await Promise.resolve();

    const entry = store.getState().repositories.list[REPO_KEY];
    expect(entry.statusFiles).toEqual([{ path: "added.txt", flagAdded: true }]);
    expect(entry.ignoredPaths).toEqual(["build.log"]);
    expect(entry.outOfViewPaths).toEqual(["Art"]);
    expect(entry.scanState).toBe("scanned");
    expect(entry.scanCommandId).toBeUndefined();
    expect(scanCalls()).toHaveLength(1);
  });
});
