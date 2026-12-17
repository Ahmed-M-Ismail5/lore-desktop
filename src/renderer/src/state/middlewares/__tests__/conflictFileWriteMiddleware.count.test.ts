// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buildConflictsUrl } from "@renderer/utils/urlHelpers";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { lastLoadedRepositoryConflictsCountSelector } from "../../selectors/lastLoadedRepositoryConflictsCountSelector";
import submitFlowReducer, {
  initialState,
  setAllBlockConflictResolutions,
  setConflictResolution,
} from "../../slices/submitFlowSlice";
import { conflictFileWriteMiddleware } from "../conflictFileWriteMiddleware";
import { clearEditorDivergence } from "../conflictFileWriteQueue";

import type { AppDispatch, RootState } from "../../store";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";

const encode = (text: string) => new TextEncoder().encode(text).buffer;
const conflicted =
  "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n" +
  "<<<<<<< ours\nc\n=======\nd\n>>>>>>> theirs\n";
const fileEntry = (text: string) => ({
  file: { content: encode(text), byteLength: text.length },
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const conflictStatus = (path: string) =>
  ({
    path,
    size: 100,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 1,
    flagConflictUnresolved: 1,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as LoreRepositoryStatusFileEventData;

const setup = () => {
  (window as unknown as { api: unknown }).api = {
    saveRepositoryFile: vi.fn(() => Promise.resolve(4)),
  };
  const bucket: Record<string, unknown> = {};
  for (const name of ["a.txt", "b.txt"]) {
    bucket[`/${name}`] = fileEntry(conflicted);
    bucket[`/${name}~mine`] = fileEntry("a\nc\n");
    bucket[`/${name}~theirs`] = fileEntry("b\nd\n");
  }
  let state = {
    repositories: {
      lastLoadedRepositoryHash: "repo-hash",
      list: {
        "repo-hash": {
          id: "repo-1",
          repositoryPath: "/repos/one",
          statusFiles: [conflictStatus("a.txt"), conflictStatus("b.txt")],
          statusRevision: { revisionLocal: "hash-1" },
        },
      },
    },
    router: { location: { pathname: buildConflictsUrl("repo-1", "a.txt") } },
    filesTree: { files: { "hash-1": bucket } },
    submitFlow: initialState,
  } as unknown as RootState;
  const storeApi = {
    dispatch: vi.fn(),
    getState: () => state,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const handle = conflictFileWriteMiddleware(storeApi)((action) => {
    state = {
      ...state,
      submitFlow: submitFlowReducer(state.submitFlow, action as UnknownAction),
    };
  });
  (storeApi.dispatch as ReturnType<typeof vi.fn>).mockImplementation(handle);
  const select = (filePath: string) => {
    state = {
      ...state,
      router: {
        location: { pathname: buildConflictsUrl("repo-1", filePath) },
      },
    } as unknown as RootState;
  };
  const refreshFromLore = () => {
    const repo = state.repositories.list["repo-hash"];
    state = {
      ...state,
      repositories: {
        ...state.repositories,
        list: {
          "repo-hash": {
            ...repo,
            statusFiles: [conflictStatus("a.txt"), conflictStatus("b.txt")],
          },
        },
      },
    } as unknown as RootState;
  };
  const acceptAll = (filePath: string) => {
    select(filePath);
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
  };
  const count = () =>
    lastLoadedRepositoryConflictsCountSelector(state).unresolved;
  return { handle, acceptAll, refreshFromLore, count };
};

describe("conflict count through Accept All", () => {
  afterEach(() => clearEditorDivergence("repo-1"));

  it("follows saves, survives a Lore refresh, and restores on undo", async () => {
    const { handle, acceptAll, refreshFromLore, count } = setup();
    expect(count()).toBe(2);

    acceptAll("a.txt");
    await flush();
    expect(count()).toBe(1);

    acceptAll("b.txt");
    await flush();
    expect(count()).toBe(0);

    refreshFromLore();
    expect(count()).toBe(0);

    handle(
      setConflictResolution({
        repositoryId: "repo-1",
        filePath: "b.txt",
        resolution: ConflictResolutionSide.INDETERMINATE,
      })
    );
    expect(count()).toBe(1);
  });
});
