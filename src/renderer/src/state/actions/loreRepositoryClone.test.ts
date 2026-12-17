// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { cancelProgressRowRequest } from "@renderer/utils/progressRowCancel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryClone } from "./loreRepositoryClone";
import { setBackgroundProcessProgress } from "../slices/backgroundProcessesSlice";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const SERVER_URL = "https://lore.example.com";
const REPOSITORY_URL = "lores://lore.example.com/org/repo";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () =>
    Object.assign(new Error("Aborted"), { name: "AbortError" }),
}));

vi.mock("./clearAuthIdentity", () => ({ clearAuthIdentity: vi.fn() }));

vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: Object.assign(
    () => ({ type: "lore/loadRepository/fulfilled" }),
    { fulfilled: { match: () => true } }
  ),
  openRepositoryOperation: () => "op-test",
}));

// Auth passes with a token, so the thunk goes straight to the clone invoke.
const authOk = (options: AwaitLoreInvokeOptions<unknown>) => {
  options.onEvent?.({
    tag: LoreEventTag.AUTH_USER_TOKEN,
    data: { id: "user-1", token: "t" },
  } as never);
  options.onEvent?.({
    tag: LoreEventTag.COMPLETE,
    data: { status: 0 },
  } as never);
  return Promise.resolve({ status: 0 });
};

let cleanupPartialCloneMock: ReturnType<typeof vi.fn>;
let loreCancelMock: ReturnType<typeof vi.fn>;

// Not async: the caller needs the thunk promise itself, which carries .abort().
const start = (localPath: string) =>
  loreRepositoryClone({
    repositoryUrl: REPOSITORY_URL,
    serverUrl: SERVER_URL,
    localPath,
  })(
    vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
    vi.fn(),
    undefined
  );

// Clone invokes fail with each error in turn, then succeed.
const cloneFailsWith = (...errors: string[]) => {
  let calls = 0;
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      if (options.args.loreLibCall !== "repositoryClone") {
        return authOk(options);
      }
      const error = errors[calls++];
      return error ? Promise.reject(new Error(error)) : Promise.resolve({});
    }
  );
  return () => calls;
};

const REPORTED_ERROR =
  "reading immutable data: Not connected to remote: get: Failed sending command: Server returned error code 3.";

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
  cleanupPartialCloneMock = vi.fn().mockResolvedValue(undefined);
  loreCancelMock = vi.fn();
  (
    window as unknown as {
      api: { cleanupPartialClone: unknown; loreCancel: unknown };
    }
  ).api = {
    cleanupPartialClone: cleanupPartialCloneMock,
    loreCancel: loreCancelMock,
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("loreRepositoryClone cancellation", () => {
  it("cancels the clone command and removes the partial directory on abort", async () => {
    let cloneCommandId: string | undefined;
    let rejectClone: ((err: Error) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          cloneCommandId = options.args.commandId;
          return new Promise((_resolve, reject) => {
            rejectClone = reject;
          });
        }
        return authOk(options);
      }
    );

    const promise = start("/tmp/clone-abort");
    // Let the auth invoke settle so the clone invoke is the one in flight.
    await vi.waitFor(() => expect(cloneCommandId).toBeTruthy());

    promise.abort();

    expect(loreCancelMock).toHaveBeenCalledWith(cloneCommandId);

    // Killing the worker surfaces as a failed invoke.
    rejectClone?.(new Error("aborted (worker terminated)"));
    const action = await promise;

    expect(loreRepositoryClone.rejected.match(action)).toBe(true);
    expect(action.error?.name).toBe("AbortError");
    expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
      "/tmp/clone-abort",
      expect.any(String)
    );
  });

  it("does not cancel or clean up anything when the clone succeeds", async () => {
    cloneFailsWith();

    await start("/tmp/clone-ok");

    expect(loreCancelMock).not.toHaveBeenCalled();
    expect(cleanupPartialCloneMock).not.toHaveBeenCalled();
  });

  // Misreading a genuine failure as a cancel would hide the real error; the
  // partial directory still goes so a manual retry doesn't hit "already exists".
  it("rethrows a non-transient failure without retrying, after cleaning up", async () => {
    const cloneCalls = cloneFailsWith("Repository not found");

    const action = await start("/tmp/clone-error");

    expect(loreRepositoryClone.rejected.match(action)).toBe(true);
    expect(action.error?.name).not.toBe("AbortError");
    expect(action.error?.message).toBe("Repository not found");
    expect(cloneCalls()).toBe(1);
    expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
      "/tmp/clone-error",
      expect.any(String)
    );
  });
});

