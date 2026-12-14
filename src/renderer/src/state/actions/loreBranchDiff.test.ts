// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearBranchDiffCache, loreBranchDiff } from "./loreBranchDiff";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const awaitLoreInvokeMock = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

beforeEach(() => {
  clearBranchDiffCache();
  awaitLoreInvokeMock.mockReset();
});

describe("loreBranchDiff", () => {
  it("hands its abort signal to the Lore call, so aborting stops the diff", async () => {
    let signal: AbortSignal | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        signal = options.signal;
        return new Promise((_, reject) =>
          options.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
          )
        );
      }
    );

    const promise = loreBranchDiff({
      repositoryId: "repo-1",
      repositoryPath: "/repo",
      source: "feature",
      target: "main",
    })(vi.fn(), vi.fn(), undefined);
    promise.abort();
    const action = await promise;

    expect(signal?.aborted).toBe(true);
    expect(loreBranchDiff.rejected.match(action)).toBe(true);
  });
});

describe("loreBranchDiff cache", () => {
  const run = (over: Record<string, string | undefined> = {}) =>
    loreBranchDiff({
      repositoryId: "repo-1",
      repositoryPath: "/repo",
      source: "feature",
      target: "main",
      sourceTip: "s1",
      targetTip: "t1",
      ...over,
    })(vi.fn(), vi.fn(), undefined);

  it("serves a repeat diff for the same tips without re-running it", async () => {
    awaitLoreInvokeMock.mockResolvedValue(undefined);
    const first = await run();
    const second = await run();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    expect(second.payload).toEqual(first.payload);
  });

  it("re-runs when either tip or the repository changes", async () => {
    awaitLoreInvokeMock.mockResolvedValue(undefined);
    await run();
    await run({ sourceTip: "s2" });
    await run({ targetTip: "t2" });
    await run({ repositoryId: "repo-2" });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(4);
  });

  it("never caches without both tips", async () => {
    awaitLoreInvokeMock.mockResolvedValue(undefined);
    await run({ targetTip: undefined });
    await run({ targetTip: undefined });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed diff", async () => {
    awaitLoreInvokeMock.mockRejectedValueOnce(new Error("boom"));
    await run();
    awaitLoreInvokeMock.mockResolvedValue(undefined);
    await run();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("evicts the oldest entry once past the cap", async () => {
    awaitLoreInvokeMock.mockResolvedValue(undefined);
    for (let i = 0; i < 17; i++) await run({ sourceTip: `s${i}` });
    awaitLoreInvokeMock.mockClear();

    await run({ sourceTip: "s0" });
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    await run({ sourceTip: "s16" });
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });
});
