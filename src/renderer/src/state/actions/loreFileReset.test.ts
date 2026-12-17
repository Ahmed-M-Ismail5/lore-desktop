// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  __resetRepositoryWritesForTests,
  hasPendingRepositoryWrite,
} from "@renderer/utils/repositoryWrites";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreFileReset } from "./loreFileReset";

import type { RootState } from "../store";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: unknown) => awaitLoreInvokeMock(options),
}));

vi.mock("@renderer/utils/removeTempFiles", () => ({
  removeTempFiles: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./loreFileUnstage", () => ({
  loreFileUnstage: (args: unknown) => ({ type: "lore/fileUnstage", args }),
}));

const REPOSITORY_PATH = "/repo";

const state = {
  repositories: {
    list: {
      [hashRepositoryPath(REPOSITORY_PATH)]: {
        statusFiles: [{ path: "a.txt", flagStaged: true }],
      },
    },
  },
  submitFlow: { conflictOriginalContents: {} },
} as unknown as RootState;

beforeEach(() => {
  __resetRepositoryWritesForTests();
  awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
});

describe("loreFileReset write guard", () => {
  it("holds a write across the gap between unstage and reset", async () => {
    let finishReset: (value: unknown) => void = () => {};
    awaitLoreInvokeMock.mockImplementation(
      () => new Promise((resolve) => (finishReset = resolve))
    );
    let finishUnstage: () => void = () => {};
    const dispatch = vi.fn(() => ({
      unwrap: () =>
        new Promise<void>((resolve) => {
          finishUnstage = resolve;
        }),
    }));

    const done = loreFileReset({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      paths: ["/repo/a.txt"],
    })(dispatch, () => state, undefined);

    expect(hasPendingRepositoryWrite()).toBe(true);
    finishUnstage();
    await vi.waitFor(() => expect(awaitLoreInvokeMock).toHaveBeenCalled());
    expect(hasPendingRepositoryWrite()).toBe(true);

    finishReset({ status: 0 });
    await done;
    expect(hasPendingRepositoryWrite()).toBe(false);
  });
});