describe("loreRepositoryClone transient-failure retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("retries the dropped connection from the bug report and succeeds", async () => {
    const cloneCalls = cloneFailsWith(REPORTED_ERROR);

    const promise = start("/tmp/clone-retry");
    await vi.advanceTimersByTimeAsync(5_000);
    const action = await promise;

    expect(loreRepositoryClone.fulfilled.match(action)).toBe(true);
    expect(cloneCalls()).toBe(2);
    expect(cleanupPartialCloneMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after three attempts on a persistent transient failure", async () => {
    const cloneCalls = cloneFailsWith(
      REPORTED_ERROR,
      REPORTED_ERROR,
      REPORTED_ERROR
    );

    const promise = start("/tmp/clone-retry-exhausted");
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(15_000);
    const action = await promise;

    expect(loreRepositoryClone.rejected.match(action)).toBe(true);
    expect(action.error?.message).toBe(REPORTED_ERROR);
    expect(cloneCalls()).toBe(3);
    expect(cleanupPartialCloneMock).toHaveBeenCalledTimes(3);
  });

  it("stops retrying when the user cancels during the backoff", async () => {
    const cloneCalls = cloneFailsWith(REPORTED_ERROR);

    const promise = start("/tmp/clone-retry-cancel");
    await vi.advanceTimersByTimeAsync(1_000);
    promise.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    const action = await promise;

    expect(action.error?.name).toBe("AbortError");
    expect(cloneCalls()).toBe(1);
  });

  // Retrying into leftovers can only produce a bare "already exists", which
  // hides both the dropped connection and why cleanup failed.
  it("surfaces a cleanup failure instead of retrying into a dirty target", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanupPartialCloneMock.mockRejectedValue(
      new Error("Refused to clean up: no clone wrote to this path")
    );
    const cloneCalls = cloneFailsWith(REPORTED_ERROR);

    const action = await start("/tmp/clone-fail");

    expect(loreRepositoryClone.rejected.match(action)).toBe(true);
    expect(cloneCalls()).toBe(1);
    expect(action.error?.message).toContain("Not connected to remote");
    expect(action.error?.message).toContain("could not be removed");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("partial clone"),
      "/tmp/clone-fail",
      expect.any(Error)
    );
  });
});

describe("loreRepositoryClone Stop during partial-clone cleanup", () => {
  it.each([
    { case: "a non-retryable failure", errors: ["Repository not found"] },
    {
      case: "the last of its retries",
      errors: [REPORTED_ERROR, REPORTED_ERROR, REPORTED_ERROR],
    },
    { case: "a failed cleanup", errors: [REPORTED_ERROR], cleanupFails: true },
  ])("ends as a cancellation after $case", async ({ errors, cleanupFails }) => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cloneCalls = cloneFailsWith(...errors);
    let finishCleanup: (() => void) | undefined;
    cleanupPartialCloneMock.mockImplementation(() =>
      cloneCalls() < errors.length
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            finishCleanup = cleanupFails
              ? () => reject(new Error("Refused to clean up"))
              : resolve;
          })
    );

    // The dock row's Stop: aborting the thunk itself would reject it as an
    // AbortError on its own, whatever the clone then throws.
    const promise = loreRepositoryClone({
      repositoryUrl: REPOSITORY_URL,
      serverUrl: SERVER_URL,
      localPath: "/tmp/clone-stop-during-cleanup",
      showProgress: true,
    })(
      vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
      vi.fn(),
      undefined
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(finishCleanup).toBeDefined();
    cancelProgressRowRequest(promise.requestId);
    finishCleanup?.();
    const action = await promise;

    expect(cloneCalls()).toBe(errors.length);
    expect(action.error?.name).toBe("AbortError");
  });
});

