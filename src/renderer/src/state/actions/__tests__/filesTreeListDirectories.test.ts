// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { filesTreeListDirectories } from "../filesTreeListDirectories";

const page = (entries: unknown[]) => ({ entries, totalCount: entries.length });
const getRepositoryFs = vi.fn(() =>
  Promise.resolve({ entries: [], totalCount: 0 })
);

beforeEach(() => {
  vi.clearAllMocks();
  getRepositoryFs.mockImplementation(() =>
    Promise.resolve({ entries: [], totalCount: 0 })
  );
  (window as unknown as { api: unknown }).api = { getRepositoryFs };
});

function runThunk(paths: string[]) {
  const dispatch = vi.fn();
  return {
    dispatch,
    result: filesTreeListDirectories({ hashId: "rev-1", paths })(
      dispatch,
      () => ({ filesTree: { pagination: {} } }),
      undefined
    ),
  };
}

// The single bulk action the thunk is expected to commit.
function listingAction(dispatch: ReturnType<typeof vi.fn>) {
  const matches = dispatch.mock.calls
    .map((call) => call[0])
    .filter((action) => action?.type === "filesTreeSlice/setDirectoryListings");
  return { count: matches.length, action: matches[0] };
}

const paths = (dispatch: ReturnType<typeof vi.fn>) =>
  listingAction(dispatch).action.payload.listings.map(
    (l: { path: string }) => l.path
  );

