// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreResolveRemoteRevision } from "./loreResolveRemoteRevision";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const SERVER_URL = "https://lore.example.com";
const REPOSITORY_URL = "lores://lore.example.com/org/repo";
const SCRATCH_PATH = "/tmp/lore-desktop-preview-clone/scratch-1";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () =>
    Object.assign(new Error("Aborted"), { name: "AbortError" }),
}));

vi.mock("./ensureAuthenticated", () => ({
  ensureAuthenticated: vi.fn().mockResolvedValue(undefined),
}));

const resolveRepositoryRevisionMock = vi.fn();
vi.mock("@renderer/state/actions/loreRevisionTreeListChildren", () => ({
  resolveRepositoryRevision: (path: string, signal?: AbortSignal) =>
    resolveRepositoryRevisionMock(path, signal),
}));

let createScratchCloneDirectoryMock: ReturnType<typeof vi.fn>;
let deleteScratchCloneMock: ReturnType<typeof vi.fn>;
let cleanupPartialCloneMock: ReturnType<typeof vi.fn>;
let loreCancelMock: ReturnType<typeof vi.fn>;

const start = (revision?: string) =>
  loreResolveRemoteRevision({
    repositoryUrl: REPOSITORY_URL,
    serverUrl: SERVER_URL,
    revision,
  })(vi.fn(), vi.fn(), undefined);

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
  resolveRepositoryRevisionMock.mockReset();
  resolveRepositoryRevisionMock.mockResolvedValue({
    repository: "repo-1",
    revision: "rev-1",
  });
  createScratchCloneDirectoryMock = vi.fn().mockResolvedValue(SCRATCH_PATH);
  deleteScratchCloneMock = vi.fn().mockResolvedValue(undefined);
  cleanupPartialCloneMock = vi.fn().mockResolvedValue(undefined);
  loreCancelMock = vi.fn();
  (
    window as unknown as {
      api: {
        createScratchCloneDirectory: unknown;
        deleteScratchClone: unknown;
        cleanupPartialClone: unknown;
        loreCancel: unknown;
      };
    }
  ).api = {
    createScratchCloneDirectory: createScratchCloneDirectoryMock,
    deleteScratchClone: deleteScratchCloneMock,
    cleanupPartialClone: cleanupPartialCloneMock,
    loreCancel: loreCancelMock,
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("loreResolveRemoteRevision", () => {
  it("bare-clones into a scratch directory, resolves the pin, then cleans up", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    const action = await start();

    expect(loreResolveRemoteRevision.fulfilled.match(action)).toBe(true);
    if (!loreResolveRemoteRevision.fulfilled.match(action)) return;
    expect(action.payload).toEqual({ repository: "repo-1", revision: "rev-1" });

    expect(awaitLoreInvokeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          loreLibCall: "repositoryClone",
          repositoryPath: SCRATCH_PATH,
          loreLibArgs: {
            repositoryUrl: REPOSITORY_URL,
            bare: true,
            revision: undefined,
          },
        }),
      })
    );
    expect(resolveRepositoryRevisionMock).toHaveBeenCalledWith(
      SCRATCH_PATH,
      expect.anything()
    );
    expect(deleteScratchCloneMock).toHaveBeenCalledWith(SCRATCH_PATH);
  });

  it("forwards an explicit revision spec to the bare clone", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    await start("feature-branch@latest");

    expect(awaitLoreInvokeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          loreLibArgs: expect.objectContaining({
            revision: "feature-branch@latest",
          }),
        }),
      })
    );
  });

  it("cleans up the scratch directory with cleanupPartialClone when the bare clone fails", async () => {
    awaitLoreInvokeMock.mockRejectedValue(new Error("Repository not found"));

    const action = await start();

    expect(loreResolveRemoteRevision.rejected.match(action)).toBe(true);
    // A failed clone never produced a valid repository — deleteScratchClone
    // would refuse it; only cleanupPartialClone (authorised for this
    // commandId) can remove it.
    expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
      SCRATCH_PATH,
      expect.any(String)
    );
    expect(deleteScratchCloneMock).not.toHaveBeenCalled();
    expect(resolveRepositoryRevisionMock).not.toHaveBeenCalled();
  });

  it("cleans up the scratch directory even when resolving the pin fails", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    resolveRepositoryRevisionMock.mockRejectedValue(new Error("boom"));

    const action = await start();

    expect(loreResolveRemoteRevision.rejected.match(action)).toBe(true);
    expect(deleteScratchCloneMock).toHaveBeenCalledWith(SCRATCH_PATH);
  });

  it("does not let a cleanup failure shadow the real result", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    deleteScratchCloneMock.mockRejectedValue(new Error("cleanup failed"));

    const action = await start();

    expect(loreResolveRemoteRevision.fulfilled.match(action)).toBe(true);
  });

  it("cancels the bare clone and surfaces an AbortError on abort", async () => {
    let cloneCommandId: string | undefined;
    let rejectClone: ((err: Error) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        cloneCommandId = options.args.commandId;
        return new Promise((_resolve, reject) => {
          rejectClone = reject;
        });
      }
    );

    const promise = start();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    promise.abort();

    expect(cloneCommandId).toBeTruthy();
    expect(loreCancelMock).toHaveBeenCalledWith(cloneCommandId);

    rejectClone?.(new Error("aborted (worker terminated)"));
    const action = await promise;

    expect(loreResolveRemoteRevision.rejected.match(action)).toBe(true);
    expect(action.error?.name).toBe("AbortError");
    // A clone killed mid-flight never produced a valid repository —
    // deleteScratchClone would refuse it; cleanupPartialClone is the one
    // authorised to remove it, under the same commandId the clone ran with.
    await vi.waitFor(() =>
      expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
        SCRATCH_PATH,
        cloneCommandId
      )
    );
    expect(deleteScratchCloneMock).not.toHaveBeenCalled();
  });

  it("never invokes the bare clone when aborted during scratch allocation", async () => {
    let finishAllocation: (path: string) => void = () => {};
    createScratchCloneDirectoryMock.mockReturnValueOnce(
      new Promise<string>((resolve) => (finishAllocation = resolve))
    );

    const promise = start();
    await vi.waitFor(() =>
      expect(createScratchCloneDirectoryMock).toHaveBeenCalled()
    );
    promise.abort();
    finishAllocation(SCRATCH_PATH);
    const action = await promise;

    expect(loreResolveRemoteRevision.rejected.match(action)).toBe(true);
    expect(action.error?.name).toBe("AbortError");
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
    expect(cleanupPartialCloneMock).not.toHaveBeenCalled();
    expect(deleteScratchCloneMock).not.toHaveBeenCalled();
  });

  it("cancels the repositoryStatus read on abort after a successful bare clone", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    resolveRepositoryRevisionMock.mockImplementation(
      (_path: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        })
    );

    const promise = start();
    await vi.waitFor(() =>
      expect(resolveRepositoryRevisionMock).toHaveBeenCalled()
    );

    promise.abort();
    const action = await promise;

    expect(loreResolveRemoteRevision.rejected.match(action)).toBe(true);
    expect(action.error?.name).toBe("AbortError");
    // The clone itself succeeded — only the read afterward was aborted — so
    // the scratch directory is a real repository and deleteScratchClone (not
    // cleanupPartialClone) is the one authorised to remove it.
    await vi.waitFor(() =>
      expect(deleteScratchCloneMock).toHaveBeenCalledWith(SCRATCH_PATH)
    );
    expect(cleanupPartialCloneMock).not.toHaveBeenCalled();
  });

  it("keeps the bare clone out of the dock's activity rows while it runs", async () => {
    let cloneCommandId: string | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        cloneCommandId = options.args.commandId;
        return new Promise(() => {});
      }
    );

    void start();
    await vi.waitFor(() => expect(cloneCommandId).toBeTruthy());

    expect(isProgressRowCommand(cloneCommandId!)).toBe(true);
  });
});