describe("loreRepositoryClone argument forwarding", () => {
  it("forwards bare in loreLibArgs and viewRules at the top level", async () => {
    let capturedLoreLibArgs: Record<string, unknown> | undefined;
    let capturedViewRules: unknown;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          capturedLoreLibArgs = options.args.loreLibArgs as Record<
            string,
            unknown
          >;
          capturedViewRules = options.args.viewRules;
          return Promise.resolve({ status: 0 });
        }
        return authOk(options);
      }
    );

    await loreRepositoryClone({
      repositoryUrl: REPOSITORY_URL,
      serverUrl: SERVER_URL,
      localPath: "/tmp/clone-view",
      viewRules: ["/Engine", "!/Engine/Source"],
      bare: true,
    })(
      vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
      vi.fn(),
      undefined
    );

    // `view` is never set here — main derives it from viewRules via
    // writeViewFile, and strips any renderer-supplied `view` regardless.
    expect(capturedLoreLibArgs).toEqual({
      repositoryUrl: REPOSITORY_URL,
      bare: true,
    });
    expect(capturedViewRules).toEqual(["/Engine", "!/Engine/Source"]);
  });

  it("forwards revision in loreLibArgs", async () => {
    let capturedLoreLibArgs: Record<string, unknown> | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          capturedLoreLibArgs = options.args.loreLibArgs as Record<
            string,
            unknown
          >;
          return Promise.resolve({ status: 0 });
        }
        return authOk(options);
      }
    );

    await loreRepositoryClone({
      repositoryUrl: REPOSITORY_URL,
      serverUrl: SERVER_URL,
      localPath: "/tmp/clone-revision",
      revision: "feature-branch@latest",
    })(
      vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
      vi.fn(),
      undefined
    );

    expect(capturedLoreLibArgs).toMatchObject({
      revision: "feature-branch@latest",
    });
  });

  it("omits viewRules when cloning everything", async () => {
    let capturedViewRules: unknown;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          capturedViewRules = options.args.viewRules;
          return Promise.resolve({ status: 0 });
        }
        return authOk(options);
      }
    );

    await loreRepositoryClone({
      repositoryUrl: REPOSITORY_URL,
      serverUrl: SERVER_URL,
      localPath: "/tmp/clone-everything",
    })(
      vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
      vi.fn(),
      undefined
    );

    expect(capturedViewRules).toBeUndefined();
  });
});

