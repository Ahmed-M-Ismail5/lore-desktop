// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ConflictResolutionSide } from "@shared/conflicts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { conflictFileWriteMiddleware } from "./conflictFileWriteMiddleware";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { setConflictResolution } from "../slices/submitFlowSlice";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock(
  "../selectors/lastLoadedRepositorySelector",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    lastLoadedRepositorySelector: vi.fn(),
  })
);

const REVISION = "rev-1";
const FILE_PATH = "big.log";

const textFile = (text: string) => ({
  file: {
    content: new TextEncoder().encode(text).buffer,
    byteLength: text.length,
    isBinary: false,
  },
});

const runResolution = (
  files: Record<string, unknown>,
  resolution: ConflictResolutionSide
) => {
  const storeApi = {
    dispatch: vi.fn(),
    getState: () =>
      ({
        filesTree: { files: { [REVISION]: files } },
        submitFlow: { conflictOriginalContents: {} },
      }) as unknown as RootState,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;

  conflictFileWriteMiddleware(storeApi)(vi.fn())(
    setConflictResolution({
      repositoryId: "repo-1",
      filePath: FILE_PATH,
      resolution,
    })
  );
  return storeApi.dispatch;
};

describe("conflictFileWriteMiddleware", () => {
  const saveRepositoryFile = vi.fn(() => Promise.resolve(0));

  beforeEach(() => {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      id: "repo-1",
      repositoryPath: "/repos/one",
      statusRevision: { revisionLocal: REVISION },
    } as SliceRepository);
    vi.stubGlobal("window", { api: { saveRepositoryFile } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    saveRepositoryFile.mockClear();
  });

  it("does not write the working file when the chosen side is over the preview limit", () => {
    const dispatch = runResolution(
      {
        [`/${FILE_PATH}`]: textFile("<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n"),
        [`/${FILE_PATH}~mine`]: textFile("x\n"),
        [`/${FILE_PATH}~theirs`]: {
          file: {
            content: new ArrayBuffer(0),
            byteLength: 40 * 1024 * 1024,
            isBinary: true,
            isTooLargeToPreview: true,
          },
        },
      },
      ConflictResolutionSide.THEIRS
    );

    expect(saveRepositoryFile).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("writes the chosen side when it is text", () => {
    runResolution(
      {
        [`/${FILE_PATH}`]: textFile("<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n"),
        [`/${FILE_PATH}~mine`]: textFile("x\n"),
        [`/${FILE_PATH}~theirs`]: textFile("y\n"),
      },
      ConflictResolutionSide.THEIRS
    );

    expect(saveRepositoryFile).toHaveBeenCalledWith(
      FILE_PATH,
      "y\n",
      "/repos/one"
    );
  });
});
