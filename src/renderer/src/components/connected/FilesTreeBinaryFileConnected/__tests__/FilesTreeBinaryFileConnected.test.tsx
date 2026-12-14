// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The "Load preview" / spinner-after-1s / cancel / retry state machine for a
// file gated by the preview-size limit.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer, {
  type SliceRepository,
} from "@renderer/state/slices/repositoriesSlice";
import i18n from "@renderer/utils/i18n";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilesTreeBinaryFileConnected } from "../FilesTreeBinaryFileConnected";

import type { FilesTreeFile } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

const REPO_KEY = "repo-key";

const gatedFile: FilesTreeFile = {
  path: "/Content/level.umap",
  revision: "rev",
  content: new ArrayBuffer(0),
  parsedDiff: null,
  rows: [],
  rowsCount: 0,
  isBinary: true,
  byteLength: 300 * 1024 * 1024,
  isTooLargeToPreview: true,
};

function makeStore() {
  const repo = {
    id: "repo-id",
    repositoryPath: "/repo",
    repositoryName: "repo",
    statusRevision: { revisionLocal: "hash-1" },
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
    orgName: null,
    serverUrl: null,
  } as SliceRepository;

  return configureStore({
    reducer: { repositories: repositoriesReducer, filesTree: filesTreeReducer },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }),
    preloadedState: {
      repositories: {
        list: { [REPO_KEY]: repo },
        lastLoadedRepositoryHash: REPO_KEY,
        repositoryLoadError: null,
        currentUserOrgName: null,
        repoLastUpdated: {},
      },
    },
  });
}

const renderConnected = (file: FilesTreeFile) =>
  render(
    <Provider store={makeStore()}>
      <I18nextProvider i18n={i18n}>
        <FilesTreeBinaryFileConnected filePath={file.path} file={file} />
      </I18nextProvider>
    </Provider>
  );

beforeEach(() => {
  (window as { api?: unknown }).api = {
    loadRepositoryFile: vi.fn(),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FilesTreeBinaryFileConnected", () => {
  it("offers no Load preview button for a file over the force-load cap", () => {
    renderConnected({ ...gatedFile, exceedsForceLoadLimit: true });

    expect(
      screen.getByText(i18n.t("filesTree.files.too-large-to-preview-forced"))
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("loads the full content and the panel stops offering the button", async () => {
    (window.api as { loadRepositoryFile: unknown }).loadRepositoryFile = vi.fn(
      () =>
        Promise.resolve({
          content: new ArrayBuffer(8),
          byteLength: 8,
          isBinary: false,
        })
    );
    renderConnected(gatedFile);

    fireEvent.click(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    );

    await waitFor(() =>
      expect(
        screen.queryByText(i18n.t("filesTree.files.too-large-to-preview"))
      ).toBeNull()
    );
    expect(window.api.loadRepositoryFile).toHaveBeenCalledWith(gatedFile.path, {
      force: true,
    });
  });

  it("shows the offline message with Retry when the read fails as EIO", async () => {
    (window.api as { loadRepositoryFile: unknown }).loadRepositoryFile = vi.fn(
      () => Promise.reject(new Error("EIO: i/o error, read"))
    );
    renderConnected(gatedFile);

    fireEvent.click(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    );

    await waitFor(() =>
      expect(
        screen.getByText(i18n.t("filesTree.files.downloadOfflineError"))
      ).toBeTruthy()
    );
    expect(
      screen.getByText(i18n.t("filesTree.files.downloadRetry"))
    ).toBeTruthy();
  });

  it("relabels the button 'Try again' after Cancel, without an error", async () => {
    vi.useFakeTimers();
    try {
      // Never resolves on its own — only Cancel (dispatch().abort()) ends this.
      (window.api as { loadRepositoryFile: unknown }).loadRepositoryFile =
        vi.fn(() => new Promise(() => {}));
      renderConnected(gatedFile);

      fireEvent.click(
        screen.getByText(
          i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
        )
      );
      // Past the 1s delay: spinner + Cancel now show.
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      fireEvent.click(
        screen.getByText(i18n.t("filesTree.files.downloadCancel"))
      );
      // Flushes the aborted thunk's microtask chain under fake timers.
      await act(async () => {
        await Promise.resolve();
      });

      expect(
        screen.getByText(i18n.t("filesTree.files.loadPreviewRetry"))
      ).toBeTruthy();
      expect(
        screen.queryByText(i18n.t("filesTree.files.downloadError"))
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the previous file's error state when a different file is selected", async () => {
    (window.api as { loadRepositoryFile: unknown }).loadRepositoryFile = vi.fn(
      () => Promise.reject(new Error("EIO: i/o error, read"))
    );
    const store = makeStore();
    const otherGatedFile: FilesTreeFile = {
      ...gatedFile,
      path: "/Content/other.umap",
    };
    const wrap = (file: FilesTreeFile) => (
      <Provider store={store}>
        <I18nextProvider i18n={i18n}>
          <FilesTreeBinaryFileConnected filePath={file.path} file={file} />
        </I18nextProvider>
      </Provider>
    );
    const { rerender } = render(wrap(gatedFile));

    fireEvent.click(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    );
    await waitFor(() =>
      expect(
        screen.getByText(i18n.t("filesTree.files.downloadOfflineError"))
      ).toBeTruthy()
    );

    rerender(wrap(otherGatedFile));

    expect(
      screen.queryByText(i18n.t("filesTree.files.downloadOfflineError"))
    ).toBeNull();
    expect(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    ).toBeTruthy();
  });

  it("a stale aborted load can't overwrite a later load for the same file (A \u2192 B \u2192 A)", async () => {
    // Neither call's own promise ever resolves; the first call's dispatch
    // only settles via the abort triggered by leaving the file, and the
    // second stays "waiting" so a clobber would be visible as "Try again".
    (window.api as { loadRepositoryFile: unknown }).loadRepositoryFile = vi.fn(
      () => new Promise(() => {})
    );
    const store = makeStore();
    const otherGatedFile: FilesTreeFile = {
      ...gatedFile,
      path: "/Content/other.umap",
    };
    const wrap = (file: FilesTreeFile) => (
      <Provider store={store}>
        <I18nextProvider i18n={i18n}>
          <FilesTreeBinaryFileConnected filePath={file.path} file={file} />
        </I18nextProvider>
      </Provider>
    );
    const { rerender } = render(wrap(gatedFile));

    fireEvent.click(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    );

    // Leave /A for /B (aborts the first load) and come straight back.
    rerender(wrap(otherGatedFile));
    rerender(wrap(gatedFile));

    // Start a second load for /A before the first load's rejection settles.
    fireEvent.click(
      screen.getByText(
        i18n.t("filesTree.files.loadPreview", { size: "300.0 MB" })
      )
    );

    // Flushes the first load's now-stale abort rejection.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // If the stale rejection won, this would show "Try again" instead.
    expect(
      screen.queryByText(i18n.t("filesTree.files.loadPreviewRetry"))
    ).toBeNull();
  });
});
