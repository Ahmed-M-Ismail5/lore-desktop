// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for the fs-watcher status read. The watcher never refreshes the
// branch list: branchListMiddleware decides that independently by diffing the
// current-branch id, which an fs change leaves unchanged.
//
// @vitest-environment jsdom

import {
  __resetRunningScansForTests,
  trackRunningScan,
} from "@renderer/utils/runningScans";
import { SCAN_AUTO_THRESHOLD } from "@shared/scan";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { filesTreeListDirectories } from "../../actions/filesTreeListDirectories";
import { filesTreeLoadFile } from "../../actions/filesTreeLoadFile";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreMarkDirty } from "../../actions/loreMarkDirty";
import { loreRepositoryScan } from "../../actions/loreRepositoryScan";
import { markFileAsResolved } from "../../actions/markFileAsResolved";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import { fileTreeSelectedPathSelector } from "../../selectors/fileTreeSelectedPathSelector";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import { invalidateFiles } from "../../slices/filesTreeSlice";
import { addUnscannedChanges } from "../../slices/repositoriesSlice";
import {
  MAX_BATCH_LISTINGS,
  repositoryFsMiddleware,
} from "../repositoryFsMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../actions/loreLoadRepository", () => ({
  // The middleware's flush trigger needs the fulfilled/rejected matchers.
  loreLoadRepository: Object.assign(
    vi.fn((arg) => ({ type: "lore/loadRepository/mock", arg })),
    {
      fulfilled: {
        match: (a: { type?: string }) =>
          a?.type === "lore/loadRepository/fulfilled",
      },
      rejected: {
        match: (a: { type?: string }) =>
          a?.type === "lore/loadRepository/rejected",
      },
    }
  ),
}));

vi.mock("../../actions/applyRepositoryView", () => ({
  // Same reasoning as loreLoadRepository's mock above: the flush trigger
  // needs the fulfilled/rejected matchers.
  reconcileAppliedRepositoryView: Object.assign(
    vi.fn((arg) => ({ type: "lore/reconcileAppliedRepositoryView/mock", arg })),
    {
      fulfilled: {
        match: (a: { type?: string }) =>
          a?.type === "lore/reconcileAppliedRepositoryView/fulfilled",
      },
      rejected: {
        match: (a: { type?: string }) =>
          a?.type === "lore/reconcileAppliedRepositoryView/rejected",
      },
    }
  ),
}));

vi.mock("../../actions/markFileAsResolved", () => ({
  markFileAsResolved: vi.fn((arg) => ({
    type: "submitFlow/markFileAsResolved/mock",
    arg,
  })),
}));

vi.mock("../../actions/loreMarkDirty", () => ({
  loreMarkDirty: vi.fn((arg) => ({ type: "lore/markDirty/mock", arg })),
}));

