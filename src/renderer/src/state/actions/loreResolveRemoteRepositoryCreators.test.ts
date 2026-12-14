// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_CONCURRENT_REPOSITORY_INFO,
  loreResolveRemoteRepositoryCreators,
} from "./loreResolveRemoteRepositoryCreators";

import type { RootState } from "../store";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const awaitLoreInvokeMock = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

const SERVER = "lores://server.example";
let serverCounter = 0;

const stateWith = (
  serverUrl: string,
  count: number,
  orgNameFor: (i: number) => string | null = () => "org"
) =>
  ({
    servers: {
      repositoriesCache: {
        [serverUrl]: Array.from({ length: count }, (_, i) => ({
          id: `r${i}`,
          name: `repo-${i}`,
          orgName: orgNameFor(i),
        })),
      },
    },
  }) as unknown as RootState;

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

describe("loreResolveRemoteRepositoryCreators", () => {
  it(`keeps at most ${MAX_CONCURRENT_REPOSITORY_INFO} repositoryInfo calls in flight and resolves every repository`, async () => {
    const serverUrl = `${SERVER}/${++serverCounter}`;
    let inFlight = 0;
    let peak = 0;
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryInfo") return { status: 0 };
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        options.onEvent?.({
          tag: LoreEventTag.REPOSITORY_DATA,
          data: { creator: "u1" },
        } as never);
        inFlight--;
        return { status: 0 };
      }
    );
    const dispatch = vi.fn();

    await loreResolveRemoteRepositoryCreators({ serverUrl })(
      dispatch,
      () => stateWith(serverUrl, 30),
      undefined
    );

    const infoCalls = awaitLoreInvokeMock.mock.calls.filter(
      ([options]) => options.args.loreLibCall === "repositoryInfo"
    );
    expect(infoCalls).toHaveLength(30);
    expect(peak).toBe(MAX_CONCURRENT_REPOSITORY_INFO);
    const stored = dispatch.mock.calls.find(
      ([action]) => action?.payload?.byId
    )?.[0].payload.byId;
    expect(Object.keys(stored)).toHaveLength(30);
  });

  it("looks up only repositories that have an org", async () => {
    const serverUrl = `${SERVER}/${++serverCounter}`;
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    const orgs = ["alpha", "beta", "gamma", null, null];
    const dispatch = vi.fn();

    await loreResolveRemoteRepositoryCreators({ serverUrl })(
      dispatch,
      () => stateWith(serverUrl, 30, (i) => orgs[i % orgs.length]),
      undefined
    );

    const infoCalls = awaitLoreInvokeMock.mock.calls.filter(
      ([options]) => options.args.loreLibCall === "repositoryInfo"
    );
    expect(infoCalls).toHaveLength(18);
    const stored = dispatch.mock.calls.find(
      ([action]) => action?.payload?.byId
    )?.[0].payload.byId;
    expect(Object.keys(stored)).toHaveLength(18);
  });

  it("makes no calls when no repository has an org", async () => {
    const serverUrl = `${SERVER}/${++serverCounter}`;

    await loreResolveRemoteRepositoryCreators({ serverUrl })(
      vi.fn(),
      () => stateWith(serverUrl, 30, () => null),
      undefined
    );

    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
  });

  it("stops starting calls once the burst is aborted", async () => {
    const serverUrl = `${SERVER}/${++serverCounter}`;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) =>
        new Promise((resolve, reject) => {
          if (options.signal?.aborted) {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
            return;
          }
          options.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
          );
          void resolve;
        })
    );

    const promise = loreResolveRemoteRepositoryCreators({ serverUrl })(
      vi.fn(),
      () => stateWith(serverUrl, 30),
      undefined
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    promise.abort();
    await promise;

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(
      MAX_CONCURRENT_REPOSITORY_INFO
    );
  });

  it("chunks authUserInfo requests above 100 creator ids", async () => {
    const serverUrl = `${SERVER}/${++serverCounter}`;
    const authUserInfoChunks: number[] = [];
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryInfo") {
          const url = (options.args.loreLibArgs as { repositoryUrl: string })
            .repositoryUrl;
          const idx = url.split("repo-").pop() ?? "0";
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_DATA,
            data: { creator: `creator-${idx}` },
          } as never);
        } else if (options.args.loreLibCall === "authUserInfo") {
          const userIds = (options.args.loreLibArgs as { userIds: string[] })
            .userIds;
          authUserInfoChunks.push(userIds.length);
          for (const id of userIds) {
            options.onEvent?.({
              tag: LoreEventTag.AUTH_USER_INFO,
              data: { id, name: `Name ${id}` },
            } as never);
          }
        }
      }
    );

    const dispatch = vi.fn();
    await loreResolveRemoteRepositoryCreators({ serverUrl })(
      dispatch,
      () => stateWith(serverUrl, 125),
      undefined
    );

    expect(authUserInfoChunks).toEqual([100, 25]);
  });
});
