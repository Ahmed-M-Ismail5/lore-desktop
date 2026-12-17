// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buildConflictsUrl } from "@renderer/utils/urlHelpers";
import { ConflictResolutionSide } from "@shared/conflicts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import submitFlowReducer, {
  initialState,
  setAllBlockConflictResolutions,
  setAllBlockConflictResolutionsForFiles,
  setConflictResolutions,
} from "../../slices/submitFlowSlice";
import { conflictFileWriteMiddleware } from "../conflictFileWriteMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";

const encode = (text: string) => new TextEncoder().encode(text).buffer;
const conflicted = "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n";

const fileEntry = (text: string) => ({
  file: { content: encode(text), byteLength: text.length },
});

const filesFor = (paths: string[]) => {
  const bucket: Record<string, unknown> = {};
  for (const path of paths) {
    bucket[`/${path}`] = fileEntry(conflicted);
    bucket[`/${path}~mine`] = fileEntry("a\n");
    bucket[`/${path}~theirs`] = fileEntry("b\n");
  }
  return bucket;
};

const saveRepositoryFile = vi.fn(() => Promise.resolve(2));

beforeEach(() => {
  saveRepositoryFile.mockClear();
  (window as unknown as { api: unknown }).api = { saveRepositoryFile };
});

const run = (
  paths: string[],
  resolution: ConflictResolutionSide,
  selectedFile = "other.txt"
) => {
  let state = {
    repositories: {
      lastLoadedRepositoryHash: "repo-hash",
      list: {
        "repo-hash": {
          id: "repo-1",
          repositoryPath: "/repos/one",
          statusRevision: { revisionLocal: "hash-1" },
        },
      },
    },
    router: {
      location: { pathname: buildConflictsUrl("repo-1", selectedFile) },
    },
    filesTree: { files: { "hash-1": filesFor(paths) } },
    submitFlow: initialState,
  } as unknown as RootState;
  const dispatch = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => state,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const handle = conflictFileWriteMiddleware(storeApi)((action) => {
    state = {
      ...state,
      submitFlow: submitFlowReducer(state.submitFlow, action as UnknownAction),
    };
  });
  dispatch.mockImplementation(handle);
  handle(
    setConflictResolutions({
      repositoryId: "repo-1",
      filePaths: paths,
      resolution,
    })
  );
  return dispatch;
};

describe("conflictFileWriteMiddleware batch resolution", () => {
  it("writes each file and updates block state in one dispatch", () => {
    const dispatch = run(
      ["a.txt", "b.txt", "c.txt"],
      ConflictResolutionSide.OURS
    );

    expect(saveRepositoryFile).toHaveBeenCalledTimes(3);
    expect(saveRepositoryFile).toHaveBeenCalledWith(
      "a.txt",
      "a\n",
      expect.any(String)
    );
    const blockActions = dispatch.mock.calls.filter(
      ([action]) =>
        setAllBlockConflictResolutionsForFiles.match(action) ||
        setAllBlockConflictResolutions.match(action)
    );
    expect(blockActions).toHaveLength(1);
    expect(blockActions[0][0].payload.files).toEqual([
      { filePath: "a.txt", totalBlocks: 1 },
      { filePath: "b.txt", totalBlocks: 1 },
      { filePath: "c.txt", totalBlocks: 1 },
    ]);
  });

  it("saves the merged text of the open file once, with the side the batch picked", async () => {
    run(["a.txt", "b.txt", "c.txt"], ConflictResolutionSide.THEIRS, "b.txt");
    await vi.waitFor(() => expect(saveRepositoryFile).toHaveBeenCalledTimes(4));

    expect(saveRepositoryFile.mock.calls).toEqual([
      ["a.txt", "b\n", expect.any(String)],
      ["b.txt", "b\n", expect.any(String)],
      ["c.txt", "b\n", expect.any(String)],
      ["b.txt", "b\n", expect.any(String)],
    ]);
  });

  it("writes nothing when unresolving", () => {
    const dispatch = run(["a.txt"], ConflictResolutionSide.INDETERMINATE);

    expect(saveRepositoryFile).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
