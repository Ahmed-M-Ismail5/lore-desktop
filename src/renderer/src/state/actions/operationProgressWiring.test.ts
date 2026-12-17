// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Drives the real dispatcher, awaitLoreInvoke, store and middleware (like
// syncProgressWiring.test.ts) for the operations that gained toast progress.

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchPush } from "./loreBranchPush";
import { loreBranchSwitch } from "./loreBranchSwitch";
import { loreFileStage } from "./loreFileStage";
import { loreRevisionHistory } from "./loreRevisionHistory";
import {
  backgroundProcessesMiddleware,
  DEFERRED_ROW_DELAY_MS,
  ROW_LINGER_MS,
} from "../middlewares/backgroundProcessesMiddleware";
import { visibleBackgroundProcessesSelector } from "../selectors/visibleBackgroundProcessesSelector";
import backgroundProcessesReducer from "../slices/backgroundProcessesSlice";

import type { RootState } from "../store";
import type { LoreFileStageCountData } from "@lore-vcs/sdk/types";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { LoreInvokeResult } from "@shared/invoke";

const REPOSITORY_PATH = "/repo";
const REPOSITORY_ID = "repo-1";

function makeStore() {
  return configureStore({
    reducer: {
      backgroundProcesses: backgroundProcessesReducer,
      repositories: () => ({ list: {} }),
      branches: () => ({ selectedBranchId: "main", list: {} }),
      revisions: () => ({ selectedRevisionsBranchId: "main", list: {} }),
      submitFlow: () => ({}),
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

const flush = async () => {
  for (let tick = 0; tick < 12; tick += 1) {
    await Promise.resolve();
  }
};

const rows = (store: ReturnType<typeof makeStore>) =>
  store.getState().backgroundProcesses.processes;

const visibleRows = (store: ReturnType<typeof makeStore>) =>
  visibleBackgroundProcessesSelector(store.getState() as unknown as RootState);

const completeEvent = (): LoreEvent =>
  ({ tag: LoreEventTag.COMPLETE, data: { status: 0 } }) as unknown as LoreEvent;

const entryEvent = (revision: string): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_HISTORY_ENTRY,
    data: { revision, revisionNumber: 1, parent: ["", ""] },
  }) as unknown as LoreEvent;

const stageEvent = (fileAddCount: number): LoreEvent =>
  ({
    tag: LoreEventTag.FILE_STAGE_PROGRESS,
    data: {
      count: {
        directoryModifyCount: 0,
        directoryAddCount: 0,
        directoryDeleteCount: 0,
        directoryMoveCount: 0,
        fileModifyCount: 0,
        fileAddCount,
        fileDeleteCount: 0,
        fileMoveCount: 0,
        totalCount: fileAddCount,
      } satisfies LoreFileStageCountData,
    },
  }) as unknown as LoreEvent;

beforeEach(() => {
  vi.useFakeTimers();
  commandIds = [];
  replies = [];
  let rawHandler:
    | ((batch: { commandId: string; events: LoreEvent[] }) => void)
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

describe("push progress wiring", () => {
  it("fills the push row by bytes from the fragment events", async () => {
    const store = makeStore();
    store.dispatch(
      loreBranchPush({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        branch: "main",
        showProgress: true,
      })
    );
    await flush();

    expect(rows(store)[0].progress).toBeUndefined();

    emitBatch(commandIds[0], [
      {
        tag: LoreEventTag.BRANCH_PUSH_FRAGMENT_PROGRESS,
        data: {
          repository: "r",
          branch: "b",
          complete: 1,
          count: 4,
          bytesTransferred: 300,
          bytesTotal: 1000,
        },
      } as unknown as LoreEvent,
    ]);

    expect(rows(store)[0].progress).toEqual({
      phase: "uploading",
      value: 30,
      bytesDone: 300,
      bytesTotal: 1000,
    });
  });

  it("tracks nothing without a toast row", async () => {
    const store = makeStore();
    store.dispatch(
      loreBranchPush({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        branch: "main",
      })
    );
    await flush();

    emitBatch(commandIds[0], [
      {
        tag: LoreEventTag.BRANCH_PUSH_FRAGMENT_PROGRESS,
        data: { complete: 1, count: 4, bytesTransferred: 1, bytesTotal: 2 },
      } as unknown as LoreEvent,
    ]);

    expect(rows(store)).toEqual([]);
  });
});

describe("stage progress wiring", () => {
  it("counts staged files across concurrent stages on one row", async () => {
    const store = makeStore();
    const stage = (path: string) =>
      store.dispatch(
        loreFileStage({
          repositoryPath: REPOSITORY_PATH,
          repositoryId: REPOSITORY_ID,
          paths: [`${REPOSITORY_PATH}/${path}`],
          showProgress: true,
        })
      );
    stage("a");
    stage("b");
    await flush();

    expect(rows(store)).toHaveLength(1);

    emitBatch(commandIds[0], [stageEvent(3)]);
    emitBatch(commandIds[1], [stageEvent(2)]);

    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      processed: 5,
      countKind: "staged",
    });
  });

  // Lore's count is cumulative; the row must add only what is new.
  it("adds only the growth of a cumulative count", async () => {
    const store = makeStore();
    store.dispatch(
      loreFileStage({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        paths: [`${REPOSITORY_PATH}/a`],
        showProgress: true,
      })
    );
    await flush();

    emitBatch(commandIds[0], [stageEvent(3)]);
    vi.advanceTimersByTime(250);
    emitBatch(commandIds[0], [stageEvent(7)]);

    expect(rows(store)[0].progress?.processed).toBe(7);
  });

  it("reports into a parent's row when given one", async () => {
    const store = makeStore();
    store.dispatch(
      loreBranchPush({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        branch: "main",
        showProgress: true,
      })
    );
    await flush();
    const parentId = rows(store)[0].id;

    store.dispatch(
      loreFileStage({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        paths: [`${REPOSITORY_PATH}/a`],
        progressRowId: parentId,
      })
    );
    await flush();
    emitBatch(commandIds[1], [stageEvent(4)]);

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      processed: 4,
      countKind: "staged",
    });
  });
});

