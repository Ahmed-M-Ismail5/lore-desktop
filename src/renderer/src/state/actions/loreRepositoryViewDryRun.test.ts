// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { PROGRESS_REPORT_INTERVAL_MS } from "@renderer/utils/syncProgress";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreRepositoryViewDryRun } from "./loreRepositoryViewDryRun";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPOSITORY_PATH = "/repos/fortnite";
const REVISION = "rev-1";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

const fileEvent = (action: LoreFileAction) => ({
  tag: LoreEventTag.REVISION_SYNC_FILE,
  data: { flagFile: true, action, size: 10 },
});

describe("loreRepositoryViewDryRun", () => {
  it("keeps its command out of the dock's activity rows and cancellable by the dialog", async () => {
    let commandId: string | undefined;
    let signal: AbortSignal | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        commandId = options.args.commandId;
        signal = options.signal;
        return new Promise(() => {});
      }
    );

    const promise = loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: [],
    })(vi.fn(), vi.fn(), undefined);
    await vi.waitFor(() => expect(commandId).toBeTruthy());

    expect(isProgressRowCommand(commandId!)).toBe(true);
    expect(signal?.aborted).toBe(false);
    promise.abort();
    expect(signal?.aborted).toBe(true);
  });

  describe("footer count throttle", () => {
    const progressEvent = {
      tag: LoreEventTag.REVISION_SYNC_PROGRESS,
      data: {},
    };

    beforeEach(() => {
      vi.useFakeTimers({ now: 10_000 });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // Resolves the invoke only when the test says so, so timers can run while
    // the dry run is still streaming.
    function startStreaming(onChangesFound: (count: number) => void) {
      let emit: (event: unknown) => void = () => {};
      let finish: () => void = () => {};
      awaitLoreInvokeMock.mockImplementation(
        (options: AwaitLoreInvokeOptions<unknown>) => {
          emit = (event) => options.onEvent?.(event as never);
          return new Promise((resolve) => {
            finish = () => resolve({ status: 0 });
          });
        }
      );
      const promise = loreRepositoryViewDryRun({
        repositoryPath: REPOSITORY_PATH,
        revision: REVISION,
        viewRules: [],
        onChangesFound,
      })(vi.fn(), vi.fn(), undefined);
      return {
        promise,
        emit: (event: unknown) => emit(event),
        finish: () => finish(),
      };
    }

    it("does not let progress events interleaved with files publish extra counts inside the window", async () => {
      const onChangesFound = vi.fn();
      const run = startStreaming(onChangesFound);
      await vi.waitFor(() => expect(awaitLoreInvokeMock).toHaveBeenCalled());

      run.emit(fileEvent(LoreFileAction.ADD));
      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(20);
        run.emit(progressEvent);
        run.emit(fileEvent(LoreFileAction.DELETE));
      }

      expect(onChangesFound.mock.calls).toEqual([[1]]);
      run.finish();
      await run.promise;
    });

    it("publishes the count held back by the window once it closes, while the run continues", async () => {
      const onChangesFound = vi.fn();
      const run = startStreaming(onChangesFound);
      await vi.waitFor(() => expect(awaitLoreInvokeMock).toHaveBeenCalled());

      run.emit(fileEvent(LoreFileAction.ADD));
      run.emit(fileEvent(LoreFileAction.DELETE));
      run.emit({
        tag: LoreEventTag.REVISION_SYNC_FILE,
        data: { flagFile: false, action: LoreFileAction.ADD, size: 0 },
      });
      run.emit(fileEvent(LoreFileAction.ADD));
      expect(onChangesFound.mock.calls).toEqual([[1]]);

      vi.advanceTimersByTime(PROGRESS_REPORT_INTERVAL_MS);
      expect(onChangesFound.mock.calls).toEqual([[1], [3]]);

      run.emit(fileEvent(LoreFileAction.ADD));
      run.finish();
      await run.promise;
      expect(onChangesFound.mock.calls).toEqual([[1], [3], [4]]);
      vi.advanceTimersByTime(PROGRESS_REPORT_INTERVAL_MS);
      expect(onChangesFound.mock.calls).toEqual([[1], [3], [4]]);
    });

    it("drops the held-back count when the check is aborted", async () => {
      const onChangesFound = vi.fn();
      const run = startStreaming(onChangesFound);
      await vi.waitFor(() => expect(awaitLoreInvokeMock).toHaveBeenCalled());

      run.emit(fileEvent(LoreFileAction.ADD));
      run.emit(fileEvent(LoreFileAction.ADD));
      run.promise.abort();
      vi.advanceTimersByTime(PROGRESS_REPORT_INTERVAL_MS);

      expect(onChangesFound.mock.calls).toEqual([[1]]);
    });
  });

  it("passes dryRun, the revision, and viewRules through to the revisionSync invoke", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    await loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: ["/Engine", "!/Engine/Plugins"],
    })(vi.fn(), vi.fn(), undefined);

    const options = awaitLoreInvokeMock.mock
      .calls[0][0] as AwaitLoreInvokeOptions<{
      loreLibCall: string;
      loreLibArgs: Record<string, unknown>;
      loreGlobalArgs: Record<string, unknown>;
      viewRules?: string[];
    }>;
    expect(options.args.loreLibCall).toBe("revisionSync");
    expect(options.args.loreLibArgs).toEqual({ revision: REVISION });
    expect(options.args.loreGlobalArgs).toEqual({ dryRun: true });
    expect(options.args.viewRules).toEqual(["/Engine", "!/Engine/Plugins"]);
  });

  it("still forwards an empty viewRules for the Everything view — omitting it would mean 'don't touch the view' instead of 'clear it' (lore.ts)", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    await loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: [],
    })(vi.fn(), vi.fn(), undefined);

    const options = awaitLoreInvokeMock.mock
      .calls[0][0] as AwaitLoreInvokeOptions<{ viewRules?: string[] }>;
    expect(options.args.viewRules).toEqual([]);
  });

  it("passes offline through to loreGlobalArgs when set", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    await loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: [],
      offline: true,
    })(vi.fn(), vi.fn(), undefined);

    const options = awaitLoreInvokeMock.mock
      .calls[0][0] as AwaitLoreInvokeOptions<{
      loreGlobalArgs: Record<string, unknown>;
    }>;
    expect(options.args.loreGlobalArgs).toEqual({
      dryRun: true,
      offline: true,
    });
  });

  it("sums adds (count + bytes) and removes (count only) from REVISION_SYNC_FILE events", async () => {
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const file = (
          path: string,
          action: LoreFileAction,
          size: number,
          flagFile = true
        ) => ({
          tag: LoreEventTag.REVISION_SYNC_FILE,
          data: { path, action, size, flagFile },
        });
        options.onEvent?.(
          file("Engine/a.uasset", LoreFileAction.ADD, 1000) as never
        );
        options.onEvent?.(
          file("Engine/b.uasset", LoreFileAction.ADD, 2000) as never
        );
        options.onEvent?.(
          file("Content/old.uasset", LoreFileAction.DELETE, 500) as never
        );
        // A directory entry for the same change — excluded by flagFile.
        options.onEvent?.(
          file("Engine", LoreFileAction.ADD, 0, false) as never
        );
        return { status: 0 };
      }
    );

    const action = await loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: ["/Engine"],
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRepositoryViewDryRun.fulfilled.match(action)).toBe(true);
    if (!loreRepositoryViewDryRun.fulfilled.match(action)) return;
    expect(action.payload).toEqual({
      addFileCount: 2,
      addByteCount: 3000,
      removeFileCount: 1,
    });
  });

  it("rejects when the SDK refuses the sync (e.g. a modified tracked file)", async () => {
    awaitLoreInvokeMock.mockRejectedValue(
      new Error("Local modifications prevent synchronization")
    );

    const action = await loreRepositoryViewDryRun({
      repositoryPath: REPOSITORY_PATH,
      revision: REVISION,
      viewRules: ["/Engine"],
    })(vi.fn(), vi.fn(), undefined);

    expect(loreRepositoryViewDryRun.rejected.match(action)).toBe(true);
    expect(action.error.message).toBe(
      "Local modifications prevent synchronization"
    );
  });
});
