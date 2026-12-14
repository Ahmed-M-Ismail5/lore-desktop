// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryClone } from "./loreRepositoryClone";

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

describe("loreRepositoryClone activity row", () => {
  const run = () =>
    loreRepositoryClone({
      repositoryName: "org/repo",
      repositoryUrl: REPOSITORY_URL,
      serverUrl: SERVER_URL,
      localPath: "/tmp/clone-progress",
      showProgress: true,
    })(
      vi.fn().mockReturnValue({ unwrap: () => Promise.resolve(undefined) }),
      vi.fn(),
      undefined
    );

  it("leaves every attempt to the activity row, with only its owner as metadata", async () => {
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

    const promise = run();
    await vi.advanceTimersByTimeAsync(5_000);
    await promise;

    expect(attempts).toHaveLength(2);
    expect(attempts.map((a) => a.owned)).toEqual([false, false]);
    expect(attempts[0].id).not.toBe(attempts[1].id);
    expect(attempts[0].metadata).toEqual({ cloneOwner: expect.any(String) });
    expect(attempts[1].metadata).toEqual(attempts[0].metadata);
  });
});
