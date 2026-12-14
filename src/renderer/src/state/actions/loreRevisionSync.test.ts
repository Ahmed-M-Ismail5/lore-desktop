// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRevisionSync } from "./loreRevisionSync";
import { openLocalChangesDialog } from "../slices/localChangesDialogSlice";

import type { RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  escalateSupersededCancels: vi.fn(),
}));

const REPOSITORY_PATH = "/repos/fortnite";

// No branchId below, so the branch-switch path never runs — scoped to revisionSync's own forwarding.
function getState(): RootState {
  return {
    repositories: { list: {} },
    branches: { list: {}, selectedBranchId: null },
  } as unknown as RootState;
}

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
  awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("loreRevisionSync argument forwarding", () => {
  it("forwards reset/revision in loreLibArgs and viewRules at the top level", async () => {
    await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-1",
      reset: true,
      viewRules: ["/Engine", "!/Engine/Source"],
    })(vi.fn(), getState, undefined);

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const options = awaitLoreInvokeMock.mock
      .calls[0][0] as AwaitLoreInvokeOptions<{
      loreLibCall: string;
      loreLibArgs: Record<string, unknown>;
      viewRules?: unknown;
    }>;
    expect(options.args.loreLibCall).toBe("revisionSync");
    // `view` is never set here — main derives it from viewRules via
    // writeViewFile, and strips any renderer-supplied `view` regardless.
    expect(options.args.loreLibArgs).toEqual({
      revision: "rev-1",
      reset: true,
    });
    expect(options.args.viewRules).toEqual(["/Engine", "!/Engine/Source"]);
  });

  it("omits viewRules when none is given", async () => {
    await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-1",
    })(vi.fn(), getState, undefined);

    const options = awaitLoreInvokeMock.mock
      .calls[0][0] as AwaitLoreInvokeOptions<{
      loreLibArgs: Record<string, unknown>;
      viewRules?: unknown;
    }>;
    expect(options.args.loreLibArgs).toEqual({
      revision: "rev-1",
      reset: undefined,
    });
    expect(options.args.viewRules).toBeUndefined();
  });
});

describe("loreRevisionSync branch guard", () => {
  // Current branch b-current; b-gone is in no branch list, so the switch
  // can't be made.
  const stateWithUnnamedTarget = (): RootState =>
    ({
      repositories: { list: {} },
      branches: {
        selectedBranchId: "b-current",
        list: { "repo-1": { local: {}, remote: {} } },
      },
    }) as unknown as RootState;

  it("rejects without syncing when the other branch can't be named", async () => {
    const dispatch = vi.fn();
    const action = await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-1",
      branchId: "b-gone",
      reset: true,
    })(dispatch, stateWithUnnamedTarget, undefined);

    expect(loreRevisionSync.rejected.match(action)).toBe(true);
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "lore/branchSwitch/pending" })
    );
  });

  it("still syncs in place for the current branch", async () => {
    await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-1",
      branchId: "b-current",
    })(vi.fn(), stateWithUnnamedTarget, undefined);

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });
});

describe("loreRevisionSync blocking local changes", () => {
  it("opens localChangesDialog with deduplicated blocking paths on local-modifications failure", async () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        options.onEvent?.({
          tag: LoreEventTag.LOG,
          data: {
            level: LoreLogLevel.ERROR,
            message:
              "File has local changes: src/a.ts (incoming size 10 bytes, file system size 12 bytes)",
          },
        } as unknown as LoreEvent);
        options.onEvent?.({
          tag: LoreEventTag.LOG,
          data: {
            level: LoreLogLevel.ERROR,
            message:
              "File has local changes: src\\b.ts (incoming size 4 bytes, file system size 8 bytes)",
          },
        } as unknown as LoreEvent);
        options.onEvent?.({
          tag: LoreEventTag.LOG,
          data: {
            level: LoreLogLevel.ERROR,
            message: "File has local changes: src/a.ts",
          },
        } as unknown as LoreEvent);
        return Promise.reject(
          new Error("Local modifications prevent synchronization")
        );
      }
    );

    const dispatch = vi.fn();
    const result = await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-1",
      showProgress: true,
    })(dispatch, getState, undefined);

    expect(loreRevisionSync.rejected.match(result)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(
      openLocalChangesDialog({
        repositoryId: "repo-1",
        repositoryPath: REPOSITORY_PATH,
        blockingPaths: ["src/a.ts", "src/b.ts"],
        hasMoreBlockingPaths: false,
        retry: {
          kind: "sync",
          repositoryId: "repo-1",
          repositoryPath: REPOSITORY_PATH,
          revision: "rev-1",
          branchId: undefined,
          force: undefined,
          reset: undefined,
          viewRules: undefined,
        },
      })
    );
  });

  it("retries the enclosing sync when the prerequisite branch switch hits local changes", async () => {
    const stateWithOtherBranch = (): RootState =>
      ({
        repositories: { list: {} },
        branches: {
          selectedBranchId: "b-current",
          isSwitchingBranch: false,
          list: {
            "repo-1": {
              local: {
                "b-other": { id: "b-other", name: "feature-branch" },
              },
              remote: {},
            },
          },
        },
      }) as unknown as RootState;

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        options.onEvent?.({
          tag: LoreEventTag.LOG,
          data: {
            level: LoreLogLevel.ERROR,
            message: "File has local changes: src/a.ts",
          },
        } as unknown as LoreEvent);
        return Promise.reject(
          new Error("Local modifications prevent synchronization")
        );
      }
    );

    const dispatched: unknown[] = [];
    const dispatch = vi.fn((action: unknown) => {
      if (typeof action === "function") {
        return (action as (...args: unknown[]) => unknown)(
          dispatch,
          stateWithOtherBranch,
          undefined
        );
      }
      dispatched.push(action);
      return action;
    });

    const result = await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
      revision: "rev-42",
      branchId: "b-other",
      viewRules: ["/Engine"],
      showProgress: true,
    })(dispatch, stateWithOtherBranch, undefined);

    expect(loreRevisionSync.rejected.match(result)).toBe(true);
    expect(dispatched).toContainEqual(
      openLocalChangesDialog({
        repositoryId: "repo-1",
        repositoryPath: REPOSITORY_PATH,
        blockingPaths: ["src/a.ts"],
        hasMoreBlockingPaths: false,
        retry: {
          kind: "sync",
          repositoryId: "repo-1",
          repositoryPath: REPOSITORY_PATH,
          revision: "rev-42",
          branchId: "b-other",
          force: undefined,
          reset: undefined,
          viewRules: ["/Engine"],
        },
      })
    );
  });

  it("does not open localChangesDialog when showProgress is falsy", async () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        options.onEvent?.({
          tag: LoreEventTag.LOG,
          data: {
            level: LoreLogLevel.ERROR,
            message: "File has local changes: src/a.ts",
          },
        } as unknown as LoreEvent);
        return Promise.reject(
          new Error("Local modifications prevent synchronization")
        );
      }
    );

    const dispatch = vi.fn();
    await loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: "repo-1",
    })(dispatch, getState, undefined);

    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: openLocalChangesDialog.type })
    );
  });
});
