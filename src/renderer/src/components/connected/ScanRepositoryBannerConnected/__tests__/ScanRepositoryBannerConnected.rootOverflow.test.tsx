// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore } from "@reduxjs/toolkit";
import { currentRepositoryIsScannedSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import alertBannersReducer from "@renderer/state/slices/alertBannersSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
  type SliceRepository,
} from "@renderer/state/slices/repositoriesSlice";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ScanRepositoryBannerConnected } from "../ScanRepositoryBannerConnected";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type { FsNode } from "@shared/fs";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () =>
    Object.assign(new Error("Aborted"), { name: "AbortError" }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

const REPO_PATH = "/repo";
const REPO_KEY = hashRepositoryPath(REPO_PATH);
const REVISION = "rev-1";

function createTestStore(
  nodes: FsNode[],
  repoOverrides: Partial<SliceRepository> = {}
) {
  const repo = {
    id: "repo-1",
    repositoryPath: REPO_PATH,
    repositoryName: "repo",
    statusRevision: { branch: "main", revisionLocal: REVISION },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
    orgName: null,
    serverUrl: null,
    fileCount: 2_000_000,
    scanState: "unscanned" as const,
    unscannedChanges: {
      folderPath: REPO_PATH,
      folderRelativePath: "",
    },
    ...repoOverrides,
  } as unknown as SliceRepository;

  return configureStore({
    reducer: {
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      alertBanners: alertBannersReducer,
    },
    preloadedState: {
      repositories: {
        ...repositoriesInitialState,
        lastLoadedRepositoryHash: REPO_KEY,
        list: { [REPO_KEY]: repo },
      },
      filesTree: {
        list: { [REVISION]: nodes },
        loadingDirs: {},
      },
    },
  });
}

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
  awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
  (window as unknown as { api: { loreCancel: unknown } }).api = {
    loreCancel: vi.fn(),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("ScanRepositoryBannerConnected root-overflow flow", () => {
  it("clears root overflow and unlocks commits once loaded folders cover the whole tree", async () => {
    const store = createTestStore([
      {
        name: "Content",
        relativePath: "Content",
        fullPath: "/repo/Content",
        type: "directory",
        children: [],
      },
      {
        name: "Source",
        relativePath: "Source",
        fullPath: "/repo/Source",
        type: "directory",
        children: [],
      },
    ]);

    render(
      <Provider store={store}>
        <ScanRepositoryBannerConnected />
      </Provider>
    );

    expect(currentRepositoryIsScannedSelector(store.getState() as never)).toBe(
      false
    );

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    await waitFor(() => {
      expect(store.getState().repositories.list[REPO_KEY]?.scanState).toBe(
        "scanned"
      );
    });

    expect(
      store.getState().repositories.list[REPO_KEY]?.unscannedChanges
    ).toBeUndefined();
    expect(currentRepositoryIsScannedSelector(store.getState() as never)).toBe(
      true
    );
    expect(
      screen.queryByText("filesTree.scanBanner.changesDetected")
    ).toBeNull();
    expect(screen.getByText("filesTree.scanBanner.upToDate")).toBeTruthy();
  });

  it("offers scanning remaining folders after a partial root-overflow scan and clears when they finish", async () => {
    const store = createTestStore([
      {
        name: "Content",
        relativePath: "Content",
        fullPath: "/repo/Content",
        type: "directory",
        children: [],
      },
      {
        name: "Source",
        relativePath: "Source",
        fullPath: "/repo/Source",
        type: "directory",
      },
      {
        name: "Tools",
        relativePath: "Tools",
        fullPath: "/repo/Tools",
        type: "directory",
      },
    ]);

    render(
      <Provider store={store}>
        <ScanRepositoryBannerConnected />
      </Provider>
    );

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    await waitFor(() => {
      expect(
        store.getState().repositories.list[REPO_KEY]?.unscannedChanges
      ).toEqual({
        folderPath: REPO_PATH,
        folderRelativePath: "",
        remainingPaths: ["Source", "Tools"],
      });
    });

    expect(store.getState().repositories.list[REPO_KEY]?.scanState).toBe(
      "scanned"
    );
    expect(currentRepositoryIsScannedSelector(store.getState() as never)).toBe(
      true
    );
    expect(
      screen.getByText("filesTree.scanBanner.remainingChangesDetected")
    ).toBeTruthy();

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanRemaining"));

    await waitFor(() => {
      expect(
        store.getState().repositories.list[REPO_KEY]?.unscannedChanges
      ).toBeUndefined();
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    expect(awaitLoreInvokeMock.mock.calls[0][0].args.loreLibArgs.paths).toEqual(
      ["/repo/Content"]
    );
    expect(awaitLoreInvokeMock.mock.calls[1][0].args.loreLibArgs.paths).toEqual(
      ["/repo/Source", "/repo/Tools"]
    );
    expect(screen.getByText("filesTree.scanBanner.upToDate")).toBeTruthy();
  });
});