describe("revision history progress wiring", () => {
  // loreQueue keys include the repository and outlive a test, so each test
  // reads its own repository to keep an unsettled read from blocking the next.
  let repositorySeq = 0;
  let repositoryId: string;
  beforeEach(() => {
    repositorySeq += 1;
    repositoryId = `history-repo-${repositorySeq}`;
  });

  const load = (
    store: ReturnType<typeof makeStore>,
    flags: { showProgress?: boolean; showDeferredProgress?: boolean },
    local: boolean,
    fromRevision?: string
  ) =>
    store.dispatch(
      loreRevisionHistory({
        globalArgs: local
          ? { local: true, remote: false }
          : { local: false, remote: true },
        path: REPOSITORY_PATH,
        repositoryId,
        ...(fromRevision ? { fromRevision } : { branch: "main" }),
        force: true,
        ...flags,
      })
    );

  const settle = async (
    commandIndex: number,
    read: ReturnType<typeof load>
  ) => {
    emitBatch(commandIds[commandIndex], [completeEvent()]);
    replies[commandIndex]({ status: 0 });
    await read;
  };

  // Both reads stream the same page, so adding them up would show 50 for a
  // page of 25.
  it("counts a page once across its local and remote reads", async () => {
    const store = makeStore();
    const localRead = load(store, { showDeferredProgress: true }, true);
    load(store, { showProgress: true }, false);
    await flush();

    expect(rows(store)).toHaveLength(1);
    // The remote read is shown right away, as before.
    expect(visibleRows(store)).toHaveLength(1);

    const [localCommand, remoteCommand] = commandIds;
    emitBatch(localCommand, [
      entryEvent("a"),
      entryEvent("b"),
      entryEvent("c"),
    ]);
    vi.advanceTimersByTime(250);
    emitBatch(remoteCommand, [entryEvent("a"), entryEvent("b")]);
    vi.advanceTimersByTime(250);
    emitBatch(remoteCommand, [entryEvent("c")]);

    // Each read has seen the same 3 revisions; the row shows 3, not 6.
    expect(rows(store)[0].progress?.processed).toBe(3);

    await settle(0, localRead);

    // Still 3 once local hands over its final count.
    expect(rows(store)[0].progress).toEqual({
      phase: "writing",
      processed: 3,
      countKind: "revisions",
    });
  });

  it("keeps a fast local read out of the toast", async () => {
    const store = makeStore();
    const settled = load(store, { showDeferredProgress: true }, true);
    await flush();

    expect(rows(store)).toHaveLength(1);
    expect(visibleRows(store)).toEqual([]);

    emitBatch(commandIds[0], [entryEvent("a"), completeEvent()]);
    await settled;

    vi.advanceTimersByTime(Math.max(ROW_LINGER_MS, DEFERRED_ROW_DELAY_MS));
    expect(rows(store)).toEqual([]);
    expect(visibleRows(store)).toEqual([]);
  });

  it("shows a slow local read once the delay has passed", async () => {
    const store = makeStore();
    load(store, { showDeferredProgress: true }, true);
    await flush();

    emitBatch(commandIds[0], [entryEvent("a")]);
    vi.advanceTimersByTime(DEFERRED_ROW_DELAY_MS);

    expect(visibleRows(store)).toHaveLength(1);
    expect(visibleRows(store)[0].progress?.processed).toBe(1);
  });

  // Scrolling starts the next page right after the last one settles; a new
  // toast each time would blink.
  it("continues the same toast for the next page, with a fresh count", async () => {
    const store = makeStore();
    const firstPage = load(store, { showProgress: true }, false);
    await flush();
    emitBatch(commandIds[0], [entryEvent("a"), entryEvent("b")]);
    vi.advanceTimersByTime(250);
    await settle(0, firstPage);

    const firstRowId = rows(store)[0].id;
    expect(visibleRows(store)).toHaveLength(1);
    expect(rows(store)[0].progress?.processed).toBe(2);

    vi.advanceTimersByTime(ROW_LINGER_MS - 100);
    const secondPage = load(store, { showProgress: true }, false, "b");
    await flush();

    expect(rows(store)).toHaveLength(1);
    expect(rows(store)[0].id).toBe(firstRowId);
    expect(rows(store)[0].progress).toBeUndefined();

    // Lore streams the anchor first; it is already loaded, so it isn't counted.
    emitBatch(commandIds[1], [entryEvent("b"), entryEvent("c")]);
    expect(rows(store)[0].progress?.processed).toBe(1);

    await settle(1, secondPage);
    vi.advanceTimersByTime(ROW_LINGER_MS);
    expect(rows(store)).toEqual([]);
  });
});

