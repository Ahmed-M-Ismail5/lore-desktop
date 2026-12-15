// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { filesTreeListStagedDirectories } from "../filesTreeListStagedDirectories";

import type { RootState } from "../../store";

// Batching, ordering and the single-mutation commit are covered by
// filesTreeListDirectories.test.ts. Here we only care which directory set
// this thunk derives from statusFiles, so the inner thunk is replaced with a
// plain inspectable action.
vi.mock("../filesTreeListDirectories", () => ({
  filesTreeListDirectories: vi.fn(
    (arg: { hashId: string; paths: string[] }) => ({
      type: "filesTree/listDirectories",
      arg,
    })
  ),
}));

type StatusFile = { path: string; type: LoreNodeType };

beforeEach(() => {
  vi.clearAllMocks();
});

function runThunk(statusFiles: StatusFile[], unwrap?: () => Promise<unknown>) {
  const dispatch = vi.fn(() => ({
    unwrap: unwrap ?? (() => Promise.resolve({ failedPaths: [] })),
  }));
  const getState = () =>
    ({
      filesTree: { list: {} },
      repositories: {
        lastLoadedRepositoryHash: "repo-1",
        list: {
          "repo-1": {
            statusFiles,
            statusRevision: { revisionLocal: "rev-local-1" },
          },
        },
      },
    }) as unknown as RootState;

  return {
    dispatch,
    result: filesTreeListStagedDirectories()(dispatch, getState, undefined),
  };
}

function requested(dispatch: ReturnType<typeof vi.fn>) {
  const matches = dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type === "filesTree/listDirectories");
  return { count: matches.length, arg: matches[0]?.arg };
}

function seeded(dispatch: ReturnType<typeof vi.fn>) {
  return dispatch.mock.calls
    .map((call) => call[0])
    .find((action) => action?.type === "filesTreeSlice/setDirectoryListings")
    ?.payload;
}

describe("filesTreeListStagedDirectories", () => {
  // Per-file dedupe re-listed a shared ancestor once per descendant file:
  // 150,000 round-trips for 552 directories. Dedupe must span the changeset.
  it("derives exactly the unique directory set for a 50k-file tree", async () => {
    const statusFiles: StatusFile[] = [];
    for (let level = 1; level <= 50; level++) {
      for (let sub = 1; sub <= 10; sub++) {
        for (let file = 1; file <= 100; file++) {
          statusFiles.push({
            path: `bigfolder/level${level}/sub${sub}/f${file}.js`,
            type: LoreNodeType.FILE,
          });
        }
      }
    }
    expect(statusFiles).toHaveLength(50_000);

    const { dispatch, result } = runThunk(statusFiles);
    await result;

    const { count, arg } = requested(dispatch);
    expect(count).toBe(1);
    // Repo root + bigfolder + 50 levels + 500 subs.
    expect(arg.paths).toHaveLength(552);
    expect(new Set(arg.paths).size).toBe(552);
    expect(arg.hashId).toBe("rev-local-1");
  });

  // A directory entry contributes itself; a file entry contributes only its
  // ancestors.
  it("includes a directory entry itself but not a file entry", async () => {
    const { dispatch, result } = runThunk([
      { path: "src/components", type: LoreNodeType.DIRECTORY },
      { path: "src/index.ts", type: LoreNodeType.FILE },
    ]);
    await result;

    expect([...requested(dispatch).arg.paths].sort()).toEqual([
      "/",
      "/src",
      "/src/components",
    ]);
  });

  it("lists nothing when there are no changed files", async () => {
    const { dispatch, result } = runThunk([]);
    await result;

    expect(requested(dispatch).count).toBe(0);
  });

  // A file at the repository root only needs the root itself listed.
  it("lists only the root for a file at the repository root", async () => {
    const { dispatch, result } = runThunk([
      { path: "README.md", type: LoreNodeType.FILE },
    ]);
    await result;

    expect(requested(dispatch).arg.paths).toEqual(["/"]);
  });

  // Nothing to list still has to create the revision's bucket: the caller's
  // load guard reads its presence, so without it a clean repository would
  // re-suspend on every render.
  it("seeds an empty bucket when there is nothing to list", async () => {
    const { dispatch, result } = runThunk([]);
    const action = await result;

    expect(seeded(dispatch)).toEqual({ hashId: "rev-local-1", listings: [] });
    expect(action.payload).toEqual({ failedPaths: [], stillMissing: [] });
  });

  // The submit flow needs to distinguish a complete tree from a gapped one.
  it("propagates the failed directories from the underlying load", async () => {
    const { result } = runThunk(
      [{ path: "a/b.js", type: LoreNodeType.FILE }],
      () => Promise.resolve({ failedPaths: ["/a"] })
    );

    const action = await result;

    expect(action.type).toBe("filesTree/listStagedDirectories/fulfilled");
    expect(action.payload).toMatchObject({ failedPaths: ["/a"] });
  });

  // Dispatching a thunk resolves with the action even when it rejected, so a
  // bare await would let a failed load fulfil this thunk — resolving the
  // Suspense guard and rendering the tree with no listings.
  it("rejects when the underlying load fails", async () => {
    const { result } = runThunk(
      [{ path: "a/b.js", type: LoreNodeType.FILE }],
      () => Promise.reject(new Error("load failed"))
    );

    const action = await result;

    expect(action.type).toBe("filesTree/listStagedDirectories/rejected");
    expect(action.error?.message).toBe("load failed");
  });

  // A listed folder cut to a page is paged forward through requiredPaths, not
  // re-listed, so only the changed file's path is handed to the inner load.
  it("pages a truncated listed folder for a changed file past page one", async () => {
    const dispatch = vi.fn(() => ({
      unwrap: () => Promise.resolve({ failedPaths: [] }),
    }));
    const node = (relativePath: string, children?: unknown[]) => ({
      name: relativePath,
      relativePath,
      type: children ? "directory" : "file",
      isFetched: !!children,
      children,
    });
    const getState = () =>
      ({
        filesTree: {
          list: { "rev-local-1": [node("src", [node("src/a.ts")])] },
          pagination: {
            "rev-local-1": {
              src: { loaded: 1, total: 2, isLoadingMore: false },
            },
          },
        },
        repositories: {
          lastLoadedRepositoryHash: "repo-1",
          list: {
            "repo-1": {
              statusFiles: [{ path: "src/z.ts", type: LoreNodeType.FILE }],
              statusRevision: { revisionLocal: "rev-local-1" },
            },
          },
        },
      }) as unknown as RootState;

    await filesTreeListStagedDirectories()(dispatch, getState, undefined);

    const { count, arg } = requested(dispatch);
    expect(count).toBe(1);
    expect(arg.paths).toEqual([]);
    expect(arg.requiredPaths).toEqual(["src/z.ts"]);
  });
});
