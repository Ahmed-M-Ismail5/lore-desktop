// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryInstanceMove } from "./loreRepositoryInstanceMove";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_PATH = "/repo";
const TARGET_PATH = "/archive/repo";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

const resolveOk = () => {
  awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
};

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
  return loreRepositoryInstanceMove({
    repositoryPath: REPO_PATH,
    targetPath: TARGET_PATH,
  })(dispatch, getState, undefined);
};

describe("loreRepositoryInstanceMove", () => {
  it("invokes repositoryInstanceMove with the source repository and target path", async () => {
    resolveOk();

    await run();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const { args } = awaitLoreInvokeMock.mock.calls[0][0];
    expect(args.loreLibCall).toBe("repositoryInstanceMove");
    expect(args.repositoryPath).toBe(REPO_PATH);
    expect(args.loreLibArgs).toEqual({ targetPath: TARGET_PATH });
  });

  it("returns the target path on success", async () => {
    resolveOk();

    const action = await run();

    expect(loreRepositoryInstanceMove.fulfilled.match(action)).toBe(true);
    expect(action.payload).toEqual({ targetPath: TARGET_PATH });
  });

  it("produces a rejected action when the command fails", async () => {
    rejectWith("Failed to move the repository instance");

    const action = await run();

    expect(loreRepositoryInstanceMove.rejected.match(action)).toBe(true);
    expect(action.error?.message).toBe(
      "Failed to move the repository instance"
    );
  });
});