vi.mock("../../actions/loreRepositoryScan", () => ({
  loreRepositoryScan: Object.assign(
    vi.fn((arg) => ({
      type: "lore/repositoryScan/mock",
      arg,
    })),
    {
      fulfilled: {
        match: (a: { type?: string }) =>
          a?.type === "lore/repositoryScan/fulfilled",
      },
      rejected: {
        match: (a: { type?: string }) =>
          a?.type === "lore/repositoryScan/rejected",
      },
    }
  ),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

vi.mock("../../actions/filesTreeListDirectories", () => ({
  filesTreeListDirectories: vi.fn((arg) => ({
    type: "filesTree/listDirectories/mock",
    arg,
  })),
}));

vi.mock("../../actions/filesTreeLoadFile", () => ({
  filesTreeLoadFile: vi.fn((arg) => ({ type: "filesTree/loadFile/mock", arg })),
}));

vi.mock("../../selectors/fileTreeSelectedPathSelector", () => ({
  fileTreeSelectedPathSelector: vi.fn(() => ""),
}));

vi.mock("../../slices/filesTreeSlice", () => ({
  invalidateFiles: vi.fn((arg) => ({
    type: "filesTree/invalidateFiles/mock",
    arg,
  })),
}));

// dispatch returns an unwrap-able resolved promise: the middleware awaits
// loreMarkDirty().unwrap() before the status read.
function makeStoreApi(
  flags: {
    isSwitchingBranch?: boolean;
    isMergingBranch?: boolean;
    isCommitting?: boolean;
    isSyncing?: boolean;
    submitFlow?: Record<string, unknown>;
    filesTree?: Record<string, unknown>;
  } = {}
) {
  const dispatch = vi.fn(() => ({ unwrap: () => Promise.resolve() }));
  const storeApi = {
    getState: vi.fn(
      () =>
        ({
          branches: {
            isSwitchingBranch: flags.isSwitchingBranch ?? false,
            isMergingBranch: flags.isMergingBranch ?? false,
          },
          revisions: {
            isCommitting: flags.isCommitting ?? false,
            isSyncing: flags.isSyncing ?? false,
          },
          submitFlow: flags.submitFlow ?? {},
          filesTree: flags.filesTree ?? { list: {}, files: {} },
        }) as unknown as RootState
    ),
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

type FsChangeCallback = (changes: {
  added: string[];
  deleted: string[];
  modified: string[];
}) => Promise<void> | void;

type FsOverflowCallback = (
  folder: string,
  unknownContents?: boolean
) => Promise<void> | void;

const loadedAction = {
  type: "lore/loadRepository/fulfilled",
  meta: { arg: { path: "/repo" } },
};

function install(
  storeApi: MiddlewareAPI<AppDispatch, RootState>,
  options: { loaded?: boolean } = {}
) {
  let captured: FsChangeCallback | undefined;
  let capturedOverflow: FsOverflowCallback | undefined;
  (window as unknown as { api: Record<string, unknown> }).api = {
    onRepositoryFsChange: (cb: FsChangeCallback) => {
      captured = cb;
    },
    onRepositoryFsOverflow: (cb: FsOverflowCallback) => {
      capturedOverflow = cb;
    },
  };
  const next = vi.fn((a) => a);
  const handler = repositoryFsMiddleware(storeApi)(next);
  if (options.loaded ?? true) handler(loadedAction);
  return {
    fsCallback: () => captured!,
    overflowCallback: () => capturedOverflow!,
    handler,
  };
}

const aChange = {
  added: ["/repo/a.txt"],
  deleted: [] as string[],
  modified: [] as string[],
};

describe("repositoryFsMiddleware", () => {
  beforeEach(() => {
    __resetRunningScansForTests();
    vi.clearAllMocks();
    mockRepository();
  });

  function mockRepository(overrides: Record<string, unknown> = {}) {
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue({
      id: "repo-1",
      repositoryPath: "/repo",
      statusRevision: { revisionLocal: "hash-1" },
      statusFiles: [],
      fileCount: 100,
      lastScannedAt: 1_700_000_000_000,
      ...overrides,
    } as unknown as ReturnType<typeof lastLoadedRepositorySelector>);
  }

  describe("folder events", () => {
    const listedTree = {
      list: {
        "hash-1": [
          {
            name: "Source",
            relativePath: "Source",
            fullPath: "/repo/Source",
            type: "directory",
            children: [
              {
                name: "a.cpp",
                relativePath: "Source/a.cpp",
                fullPath: "/repo/Source/a.cpp",
                type: "file",
              },
            ],
          },
          {
            name: "Collapsed",
            relativePath: "Collapsed",
            fullPath: "/repo/Collapsed",
            type: "directory",
          },
        ],
      },
      files: {},
    };

    it("never marks a modified folder dirty", async () => {
      const { storeApi } = makeStoreApi({ filesTree: listedTree });
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/Source", "/repo/Collapsed"],
      });

      for (const [arg] of vi.mocked(loreMarkDirty).mock.calls) {
        expect(arg.paths).not.toContain("/repo/Source");
        expect(arg.paths).not.toContain("/repo/Collapsed");
      }
    });

    it("marks the modified files of the same batch dirty but not the folder", async () => {
      const { storeApi } = makeStoreApi({ filesTree: listedTree });
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/Source", "/repo/Source/a.cpp"],
      });

      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/Source/a.cpp"],
      });
    });

    it("still marks added and deleted folders dirty", async () => {
      const { storeApi } = makeStoreApi({ filesTree: listedTree });
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: ["/repo/New"],
        deleted: ["/repo/Source"],
        modified: [],
      });

      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/New", "/repo/Source"],
      });
    });

    it("never marks the repository root dirty", async () => {
      const { storeApi } = makeStoreApi({ filesTree: listedTree });
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo", "/repo/Source/a.cpp"],
      });

      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/Source/a.cpp"],
      });
    });

    it("skips marking and the status read for a folder-only batch", async () => {
      const { storeApi } = makeStoreApi({ filesTree: listedTree });
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/Source"],
      });

      expect(filesTreeListDirectories).toHaveBeenCalledWith({
        hashId: "hash-1",
        paths: ["/Source"],
      });
      expect(loreMarkDirty).not.toHaveBeenCalled();
      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    it("does not buffer a modified folder for marking during an operation", async () => {
      const flags = { filesTree: listedTree, isCommitting: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/Source", "/repo/Source/a.cpp"],
      });
      expect(loreMarkDirty).not.toHaveBeenCalled();

      flags.isCommitting = false;
      handler({
        type: "lore/loadRepository/fulfilled",
        meta: { arg: { statusArgs: { staged: true, checkDirty: true } } },
      });

      await vi.waitFor(() =>
        expect(loreMarkDirty).toHaveBeenCalledWith({
          repositoryPath: "/repo",
          paths: ["/repo/Source/a.cpp"],
        })
      );
    });
  });

  it("marks changed files dirty and reads status on a file change", async () => {
    const { storeApi } = makeStoreApi();
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).toHaveBeenCalled();
    expect(loreLoadRepository).toHaveBeenCalledWith({
      path: "/repo",
      localStatus: true,
      statusArgs: { staged: true, checkDirty: true },
      operation: expect.any(String),
      respectRouteExit: true,
    });
  });

  it("re-lists the tree and reloads the open file without waiting for markDirty", async () => {
    vi.mocked(fileTreeSelectedPathSelector).mockReturnValueOnce("/a.txt");
    const { storeApi, dispatch } = makeStoreApi();
    dispatch.mockImplementation(((action: { type?: string }) =>
      action?.type === "lore/markDirty/mock"
        ? { unwrap: () => new Promise(() => {}) }
        : { unwrap: () => Promise.resolve() }) as never);
    const { fsCallback } = install(storeApi);

    void fsCallback()(aChange);
    await Promise.resolve();

    expect(filesTreeListDirectories).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/"],
    });
    expect(filesTreeLoadFile).toHaveBeenCalledWith(
      expect.objectContaining({ hashId: "hash-1", path: "/a.txt" })
    );
    expect(loreLoadRepository).not.toHaveBeenCalled();
  });

  it("does not reload the repository when the route exits while markDirty is pending", async () => {
    const { storeApi, dispatch } = makeStoreApi();
    let release: () => void = () => {};
    dispatch.mockImplementation(((action: { type?: string }) =>
      action?.type === "lore/markDirty/mock"
        ? {
            unwrap: () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
          }
        : { unwrap: () => Promise.resolve() }) as never);
    const { fsCallback, handler } = install(storeApi);

    const pending = fsCallback()(aChange);
    await Promise.resolve();
    handler(repositoryRouteExited());
    release();
    await pending;

    expect(loreLoadRepository).not.toHaveBeenCalled();
  });

  it("shows no banner when markDirty fails after the loaded repository changed", async () => {
    const { storeApi, dispatch } = makeStoreApi();
    dispatch.mockImplementation(((action: { type?: string }) => {
      if (action?.type !== "lore/markDirty/mock") {
        return { unwrap: () => Promise.resolve() };
      }
      mockRepository({ repositoryPath: "/other" });
      return { unwrap: () => Promise.reject(new Error("fail")) };
    }) as never);
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: expect.stringContaining("addAlertBanner"),
      })
    );
    expect(loreLoadRepository).not.toHaveBeenCalled();
  });

  it("marks the paths a switch left unmarked once the repository is loaded again", async () => {
    const { storeApi, dispatch } = makeStoreApi();
    let refused = false;
    dispatch.mockImplementation(((action: { type?: string }) => {
      if (action?.type !== "lore/markDirty/mock" || refused) {
        return { unwrap: () => Promise.resolve() };
      }
      refused = true;
      mockRepository({ repositoryPath: "/other" });
      return {
        unwrap: () =>
          Promise.reject({
            message: "repository is not the one loaded",
            unmarkedPaths: ["/repo/a.txt"],
          }),
      };
    }) as never);
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    expect(loreMarkDirty).toHaveBeenCalledTimes(1);

    handler({
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { path: "/other" } },
    });
    expect(loreMarkDirty).toHaveBeenCalledTimes(1);

    mockRepository();
    handler({
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { path: "/repo" } },
    });
    await vi.waitFor(() =>
      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        respectRouteExit: true,
        operation: expect.any(String),
      })
    );
    expect(loreMarkDirty).toHaveBeenLastCalledWith({
      repositoryPath: "/repo",
      paths: ["/repo/a.txt"],
    });
    expect(loreMarkDirty).toHaveBeenCalledTimes(2);
  });

  it("keeps unmarked paths without a warning when main has already unloaded the repository", async () => {
    const { storeApi, dispatch } = makeStoreApi();
    let refused = false;
    dispatch.mockImplementation(((action: { type?: string }) => {
      if (action?.type !== "lore/markDirty/mock" || refused) {
        return { unwrap: () => Promise.resolve() };
      }
      refused = true;
      return {
        unwrap: () =>
          Promise.reject({
            message: "fileDirty: no repository is loaded",
            unmarkedPaths: ["/repo/a.txt"],
          }),
      };
    }) as never);
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: expect.stringContaining("addAlertBanner"),
      })
    );

    handler({
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { path: "/repo" } },
    });
    await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalledTimes(2));
  });

  it("suppresses the watcher read but still stales the cache during a branch switch", async () => {
    const { storeApi } = makeStoreApi({ isSwitchingBranch: true });
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).not.toHaveBeenCalled();
    expect(loreLoadRepository).not.toHaveBeenCalled();
    // This batch is never re-delivered — see the middleware's stale-first note.
    expect(invalidateFiles).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/a.txt"],
    });
  });

  it.each([
    { flag: "isMergingBranch" as const, label: "merge" },
    { flag: "isCommitting" as const, label: "commit" },
    { flag: "isSyncing" as const, label: "sync" },
  ])("suppresses the watcher read during a $label", async ({ flag }) => {
    const { storeApi } = makeStoreApi({ [flag]: true });
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).not.toHaveBeenCalled();
    expect(loreLoadRepository).not.toHaveBeenCalled();
    expect(invalidateFiles).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/a.txt"],
    });
  });

  it("buffers the watcher paths during a scan instead of queueing fileDirty behind it", async () => {
    mockRepository({ scanState: "scanning" });
    const { storeApi } = makeStoreApi();
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    expect(loreMarkDirty).not.toHaveBeenCalled();
    expect(loreLoadRepository).not.toHaveBeenCalled();

    mockRepository({ scanState: "scanned" });
    handler({
      type: "lore/repositoryScan/fulfilled",
      meta: { arg: { repositoryPath: "/repo" } },
    });

    await vi.waitFor(() =>
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/a.txt"],
      })
    );
  });

  it("buffers during a folder scan and flushes when the scan is rejected", async () => {
    mockRepository({ scanState: "scanning-folder" });
    const { storeApi } = makeStoreApi();
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    expect(loreMarkDirty).not.toHaveBeenCalled();

    mockRepository({ scanState: "unscanned" });
    handler({
      type: "lore/repositoryScan/rejected",
      meta: { arg: { repositoryPath: "/repo" } },
    });

    await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());
  });

  it("keeps buffering when a scan settles but another scan is still running", async () => {
    mockRepository({ scanState: "scanning" });
    const { storeApi } = makeStoreApi();
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    handler({
      type: "lore/repositoryScan/fulfilled",
      meta: { arg: { repositoryPath: "/repo" } },
    });
    await Promise.resolve();

    expect(loreMarkDirty).not.toHaveBeenCalled();
  });

  it("ignores a scan settlement from another repository while a scan buffer is pending", async () => {
    mockRepository({ scanState: "scanning" });
    const { storeApi } = makeStoreApi();
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    mockRepository({ scanState: "scanned" });
    handler({
      type: "lore/repositoryScan/rejected",
      meta: { arg: { repositoryPath: "/other-repo" } },
    });
    await Promise.resolve();

    expect(loreMarkDirty).not.toHaveBeenCalled();

    handler({
      type: "lore/repositoryScan/fulfilled",
      meta: { arg: { repositoryPath: "/repo" } },
    });
    await vi.waitFor(() =>
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/a.txt"],
      })
    );
  });

  it("ignores a delayed scan rejection from another repo during a post-op refresh", async () => {
    const flags = { isCommitting: true };
    const { storeApi } = makeStoreApi(flags);
    const { fsCallback, handler } = install(storeApi);

    await fsCallback()(aChange);
    expect(loreMarkDirty).not.toHaveBeenCalled();

    flags.isCommitting = false;
    handler({
      type: "lore/repositoryScan/rejected",
      meta: { arg: { repositoryPath: "/other-repo" } },
    });
    await Promise.resolve();
    expect(loreMarkDirty).not.toHaveBeenCalled();

    handler({
      type: "lore/repositoryScan/rejected",
      meta: { arg: { repositoryPath: "/repo" } },
    });
    await Promise.resolve();
    expect(loreMarkDirty).not.toHaveBeenCalled();

    handler({
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { statusArgs: { staged: true, checkDirty: true } } },
    });
    await vi.waitFor(() =>
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/a.txt"],
      })
    );
  });

  it("suppresses the watcher read during the active repository's own view-apply reconciliation", async () => {
    mockRepository({ reconcilingCount: 1 });
    const { storeApi } = makeStoreApi();
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).not.toHaveBeenCalled();
    expect(loreLoadRepository).not.toHaveBeenCalled();
    expect(invalidateFiles).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/a.txt"],
    });
  });

  // reconcileAppliedRepositoryView.pending/.fulfilled/.rejected flip this per
  // repository in repositoriesSlice, so it's scoped to whichever repository
  // lastLoadedRepositorySelector currently resolves to — a different
  // repository's own reconciliation (reconcilingCount 0 on this one)
  // must not hold back this repository's watcher.
  it("does not suppress the watcher read when a different repository is reconciling", async () => {
    mockRepository({ reconcilingCount: 0 });
    const { storeApi } = makeStoreApi();
    const { fsCallback } = install(storeApi);

    await fsCallback()(aChange);

    expect(loreMarkDirty).toHaveBeenCalled();
  });

  // Buffered batches flush only after a repo-wide checkDirty read settles: a
  // mid-operation external edit must still get marked dirty, and flushing on
  // the terminal action itself would race the authoritative read.
  describe("suppressed batch flush", () => {
    const repoWideReadSettled = {
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { statusArgs: { staged: true, checkDirty: true } } },
    };

    it("marks buffered paths dirty and re-reads once the post-op read settles", async () => {
      const flags = { isCommitting: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      expect(loreMarkDirty).not.toHaveBeenCalled();

      flags.isCommitting = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() => {
        expect(loreMarkDirty).toHaveBeenCalledWith({
          repositoryPath: "/repo",
          paths: ["/repo/a.txt"],
        });
        expect(loreLoadRepository).toHaveBeenCalledWith({
          path: "/repo",
          localStatus: true,
          statusArgs: { staged: true, checkDirty: true },
          respectRouteExit: true,
          operation: expect.any(String),
        });
      });
    });

    it("also flushes when the post-op read rejects", async () => {
      const flags = { isSyncing: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);

      flags.isSyncing = false;
      handler({
        type: "lore/loadRepository/rejected",
        meta: { arg: { statusArgs: { staged: true, checkDirty: true } } },
      });

      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());
    });

    // isSyncing alone would flush too early: it clears the moment
    // revisionSync resolves, before the view-apply's own rescan (tracked by
    // the active repository's own reconcilingCount) even starts — see
    // applyRepositoryView.ts.
    it("also flushes once a view-apply's post-sync reconciliation settles", async () => {
      mockRepository({ reconcilingCount: 1 });
      const { storeApi } = makeStoreApi();
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      expect(loreMarkDirty).not.toHaveBeenCalled();

      mockRepository({ reconcilingCount: 0 });
      handler({ type: "lore/reconcileAppliedRepositoryView/fulfilled" });

      await vi.waitFor(() => {
        expect(loreMarkDirty).toHaveBeenCalledWith({
          repositoryPath: "/repo",
          paths: ["/repo/a.txt"],
        });
        expect(loreLoadRepository).toHaveBeenCalledWith({
          path: "/repo",
          localStatus: true,
          statusArgs: { staged: true, checkDirty: true },
          respectRouteExit: true,
          operation: expect.any(String),
        });
      });
    });

    it("also flushes when the view-apply reconciliation rejects", async () => {
      mockRepository({ reconcilingCount: 1 });
      const { storeApi } = makeStoreApi();
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);

      mockRepository({ reconcilingCount: 0 });
      handler({ type: "lore/reconcileAppliedRepositoryView/rejected" });

      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());
    });

    it("coalesces batches arriving across the operation", async () => {
      const flags = { isMergingBranch: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/b.txt"],
      });

      flags.isMergingBranch = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() =>
        expect(loreMarkDirty).toHaveBeenCalledWith({
          repositoryPath: "/repo",
          paths: ["/repo/a.txt", "/repo/b.txt"],
        })
      );
    });

    it("retains the buffer while an operation flag is still set", async () => {
      const flags = { isCommitting: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      handler(repoWideReadSettled);
      // Give a would-be flush its microtasks before asserting nothing ran.
      await Promise.resolve();
      expect(loreMarkDirty).not.toHaveBeenCalled();

      flags.isCommitting = false;
      handler(repoWideReadSettled);
      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());
    });

    it("also flushes on a repo-wide plain refresh read (e.g. branch switch/merge)", async () => {
      const flags = { isSwitchingBranch: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      flags.isSwitchingBranch = false;

      handler({
        type: "lore/loadRepository/fulfilled",
        meta: { arg: { statusArgs: { staged: true } } },
      });

      await vi.waitFor(() =>
        expect(loreMarkDirty).toHaveBeenCalledWith({
          repositoryPath: "/repo",
          paths: ["/repo/a.txt"],
        })
      );
    });

    it("does not flush on scoped or fresh-open read completions", async () => {
      const flags = { isCommitting: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);
      flags.isCommitting = false;

      handler({
        type: "lore/loadRepository/fulfilled",
        meta: { arg: {} },
      });
      handler({
        type: "lore/loadRepository/fulfilled",
        meta: {
          arg: {
            statusArgs: { staged: true, paths: ["/a.txt"] },
          },
        },
      });
      handler({
        type: "lore/loadRepository/fulfilled",
        meta: {
          arg: {
            statusArgs: { staged: true, checkDirty: true, paths: ["/a.txt"] },
          },
        },
      });
      await Promise.resolve();

      expect(loreMarkDirty).not.toHaveBeenCalled();
    });

    it("drops the buffer when the loaded repository changed", async () => {
      const flags = { isCommitting: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);

      mockRepository({ repositoryPath: "/other" });
      flags.isCommitting = false;
      handler(repoWideReadSettled);
      await Promise.resolve();

      expect(loreMarkDirty).not.toHaveBeenCalled();
      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    it("flushes a buffered ignore-file edit as a full rescan", async () => {
      const flags = { isSyncing: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/.loreignore"],
      });
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      flags.isSyncing = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledWith({
          reason: "ignore-change",
          repositoryPath: "/repo",
          repositoryId: "repo-1",
        })
      );
    });

    it("does not rescan on flush when the operation ended in conflicts", async () => {
      const flags = { isMergingBranch: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()({
        added: [],
        deleted: [],
        modified: ["/repo/.loreignore"],
      });

      // The merge left conflicts; scan would strip flagConflict.
      mockRepository({ statusFiles: [{ flagConflict: true }] });
      flags.isMergingBranch = false;
      handler(repoWideReadSettled);

      // The dirty-mark and read still flush; only the rescan is gated.
      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());
      expect(loreRepositoryScan).not.toHaveBeenCalled();
    });

    it("skips the follow-up read when the flush markDirty fails", async () => {
      const flags = { isCommitting: true };
      const dispatch = vi.fn((action: { type?: string }) => {
        if (action?.type === "lore/markDirty/mock") {
          return { unwrap: () => Promise.reject(new Error("fail")) };
        }
        return { unwrap: () => Promise.resolve() };
      });
      const storeApi = {
        getState: vi.fn(
          () =>
            ({
              branches: {
                isSwitchingBranch: false,
                isMergingBranch: false,
              },
              revisions: {
                isCommitting: flags.isCommitting,
                isSyncing: false,
              },
              submitFlow: {},
              filesTree: { list: {}, files: {} },
            }) as unknown as RootState
        ),
        dispatch,
      } as unknown as MiddlewareAPI<AppDispatch, RootState>;
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);

      flags.isCommitting = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() =>
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: expect.stringContaining("addAlertBanner"),
          })
        )
      );
      expect(loreLoadRepository).not.toHaveBeenCalled();
    });

    it("skips the follow-up read when a new operation started during the flush markDirty", async () => {
      const flags = { isCommitting: true };
      let resolveMarkDirty!: () => void;
      const dispatch = vi.fn((action: { type?: string }) => {
        if (action?.type === "lore/markDirty/mock") {
          return {
            unwrap: () =>
              new Promise<void>((r) => {
                resolveMarkDirty = r;
              }),
          };
        }
        return { unwrap: () => Promise.resolve() };
      });
      const storeApi = {
        getState: vi.fn(
          () =>
            ({
              branches: {
                isSwitchingBranch: false,
                isMergingBranch: false,
              },
              revisions: {
                isCommitting: flags.isCommitting,
                isSyncing: false,
              },
              submitFlow: {},
              filesTree: { list: {}, files: {} },
            }) as unknown as RootState
        ),
        dispatch,
      } as unknown as MiddlewareAPI<AppDispatch, RootState>;
      const { fsCallback, handler } = install(storeApi);

      await fsCallback()(aChange);

      flags.isCommitting = false;
      handler(repoWideReadSettled);
      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());

      // A new commit begins before markDirty lands; its own terminal
      // checkDirty refresh covers the just-marked paths.
      flags.isCommitting = true;
      resolveMarkDirty();
      await Promise.resolve();
      await Promise.resolve();

      expect(loreLoadRepository).not.toHaveBeenCalled();
    });
  });

  // The watcher is the cache guard's only invalidation source.
  describe("cache invalidation on fs change", () => {
    it("stales cached entries for all changed paths, normalized to repo-relative", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: ["/repo/new.txt"],
        deleted: ["/repo/gone.txt"],
        modified: ["/repo/src/changed.txt"],
      });

      expect(invalidateFiles).toHaveBeenCalledWith({
        hashId: "hash-1",
        paths: ["/new.txt", "/src/changed.txt", "/gone.txt"],
      });
    });

    it("drops the outside-the-repo fallback path instead of staling '/'", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: ["/elsewhere/out.txt"],
        deleted: [],
        modified: [],
      });

      expect(invalidateFiles).not.toHaveBeenCalled();
    });

    it("invalidates even when the status read setup fails later", async () => {
      // The invalidation must precede the markDirty await, or its rejection
      // would leave changed entries trusted.
      const dispatch = vi.fn((action: { type?: string }) => {
        if (action?.type === "lore/markDirty/mock") {
          return { unwrap: () => Promise.reject(new Error("fail")) };
        }
        return { unwrap: () => Promise.resolve() };
      });
      const storeApi = {
        getState: vi.fn(
          () =>
            ({
              branches: { isSwitchingBranch: false, isMergingBranch: false },
              revisions: { isCommitting: false, isSyncing: false },
              submitFlow: {},
              filesTree: { list: {}, files: {} },
            }) as unknown as RootState
        ),
        dispatch,
      } as unknown as MiddlewareAPI<AppDispatch, RootState>;
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);

      expect(invalidateFiles).toHaveBeenCalledWith({
        hashId: "hash-1",
        paths: ["/a.txt"],
      });
      expect(loreLoadRepository).not.toHaveBeenCalled();
    });
  });

  // Ignore-file edits need a full scan: un-ignored files didn't change on
  // disk, so the incremental checkDirty read never visits them.
  describe("ignore-file changes", () => {
    const ignoreChange = {
      added: [] as string[],
      deleted: [] as string[],
      modified: ["/repo/.loreignore"],
    };

    it("dispatches a full scan when an ignore file changes on a small repo", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);

      expect(loreRepositoryScan).toHaveBeenCalledWith({
        reason: "ignore-change",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
      });
    });

    it("also scans for a nested .urcignore change", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()({
        added: [] as string[],
        deleted: ["/repo/packages/lib/.urcignore"],
        modified: [] as string[],
      });

      expect(loreRepositoryScan).toHaveBeenCalled();
    });

    it("does not scan on regular file changes", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);

      expect(loreRepositoryScan).not.toHaveBeenCalled();
    });

    it("does not scan repos that were never scanned (nothing stale to fix)", async () => {
      mockRepository({ lastScannedAt: undefined });
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);

      expect(loreRepositoryScan).not.toHaveBeenCalled();
      // The incremental read still runs.
      expect(loreLoadRepository).toHaveBeenCalled();
    });

    it("scans large repos when previously scanned (staleness is possible)", async () => {
      mockRepository({ fileCount: SCAN_AUTO_THRESHOLD + 1 });
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);

      expect(loreRepositoryScan).toHaveBeenCalled();
    });

    it("coalesces an edit arriving mid-scan into one follow-up scan", async () => {
      let resolveScan!: () => void;
      const scanPromise = new Promise<void>((r) => {
        resolveScan = r;
      });
      // Scan dispatches stay pending until resolveScan; everything else
      // resolves immediately.
      const dispatch = vi.fn((action: { type?: string }) => {
        if (action?.type === "lore/repositoryScan/mock") return scanPromise;
        return { unwrap: () => Promise.resolve() };
      });
      const storeApi = {
        getState: vi.fn(
          () =>
            ({
              branches: { isSwitchingBranch: false, isMergingBranch: false },
              revisions: { isCommitting: false, isSyncing: false },
              submitFlow: {},
              filesTree: { list: {}, files: {} },
            }) as unknown as RootState
        ),
        dispatch,
      } as unknown as MiddlewareAPI<AppDispatch, RootState>;
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);
      await fsCallback()(ignoreChange);
      await fsCallback()(ignoreChange);
      expect(loreRepositoryScan).toHaveBeenCalledTimes(1);

      resolveScan();
      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledTimes(2)
      );
    });

    it("waits for a scan started elsewhere before rescanning", async () => {
      const endAutoScan = trackRunningScan("/repo");
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);
      await new Promise((r) => setTimeout(r, 0));
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      endAutoScan();
      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledTimes(1)
      );
    });

    it("does not scan while a conflict is present (scan strips flagConflict)", async () => {
      mockRepository({ statusFiles: [{ flagConflict: true }] });
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);

      await fsCallback()(ignoreChange);

      expect(loreRepositoryScan).not.toHaveBeenCalled();
    });
  });

  // Watcher paths use native separators while repositoryPath is the unresolved
  // CLI argument; a prefix chop that doesn't normalise both sides silently
  // resolves every change to the repo root.
  describe("resolving watcher paths against the repository root", () => {
    // All affected directories are now refreshed in a single bulk dispatch,
    // so the assertion reads the one payload's path list.
    const listedPaths = () =>
      vi
        .mocked(filesTreeListDirectories)
        .mock.calls.flatMap(([arg]) => arg.paths);

    const runAdd = async (repositoryPath: string, added: string[]) => {
      mockRepository({ repositoryPath });
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);
      await fsCallback()({ added, deleted: [], modified: [] });
    };

    it("refreshes the directory that changed, not the root", async () => {
      await runAdd("/repo", ["/repo/src/a.txt"]);

      expect(listedPaths()).toEqual(["/src"]);
    });

    it("tolerates a trailing separator on the repository path", async () => {
      await runAdd("/repo/", ["/repo/src/a.txt"]);

      expect(listedPaths()).toEqual(["/src"]);
    });

    it("handles Windows paths when both sides use backslashes", async () => {
      await runAdd("C:\\work\\repo", ["C:\\work\\repo\\src\\a.txt"]);

      expect(listedPaths()).toEqual(["/src"]);
    });

    // Needs a two-level path: only interior separators can survive the chop
    // un-normalised ("/src\lib").
    it("converts interior separators in a nested Windows path", async () => {
      await runAdd("C:\\work\\repo", ["C:\\work\\repo\\src\\lib\\a.txt"]);

      expect(listedPaths()).toEqual(["/src/lib"]);
    });

    it("reloads a nested open file on Windows", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/src/lib/a.txt");
      await runAdd("C:\\work\\repo", ["C:\\work\\repo\\src\\lib\\a.txt"]);

      expect(filesTreeLoadFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/src/lib/a.txt" })
      );
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("");
    });

    // The regression: a forward-slash repository root against the watcher's
    // backslash paths used to fail startsWith and collapse to "/".
    it("handles a forward-slash repository root with backslash watcher paths", async () => {
      await runAdd("C:/work/repo", ["C:\\work\\repo\\src\\a.txt"]);

      expect(listedPaths()).toEqual(["/src"]);
    });

    it("drops a path outside the repository", async () => {
      await runAdd("/repo", ["/repo-other/src/a.txt"]);

      expect(listedPaths()).toEqual([]);
    });

    // A batch flushed by the previous repository's watcher after a switch into
    // a nested one: its outside paths must not fall back to listing "/".
    it("lists only in-repository directories from a mixed batch", async () => {
      mockRepository({ repositoryPath: "/repo/nested" });
      const { storeApi } = makeStoreApi();
      const { fsCallback } = install(storeApi);
      await fsCallback()({
        added: ["/repo/outside-added.txt", "/repo/nested/src/a.txt"],
        deleted: ["/repo/outside-deleted.txt", "/repo/nested/lib/b.txt"],
        modified: ["/repo/outside-dir", "/repo/nested/docs"],
      });

      expect(listedPaths()).toEqual(["/src", "/lib", "/docs"]);
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo/nested",
        paths: [
          "/repo/nested/src/a.txt",
          "/repo/nested/docs",
          "/repo/nested/lib/b.txt",
        ],
      });
    });

    it("reloads the open file when it is the one that changed", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/src/a.txt");
      await runAdd("C:/work/repo", ["C:\\work\\repo\\src\\a.txt"]);

      expect(filesTreeLoadFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/src/a.txt" })
      );
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("");
    });

    it("does not reload a file that is not the open one", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/src/other.txt");
      await runAdd("/repo", ["/repo/src/a.txt"]);

      expect(filesTreeLoadFile).not.toHaveBeenCalled();
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("");
    });
  });

  // ref 21443: resolving conflicts externally (`lore branch merge resolve`)
  // clears flagConflictUnresolved without going through the app's own resolve
  // actions, so blockConflictResolutions/conflictOriginalContents are left
  // stale and the Result panel keeps rendering the file as unresolved even
  // though the sidebar (driven by live status) shows it resolved.
  describe("reconciling a conflict resolved outside the app", () => {
    afterEach(() => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("");
    });

    it("re-syncs the open conflict file once status reports it resolved", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/a.txt");
      mockRepository({
        statusFiles: [
          { path: "a.txt", flagConflict: true, flagConflictUnresolved: false },
        ],
      });
      const { storeApi } = makeStoreApi({
        submitFlow: {
          conflictOriginalContents: { "repo-1": { "a.txt": "<<<<<<< ours\n" } },
          conflictInitialized: {},
          conflictResolutions: {},
        },
      });
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);
      await vi.waitFor(() =>
        expect(markFileAsResolved).toHaveBeenCalledWith({
          repositoryId: "repo-1",
          filePath: "a.txt",
        })
      );
    });

    it("does not re-sync a conflict file that is still unresolved on disk", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/a.txt");
      mockRepository({
        statusFiles: [
          { path: "a.txt", flagConflict: true, flagConflictUnresolved: true },
        ],
      });
      const { storeApi } = makeStoreApi({
        submitFlow: {
          conflictOriginalContents: { "repo-1": { "a.txt": "<<<<<<< ours\n" } },
          conflictInitialized: {},
          conflictResolutions: {},
        },
      });
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);
      // Flush any pending microtasks from the status-reload chain.
      await Promise.resolve();
      await Promise.resolve();

      expect(markFileAsResolved).not.toHaveBeenCalled();
    });

    it("does not re-sync a file the app already resolved itself", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/a.txt");
      mockRepository({
        statusFiles: [
          { path: "a.txt", flagConflict: true, flagConflictUnresolved: false },
        ],
      });
      const { storeApi } = makeStoreApi({
        submitFlow: {
          conflictOriginalContents: { "repo-1": { "a.txt": "<<<<<<< ours\n" } },
          conflictInitialized: {},
          conflictResolutions: { "repo-1": { "a.txt": "manual" } },
        },
      });
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);
      await Promise.resolve();
      await Promise.resolve();

      expect(markFileAsResolved).not.toHaveBeenCalled();
    });

    it("does not re-sync a file that is not open in the resolve UI", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValue("/other.txt");
      mockRepository({
        statusFiles: [
          { path: "a.txt", flagConflict: true, flagConflictUnresolved: false },
        ],
      });
      const { storeApi } = makeStoreApi({
        submitFlow: {
          conflictOriginalContents: {},
          conflictInitialized: {},
          conflictResolutions: {},
        },
      });
      const { fsCallback } = install(storeApi);

      await fsCallback()(aChange);
      await Promise.resolve();
      await Promise.resolve();

      expect(markFileAsResolved).not.toHaveBeenCalled();
    });
  });

  describe("overflowed burst", () => {
    const dir = (relativePath: string, children: unknown[] = []) => ({
      name: relativePath.split("/").pop(),
      relativePath,
      fullPath: `/repo/${relativePath}`,
      type: "directory",
      children,
    });
    const filesTree = {
      list: {
        "hash-1": [
          dir("Content", [dir("Content/Maps", []), dir("Content/Art")]),
          dir("Docs", []),
        ],
      },
      files: {
        "hash-1": {
          "/Content/Maps/a.umap": {},
          "/Docs/readme.md": {},
        },
      },
    };
    const editOutsideFolder = {
      added: [] as string[],
      deleted: [] as string[],
      modified: ["/repo/Config/DefaultGame.ini"],
    };
    const repoWideReadSettled = {
      type: "lore/loadRepository/fulfilled",
      meta: { arg: { statusArgs: { checkDirty: true } } },
    };

    it("stales cached files, re-lists loaded folders and scans only the folder", async () => {
      const { storeApi } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo/Content");

      expect(invalidateFiles).toHaveBeenCalledWith({
        hashId: "hash-1",
        paths: ["/Content/Maps/a.umap"],
      });
      expect(filesTreeListDirectories).toHaveBeenCalledWith({
        hashId: "hash-1",
        paths: ["/Content", "/Content/Maps", "/Content/Art"],
      });
      expect(loreRepositoryScan).toHaveBeenCalledWith({
        reason: "watcher-overflow",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        folderPath: "/repo/Content",
        folderRelativePath: "Content",
      });
      expect(loreMarkDirty).not.toHaveBeenCalled();
    });

    it("scans the whole repository when the folder is its root", async () => {
      const { storeApi } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo");

      expect(loreRepositoryScan).toHaveBeenCalledWith({
        reason: "watcher-overflow",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
      });
    });

    it("auto-scans on overflow at the exact size gate", async () => {
      mockRepository({ fileCount: SCAN_AUTO_THRESHOLD });
      const { storeApi, dispatch } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo");

      expect(loreRepositoryScan).toHaveBeenCalledWith({
        reason: "watcher-overflow",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
      });
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: addUnscannedChanges.type })
      );
    });

    it("shows the scan banner instead of a full scan above the size gate", async () => {
      mockRepository({ fileCount: SCAN_AUTO_THRESHOLD + 1 });
      const { storeApi, dispatch } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo");

      expect(loreRepositoryScan).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledWith(
        addUnscannedChanges({
          repositoryPath: "/repo",
          folderPath: "/repo",
          folderRelativePath: "",
        })
      );
    });

    it("does not show the banner for dropped events that only re-list loaded folders", async () => {
      mockRepository({ fileCount: 2_000_000 });
      const { storeApi, dispatch } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo", true);

      expect(loreRepositoryScan).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: addUnscannedChanges.type })
      );
    });

    it.each([
      ["above the size gate", SCAN_AUTO_THRESHOLD + 1],
      ["of unknown size", undefined],
    ])(
      "shows the banner instead of a folder scan on a repository %s",
      async (_label, fileCount) => {
        mockRepository({ fileCount });
        const { storeApi, dispatch } = makeStoreApi({ filesTree });
        const { overflowCallback } = install(storeApi);

        await overflowCallback()("/repo/Content");

        expect(loreRepositoryScan).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith(
          addUnscannedChanges({
            repositoryPath: "/repo",
            folderPath: "/repo/Content",
            folderRelativePath: "Content",
          })
        );
      }
    );

    it("runs one overflow scan at a time and folds later ones into one pending scan", async () => {
      let resolveScan!: () => void;
      const { storeApi, dispatch } = makeStoreApi({ filesTree });
      dispatch.mockImplementation(((action: { type?: string }) =>
        action?.type === "lore/repositoryScan/mock"
          ? new Promise<void>((r) => {
              resolveScan = r;
            })
          : { unwrap: () => Promise.resolve() }) as never);
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo/Content/Maps");
      await overflowCallback()("/repo/Content/Art");
      await overflowCallback()("/repo/Content/Maps");
      expect(loreRepositoryScan).toHaveBeenCalledTimes(1);

      resolveScan();
      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledTimes(2)
      );
      expect(loreRepositoryScan).toHaveBeenLastCalledWith({
        reason: "watcher-overflow",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        folderPath: "/repo/Content",
        folderRelativePath: "Content",
      });
    });

    it("scans an overflowed folder once a conflict is over", async () => {
      mockRepository({ statusFiles: [{ path: "a.txt", flagConflict: true }] });
      const { storeApi } = makeStoreApi({ filesTree });
      const { overflowCallback, handler } = install(storeApi);

      await overflowCallback()("/repo/Content");
      expect(loreRepositoryScan).not.toHaveBeenCalled();
      expect(loreLoadRepository).toHaveBeenCalledWith({
        path: "/repo",
        localStatus: true,
        statusArgs: { staged: true, checkDirty: true },
        operation: expect.any(String),
        respectRouteExit: true,
      });

      handler(repoWideReadSettled);
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      mockRepository({ statusFiles: [{ path: "a.txt" }] });
      handler(repoWideReadSettled);
      expect(loreRepositoryScan).toHaveBeenCalledTimes(1);
      expect(loreRepositoryScan).toHaveBeenCalledWith(
        expect.objectContaining({ folderPath: "/repo/Content" })
      );

      handler(repoWideReadSettled);
      expect(loreRepositoryScan).toHaveBeenCalledTimes(1);
    });

    it("takes the overflow route when buffered paths pass the watcher's limit", async () => {
      const flags = { filesTree, isSyncing: true };
      const { storeApi } = makeStoreApi(flags);
      const { fsCallback, handler } = install(storeApi);

      const batch = (from: number) => ({
        added: Array.from(
          { length: 5_000 },
          (_, i) => `/repo/Content/Art/f${from + i}.png`
        ),
        deleted: [] as string[],
        modified: [] as string[],
      });
      await fsCallback()(batch(0));
      await fsCallback()(batch(5_000));
      await fsCallback()({
        added: ["/repo/Content/Maps/m.umap"],
        deleted: [],
        modified: [],
      });

      flags.isSyncing = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledWith({
          reason: "watcher-overflow",
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          folderPath: "/repo/Content",
          folderRelativePath: "Content",
        })
      );
      expect(loreMarkDirty).not.toHaveBeenCalled();
    });

    it("does not reload a conflict file that is being resolved", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValueOnce(
        "/Content/Maps/a.umap"
      );
      const { storeApi } = makeStoreApi({
        filesTree,
        submitFlow: {
          conflictInitialized: { "repo-1": { "Content/Maps/a.umap": true } },
        },
      });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo/Content");

      expect(filesTreeLoadFile).not.toHaveBeenCalled();
    });

    it("waits for a running operation, then rescans once", async () => {
      const { storeApi } = makeStoreApi({ filesTree, isSyncing: true });
      const { overflowCallback, handler } = install(storeApi);

      await overflowCallback()("/repo/Content");
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      vi.mocked(storeApi.getState).mockReturnValue({
        ...storeApi.getState(),
        revisions: { isCommitting: false, isSyncing: false },
      } as unknown as RootState);
      handler({
        type: "lore/loadRepository/fulfilled",
        meta: { arg: { statusArgs: { checkDirty: true } } },
      });
      await Promise.resolve();

      expect(loreRepositoryScan).toHaveBeenCalledTimes(1);
      expect(loreRepositoryScan).toHaveBeenCalledWith(
        expect.objectContaining({ folderPath: "/repo/Content" })
      );
    });

    it("does not load a file when none is selected and the folder is the root", async () => {
      vi.mocked(fileTreeSelectedPathSelector).mockReturnValueOnce("/");
      const { storeApi } = makeStoreApi({ filesTree });
      const { overflowCallback } = install(storeApi);

      await overflowCallback()("/repo");

      expect(filesTreeLoadFile).not.toHaveBeenCalled();
    });

    it("marks an edit outside the overflowed folder dirty before rescanning", async () => {
      const flags = { filesTree, isSyncing: true };
      const { storeApi } = makeStoreApi(flags);
      const { overflowCallback, fsCallback, handler } = install(storeApi);

      await overflowCallback()("/repo/Content");
      await fsCallback()(editOutsideFolder);

      flags.isSyncing = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() =>
        expect(loreRepositoryScan).toHaveBeenCalledWith(
          expect.objectContaining({ folderPath: "/repo/Content" })
        )
      );
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo",
        paths: ["/repo/Config/DefaultGame.ini"],
      });
      expect(
        vi.mocked(loreLoadRepository).mock.invocationCallOrder[0]
      ).toBeLessThan(vi.mocked(loreRepositoryScan).mock.invocationCallOrder[0]);
    });

    it("starts the overflow scan only after the flush read settles", async () => {
      const flags = { filesTree, isSyncing: true };
      const { storeApi, dispatch } = makeStoreApi(flags);
      let resolveRead!: () => void;
      dispatch.mockImplementation(((action: { type?: string }) =>
        action?.type === "lore/loadRepository/mock"
          ? new Promise<void>((r) => {
              resolveRead = r;
            })
          : { unwrap: () => Promise.resolve() }) as never);
      const { overflowCallback, fsCallback, handler } = install(storeApi);

      await overflowCallback()("/repo/Content");
      await fsCallback()(editOutsideFolder);
      flags.isSyncing = false;
      handler(repoWideReadSettled);

      await vi.waitFor(() => expect(loreLoadRepository).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r));
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      resolveRead();
      await vi.waitFor(() => expect(loreRepositoryScan).toHaveBeenCalled());
    });

    it("holds the rescan for an operation that started during the flush markDirty", async () => {
      const flags = { filesTree, isSyncing: true };
      const { storeApi, dispatch } = makeStoreApi(flags);
      let resolveMarkDirty!: () => void;
      dispatch.mockImplementation(((action: { type?: string }) =>
        action?.type === "lore/markDirty/mock"
          ? {
              unwrap: () =>
                new Promise<void>((r) => {
                  resolveMarkDirty = r;
                }),
            }
          : { unwrap: () => Promise.resolve() }) as never);
      const { overflowCallback, fsCallback, handler } = install(storeApi);

      await overflowCallback()("/repo/Content");
      await fsCallback()(editOutsideFolder);

      flags.isSyncing = false;
      handler(repoWideReadSettled);
      await vi.waitFor(() => expect(loreMarkDirty).toHaveBeenCalled());

      flags.isSyncing = true;
      resolveMarkDirty();
      await new Promise((r) => setTimeout(r));
      expect(loreRepositoryScan).not.toHaveBeenCalled();

      flags.isSyncing = false;
      handler(repoWideReadSettled);
      expect(loreRepositoryScan).toHaveBeenCalledWith(
        expect.objectContaining({ folderPath: "/repo/Content" })
      );
    });
  });

  it("re-lists only loaded folders when a batch touches more than the listing cap", async () => {
    const filesTree = {
      list: {
        "hash-1": [
          {
            name: "Loaded",
            relativePath: "Loaded",
            fullPath: "/repo/Loaded",
            type: "directory",
            children: [
              {
                name: "Sub",
                relativePath: "Loaded/Sub",
                fullPath: "/repo/Loaded/Sub",
                type: "directory",
                children: [],
              },
            ],
          },
          {
            name: "Collapsed",
            relativePath: "Collapsed",
            fullPath: "/repo/Collapsed",
            type: "directory",
          },
        ],
      },
      files: {},
    };
    const { storeApi } = makeStoreApi({ filesTree });
    const { fsCallback } = install(storeApi);
    const added = Array.from(
      { length: MAX_BATCH_LISTINGS + 1 },
      (_, i) => `/repo/Unloaded${i}/f.txt`
    );
    added.push(
      "/repo/Loaded/new.txt",
      "/repo/Loaded/Sub/new.txt",
      "/repo/Collapsed/new.txt"
    );

    await fsCallback()({ added, modified: [], deleted: [] });

    expect(filesTreeListDirectories).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/Loaded", "/Loaded/Sub"],
    });
  });

  it("keeps every listing for a batch under the listing cap", async () => {
    const { storeApi } = makeStoreApi();
    const { fsCallback } = install(storeApi);

    await fsCallback()({
      added: ["/repo/Unloaded/f.txt", "/repo/Other/g.txt"],
      modified: [],
      deleted: [],
    });

    expect(filesTreeListDirectories).toHaveBeenCalledWith({
      hashId: "hash-1",
      paths: ["/Unloaded", "/Other"],
    });
  });
  describe("repository restored from saved state", () => {
    const callCounts = () =>
      [
        loreLoadRepository,
        loreMarkDirty,
        loreRepositoryScan,
        invalidateFiles,
        filesTreeListDirectories,
      ].reduce((n, fn) => n + vi.mocked(fn).mock.calls.length, 0);

    it("runs no Lore call for it before this session loads a repository", async () => {
      const { storeApi, dispatch } = makeStoreApi();
      const { fsCallback, overflowCallback } = install(storeApi, {
        loaded: false,
      });

      await fsCallback()(aChange);
      await overflowCallback()("/repo");

      expect(callCounts()).toBe(0);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a rejected load",
        {
          type: "lore/loadRepository/rejected",
          meta: { arg: { path: "/repo" } },
        },
      ],
      [
        "a load that does not activate",
        {
          type: "lore/loadRepository/fulfilled",
          meta: { arg: { path: "/repo", activate: false } },
        },
      ],
    ])("still runs no Lore call for it after %s", async (_name, action) => {
      const { storeApi, dispatch } = makeStoreApi();
      const { fsCallback, overflowCallback, handler } = install(storeApi, {
        loaded: false,
      });
      handler(action);

      await fsCallback()(aChange);
      await overflowCallback()("/repo");

      expect(callCounts()).toBe(0);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("acts on the opened repository once it is loaded", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback, overflowCallback, handler } = install(storeApi, {
        loaded: false,
      });
      mockRepository({
        id: "repo-b",
        repositoryPath: "/repo-b",
      });
      handler(loadedAction);

      await overflowCallback()("/repo-b");
      expect(loreRepositoryScan).toHaveBeenCalledWith(
        expect.objectContaining({ repositoryPath: "/repo-b" })
      );

      await fsCallback()({
        added: ["/repo-b/a.txt"],
        deleted: [],
        modified: [],
      });
      expect(loreMarkDirty).toHaveBeenCalledWith({
        repositoryPath: "/repo-b",
        paths: ["/repo-b/a.txt"],
      });
    });

    it("drops changes and overflows outside the loaded repository", async () => {
      const { storeApi } = makeStoreApi();
      const { fsCallback, overflowCallback } = install(storeApi);

      await fsCallback()({
        added: ["/repo-other/a.txt"],
        deleted: [],
        modified: ["/elsewhere/b.txt"],
      });
      await overflowCallback()("/repo-other");
      await overflowCallback()("/elsewhere");

      expect(callCounts()).toBe(0);
    });
  });
});
