// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  enqueueLoreCall,
  MAX_CONCURRENT_PER_SCOPE,
} from "@renderer/utils/loreQueue";
import { repositoryStatusKey } from "@renderer/utils/repositoryStatusKey";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryScan } from "./loreRepositoryScan";

import type { RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_PATH = "/repo";
const REPO_ID = "repo-1";

const stateWithTree = (topLevel: string[]): (() => RootState) => {
  const state = {
    repositories: {
      list: {
        [hashRepositoryPath(REPO_PATH)]: {
          statusRevision: { revisionLocal: "rev-1" },
        },
      },
    },
    filesTree: {
      list: {
        "rev-1": topLevel.map((relativePath) => ({
          name: relativePath,
          relativePath,
          fullPath: `${REPO_PATH}/${relativePath}`,
          type: "directory",
        })),
      },
    },
  };
  return () => state as unknown as RootState;
};

const emptyState = () =>
  ({
    repositories: { list: {} },
    filesTree: { list: {} },
  }) as unknown as RootState;

const fileEvent = (path: string): LoreEvent =>
  ({
    tag: LoreEventTag.REPOSITORY_STATUS_FILE,
    data: { path },
  }) as unknown as LoreEvent;

const filterExcludeEvent = (path: string): LoreEvent =>
  ({
    tag: LoreEventTag.FILTER_EXCLUDE,
    data: { reason: false, path },
  }) as unknown as LoreEvent;

const viewExcludeEvent = (path: string): LoreEvent =>
  ({
    tag: LoreEventTag.FILTER_EXCLUDE,
    data: { reason: true, path },
  }) as unknown as LoreEvent;

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

// Resolve like the real awaitLoreInvoke: replay events through onEvent, then
// resolve with { status: 0 }.
const resolveWith = (events: LoreEvent[]) => {
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      for (const event of events) {
        options.onEvent?.(event);
      }
      return Promise.resolve({ status: 0 });
    }
  );
};

// Reject like the real awaitLoreInvoke does on non-zero status.
const rejectWith = (message: string) => {
  awaitLoreInvokeMock.mockRejectedValue(new Error(message));
};

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

const run = async () => {
  const dispatch = vi.fn();
  const getState = vi.fn();
  return loreRepositoryScan({
    repositoryPath: REPO_PATH,
    repositoryId: REPO_ID,
    showProgress: true,
  })(dispatch, getState, undefined);
};

describe("loreRepositoryScan", () => {
  it("invokes repositoryStatus with scan:true and returns the parsed status files", async () => {
    resolveWith([fileEvent("a.txt"), fileEvent("b.txt")]);

    const action = await run();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const { args } = awaitLoreInvokeMock.mock.calls[0][0];
    expect(args.loreLibCall).toBe("repositoryStatus");
    expect(args.loreLibArgs).toEqual({ staged: true, scan: true });
    expect(args.loreGlobalArgs?.local).toBe(true);

    expect(loreRepositoryScan.fulfilled.match(action)).toBe(true);
    expect(action.payload).toEqual({
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      statusFiles: [{ path: "a.txt" }, { path: "b.txt" }],
      ignoredPaths: [],
      outOfViewPaths: [],
    });
  });

  it("waits for the streamed COMPLETE so every file event is collected", async () => {
    resolveWith([]);

    await run();

    expect(awaitLoreInvokeMock.mock.calls[0][0].resolveOnComplete).toBe(true);
  });

  it("returns an empty statusFiles array when no file events are present", async () => {
    resolveWith([]);

    const action = await run();

    expect(loreRepositoryScan.fulfilled.match(action)).toBe(true);
    expect(action.payload.statusFiles).toEqual([]);
    expect(action.payload.ignoredPaths).toEqual([]);
  });

  it("collects FILTER_EXCLUDE events into ignoredPaths", async () => {
    resolveWith([
      fileEvent("a.txt"),
      filterExcludeEvent("node_modules"),
      filterExcludeEvent("dist"),
      fileEvent("b.txt"),
    ]);

    const action = await run();

    expect(loreRepositoryScan.fulfilled.match(action)).toBe(true);
    expect(action.payload.statusFiles).toEqual([
      { path: "a.txt" },
      { path: "b.txt" },
    ]);
    expect(action.payload.ignoredPaths).toEqual(["node_modules", "dist"]);
  });

  it("collects FILTER_EXCLUDE events with reason: view into outOfViewPaths, separately from ignoredPaths", async () => {
    resolveWith([
      fileEvent("a.txt"),
      filterExcludeEvent("node_modules"),
      viewExcludeEvent("weapons"),
      viewExcludeEvent("characters"),
    ]);

    const action = await run();

    expect(loreRepositoryScan.fulfilled.match(action)).toBe(true);
    expect(action.payload.ignoredPaths).toEqual(["node_modules"]);
    expect(action.payload.outOfViewPaths).toEqual(["weapons", "characters"]);
  });

  it("produces a rejected action when the command fails", async () => {
    rejectWith("Error during repository scan");

    const action = await run();

    expect(loreRepositoryScan.rejected.match(action)).toBe(true);
    expect(action.error?.message).toBe("Error during repository scan");
  });

  it("passes folderPaths to repositoryStatus and echoes folderRelativePaths", async () => {
    resolveWith([fileEvent("Content/a.txt"), fileEvent("Source/b.cpp")]);

    const action = await loreRepositoryScan({
      reason: "user",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      folderPaths: [`${REPO_PATH}/Content`, `${REPO_PATH}/Source`],
      folderRelativePaths: ["Content", "Source"],
      showProgress: true,
    })(vi.fn(), emptyState, undefined);

    expect(loreRepositoryScan.fulfilled.match(action)).toBe(true);
    expect(awaitLoreInvokeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          loreLibArgs: expect.objectContaining({
            scan: true,
            staged: true,
            paths: [`${REPO_PATH}/Content`, `${REPO_PATH}/Source`],
          }),
        }),
      })
    );
    expect(action.payload).toMatchObject({
      folderRelativePaths: ["Content", "Source"],
    });
  });

  it("reports the top-level folders in the tree when a scoped scan completes", async () => {
    resolveWith([]);

    const action = await loreRepositoryScan({
      reason: "user-folder",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      folderPath: `${REPO_PATH}/Source`,
      folderRelativePath: "Source",
      remainingFolderRelativePaths: [],
    })(vi.fn(), stateWithTree(["Content", "Source", "Tools"]), undefined);

    expect(action.payload).toMatchObject({
      topLevelRelativePaths: ["Content", "Source", "Tools"],
    });
  });

  it("omits top-level folders for an unscoped scan", async () => {
    resolveWith([]);

    const action = await loreRepositoryScan({
      reason: "user",
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
    })(vi.fn(), stateWithTree(["Content"]), undefined);

    expect(action.payload).not.toHaveProperty("topLevelRelativePaths");
  });
});

