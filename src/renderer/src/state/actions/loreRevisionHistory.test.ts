// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { shardBranchRevisions } from "@renderer/state/slices/revisionShards";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  loreRevisionHistory,
  MAX_GAP_FILL_REVISIONS,
} from "./loreRevisionHistory";
import { revisionHistoryGapDropped } from "./revisionHistoryGapDropped";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type * as LoreQueueModule from "@renderer/utils/loreQueue";

const REPO_PATH = "/repo";

const entryEvent = (revision = "rev-abc", revisionNumber?: number): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_HISTORY_ENTRY,
    data: { revision, revisionNumber },
  }) as unknown as LoreEvent;

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () =>
    Object.assign(new Error("Aborted"), { name: "AbortError" }),
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

const enqueueLoreCallSpy = vi.fn();

vi.mock("@renderer/utils/loreQueue", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreQueueModule>();
  return {
    ...actual,
    enqueueLoreCall: (...args: Parameters<typeof actual.enqueueLoreCall>) => {
      enqueueLoreCallSpy(...args);
      return actual.enqueueLoreCall(...args);
    },
  };
});

// Replay events through onEvent (as the real awaitLoreInvoke does while the
// command streams), then reject — simulating a walk that emits some entries
// and then fails.
const streamThenReject = (events: LoreEvent[], message: string) => {
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      for (const event of events) {
        options.onEvent?.(event);
      }
      return Promise.reject(new Error(message));
    }
  );
};

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

// Unique repo/branch per run + force:true so the loreQueue cache never returns
// a previous run's result.
let runCounter = 0;
const run = () => {
  runCounter++;
  const dispatch = vi.fn();
  const getState = vi.fn();
  return loreRevisionHistory({
    repositoryId: `repo-${runCounter}`,
    branch: `branch-${runCounter}`,
    path: REPO_PATH,
    force: true,
  })(dispatch, getState, undefined);
};

describe("loreRevisionHistory tolerance", () => {
  it("keeps the partial list (fulfills) when entries streamed before a 'Not found'", async () => {
    streamThenReject([entryEvent(), entryEvent()], "Not found");

    const action = await run();

    expect(loreRevisionHistory.fulfilled.match(action)).toBe(true);
  });

  it("surfaces the error (rejects) when 'Not found' arrives with no streamed entries", async () => {
    streamThenReject([], "Not found");

    const action = await run();

    assert(loreRevisionHistory.rejected.match(action));
    expect(action.error.message).toBe("Not found");
  });

  it("rejects on a non-'Not found' error even when entries streamed", async () => {
    streamThenReject([entryEvent()], "Permission denied");

    const action = await run();

    assert(loreRevisionHistory.rejected.match(action));
    expect(action.error.message).toBe("Permission denied");
  });
});

type ProgressFlags = { showProgress?: boolean; showDeferredProgress?: boolean };

describe("loreRevisionHistory toast row link", () => {
  it.each<[string, ProgressFlags, boolean]>([
    ["showProgress", { showProgress: true }, true],
    ["showDeferredProgress", { showDeferredProgress: true }, true],
    ["no progress flag", {}, false],
  ])(
    "f26887-1: links the invoke to its toast row only when the request owns one (%s)",
    async (_label, flags, expected) => {
      let commandId = "";
      let linkedAtInvoke: boolean | undefined;
      awaitLoreInvokeMock.mockImplementation(
        (options: AwaitLoreInvokeOptions<unknown>) => {
          commandId = options.args.commandId;
          linkedAtInvoke = isProgressRowCommand(commandId);
          return Promise.resolve({ status: 0 });
        }
      );
      runCounter++;

      await loreRevisionHistory({
        repositoryId: `repo-${runCounter}`,
        branch: `branch-${runCounter}`,
        path: REPO_PATH,
        force: true,
        ...flags,
      })(vi.fn(), vi.fn(), undefined);

      expect(linkedAtInvoke).toBe(expected);
      expect(isProgressRowCommand(commandId)).toBe(false);
    }
  );
});

let streamedHashes: string[] = [];

