// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestUsers, resetUserInfoBatcher } from "./userInfoBatcher";

import type { UserInfoBatcherDeps } from "./userInfoBatcher";
import type { RootState } from "../state/store";

const userInfoSpy = vi.fn();
vi.mock("../state/actions/loreUserInfo", () => {
  const mock = vi.fn((args: unknown) => {
    userInfoSpy(args);
    return { type: "lore/userInfo", payload: args };
  });
  return { loreUserInfo: mock };
});

const REPO = { id: "repo-1", repositoryPath: "/tmp/repo-1" };

// A fake dispatch that resolves the batch's thunk promise, plus a mutable
// users cache standing in for state.users.list[repoId].
function makeDeps(options?: {
  // Names recorded into the cache when a batch's call succeeds.
  resolveTo?: Record<string, string>;
  fail?: boolean;
  failFirstCalls?: number;
  defer?: boolean;
}) {
  const cache: Record<string, { name: string }> = Object.create(null);
  let releaseInFlight: (() => void) | undefined;
  let calls = 0;

  const dispatch = vi.fn((action: { payload: { userIds: string[] } }) => ({
    unwrap: async () => {
      if (options?.defer) {
        await new Promise<void>((resolve) => {
          releaseInFlight = resolve;
        });
      }
      calls += 1;
      if (options?.fail || calls <= (options?.failFirstCalls ?? 0)) {
        throw new Error("auth server down");
      }
      for (const id of action.payload.userIds) {
        const name = options?.resolveTo?.[id];
        if (name) cache[id] = { name };
      }
    },
  }));

  const deps = {
    dispatch,
    getState: () => ({ users: { list: { [REPO.id]: cache } } }) as RootState,
  } as unknown as UserInfoBatcherDeps;

  return {
    deps,
    cache,
    dispatch,
    release: () => releaseInFlight?.(),
  };
}

const QUIET_MS = 250;
const MAX_WAIT_MS = 2000;

beforeEach(() => {
  vi.useFakeTimers();
  userInfoSpy.mockClear();
  resetUserInfoBatcher();
});

afterEach(() => {
  resetUserInfoBatcher();
  vi.useRealTimers();
});

