// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { MAX_MARKDOWN_PREVIEW_CHARS } from "@renderer/components/FilesTreeMarkdownFile";
import {
  filesTreeLoadFile,
  filesTreeLoadFileContentRead,
} from "@renderer/state/actions/filesTreeLoadFile";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { lowlight } from "@renderer/utils/highlight/lowlight";
import i18n from "@renderer/utils/i18n";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { MAX_FORCE_LOAD_BYTES, TEXT_PREVIEW_MAX_BYTES } from "@shared/fs";
import { render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { FilesTreeFileConnected } from "../FilesTreeFileConnected";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsFile } from "@shared/fs";

const REPO_ID = "repo-1";
const REPO_PATH = "/repos/preview";
const REVISION = "rev-1";
const FILE_PATH = "media/clip.mp4";

const makeRepository = (path: string, action: LoreFileAction) =>
  ({
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    repositoryName: "preview",
    statusRevision: {
      repository: REPO_ID,
      branch: "b1",
      branchName: "main",
      revision: REVISION,
      revisionNumber: 1,
      revisionLocal: REVISION,
      revisionLocalNumber: 1,
    },
    statusFiles: [
      {
        path,
        size: 0,
        action,
        type: 1,
        flagStaged: 0,
        flagConflict: 0,
        flagDirty: 1,
        fromPath: "",
      },
    ],
    ignoredPaths: [],
    orgName: null,
    serverUrl: null,
  }) as unknown as SliceRepository;

// What LOAD_REPOSITORY_FILE returns for a file missing on disk (fs.ts catch).
const missingOnDisk = {
  content: "",
  byteLength: 0,
  isBinary: false,
} as unknown as FsFile;

// Long lines keep the line count, and so diff parsing and row building, small.
const LONG_LINE = "x".repeat(999);
const LINES_OVER_PREVIEW_LIMIT = MAX_MARKDOWN_PREVIEW_CHARS / 1000 + 1;

const binaryPatch =
  "--- a/file\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-\0\0\0\u0018ftypmp42\n-\0\0\u0001moov\n";

const renderFile = (
  path: string,
  action: LoreFileAction,
  file: FsFile,
  patch: string,
  { diffPending = false }: { diffPending?: boolean } = {}
) => {
  const pathname = buildFileBrowserUrl(REPO_ID, "main", path);
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });

  store.dispatch(
    loreLoadRepository.fulfilled(makeRepository(path, action), "load", {
      path: REPO_PATH,
    })
  );
  const loadArgs = {
    hashId: REVISION,
    path: `/${path}`,
    repositoryPath: REPO_PATH,
  };
  store.dispatch(filesTreeLoadFile.pending("file", loadArgs));
  store.dispatch(
    filesTreeLoadFileContentRead({
      hashId: REVISION,
      path: `/${path}`,
      requestId: "file",
      file,
    })
  );
  if (!diffPending) {
    store.dispatch(
      filesTreeLoadFile.fulfilled(
        {
          file,
          fileDiffData: { path, patch, action },
          metadata: null,
        },
        "file",
        loadArgs
      )
    );
  }

  return render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <FilesTreeFileConnected />
      </I18nextProvider>
    </Provider>
  );
};