describe("loreRepositoryClone progress row", () => {
  const run = (dispatch = vi.fn(), serverUrl = SERVER_URL) => {
    dispatch.mockImplementation((action: unknown) =>
      typeof action === "function"
        ? { unwrap: () => Promise.resolve(undefined) }
        : action
    );
    const promise = loreRepositoryClone({
      repositoryName: "org/repo",
      repositoryUrl: REPOSITORY_URL,
      serverUrl,
      localPath: "/tmp/clone-progress",
      showProgress: true,
    })(dispatch, vi.fn(), undefined);
    return { promise, requestId: promise.requestId };
  };

  const reportedProgress = (dispatch: ReturnType<typeof vi.fn>) =>
    dispatch.mock.calls
      .map(([action]) => action)
      .filter((action) => setBackgroundProcessProgress.match(action))
      .map((action) => action.payload);

  const cloneProgress = (count: Record<string, number>) =>
    ({
      tag: LoreEventTag.REPOSITORY_CLONE_PROGRESS,
      data: {
        count: {
          fileComplete: 0,
          fileCount: 0,
          bytesTransferred: 0,
          bytesTotal: 0,
          discoveryComplete: 0,
          ...count,
        },
      },
    }) as never;

  it("owns every attempt's command, so no activity row duplicates the clone, with only its owner as metadata", async () => {
    vi.useFakeTimers();
    const attempts: Array<{ id: string; owned: boolean; metadata: unknown }> =
      [];
    let calls = 0;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryClone") {
          return authOk(options);
        }
        attempts.push({
          id: options.args.commandId,
          owned: isProgressRowCommand(options.args.commandId),
          metadata: options.args.metadata,
        });
        return calls++ === 0
          ? Promise.reject(new Error(REPORTED_ERROR))
          : Promise.resolve({ status: 0 });
      }
    );

    const { promise } = run();
    await vi.advanceTimersByTimeAsync(5_000);
    await promise;

    expect(attempts).toHaveLength(2);
    expect(attempts.map((a) => a.owned)).toEqual([true, true]);
    expect(attempts[0].id).not.toBe(attempts[1].id);
    expect(attempts[0].metadata).toEqual({ cloneOwner: expect.any(String) });
    expect(attempts[1].metadata).toEqual(attempts[0].metadata);
  });

  it("reports finding files, then bytes downloaded, then opening the repository", async () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryClone") {
          return authOk(options);
        }
        options.onEvent?.(cloneProgress({}));
        options.onEvent?.(
          cloneProgress({
            discoveryComplete: 1,
            fileCount: 20,
            fileComplete: 5,
            bytesTransferred: 4_200_000,
            bytesTotal: 16_300_000,
          })
        );
        options.onEvent?.({
          tag: LoreEventTag.REPOSITORY_CLONE_END,
          data: {},
        } as never);
        return Promise.resolve({ status: 0 });
      }
    );
    const dispatch = vi.fn();

    const { promise, requestId } = run(dispatch);
    await promise;

    expect(reportedProgress(dispatch)).toEqual([
      { id: requestId, progress: { phase: "discovering" } },
      {
        id: requestId,
        progress: {
          phase: "writing",
          value: 26,
          filesDone: 5,
          filesTotal: 20,
          bytesDone: 4_200_000,
          bytesTotal: 16_300_000,
        },
      },
      { id: requestId, progress: { phase: "finishing" } },
      { id: requestId, progress: { phase: "finishing" } },
    ]);
  });

  it("stays indeterminate when a clone reports no totals", async () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryClone") {
          return authOk(options);
        }
        options.onEvent?.(cloneProgress({ discoveryComplete: 1 }));
        return Promise.resolve({ status: 0 });
      }
    );
    const dispatch = vi.fn();

    const { promise } = run(dispatch);
    await promise;

    for (const { progress } of reportedProgress(dispatch)) {
      expect(progress.value).toBeUndefined();
    }
  });

  it("goes back to finding files when a dropped connection restarts the clone", async () => {
    vi.useFakeTimers();
    let calls = 0;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryClone") {
          return authOk(options);
        }
        if (calls++ > 0) return Promise.resolve({ status: 0 });
        options.onEvent?.(
          cloneProgress({
            discoveryComplete: 1,
            bytesTransferred: 10,
            bytesTotal: 100,
          })
        );
        return Promise.reject(new Error(REPORTED_ERROR));
      }
    );
    const dispatch = vi.fn();

    const { promise } = run(dispatch);
    await vi.advanceTimersByTimeAsync(5_000);
    await promise;

    expect(reportedProgress(dispatch).map(({ progress }) => progress)).toEqual([
      expect.objectContaining({ phase: "writing", value: 10 }),
      { phase: "discovering" },
      { phase: "finishing" },
    ]);
  });

  it("aborts the whole clone from the row's Cancel: kills the attempt and removes the partial clone", async () => {
    let cloneCommandId: string | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryClone") {
          return authOk(options);
        }
        cloneCommandId = options.args.commandId;
        return new Promise((_resolve, reject) => {
          loreCancelMock.mockImplementation(() =>
            reject(new Error("aborted (worker terminated)"))
          );
        });
      }
    );

    const { promise, requestId } = run();
    await vi.waitFor(() => expect(cloneCommandId).toBeTruthy());
    cancelProgressRowRequest(requestId);
    const action = await promise;

    expect(loreCancelMock).toHaveBeenCalledWith(cloneCommandId);
    expect(loreCancelMock).not.toHaveBeenCalledWith(requestId);
    expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
      "/tmp/clone-progress",
      expect.any(String)
    );
    expect((action as { error?: { name?: string } }).error?.name).toBe(
      "AbortError"
    );
  });

  it("aborts from the row's Cancel while sign-in is still pending, without starting a clone", async () => {
    awaitLoreInvokeMock.mockImplementation(() => new Promise(() => {}));

    // Its own server: the sign-in it leaves pending is shared per server.
    const { promise, requestId } = run(
      vi.fn(),
      "https://pending-sign-in.example.com"
    );
    await Promise.resolve();
    cancelProgressRowRequest(requestId);
    const action = await promise;

    expect((action as { error?: { name?: string } }).error?.name).toBe(
      "AbortError"
    );
    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]) => options.args.loreLibCall === "repositoryClone"
      )
    ).toBe(false);
  });

  it("aborts a retry's backoff from the row's Cancel without waiting it out", async () => {
    vi.useFakeTimers();
    const attemptCount = cloneFailsWith(REPORTED_ERROR);

    const { promise, requestId } = run();
    await vi.advanceTimersByTimeAsync(0);
    expect(attemptCount()).toBe(1);
    cancelProgressRowRequest(requestId);
    const action = await promise;

    expect(attemptCount()).toBe(1);
    expect((action as { error?: { name?: string } }).error?.name).toBe(
      "AbortError"
    );
  });
});
