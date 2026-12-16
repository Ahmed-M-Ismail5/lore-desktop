// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryInstanceDelete } from "./loreRepositoryInstanceDelete";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_PATH = "/repo";

const beginEvent = (isSwfs: boolean): LoreEvent =>
  ({
    tag: LoreEventTag.REPOSITORY_INSTANCE_DELETE_BEGIN,
    data: { instanceId: "i1", path: REPO_PATH, isSwfs },
  }) as unknown as LoreEvent;

const progressEvent = (phase: number): LoreEvent =>
  ({
    tag: LoreEventTag.REPOSITORY_INSTANCE_DELETE_PROGRESS,
    data: { phase },
  }) as unknown as LoreEvent;

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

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
  return loreRepositoryInstanceDelete({ repositoryPath: REPO_PATH })(
    dispatch,
    getState,
    undefined
  );
};

describe("loreRepositoryInstanceDelete", () => {
  it("invokes repositoryInstanceDelete against the given repository, with no path args", async () => {
    resolveWith([beginEvent(false)]);

    await run();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const { args } = awaitLoreInvokeMock.mock.calls[0][0];
    expect(args.loreLibCall).toBe("repositoryInstanceDelete");
    expect(args.repositoryPath).toBe(REPO_PATH);
    expect(args.loreLibArgs).toEqual({});
  });

  it("resolves on the streamed COMPLETE, not the invoke reply, so isSwfs/phases are never read partial", async () => {
    resolveWith([beginEvent(true), progressEvent(0)]);

    await run();

    expect(awaitLoreInvokeMock.mock.calls[0][0].resolveOnComplete).toBe(true);
  });

  it("reports isSwfs and the observed phases in order", async () => {
    resolveWith([
      beginEvent(true),
      progressEvent(0),
      progressEvent(1),
      progressEvent(2),
    ]);

    const action = await run();

    expect(loreRepositoryInstanceDelete.fulfilled.match(action)).toBe(true);
    expect(action.payload).toEqual({ isSwfs: true, phases: [0, 1, 2] });
  });

  it("reports isSwfs false and no phases for an ordinary instance with no PROGRESS event", async () => {
    resolveWith([beginEvent(false)]);

    const action = await run();

    expect(action.payload).toEqual({ isSwfs: false, phases: [] });
  });

  it("defaults isSwfs to false when no BEGIN event is present", async () => {
    resolveWith([]);

    const action = await run();

    expect(action.payload).toEqual({ isSwfs: false, phases: [] });
  });

  it("produces a rejected action when the command fails", async () => {
    rejectWith("Failed to delete the repository instance");

    const action = await run();

    expect(loreRepositoryInstanceDelete.rejected.match(action)).toBe(true);
    expect(action.error?.message).toBe(
      "Failed to delete the repository instance"
    );
  });
});