// Cancel is the kind of code that looks right until someone hits Stop at the
// wrong moment, so pin the wiring: abort must reach loreCancel with the exact
// id the scan was invoked under, and an ordinary failure must still reject as
// a failure rather than being misread as a cancel.
describe("loreRepositoryScan cancellation", () => {
  let loreCancelMock: ReturnType<typeof vi.fn>;

  // Not async: the caller needs the thunk promise itself, which carries
  // .abort() and .meta — an async wrapper would hand back a bare Promise.
  // Each test uses its own repo path so loreQueue keys never collide, which
  // would otherwise make one test's unsettled call block the next.
  const start = (repositoryPath: string) =>
    loreRepositoryScan({
      repositoryPath,
      repositoryId: REPO_ID,
      showProgress: true,
    })(vi.fn(), emptyState, undefined);

  beforeEach(() => {
    loreCancelMock = vi.fn();
    (window as unknown as { api: { loreCancel: unknown } }).api = {
      loreCancel: loreCancelMock,
    };
  });

  it("cancels the in-flight command when the thunk is aborted", async () => {
    let capturedCommandId: string | undefined;
    let rejectInvoke: ((err: Error) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        capturedCommandId = options.args.commandId;
        return new Promise((_resolve, reject) => {
          rejectInvoke = reject;
        });
      }
    );

    const promise = start("/repo-abort");
    await Promise.resolve();

    promise.abort();

    expect(capturedCommandId).toBeTruthy();
    expect(loreCancelMock).toHaveBeenCalledWith(capturedCommandId);

    // Killing the worker surfaces as a failed invoke; the thunk turns that into
    // an AbortError rather than a scan failure.
    rejectInvoke?.(new Error("aborted (worker terminated)"));
    const action = await promise;

    expect(loreRepositoryScan.rejected.match(action)).toBe(true);
    expect(action.error?.name).toBe("AbortError");
  });

  it("never invokes a scan aborted while it waits behind a same-key run", async () => {
    const repositoryPath = "/repo-queued-abort";
    let release: (() => void) | undefined;
    const blocker = enqueueLoreCall(
      repositoryStatusKey(repositoryPath, { staged: true, scan: true }),
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    const promise = start(repositoryPath);
    await Promise.resolve();
    promise.abort();
    const action = await promise;

    expect(action.error?.name).toBe("AbortError");
    release?.();
    await blocker;
    await Promise.resolve();
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
  });

  // The store publishes this id so any mount of the banner can stop a scan it
  // didn't start; it has to be the id the command actually ran under.
  it("invokes under the thunk's requestId so the store can cancel it", async () => {
    resolveWith([]);

    const action = await start("/repo-request-id");

    expect(awaitLoreInvokeMock.mock.calls[0][0].args.commandId).toBe(
      action.meta.requestId
    );
  });

  it("starts while the repository's queue slots are all taken, so its id is known to cancel", async () => {
    const repositoryPath = "/repo-busy";
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, (_, i) =>
      enqueueLoreCall(`busy-read:${i}`, () => held, { scope: repositoryPath })
    );
    resolveWith([]);

    const scan = start(repositoryPath);
    await Promise.resolve();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);

    release?.();
    await Promise.all([scan, ...reads]);
  });

  it("does not fire loreCancel when the scan completes normally", async () => {
    resolveWith([fileEvent("a.txt")]);

    await start("/repo-normal");

    expect(loreCancelMock).not.toHaveBeenCalled();
  });

  it("still rejects as a plain failure when the command fails without an abort", async () => {
    rejectWith("Error during repository scan");

    const action = await start("/repo-plain-failure");

    expect(loreRepositoryScan.rejected.match(action)).toBe(true);
    expect(action.error?.name).not.toBe("AbortError");
    expect(action.error?.message).toBe("Error during repository scan");
  });
});