// Replay one page of entries per invoke, stopping at the first abort (as the
// real stream does), then resolve — or reject with an AbortError when the
// delta-stop fired, matching awaitLoreInvoke's cancellation contract.
const streamPages = (pages: LoreEvent[][]) => {
  let call = 0;
  streamedHashes = [];
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      const events = pages[Math.min(call, pages.length - 1)];
      call++;
      for (const event of events) {
        if (options.signal?.aborted) break;
        options.onEvent?.(event);
        if (event.tag === LoreEventTag.REVISION_HISTORY_ENTRY) {
          streamedHashes.push(event.data.revision);
        }
      }
      return options.signal?.aborted
        ? Promise.reject(
            Object.assign(new Error("Aborted"), { name: "AbortError" })
          )
        : Promise.resolve({ status: 0 });
    }
  );
};

const PAGE = 2;

const runFrom = (opts: {
  knownHashes: string[];
  // Revision numbers stored for the known hashes, index-aligned.
  knownNumbers?: number[];
  remote?: boolean;
  fromRevision: string;
  date?: number;
  surface?: "revisionsPage" | "branchExplorer";
  fromRevisionIsCursor?: boolean;
  length?: number;
}) => {
  runCounter++;
  const repositoryId = `repo-${runCounter}`;
  const branchKey = `branch-${runCounter}`;
  const getState = vi.fn(() => {
    const hashes = [...opts.knownHashes, ...streamedHashes];
    return {
      revisions: {
        list: hashes.length
          ? {
              [repositoryId]: shardBranchRevisions({
                [branchKey]: Object.fromEntries(
                  hashes.map((hash) => {
                    const at = opts.knownHashes.indexOf(hash);
                    const revisionNumber = opts.knownNumbers?.[at];
                    return [
                      hash,
                      revisionNumber === undefined ? {} : { revisionNumber },
                    ];
                  })
                ),
              }),
            }
          : {},
        selectedRevisionsBranchId: null,
      },
      branches: { selectedBranchId: null },
    };
  });
  // Runs nested thunks for real so a continuation dispatch shows up as a
  // second awaitLoreInvoke call.
  const dispatch = vi.fn((action: unknown) =>
    typeof action === "function"
      ? (action as (d: unknown, g: unknown, e: unknown) => unknown)(
          dispatch,
          getState,
          undefined
        )
      : action
  );
  const result = loreRevisionHistory({
    repositoryId,
    branchKey,
    path: REPO_PATH,
    fromRevision: opts.fromRevision,
    length: opts.length ?? PAGE,
    force: true,
    globalArgs: opts.remote
      ? { local: false, remote: true }
      : { local: true, remote: false },
    ...(opts.date !== undefined ? { date: opts.date } : {}),
    ...(opts.surface ? { surface: opts.surface } : {}),
    ...(opts.fromRevisionIsCursor ? { fromRevisionIsCursor: true } : {}),
  })(dispatch, getState, undefined);
  return Object.assign(result, { dispatch, repositoryId, branchKey });
};

const signalOf = (callIndex: number) =>
  (
    awaitLoreInvokeMock.mock.calls[
      callIndex
    ][0] as AwaitLoreInvokeOptions<never>
  ).signal;

const libArgsOf = (callIndex: number) =>
  (
    awaitLoreInvokeMock.mock.calls[callIndex][0] as AwaitLoreInvokeOptions<{
      revision?: string;
      length?: number;
    }>
  ).args.loreLibArgs;

const anchorOf = (callIndex: number) => libArgsOf(callIndex).revision;

// A full page: its anchor followed by `count` new revisions.
const pageFrom = (anchor: string, prefix: string, count: number) => [
  entryEvent(anchor),
  ...Array.from({ length: count }, (_, i) => entryEvent(`${prefix}-${i}`)),
];

