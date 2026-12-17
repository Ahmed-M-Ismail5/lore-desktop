// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buildConflictsUrl } from "@renderer/utils/urlHelpers";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import submitFlowReducer, {
  initialState,
  setAllBlockConflictResolutions,
  setBlockConflictResolution,
  setBlockManuallyEdited,
  setConflictResolution,
} from "../../slices/submitFlowSlice";
import { conflictFileWriteMiddleware } from "../conflictFileWriteMiddleware";
import {
  clearEditorDivergence,
  enqueueFileWrite,
  invalidateFileWrites,
  setEditorDirty,
} from "../conflictFileWriteQueue";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";

const encode = (text: string) => new TextEncoder().encode(text).buffer;
const conflicted =
  "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n" +
  "<<<<<<< ours\nc\n=======\nd\n>>>>>>> theirs\n";

const fileEntry = (text: string) => ({
  file: { content: encode(text), byteLength: text.length },
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (save: () => Promise<number>) => {
  (window as unknown as { api: unknown }).api = {
    saveRepositoryFile: vi.fn(save),
  };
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
    router: { location: { pathname: buildConflictsUrl("repo-1", "a.txt") } },
    filesTree: {
      files: {
        "hash-1": {
          "/a.txt": fileEntry(conflicted),
          "/a.txt~mine": fileEntry("a\nc\n"),
          "/a.txt~theirs": fileEntry("b\nd\n"),
        },
      },
    },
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
  const choose = (blockIndex: number) =>
    handle(
      setBlockConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
  return { dispatch, choose, handle, getState: () => state };
};

const resolutionDispatches = (dispatch: ReturnType<typeof vi.fn>) =>
  dispatch.mock.calls.filter(([action]) => setConflictResolution.match(action));

describe("conflictFileWriteMiddleware block completion", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => clearEditorDivergence("repo-1"));

  it("records MANUAL after the merged content saves with every block chosen", async () => {
    const { dispatch, choose, getState } = setup(() => Promise.resolve(4));
    choose(0);
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);

    choose(1);
    await flush();
    const calls = resolutionDispatches(dispatch);
    expect(calls).toHaveLength(1);
    expect(calls[0][0].payload.resolution).toBe(ConflictResolutionSide.MANUAL);
    expect(getState().submitFlow.conflictResolutions["repo-1"]?.["a.txt"]).toBe(
      ConflictResolutionSide.MANUAL
    );
  });

  it("stays unresolved when the save fails", async () => {
    const { dispatch, choose } = setup(() => Promise.reject(new Error("io")));
    choose(0);
    choose(1);
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);
  });

  it("keeps an existing OURS resolution", async () => {
    const { dispatch, handle, getState } = setup(() => Promise.resolve(4));
    handle(
      setConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        resolution: ConflictResolutionSide.OURS,
      })
    );
    await flush();
    expect(getState().submitFlow.conflictResolutions["repo-1"]?.["a.txt"]).toBe(
      ConflictResolutionSide.OURS
    );
    expect(
      resolutionDispatches(dispatch).filter(
        ([action]) =>
          action.payload.resolution === ConflictResolutionSide.MANUAL
      )
    ).toHaveLength(0);
  });

  it("does not resolve from an earlier save, even if the final save fails", async () => {
    const saves: { resolve: () => void; reject: () => void }[] = [];
    const { dispatch, choose } = setup(
      () =>
        new Promise<number>((resolve, reject) => {
          saves.push({ resolve: () => resolve(4), reject: () => reject() });
        })
    );
    choose(0);
    choose(1);
    await flush();
    expect(saves).toHaveLength(1);
    saves[0].resolve();
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);
    expect(saves).toHaveLength(2);
    saves[1].reject();
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);
  });

  it("resolves once the final save succeeds", async () => {
    const saves: (() => void)[] = [];
    const { dispatch, choose } = setup(
      () => new Promise<number>((resolve) => saves.push(() => resolve(4)))
    );
    choose(0);
    choose(1);
    await flush();
    saves[0]();
    await flush();
    saves[1]();
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(1);
  });

  it("binds each save to its originating repository path", async () => {
    const { choose } = setup(() => Promise.resolve(4));
    choose(0);
    await flush();
    const save = (
      window as unknown as {
        api: { saveRepositoryFile: ReturnType<typeof vi.fn> };
      }
    ).api.saveRepositoryFile;
    expect(save.mock.calls[0][2]).toBe("/repos/one");
  });

  it("does not resolve while the editor holds unsaved edits", async () => {
    const saves: (() => void)[] = [];
    const { dispatch, choose } = setup(
      () => new Promise<number>((resolve) => saves.push(() => resolve(4)))
    );
    choose(0);
    choose(1);
    await flush();
    saves[0]();
    await flush();
    setEditorDirty("repo-1", "a.txt", true);
    saves[1]();
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);
    setEditorDirty("repo-1", "a.txt", false);
  });

  it("does not resolve when the editor invalidated the pending save", async () => {
    const saves: (() => void)[] = [];
    const { dispatch, choose } = setup(
      () => new Promise<number>((resolve) => saves.push(() => resolve(4)))
    );
    choose(0);
    choose(1);
    await flush();
    saves[0]();
    await flush();
    invalidateFileWrites("repo-1", "a.txt");
    saves[1]();
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(0);
  });

  it("does not resolve after an explicit Unresolve during a pending save", async () => {
    const saves: (() => void)[] = [];
    const { dispatch, choose, handle } = setup(
      () => new Promise<number>((resolve) => saves.push(() => resolve(4)))
    );
    choose(0);
    choose(1);
    await flush();
    saves[0]();
    await flush();
    handle(
      setConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        resolution: ConflictResolutionSide.INDETERMINATE,
      })
    );
    saves[1]();
    await flush();
    expect(
      resolutionDispatches(dispatch).filter(
        ([action]) =>
          action.payload.resolution === ConflictResolutionSide.MANUAL
      )
    ).toHaveLength(0);
  });

  it("keeps a pending save valid when Accept All changes only manually edited blocks", async () => {
    const { handle } = setup(() => Promise.resolve(4));
    handle(
      setBlockConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 1,
      })
    );
    handle(
      setBlockManuallyEdited({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
      })
    );
    const pending = enqueueFileWrite("repo-1", "a.txt", () =>
      Promise.resolve(4)
    );
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_INCOMING,
        totalBlocks: 1,
      })
    );
    expect((await pending)?.isLatest).toBe(true);
  });
  it("finalizes an Accept All that changes only choices for manually edited blocks", async () => {
    const { handle, dispatch } = setup(() => Promise.resolve(4));
    handle(
      setBlockManuallyEdited({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
      })
    );
    handle(
      setBlockConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 1,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    await flush();
    dispatch.mockClear();
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    await flush();
    expect(resolutionDispatches(dispatch)).toHaveLength(1);
    expect(window.api.saveRepositoryFile).toHaveBeenCalledTimes(0);
  });
  it("keeps a pending save valid when the first Accept All only fills choices for a manually edited block", async () => {
    const { handle } = setup(() => Promise.resolve(4));
    handle(
      setBlockManuallyEdited({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
      })
    );
    const pending = enqueueFileWrite("repo-1", "a.txt", () =>
      Promise.resolve(4)
    );
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 1,
      })
    );
    expect((await pending)?.isLatest).toBe(true);
  });
  it("retries a failed write when Accept All is repeated while the editor is dirty", async () => {
    const { handle } = setup(() => Promise.resolve(4));
    handle(
      setBlockManuallyEdited({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
      })
    );
    handle(
      setBlockConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 1,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    await flush();
    setEditorDirty("repo-1", "a.txt", true);
    const retry = vi.fn();
    await expect(
      enqueueFileWrite(
        "repo-1",
        "a.txt",
        () => Promise.reject(new Error("disk")),
        undefined,
        retry
      )
    ).rejects.toThrow("disk");
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    expect(retry).toHaveBeenCalledWith(true, true);
    setEditorDirty("repo-1", "a.txt", false);
  });
  it("honors Accept All for a typed save still in flight after Unresolve All", async () => {
    const { handle } = setup(() => Promise.resolve(4));
    handle(
      setBlockManuallyEdited({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 0,
      })
    );
    handle(
      setBlockConflictResolution({
        repositoryId: "repo-1",
        filePath: "a.txt",
        blockIndex: 1,
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    await flush();
    setEditorDirty("repo-1", "a.txt", true);
    let release: () => void = () => undefined;
    const pending = enqueueFileWrite(
      "repo-1",
      "a.txt",
      () => new Promise<number>((resolve) => (release = () => resolve(4)))
    );
    invalidateFileWrites("repo-1", "a.txt", { contentUnchanged: true });
    handle(
      setAllBlockConflictResolutions({
        repositoryId: "repo-1",
        filePath: "a.txt",
        choice: BlockResolutionChoice.ACCEPT_CURRENT,
        totalBlocks: 2,
      })
    );
    release();
    expect((await pending)?.acceptedWhilePending).toBe(true);
    setEditorDirty("repo-1", "a.txt", false);
  });
});