beforeAll(() => {
  // jsdom lacks ResizeObserver, which the text view's virtualizer observes on mount.
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

const textFile = (text: string) => {
  const encoded = new TextEncoder().encode(text);
  return {
    content: encoded.buffer,
    byteLength: encoded.byteLength,
    isBinary: false,
  } as unknown as FsFile;
};

describe("FilesTreeFileConnected", () => {
  it("shows the text while its changes are still loading", () => {
    renderFile("notes.txt", LoreFileAction.ADD, textFile("hello\n"), "", {
      diffPending: true,
    });

    // The virtualized text rows need layout jsdom lacks, so check the view is up.
    expect(screen.queryByText(i18n.t("filesTree.files.loading"))).toBeNull();
    expect(
      screen.queryByText(i18n.t("filesTree.files.no-selected"))
    ).toBeNull();
    expect(
      screen.getByText(i18n.t("filesTree.files.loadingChanges"))
    ).toBeTruthy();
  });

  it("drops the changes label once the diff has loaded", () => {
    renderFile("notes.txt", LoreFileAction.ADD, textFile("hello\n"), "");

    expect(
      screen.queryByText(i18n.t("filesTree.files.loadingChanges"))
    ).toBeNull();
  });

  it("keeps the spinner for a deleted file until its diff arrives", () => {
    renderFile(FILE_PATH, LoreFileAction.DELETE, missingOnDisk, binaryPatch, {
      diffPending: true,
    });

    expect(screen.getByText(i18n.t("filesTree.files.loading"))).toBeTruthy();
    expect(
      screen.queryByText(i18n.t("filesTree.files.no-selected"))
    ).toBeNull();
  });

  it("shows the unsupported state for a deleted binary, not the text viewer", () => {
    const { container } = renderFile(
      FILE_PATH,
      LoreFileAction.DELETE,
      missingOnDisk,
      binaryPatch
    );

    expect(
      screen.getByText("Preview is not supported for this file type")
    ).toBeTruthy();
    expect(screen.getByText("MP4 file")).toBeTruthy();
    expect(
      screen.queryByText(i18n.t("filesTree.files.no-selected"))
    ).toBeNull();
    expect(container.textContent).not.toContain("ftypmp42");
  });

  // DCO has no precise extension, so it is preview-only with the Code toggle
  // disabled; the too-large notice would point at a view it cannot open.
  it("shows a large preview-only file in the text view, not the Markdown notice", () => {
    const text = `${LONG_LINE}\n`.repeat(LINES_OVER_PREVIEW_LIMIT);
    const encoded = new TextEncoder().encode(text);
    const file = {
      content: encoded.buffer,
      byteLength: encoded.byteLength,
      isBinary: false,
    } as unknown as FsFile;

    const { container } = renderFile("DCO", LoreFileAction.ADD, file, "");

    expect(container.querySelector("[data-markdown-root]")).toBeNull();
    expect(
      screen.queryByText(i18n.t("filesTree.files.markdownTooLarge"))
    ).toBeNull();
  });

  it("shows a large deleted preview-only file in the text view, not the Markdown notice", () => {
    // Deleted rows are highlighted line by line with no language, so each one
    // runs highlightAuto; stubbed so the test measures view selection, not that.
    vi.spyOn(lowlight, "highlightAuto").mockReturnValue({
      type: "root",
      children: [],
    });
    const patch = `--- a/DCO\n+++ /dev/null\n@@ -1,${LINES_OVER_PREVIEW_LIMIT} +0,0 @@\n${`-${LONG_LINE}\n`.repeat(LINES_OVER_PREVIEW_LIMIT)}`;

    const { container } = renderFile(
      "DCO",
      LoreFileAction.DELETE,
      missingOnDisk,
      patch
    );

    expect(container.querySelector("[data-markdown-root]")).toBeNull();
    expect(
      screen.queryByText(i18n.t("filesTree.files.markdownTooLarge"))
    ).toBeNull();
  });

  it("renders a small deleted preview-only file as Markdown", () => {
    const patch = "--- a/DCO\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-# Certificate\n";

    const { container } = renderFile(
      "DCO",
      LoreFileAction.DELETE,
      missingOnDisk,
      patch
    );

    expect(container.querySelector("[data-markdown-root]")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Certificate" })).toBeTruthy();
  });

  it("scopes a preview-only file's image URLs to the active repository", () => {
    const patch =
      "--- a/DCO\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-![logo](logo.png)\n";

    const { container } = renderFile(
      "DCO",
      LoreFileAction.DELETE,
      missingOnDisk,
      patch
    );

    const src = container.querySelector("img")?.getAttribute("src") ?? "";
    expect(src).toContain(`repo=${encodeURIComponent(REPO_PATH)}`);
  });

  describe("preview size limit", () => {
    // What LOAD_REPOSITORY_FILE returns for a text file over each limit.
    const gatedText = {
      content: new ArrayBuffer(0),
      byteLength: 40 * 1024 * 1024,
      size: 40 * 1024 * 1024,
      isBinary: true,
      isTooLargeToPreview: true,
    } as unknown as FsFile;
    const overForceLoadText = {
      content: new ArrayBuffer(0),
      byteLength: 100 * 1024 * 1024,
      size: 100 * 1024 * 1024,
      isBinary: true,
      isTooLargeToPreview: true,
      exceedsForceLoadLimit: true,
    } as unknown as FsFile;

    it("offers Load preview for a text file between the two limits", () => {
      expect(TEXT_PREVIEW_MAX_BYTES).toBe(32 * 1024 * 1024);
      renderFile("logs/big.txt", LoreFileAction.ADD, gatedText, "");

      expect(
        screen.getByText(i18n.t("filesTree.files.too-large-to-preview"))
      ).toBeTruthy();
      expect(
        screen.getByText(
          i18n.t("filesTree.files.too-large-to-preview-size", {
            size: "40.0 MB",
            limit: "32.0 MB",
          })
        )
      ).toBeTruthy();
      expect(
        screen.getByText(
          i18n.t("filesTree.files.loadPreview", { size: "40.0 MB" })
        )
      ).toBeTruthy();
      expect(
        screen.queryByText(i18n.t("filesTree.files.preview-not-supported"))
      ).toBeNull();
    });

    it("names the force-load cap and offers no Load button over it", () => {
      expect(MAX_FORCE_LOAD_BYTES).toBe(64 * 1024 * 1024);
      renderFile("logs/huge.txt", LoreFileAction.ADD, overForceLoadText, "");

      expect(
        screen.getByText(i18n.t("filesTree.files.too-large-to-preview-forced"))
      ).toBeTruthy();
      expect(
        screen.getByText(
          i18n.t("filesTree.files.too-large-to-preview-size", {
            size: "100.0 MB",
            limit: "64.0 MB",
          })
        )
      ).toBeTruthy();
      expect(
        screen.queryByText(
          i18n.t("filesTree.files.loadPreview", { size: "100.0 MB" })
        )
      ).toBeNull();
      expect(
        screen.queryByText(i18n.t("filesTree.files.preview-not-supported"))
      ).toBeNull();
    });

    it("keeps the unsupported-type message for a binary type", () => {
      const binary = {
        content: new ArrayBuffer(0),
        byteLength: 2048,
        size: 2048,
        isBinary: true,
      } as unknown as FsFile;

      renderFile(FILE_PATH, LoreFileAction.ADD, binary, "");

      expect(
        screen.getByText(i18n.t("filesTree.files.preview-not-supported"))
      ).toBeTruthy();
      expect(screen.getByText("MP4 file, 2 KB")).toBeTruthy();
      expect(
        screen.queryByText(i18n.t("filesTree.files.too-large-to-preview"))
      ).toBeNull();
    });

    it("still previews a small text file", () => {
      renderFile("notes.txt", LoreFileAction.ADD, textFile("hello\n"), "");

      expect(screen.queryByTestId("preview-unsupported-icon")).toBeNull();
      expect(
        screen.queryByText(i18n.t("filesTree.files.too-large-to-preview"))
      ).toBeNull();
      expect(
        screen.queryByText(i18n.t("filesTree.files.no-selected"))
      ).toBeNull();
    });
  });
});
