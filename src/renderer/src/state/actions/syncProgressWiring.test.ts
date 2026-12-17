// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Drives the real loreEventDispatcher, awaitLoreInvoke, store and
// backgroundProcessesMiddleware so the commandId -> toast-row hop is exercised
// end to end rather than mocked away.
//
// Timers are faked only to contain the middleware's 5s FAILED->banner timer;
// every wait here is a promise chain, so `flush` drains microtasks instead.

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchSwitch } from "./loreBranchSwitch";
import { loreRevisionSync } from "./loreRevisionSync";
import { backgroundProcessesMiddleware } from "../middlewares/backgroundProcessesMiddleware";
import backgroundProcessesReducer, {
  ProcessStatus,
} from "../slices/backgroundProcessesSlice";

import type {
  LoreEvent,
  LoreRevisionSyncProgressEventData,
} from "@lore-vcs/sdk/types/events";
import type { LoreInvokeResult } from "@shared/invoke";

const REPOSITORY_PATH = "/repo";
const REPOSITORY_ID = "repo-1";
const CURRENT_BRANCH_ID = "branch-current";
const TARGET_BRANCH_ID = "branch-target";

// loreRevisionSync resolves branchId -> branch name through this slice to
// decide whether to switch first.
const branchesState = {
  selectedBranchId: CURRENT_BRANCH_ID,
  list: {
    [REPOSITORY_ID]: {
      local: { [TARGET_BRANCH_ID]: { id: TARGET_BRANCH_ID, name: "target" } },
      remote: {},
    },
  },
};

const progressEvent = (
  fields: Partial<LoreRevisionSyncProgressEventData>
): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_SYNC_PROGRESS,
    data: {
      fileUpdate: 0,
      fileUpdateTotal: 0,
      fileDelete: 0,
      fileDeleteTotal: 0,
      fileAutomerge: 0,
      fileConflict: 0,
      bytesUpdate: 0,
      bytesUpdateTotal: 0,
      discoveryComplete: false,
      ...fields,
    } satisfies LoreRevisionSyncProgressEventData,
  }) as unknown as LoreEvent;

const writingEvent = (fileUpdate: number, fileUpdateTotal: number): LoreEvent =>
  progressEvent({ fileUpdate, fileUpdateTotal, discoveryComplete: true });

const completeEvent = (status = 0): LoreEvent =>
  ({ tag: LoreEventTag.COMPLETE, data: { status } }) as unknown as LoreEvent;

const taggedEvent = (tag: LoreEventTag): LoreEvent =>
  ({ tag, data: {} }) as unknown as LoreEvent;

function makeStore() {
  return configureStore({
    reducer: {
      backgroundProcesses: backgroundProcessesReducer,
      // An empty list means "not local-only" to repositoryIsLocalOnlySelector.
      repositories: () => ({ list: {} }),
      branches: () => branchesState,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        backgroundProcessesMiddleware
      ),
  });
}

let commandIds: string[];
let replies: Array<(result: LoreInvokeResult) => void>;
let emitBatch: (commandId: string, events: LoreEvent[]) => void;

// Drains the promise chains the thunks are built from. Deliberately not
// timer-based, so it works under fake timers.
const flush = async () => {
  for (let tick = 0; tick < 12; tick += 1) {
    await Promise.resolve();
  }
};

const rows = (store: ReturnType<typeof makeStore>) =>
  store.getState().backgroundProcesses.processes;

const rowOf = (store: ReturnType<typeof makeStore>, baseType: string) =>
  rows(store).find((row) => row.baseType === baseType);

beforeEach(() => {
  vi.useFakeTimers();
  commandIds = [];
  replies = [];
  let rawHandler:
    | ((batch: {
        commandId: string;
        events: LoreEvent[];
        metadata?: unknown;
      }) => void)
    | undefined;

  emitBatch = (commandId, events) => {
    rawHandler?.({ commandId, events });
  };

  window.api = {
    loreInvoke: vi.fn((args: { commandId: string }) => {
      commandIds.push(args.commandId);
      return new Promise<LoreInvokeResult>((resolve) => {
        replies.push(resolve);
      });
    }),
    loreCancel: vi.fn(),
    onLoreEvent: vi.fn((handler: typeof rawHandler) => {
      rawHandler = handler;
      return () => {
        rawHandler = undefined;
      };
    }),
  } as unknown as typeof window.api;
});