describe("loreRevisionHistory delta-stop", () => {
  it("stops the walk and fulfills when a known hash arrives mid-stream", async () => {
    streamPages([[entryEvent("tip"), entryEvent("known"), entryEvent("more")]]);

    const action = await runFrom({
      knownHashes: ["known"],
      fromRevision: "tip",
    });

    expect(signalOf(0)?.aborted).toBe(true);
    assert(loreRevisionHistory.fulfilled.match(action));
    expect(action.payload).toEqual({ stoppedAtCache: true });
  });

  it("does not stop on the anchor revision even when it is cached", async () => {
    streamPages([[entryEvent("tip")]]);

    const action = await runFrom({ knownHashes: ["tip"], fromRevision: "tip" });

    expect(signalOf(0)?.aborted).toBe(false);
    assert(loreRevisionHistory.fulfilled.match(action));
    expect(action.payload).toEqual({ stoppedAtCache: false });
  });

  it("neither stops nor continues when nothing is cached", async () => {
    streamPages([[entryEvent("tip"), entryEvent("a")]]);

    const action = await runFrom({ knownHashes: [], fromRevision: "tip" });

    expect(signalOf(0)?.aborted).toBe(false);
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    assert(loreRevisionHistory.fulfilled.match(action));
  });

  it("continues once from the last hash on a full page with no cache hit", async () => {
    streamPages([[entryEvent("tip"), entryEvent("a")], [entryEvent("a")]]);

    await runFrom({ knownHashes: ["old"], fromRevision: "tip" });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    expect(anchorOf(0)).toBe("tip");
    expect(anchorOf(1)).toBe("a");
  });

  // The branchExplorer tag only scopes cancellation; its tip reads still have
  // to close the gap to the cached region.
  it("continues on a full page for a branchExplorer-tagged read", async () => {
    streamPages([[entryEvent("tip"), entryEvent("a")], [entryEvent("a")]]);

    await runFrom({
      knownHashes: ["old"],
      fromRevision: "tip",
      surface: "branchExplorer",
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("skips the remote gap-fill when the page already streamed the oldest cached revision", async () => {
    streamPages([
      [entryEvent("tip", 50), entryEvent("old", 20)],
      [entryEvent("old")],
    ]);

    await runFrom({
      knownHashes: ["old"],
      knownNumbers: [20],
      fromRevision: "tip",
      remote: true,
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });

  it("continues the remote gap-fill when a lower revision number is on a diverged lineage", async () => {
    streamPages([
      [entryEvent("tip", 50), entryEvent("a", 10)],
      [entryEvent("a")],
    ]);

    await runFrom({
      knownHashes: ["old"],
      knownNumbers: [20],
      fromRevision: "tip",
      remote: true,
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("still gap-fills a remote page that stops short of the cached range", async () => {
    streamPages([
      [entryEvent("tip", 50), entryEvent("a", 40)],
      [entryEvent("a")],
    ]);

    await runFrom({
      knownHashes: ["old"],
      knownNumbers: [20],
      fromRevision: "tip",
      remote: true,
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the local gap-fill even when the page reaches the cached numbers", async () => {
    streamPages([
      [entryEvent("tip", 50), entryEvent("a", 10)],
      [entryEvent("a")],
    ]);

    await runFrom({
      knownHashes: ["old"],
      knownNumbers: [20],
      fromRevision: "tip",
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
  });

  it("does not continue for a paginating revisionsPage read", async () => {
    streamPages([[entryEvent("tip"), entryEvent("a")]]);

    await runFrom({
      knownHashes: ["old"],
      fromRevision: "tip",
      surface: "revisionsPage",
    });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });

  it("does not continue when a date cursor is set", async () => {
    streamPages([[entryEvent("tip"), entryEvent("a")]]);

    await runFrom({ knownHashes: ["old"], fromRevision: "tip", date: 1000 });

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });

  it("neither continues nor drops newer cached history when paging back from a cursor", async () => {
    streamPages([
      [entryEvent("oldest"), entryEvent("p0")],
      [entryEvent("p0"), entryEvent("p1")],
      [entryEvent("p1"), entryEvent("p2")],
      [entryEvent("p2"), entryEvent("p3")],
    ]);

    const run = runFrom({
      knownHashes: ["newer", "oldest"],
      fromRevision: "oldest",
      fromRevisionIsCursor: true,
    });
    await run;

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    expect(run.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: revisionHistoryGapDropped.type })
    );
  });

  it(`stops after ${MAX_GAP_FILL_REVISIONS} revisions and drops the disconnected cached region`, async () => {
    // 150-revision pages: 149 + 149 new, then a page trimmed to the 102 left.
    streamPages([
      pageFrom("tip", "a", 149),
      pageFrom("a-148", "b", 149),
      pageFrom("b-148", "c", 102),
    ]);

    const run = runFrom({
      knownHashes: ["tip", "old1", "old2"],
      fromRevision: "tip",
      length: 150,
    });
    await run;

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(3);
    expect(libArgsOf(1).length).toBe(150);
    expect(libArgsOf(2).length).toBe(103);
    expect(run.dispatch).toHaveBeenCalledWith(
      revisionHistoryGapDropped({
        repositoryId: run.repositoryId,
        branchId: run.branchKey,
        hashes: ["old1", "old2"],
      })
    );
  });

  it("does not continue past a first page longer than the cap", async () => {
    const length = MAX_GAP_FILL_REVISIONS + 100;
    streamPages([pageFrom("tip", "a", length - 1)]);

    const run = runFrom({
      knownHashes: ["tip", "old1", "old2"],
      fromRevision: "tip",
      length,
    });
    await run;

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    expect(run.dispatch).toHaveBeenCalledWith(
      revisionHistoryGapDropped({
        repositoryId: run.repositoryId,
        branchId: run.branchKey,
        hashes: ["old1", "old2"],
      })
    );
  });

  it("drops nothing when a later page reaches the cache", async () => {
    streamPages([
      [entryEvent("tip"), entryEvent("a")],
      [entryEvent("a"), entryEvent("old")],
    ]);

    const run = runFrom({ knownHashes: ["old"], fromRevision: "tip" });
    await run;

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    expect(run.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: revisionHistoryGapDropped.type })
    );
  });
});

describe("loreRevisionHistory queue priority", () => {
  const SELECTED_BRANCH = "selected-branch";

  const priorityOf = async (
    branch: string,
    surface?: "branchExplorer",
    priority?: "foreground" | "background"
  ) => {
    runCounter++;
    const getState = vi.fn().mockReturnValue({
      revisions: { list: {}, selectedRevisionsBranchId: null },
      branches: { selectedBranchId: SELECTED_BRANCH },
    });
    await loreRevisionHistory({
      repositoryId: `repo-${runCounter}`,
      branch,
      path: REPO_PATH,
      force: true,
      ...(surface ? { surface } : {}),
      ...(priority ? { priority } : {}),
    })(vi.fn(), getState, undefined);
    return enqueueLoreCallSpy.mock.lastCall?.[2]?.priority;
  };

  it("uses an explicit priority over the surface-derived one", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    expect(await priorityOf(SELECTED_BRANCH, undefined, "background")).toBe(
      "background"
    );
    expect(
      await priorityOf("other-branch", "branchExplorer", "foreground")
    ).toBe("foreground");
  });

  it("queues only Branch Explorer walks of other branches as background", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    expect(await priorityOf("other-branch", "branchExplorer")).toBe(
      "background"
    );
    expect(await priorityOf(SELECTED_BRANCH, "branchExplorer")).toBe(
      "foreground"
    );
    expect(await priorityOf("other-branch")).toBe("foreground");
  });

  it("leaves the queue without invoking Lore when aborted while queued", async () => {
    const scope = "/repo-full";
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const actual = await vi.importActual<typeof LoreQueueModule>(
      "@renderer/utils/loreQueue"
    );
    const reads = Array.from(
      { length: actual.MAX_CONCURRENT_PER_SCOPE },
      (_, i) => actual.enqueueLoreCall(`held-read:${i}`, () => held, { scope })
    );
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    runCounter++;
    const getState = vi.fn().mockReturnValue({
      revisions: { list: {}, selectedRevisionsBranchId: null },
      branches: { selectedBranchId: SELECTED_BRANCH },
    });

    const walk = loreRevisionHistory({
      repositoryId: `repo-${runCounter}`,
      branch: "other-branch",
      path: scope,
      force: true,
    })(vi.fn(), getState, undefined);
    await Promise.resolve();
    walk.abort();
    const result = await walk;

    expect(result.meta.requestStatus).toBe("rejected");
    release?.();
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
  });
});

describe("loreRevisionHistory queue key", () => {
  const keyOf = async (globalArgs: { local: boolean; noBlock?: boolean }) => {
    const getState = vi.fn().mockReturnValue({
      revisions: { list: {}, selectedRevisionsBranchId: null },
      branches: { selectedBranchId: "main" },
    });
    await loreRevisionHistory({
      repositoryId: "repo-key",
      branch: "main",
      path: REPO_PATH,
      force: true,
      globalArgs,
    })(vi.fn(), getState, undefined);
    return enqueueLoreCallSpy.mock.lastCall?.[0];
  };

  it("keeps noBlock reads apart from blocking ones", async () => {
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });

    const blocking = await keyOf({ local: true });
    const refusable = await keyOf({ local: true, noBlock: true });

    expect(refusable).not.toBe(blocking);
    expect(await keyOf({ local: true, noBlock: true })).toBe(refusable);
  });
});