describe("userInfoBatcher", () => {
  it("never requests ids already cached in Redux", async () => {
    const { deps, cache } = makeDeps();
    cache["user-1"] = { name: "Alice" };

    const promise = requestUsers(deps, REPO, ["user-1"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
    await promise;

    expect(userInfoSpy).not.toHaveBeenCalled();
  });

  it("coalesces calls inside the quiet window into one call with the union", async () => {
    const { deps } = makeDeps();

    const a = requestUsers(deps, REPO, ["user-1", "user-2"]);
    await vi.advanceTimersByTimeAsync(100);
    const b = requestUsers(deps, REPO, ["user-2", "user-3"]);
    await vi.advanceTimersByTimeAsync(100);
    const c = requestUsers(deps, REPO, ["user-3"]);

    expect(userInfoSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await Promise.all([a, b, c]);

    expect(userInfoSpy).toHaveBeenCalledTimes(1);
    expect(userInfoSpy.mock.calls[0][0]).toEqual({
      path: REPO.repositoryPath,
      repositoryId: REPO.id,
      userIds: ["user-1", "user-2", "user-3"],
    });
  });

  it("flushes at the max wait even while new ids keep arriving", async () => {
    const { deps } = makeDeps();

    // A new id every 100ms would defer the quiet-period flush forever.
    for (let i = 0; i < 25; i++) {
      void requestUsers(deps, REPO, [`user-${i}`]);
      await vi.advanceTimersByTimeAsync(100);
    }

    expect(userInfoSpy).toHaveBeenCalledTimes(1);
    const sent = userInfoSpy.mock.calls[0][0] as { userIds: string[] };
    // Flushed at MAX_WAIT_MS, so only the ids queued by then are in the call.
    expect(sent.userIds.length).toBeLessThanOrEqual(MAX_WAIT_MS / 100 + 1);
    expect(sent.userIds).toContain("user-0");
  });

  it("does not re-request in-flight ids and resolves the second caller after the batch", async () => {
    const { deps, release } = makeDeps({
      resolveTo: { "user-1": "Alice" },
      defer: true,
    });

    const first = requestUsers(deps, REPO, ["user-1"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(userInfoSpy).toHaveBeenCalledTimes(1);

    let secondDone = false;
    const second = requestUsers(deps, REPO, ["user-1"]).then(() => {
      secondDone = true;
    });

    await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
    expect(userInfoSpy).toHaveBeenCalledTimes(1);
    expect(secondDone).toBe(false);

    release();
    await first;
    await second;

    expect(secondDone).toBe(true);
    expect(userInfoSpy).toHaveBeenCalledTimes(1);
  });

  it("does not re-request ids a successful call left unresolved", async () => {
    const { deps } = makeDeps({ resolveTo: { "user-1": "Alice" } });

    const first = requestUsers(deps, REPO, ["user-1", "ghost"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await first;
    expect(userInfoSpy).toHaveBeenCalledTimes(1);

    const second = requestUsers(deps, REPO, ["ghost"]);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    await second;

    expect(userInfoSpy).toHaveBeenCalledTimes(1);
  });

  it("resolves waiters on a failed call and retries the ids next time", async () => {
    const failing = makeDeps({ fail: true });

    const first = requestUsers(failing.deps, REPO, ["user-1"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await expect(first).resolves.toBeUndefined();
    expect(userInfoSpy).toHaveBeenCalledTimes(1);

    const second = requestUsers(failing.deps, REPO, ["user-1"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await second;

    expect(userInfoSpy).toHaveBeenCalledTimes(2);
  });

  it("splits comma-separated ids and dedupes them into one call", async () => {
    const { deps } = makeDeps();

    const promise = requestUsers(deps, REPO, ["a,b", " b , c", ""]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await promise;

    expect(userInfoSpy).toHaveBeenCalledTimes(1);
    expect(userInfoSpy.mock.calls[0][0]).toEqual({
      path: REPO.repositoryPath,
      repositoryId: REPO.id,
      userIds: ["a", "b", "c"],
    });
  });

  it("never requests a comma-joined string whose parts are all cached", async () => {
    const { deps, cache } = makeDeps();
    cache["a"] = { name: "Alice" };
    cache["b"] = { name: "Bob" };

    const promise = requestUsers(deps, REPO, ["a,b"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
    await promise;

    expect(userInfoSpy).not.toHaveBeenCalled();
  });

  it("keeps repositories independent", async () => {
    const { deps } = makeDeps();
    const other = { id: "repo-2", repositoryPath: "/tmp/repo-2" };

    const a = requestUsers(deps, REPO, ["user-1"]);
    const b = requestUsers(deps, other, ["user-2"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await Promise.all([a, b]);

    expect(userInfoSpy).toHaveBeenCalledTimes(2);
  });

  it("chunks requests above MAX_USER_INFO_IDS", async () => {
    const ids = Array.from({ length: 236 }, (_, i) => `user-${i}`);
    const resolveTo: Record<string, string> = {};
    for (const id of ids) resolveTo[id] = `Name ${id}`;
    const { deps } = makeDeps({ resolveTo });

    const promise = requestUsers(deps, REPO, ids);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await promise;

    expect(userInfoSpy).toHaveBeenCalledTimes(3);
    const sizes = userInfoSpy.mock.calls.map(
      (call) => (call[0] as { userIds: string[] }).userIds.length
    );
    expect(sizes).toEqual([100, 100, 36]);
  });

  it("settles waiters when the first chunk fails and lets its ids be retried", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `user-${i}`);
    const resolveTo: Record<string, string> = {};
    for (const id of ids) resolveTo[id] = `Name ${id}`;
    const { deps, cache } = makeDeps({ resolveTo, failFirstCalls: 1 });

    const first = requestUsers(deps, REPO, ids);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await first;

    expect(userInfoSpy).toHaveBeenCalledTimes(2);
    expect(cache["user-0"]).toBeUndefined();
    expect(cache["user-149"]).toBeDefined();

    const retry = requestUsers(deps, REPO, ["user-0", "user-149"]);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await retry;

    expect(userInfoSpy).toHaveBeenCalledTimes(3);
    expect(userInfoSpy.mock.calls[2][0]).toEqual({
      path: REPO.repositoryPath,
      repositoryId: REPO.id,
      userIds: ["user-0"],
    });
    expect(cache["user-0"]).toBeDefined();
  });
});