afterEach(() => {
  resetLoreEventDispatcher();
  vi.useRealTimers();
});

const startSwitch = (
  store: ReturnType<typeof makeStore>,
  showProgress = true
) =>
  store.dispatch(
    loreBranchSwitch({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: REPOSITORY_ID,
      branch: "main",
      showProgress,
    })
  );

const startSync = (
  store: ReturnType<typeof makeStore>,
  overrides: { revision?: string; branchId?: string } = {}
) =>
  store.dispatch(
    loreRevisionSync({
      repositoryPath: REPOSITORY_PATH,
      repositoryId: REPOSITORY_ID,
      revision: "42",
      showProgress: true,
      ...overrides,
    })
  );

describe("branch switch progress wiring", () => {
  it("adds a row that starts in the resolving phase", async () => {
    const store = makeStore();
    startSwitch(store);
    await flush();

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].progress).toEqual({ phase: "resolving" });
  });

  it("advances the row's progress from the command's events", async () => {
    const store = makeStore();
    startSwitch(store);
    await flush();

    emitBatch(commandIds[0], [taggedEvent(LoreEventTag.REVISION_SYNC_TARGET)]);
    expect(rows(store)[0].progress).toEqual({ phase: "discovering" });

    emitBatch(commandIds[0], [
      progressEvent({
        fileUpdate: 1,
        fileUpdateTotal: 4,
        bytesUpdate: 250,
        bytesUpdateTotal: 1000,
        discoveryComplete: true,
      }),
    ]);
    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      value: 25,
      filesDone: 1,
      filesTotal: 4,
    });

    emitBatch(commandIds[0], [taggedEvent(LoreEventTag.BRANCH_SWITCH_END)]);
    expect(rows(store)[0].progress).toEqual({ phase: "finishing" });
  });

  it("ignores events from an unrelated command", async () => {
    const store = makeStore();
    startSwitch(store);
    await flush();

    emitBatch("some-other-command", [writingEvent(3, 4)]);

    expect(rows(store)[0].progress).toEqual({ phase: "resolving" });
  });

  it("still removes the row once the switch settles", async () => {
    const store = makeStore();
    const settled = startSwitch(store);
    await flush();

    emitBatch(commandIds[0], [writingEvent(4, 4), completeEvent()]);
    replies[0]({ status: 0 });
    await settled;

    expect(rows(store)).toEqual([]);
  });

  it("tracks no progress when the caller asked for no toast", async () => {
    const store = makeStore();
    startSwitch(store, false);
    await flush();

    expect(rows(store)).toEqual([]);
  });
});