describe("deferred branch switch progress wiring", () => {
  const writingEvent = (fileUpdate: number): LoreEvent =>
    ({
      tag: LoreEventTag.REVISION_SYNC_PROGRESS,
      data: {
        fileUpdate,
        fileUpdateTotal: 100,
        fileDelete: 0,
        fileDeleteTotal: 0,
        fileAutomerge: 0,
        fileConflict: 0,
        bytesUpdate: 0,
        bytesUpdateTotal: 0,
        discoveryComplete: true,
      },
    }) as unknown as LoreEvent;

  // The branch-create switch is a new toast path, so it gets the 250 ms cap.
  it("reports at most once per 250 ms", async () => {
    const store = makeStore();
    store.dispatch(
      loreBranchSwitch({
        repositoryPath: REPOSITORY_PATH,
        repositoryId: REPOSITORY_ID,
        branch: "main",
        showDeferredProgress: true,
      })
    );
    await flush();

    emitBatch(commandIds[0], [writingEvent(10)]);
    emitBatch(commandIds[0], [writingEvent(20)]);
    expect(rows(store)[0].progress?.filesDone).toBe(10);

    vi.advanceTimersByTime(250);
    emitBatch(commandIds[0], [writingEvent(30)]);
    expect(rows(store)[0].progress?.filesDone).toBe(30);
  });
});