describe("filesTreeListDirectories", () => {
  // One dispatch per directory invalidates the expensive file-tree selector
  // each time, so everything must land in a single mutation.
  it("commits every listing in exactly one dispatch", async () => {
    const dirs: string[] = [];
    for (let i = 1; i <= 300; i++) dirs.push(`/root/d${i}`);

    const { dispatch, result } = runThunk(["/root", ...dirs]);
    await result;

    const { count, action } = listingAction(dispatch);
    expect(count).toBe(1);
    expect(action.payload.listings).toHaveLength(301);
    expect(action.payload.hashId).toBe("rev-1");
    expect(getRepositoryFs).toHaveBeenCalledTimes(301);
  });

  // The reducer resolves a listing by walking down from the revision root, so
  // a child arriving before its parent is silently dropped.
  it("orders listings parents-before-children", async () => {
    const { dispatch, result } = runThunk(["/a/b/c", "/a", "/a/b"]);
    await result;

    expect(paths(dispatch)).toEqual(["/a", "/a/b", "/a/b/c"]);
  });

  it("puts the repository root first", async () => {
    const { dispatch, result } = runThunk(["/a/b", "/", "/a"]);
    await result;

    expect(paths(dispatch)).toEqual(["/", "/a", "/a/b"]);
  });

  it("dedupes and normalizes paths", async () => {
    const { dispatch, result } = runThunk(["/a", "a", "/a/", "//a"]);
    await result;

    expect(paths(dispatch)).toEqual(["/a"]);
    expect(getRepositoryFs).toHaveBeenCalledTimes(1);
  });

  it("pairs each listing with the nodes returned for that directory", async () => {
    getRepositoryFs.mockImplementation((_level: unknown, path: unknown) =>
      Promise.resolve(page([{ relativePath: `${path}/child` }]) as never)
    );

    const { dispatch, result } = runThunk(["/a", "/a/b"]);
    await result;

    expect(listingAction(dispatch).action.payload.listings).toEqual([
      { path: "/a", nodes: [{ relativePath: "/a/child" }], totalCount: 1 },
      { path: "/a/b", nodes: [{ relativePath: "/a/b/child" }], totalCount: 1 },
    ]);
  });

  it("dispatches nothing for an empty path list", async () => {
    const { dispatch, result } = runThunk([]);
    await result;

    expect(listingAction(dispatch).count).toBe(0);
    expect(getRepositoryFs).not.toHaveBeenCalled();
  });

  // A directory can legitimately vanish between a watcher event and this read,
  // so one failure must not discard the rest of the batch. The old
  // per-directory dispatches failed independently; this preserves that.
  it("commits the successful listings when one fails", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, path: unknown) =>
        (path === "/a/b"
          ? Promise.reject(new Error("gone"))
          : Promise.resolve({ entries: [], totalCount: 0 })) as never
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { dispatch, result } = runThunk(["/a", "/a/b", "/a/c"]);
    await result;

    expect(paths(dispatch)).toEqual(["/a", "/a/c"]);
  });

  // Committing the survivors is not the same as a complete load. The submit
  // flow stages and commits against this tree, so it has to be able to tell
  // the two apart — reporting the gap is the only way it can.
  it("reports the directories that failed instead of hiding them", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, path: unknown) =>
        (path === "/a/b"
          ? Promise.reject(new Error("gone"))
          : Promise.resolve({ entries: [], totalCount: 0 })) as never
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { result } = runThunk(["/a", "/a/b", "/a/c"]);
    const action = await result;

    expect(action.type).toBe("filesTree/listDirectories/fulfilled");
    expect(action.payload).toEqual({ failedPaths: ["/a/b"] });
  });

  it("reports no failures on a complete load", async () => {
    const { result } = runThunk(["/a", "/a/b"]);
    const action = await result;

    expect(action.payload).toEqual({ failedPaths: [] });
  });

  // Total failure means something is actually broken; presenting it as an empty
  // tree would hide that.
  it("rejects and commits nothing when every listing fails", async () => {
    getRepositoryFs.mockImplementation(
      () => Promise.reject(new Error("gone")) as never
    );

    const { dispatch, result } = runThunk(["/a", "/b"]);
    const action = await result;

    expect(action.type).toBe("filesTree/listDirectories/rejected");
    expect(listingAction(dispatch).count).toBe(0);
  });

  it("pages a truncated parent forward so a requested child can graft", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, path: unknown, options?: { offset?: number }) => {
        if (path === "/") {
          if (!options?.offset) {
            return Promise.resolve({
              entries: [
                { name: "aaa", relativePath: "aaa", type: "directory" },
              ],
              totalCount: 2,
            });
          }
          return Promise.resolve({
            entries: [{ name: "zzz", relativePath: "zzz", type: "directory" }],
            totalCount: 2,
          });
        }
        return Promise.resolve(
          page([
            { name: "file.txt", relativePath: "zzz/file.txt", type: "file" },
          ])
        );
      }
    );

    const { dispatch, result } = runThunk(["/", "/zzz"]);
    await result;

    const listings = listingAction(dispatch).action.payload.listings;
    expect(listings[0]).toEqual({
      path: "/",
      nodes: [
        { name: "aaa", relativePath: "aaa", type: "directory" },
        { name: "zzz", relativePath: "zzz", type: "directory" },
      ],
      totalCount: 2,
    });
    expect(listings[1]).toEqual({
      path: "/zzz",
      nodes: [{ name: "file.txt", relativePath: "zzz/file.txt", type: "file" }],
      totalCount: 1,
    });
  });

  it("pages an already-cached truncated parent forward when only a child is requested", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, path: unknown, options?: { offset?: number }) => {
        if (path === "/" && options?.offset === 1) {
          return Promise.resolve({
            entries: [{ name: "zzz", relativePath: "zzz", type: "directory" }],
            totalCount: 2,
          });
        }
        return Promise.resolve(
          page([
            { name: "file.txt", relativePath: "zzz/file.txt", type: "file" },
          ])
        );
      }
    );

    const dispatch = vi.fn();
    await filesTreeListDirectories({ hashId: "rev-1", paths: ["/zzz"] })(
      dispatch,
      () => ({
        filesTree: {
          list: {
            "rev-1": [{ name: "aaa", relativePath: "aaa", type: "directory" }],
          },
          pagination: {
            "rev-1": { "": { loaded: 1, total: 2, isLoadingMore: false } },
          },
        },
      }),
      undefined
    );

    const listings = listingAction(dispatch).action.payload.listings;
    expect(listings[0]).toEqual({
      path: "/",
      nodes: [{ name: "zzz", relativePath: "zzz", type: "directory" }],
      totalCount: 2,
      offset: 1,
    });
    expect(listings[1].path).toBe("/zzz");
  });
  it("pages a truncated parent forward until a required file is present", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, path: unknown, options?: { offset?: number }) => {
        if (path === "/src" && options?.offset === 1) {
          return Promise.resolve({
            entries: [{ name: "z.ts", relativePath: "src/z.ts", type: "file" }],
            totalCount: 2,
          });
        }
        return Promise.resolve({
          entries: [{ name: "a.ts", relativePath: "src/a.ts", type: "file" }],
          totalCount: 2,
        });
      }
    );

    const dispatch = vi.fn();
    await filesTreeListDirectories({
      hashId: "rev-1",
      paths: ["/src"],
      requiredPaths: ["/src/z.ts"],
    })(dispatch, () => ({ filesTree: { pagination: {} } }), undefined);

    const listings = listingAction(dispatch).action.payload.listings;
    expect(listings[0].nodes.map((n: { name: string }) => n.name)).toEqual([
      "a.ts",
      "z.ts",
    ]);
  });

  it("does not page a truncated parent when no required entry is missing", async () => {
    getRepositoryFs.mockImplementation(() =>
      Promise.resolve({
        entries: [{ name: "a.ts", relativePath: "src/a.ts", type: "file" }],
        totalCount: 2,
      })
    );

    const dispatch = vi.fn();
    await filesTreeListDirectories({
      hashId: "rev-1",
      paths: ["/src"],
      requiredPaths: ["/src/a.ts"],
    })(dispatch, () => ({ filesTree: { pagination: {} } }), undefined);

    expect(getRepositoryFs).toHaveBeenCalledTimes(1);
  });

  it("reports a parent whose further page fails but still commits its first page", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, _path: unknown, options?: { offset?: number }) =>
        options?.offset === 1
          ? Promise.reject(new Error("page failed"))
          : Promise.resolve({
              entries: [
                { name: "a.ts", relativePath: "src/a.ts", type: "file" },
              ],
              totalCount: 2,
            })
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const dispatch = vi.fn();
    const action = await filesTreeListDirectories({
      hashId: "rev-1",
      paths: ["/src"],
      requiredPaths: ["/src/z.ts"],
    })(dispatch, () => ({ filesTree: { pagination: {} } }), undefined);

    expect(action.payload).toEqual({ failedPaths: ["/src"] });
    const listings = listingAction(dispatch).action.payload.listings;
    expect(listings[0].nodes.map((n: { name: string }) => n.name)).toEqual([
      "a.ts",
    ]);
  });

  it("reports an already-listed parent whose further page fails", async () => {
    getRepositoryFs.mockImplementation(
      (_level: unknown, _path: unknown, options?: { offset?: number }) =>
        options?.offset === 1
          ? Promise.resolve({
              entries: [
                { name: "b.ts", relativePath: "src/b.ts", type: "file" },
              ],
              totalCount: 3,
            })
          : Promise.reject(new Error("page failed"))
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const dispatch = vi.fn();
    const action = await filesTreeListDirectories({
      hashId: "rev-1",
      paths: [],
      requiredPaths: ["/src/z.ts"],
    })(
      dispatch,
      () => ({
        filesTree: {
          list: {
            "rev-1": [
              {
                name: "src",
                relativePath: "src",
                type: "directory",
                children: [
                  { name: "a.ts", relativePath: "src/a.ts", type: "file" },
                ],
              },
            ],
          },
          pagination: {
            "rev-1": { src: { loaded: 1, total: 3, isLoadingMore: false } },
          },
        },
      }),
      undefined
    );

    expect(action.payload).toEqual({ failedPaths: ["/src"] });
    const nodes = listingAction(dispatch).action.payload.listings[0].nodes;
    expect(nodes.map((n: { name: string }) => n.name)).toContain("b.ts");
  });
});