describe("revision sync progress wiring", () => {
  it("gives the sync its own row and progress", async () => {
    const store = makeStore();
    startSync(store);
    await flush();

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].baseType).toBe("lore/revisionSync");

    emitBatch(commandIds[0], [
      progressEvent({
        fileUpdate: 2,
        fileUpdateTotal: 8,
        fileDelete: 2,
        fileDeleteTotal: 2,
        discoveryComplete: true,
      }),
    ]);

    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      value: 40,
      filesDone: 4,
      filesTotal: 10,
    });
  });

  // The row-collapsing in backgroundProcessesSlice would otherwise merge these
  // two into one bar fed by both event streams.
  it("keeps two concurrent syncs on separate rows with separate progress", async () => {
    const store = makeStore();
    startSync(store, { revision: "41" });
    startSync(store, { revision: "42" });
    await flush();

    expect(commandIds).toHaveLength(2);
    expect(rows(store)).toHaveLength(2);
    // One requestId each: proof they were not collapsed into a shared row.
    expect(rows(store).map((row) => row.requestIds.length)).toEqual([1, 1]);

    const [firstCommand, secondCommand] = commandIds;
    emitBatch(firstCommand, [writingEvent(1, 4)]);
    emitBatch(secondCommand, [writingEvent(3, 4)]);
    emitBatch(firstCommand, [writingEvent(2, 4)]);

    expect(rows(store).map((row) => row.progress)).toEqual([
      { phase: "writing", value: 50, filesDone: 2, filesTotal: 4 },
      { phase: "writing", value: 75, filesDone: 3, filesTotal: 4 },
    ]);
  });

  // The real flow: a sync onto another branch switches first, so the thunk
  // dispatches loreBranchSwitch itself and two rows coexist.
  it("gives the switch it dispatches its own row and keeps the streams apart", async () => {
    const store = makeStore();
    const settled = startSync(store, { branchId: TARGET_BRANCH_ID });
    await flush();

    // Only the switch has been invoked so far; the sync waits on it.
    expect(commandIds).toHaveLength(1);
    expect(rows(store)).toHaveLength(2);

    const switchCommand = commandIds[0];
    emitBatch(switchCommand, [
      taggedEvent(LoreEventTag.REVISION_SYNC_TARGET),
      writingEvent(1, 2),
    ]);

    expect(rowOf(store, "lore/branchSwitch")?.progress).toEqual({
      phase: "writing",
      value: 50,
      filesDone: 1,
      filesTotal: 2,
    });
    // Untouched by the switch's stream.
    expect(rowOf(store, "lore/revisionSync")?.progress).toEqual({
      phase: "resolving",
    });

    // Finish the switch; its row goes, the sync's own command starts.
    emitBatch(switchCommand, [
      taggedEvent(LoreEventTag.BRANCH_SWITCH_END),
      completeEvent(),
    ]);
    replies[0]({ status: 0 });
    await flush();

    expect(rowOf(store, "lore/branchSwitch")).toBeUndefined();
    expect(commandIds).toHaveLength(2);

    emitBatch(commandIds[1], [writingEvent(9, 10)]);
    expect(rowOf(store, "lore/revisionSync")?.progress).toEqual({
      phase: "writing",
      value: 90,
      filesDone: 9,
      filesTotal: 10,
    });

    emitBatch(commandIds[1], [completeEvent()]);
    replies[1]({ status: 0 });
    await settled;

    expect(rows(store)).toEqual([]);
  });
});

describe("sync progress lifecycle", () => {
  it("replaces in-flight progress with a FAILED row carrying none", async () => {
    const store = makeStore();
    const settled = startSwitch(store);
    await flush();

    emitBatch(commandIds[0], [writingEvent(1, 2)]);
    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      value: 50,
      filesDone: 1,
      filesTotal: 2,
    });

    replies[0]({ status: 1, errorMessage: "sync failed" });
    await settled;

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].status).toBe(ProcessStatus.FAILED);
    expect(rows(store)[0].errorMessage).toBe("sync failed");
    // A stale percentage under a red bar would read as "half-succeeded".
    expect(rows(store)[0].progress).toBeUndefined();
  });

  // The FAILED row reuses the requestId of the run that failed, so a late event
  // reaching the reporter would attach progress to it. awaitLoreInvoke's
  // teardown is what prevents that.
  it("ignores events arriving after a failure", async () => {
    const store = makeStore();
    const settled = startSwitch(store);
    await flush();

    replies[0]({ status: 1, errorMessage: "sync failed" });
    await settled;

    emitBatch(commandIds[0], [writingEvent(2, 2)]);

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].progress).toBeUndefined();
  });

  it("ignores events arriving after success and never recreates the row", async () => {
    const store = makeStore();
    const settled = startSwitch(store);
    await flush();

    emitBatch(commandIds[0], [writingEvent(2, 2), completeEvent()]);
    replies[0]({ status: 0 });
    await settled;
    expect(rows(store)).toEqual([]);

    emitBatch(commandIds[0], [
      taggedEvent(LoreEventTag.REVISION_SYNC_TARGET),
      writingEvent(1, 2),
    ]);

    expect(rows(store)).toEqual([]);
  });
});
