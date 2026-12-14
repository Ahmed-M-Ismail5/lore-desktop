// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The toast rows and the lock-waiting list are both derived from what this
// middleware publishes, so these pin when an operation enters the store, how
// often its count may change, and that every ending removes it.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import {
  releaseProgressRowCommand,
  runProgressRowCommand,
} from "@renderer/utils/loreProgressRowCommands";
import {
  enqueueLoreCall,
  MAX_CONCURRENT_PER_SCOPE,
} from "@renderer/utils/loreQueue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { progressRowIdFor } from "../../actions/progressRow";
import longRunningOperationsReducer, {
  selectActivityRows,
  selectLockWaitingCommands,
  selectLongRunningOperationRows,
} from "../../slices/longRunningOperationsSlice";
import {
  LONG_RUNNING_THRESHOLD_MS,
  longRunningOperationsMiddleware,
} from "../longRunningOperationsMiddleware";

import type { ProgressRowRequest } from "../../actions/progressRow";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { Middleware, UnknownAction } from "@reduxjs/toolkit";
import type { IpcLoreEventBatch } from "@shared/invoke";

vi.mock("@renderer/utils/hiResNow", () => ({ hiResNow: () => Date.now() }));

const REPOSITORY_PATH = "/Users/me/projects/game";
const T0 = 1_700_000_000_000;

const lockWaitLog = (lockPath: string): LoreEvent =>
  ({
    tag: LoreEventTag.LOG,
    data: {
      location: "lore_base::fs::lock",
      message: `Still waiting for lock "${lockPath}" held by another process after 5 seconds`,
    },
  }) as unknown as LoreEvent;

const revisionEntry = (): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_HISTORY_ENTRY,
    data: { revision: "abc" },
  }) as unknown as LoreEvent;

const branchEntry = (): LoreEvent =>
  ({
    tag: LoreEventTag.BRANCH_LIST_ENTRY,
    data: { name: "main" },
  }) as unknown as LoreEvent;

let pushInFlight: (summary: unknown) => void = () => {};

describe("longRunningOperationsMiddleware", () => {
  let deliver: (batch: IpcLoreEventBatch) => void;
  let startInvoke: (commandId: string, loreCall: string) => void;
  let endInvoke: (commandId: string) => void;
  let dispatched: UnknownAction[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    resetLoreEventDispatcher();
    window.api = {
      onLoreEvent: vi.fn((cb) => {
        deliver = (batch) => cb({} as never, batch);
        return vi.fn();
      }),
      onLoreInvoke: vi.fn((cb) => {
        startInvoke = (commandId, loreCall) =>
          cb({} as never, {
            commandId,
            loreLibCall: loreCall,
            repositoryPath: REPOSITORY_PATH,
            loreLibArgs: {},
          });
        return vi.fn();
      }),
      onLoreInFlight: vi.fn((cb: (event: never, summary: unknown) => void) => {
        pushInFlight = (summary) => cb({} as never, summary);
        return vi.fn();
      }),
      onLoreInvokeEnd: vi.fn((cb) => {
        endInvoke = (commandId) => cb({} as never, { commandId });
        return vi.fn();
      }),
    } as unknown as typeof window.api;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeStore = () => {
    dispatched = [];
    const recorder: Middleware = () => (next) => (action) => {
      dispatched.push(action as UnknownAction);
      return next(action);
    };
    return configureStore({
      reducer: { longRunningOperations: longRunningOperationsReducer },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(
          recorder,
          longRunningOperationsMiddleware
        ),
    });
  };

  const rows = (store: ReturnType<typeof makeStore>) =>
    selectLongRunningOperationRows(store.getState());

  it("f26887-2: a read that ends before 3 s never reaches the store", () => {
    const store = makeStore();
    startInvoke("cmd-1", "revisionHistory");
    vi.advanceTimersByTime(1000);
    endInvoke("cmd-1");
    vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);

    expect(rows(store)).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it("f26887-2: a call gets no row just for running long", () => {
    const store = makeStore();
    startInvoke("cmd-1", "repositoryStatus");
    startInvoke("cmd-2", "branchList");
    vi.advanceTimersByTime(60_000);

    expect(rows(store)).toEqual([]);
  });

  it("f26887-5: lists the commands waiting on a lock and since when", () => {
    const store = makeStore();
    startInvoke("cmd-repo", "repositoryStatus");
    startInvoke("cmd-shared", "revisionHistory");
    startInvoke("cmd-free", "branchList");
    vi.setSystemTime(T0 + 5000);

    deliver({
      commandId: "cmd-repo",
      events: [lockWaitLog(`${REPOSITORY_PATH}/.lore/immutable/lock`)],
    });
    deliver({
      commandId: "cmd-shared",
      events: [
        lockWaitLog(
          "/Users/me/Library/Application Support/com.epicgames.lore/shared_store/host/shared_store/immutable/lock"
        ),
      ],
    });

    // The WARN says the wait is already 5 s old.
    expect(selectLockWaitingCommands(store.getState())).toEqual([
      {
        commandId: "cmd-repo",
        loreCall: "repositoryStatus",
        repositoryPath: REPOSITORY_PATH,
        kind: "repository",
        since: T0,
      },
      {
        commandId: "cmd-shared",
        loreCall: "revisionHistory",
        repositoryPath: REPOSITORY_PATH,
        kind: "shared-store",
        since: T0,
      },
    ]);
  });

  it("f26887-5: a command leaves the waiting list once it is past the lock or ends", () => {
    const store = makeStore();
    startInvoke("cmd-1", "revisionHistory");
    startInvoke("cmd-2", "repositoryStatus");
    const lock = lockWaitLog(`${REPOSITORY_PATH}/.lore/immutable/lock`);
    deliver({ commandId: "cmd-1", events: [lock] });
    deliver({ commandId: "cmd-2", events: [lock] });
    expect(selectLockWaitingCommands(store.getState())).toHaveLength(2);

    deliver({ commandId: "cmd-1", events: [revisionEntry()] });
    endInvoke("cmd-2");

    expect(selectLockWaitingCommands(store.getState())).toEqual([]);
    expect(rows(store)).toEqual([]);
  });

  it("f26887-5: an uncounted call's shared-store row goes once it is past the lock", () => {
    const store = makeStore();
    startInvoke("cmd-1", "repositoryStatus");
    deliver({
      commandId: "cmd-1",
      events: [lockWaitLog("/x/shared_store/immutable/lock")],
    });
    expect(rows(store)).toHaveLength(1);

    deliver({
      commandId: "cmd-1",
      events: [
        { tag: LoreEventTag.PROGRESS, data: {} } as unknown as LoreEvent,
      ],
    });

    expect(rows(store)).toEqual([]);
    expect(selectLockWaitingCommands(store.getState())).toEqual([]);
  });

  // Registered the way loreRevisionHistory and loreBranchList register their
  // invoke, with the same rule (progressRowIdFor) deciding whether it owns a
  // toast row.
  const startThunkRead = (commandId: string, request: ProgressRowRequest) => {
    const controller = new AbortController();
    let settle!: () => void;
    const run = runProgressRowCommand(
      {
        commandId,
        ownsRow: progressRowIdFor(request, "req-1") !== undefined,
        signal: controller.signal,
      },
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    return {
      settle: async () => {
        settle();
        await run;
      },
      cancel: async () => {
        controller.abort();
        settle();
        await run;
      },
    };
  };

  afterEach(() => {
    for (const commandId of ["cmd-1", "cmd-page"]) {
      releaseProgressRowCommand(commandId);
    }
  });

  it.each([["showProgress"], ["showDeferredProgress"]])(
    "f26887-1: a read dispatched with %s gets no second row",
    (flag) => {
      const store = makeStore();
      startThunkRead("cmd-1", { [flag]: true });
      startInvoke("cmd-1", "revisionHistory");

      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);

      expect(rows(store)).toEqual([]);
    }
  );

  it("f26887-1: a read reporting into another operation's row gets no row of its own", () => {
    const store = makeStore();
    startThunkRead("cmd-1", { progressRowId: "row-1" });
    startInvoke("cmd-1", "branchList");

    vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);

    expect(rows(store)).toEqual([]);
  });

  it("f26887-2: a cancelled read's call does not surface as a row while it winds down", async () => {
    const store = makeStore();
    const read = startThunkRead("cmd-1", { showProgress: true });
    startInvoke("cmd-1", "revisionHistory");
    await read.cancel();

    vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);

    expect(rows(store)).toEqual([]);
    endInvoke("cmd-1");
    expect(
      Object.keys(store.getState().longRunningOperations.operations)
    ).toEqual([]);
  });

  it("f26887-2: a read cancelled before main announces it still gets no row", async () => {
    const store = makeStore();
    const read = startThunkRead("cmd-1", { showProgress: true });
    await read.cancel();
    startInvoke("cmd-1", "revisionHistory");

    vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);

    expect(rows(store)).toEqual([]);
  });

  it("f26887-3: a shared-store wait on a read that already has a row adds no second row", () => {
    const store = makeStore();
    startThunkRead("cmd-1", { showDeferredProgress: true });
    startInvoke("cmd-1", "branchList");
    deliver({
      commandId: "cmd-1",
      events: [lockWaitLog("/x/shared_store/immutable/lock")],
    });

    expect(rows(store)).toEqual([]);
    // Still on the waiting list, so it is not lost to the lock selector.
    expect(selectLockWaitingCommands(store.getState())).toEqual([
      expect.objectContaining({ commandId: "cmd-1", kind: "shared-store" }),
    ]);
  });

  it("f26887-3: a shared-store wait on a call with no row still gets one", () => {
    const store = makeStore();
    startThunkRead("cmd-page", { showProgress: true });
    startInvoke("cmd-page", "branchList");
    startInvoke("cmd-1", "repositoryStatus");
    deliver({
      commandId: "cmd-1",
      events: [lockWaitLog("/x/shared_store/immutable/lock")],
    });

    expect(rows(store).map((row) => row.loreCall)).toEqual([
      "repositoryStatus",
    ]);
  });

  it("ignores events for commands whose start it never saw", () => {
    const store = makeStore();
    deliver({ commandId: "cmd-unseen", events: [revisionEntry()] });
    endInvoke("cmd-unseen");

    expect(dispatched).toEqual([]);
    expect(rows(store)).toEqual([]);
  });

  it("stores main's in-flight summary and drops malformed entries", () => {
    const store = makeStore();
    const valid = {
      commandId: "a",
      command: "branchSwitch",
      repositoryPath: "/repo",
      phase: "working",
      trigger: "user",
      cancellable: false,
      startedAt: 1,
    };
    pushInFlight({ commands: [valid, { commandId: 2 }] });
    expect(store.getState().longRunningOperations.inFlight).toEqual([valid]);

    pushInFlight({ commands: [] });
    expect(store.getState().longRunningOperations.inFlight).toEqual([]);
  });

  it("stores main's count of running background commands", () => {
    const store = makeStore();
    pushInFlight({ commands: [], backgroundCount: 2 });
    expect(store.getState().longRunningOperations.mainBackgroundCount).toBe(2);
    pushInFlight({ commands: [], backgroundCount: 0 });
    expect(store.getState().longRunningOperations.mainBackgroundCount).toBe(0);
  });

  it("drops an in-flight row when its invoke ends, before the next push", () => {
    const store = makeStore();
    const base = {
      command: "branchSwitch",
      repositoryPath: "/repo",
      phase: "working",
      trigger: "user",
      cancellable: true,
      startedAt: 1,
    };
    pushInFlight({
      commands: [
        { ...base, commandId: "a" },
        { ...base, commandId: "b" },
      ],
    });
    endInvoke("a");
    expect(
      store.getState().longRunningOperations.inFlight.map((c) => c.commandId)
    ).toEqual(["b"]);
  });

  describe("renderer queue wait", () => {
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    const activity = (id: string) => ({
      id,
      command: "repositoryStatus",
      repositoryPath: "/queue-repo",
      trigger: "background" as const,
    });
    const queueBehindBusy = (scope: string) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const busy = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, (_, i) =>
        enqueueLoreCall(`${scope}:busy:${i}`, () => gate, { scope })
      );
      return {
        release: async () => {
          release();
          await Promise.all(busy);
        },
      };
    };

    it("shows a call that waited 3 s for a slot as one queued row", async () => {
      const store = makeStore();
      const scope = "/queue-repo-1";
      const busy = queueBehindBusy(scope);
      const call = enqueueLoreCall("q1", () => Promise.resolve("ok"), {
        scope,
        activity: activity("queued-1"),
      });
      await flush();

      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS - 1);
      expect(selectActivityRows(store.getState()).background).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(selectActivityRows(store.getState()).background).toEqual([
        expect.objectContaining({
          commandId: "queued-1",
          phase: "queued",
          startedAt: T0,
        }),
      ]);

      await busy.release();
      await call;
      await flush();
      expect(selectActivityRows(store.getState()).background).toEqual([]);
    });

    it("counts queued background calls before they reach the reveal threshold", async () => {
      const store = makeStore();
      const scope = "/queue-repo-5";
      const busy = queueBehindBusy(scope);
      const call = enqueueLoreCall("q5", () => Promise.resolve("ok"), {
        scope,
        activity: activity("queued-5"),
      });
      await flush();
      expect(store.getState().longRunningOperations.queued).toEqual([]);
      expect(store.getState().longRunningOperations.queuedBackgroundCount).toBe(
        1
      );

      await busy.release();
      await call;
      await flush();
      expect(store.getState().longRunningOperations.queuedBackgroundCount).toBe(
        0
      );
    });

    it("lets main's entry replace the queue row for the same command", async () => {
      const store = makeStore();
      const scope = "/queue-repo-2";
      const busy = queueBehindBusy(scope);
      let finish = () => {};
      const call = enqueueLoreCall(
        "q2",
        () =>
          new Promise<string>((resolve) => {
            finish = () => resolve("ok");
          }),
        { scope, activity: activity("queued-2") }
      );
      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);
      await busy.release();
      await flush();
      expect(selectActivityRows(store.getState()).background).toEqual([
        expect.objectContaining({ commandId: "queued-2", phase: "working" }),
      ]);

      pushInFlight({
        commands: [
          {
            commandId: "queued-2",
            command: "repositoryStatus",
            repositoryPath: "/queue-repo",
            phase: "working",
            trigger: "background",
            cancellable: true,
            startedAt: T0,
          },
        ],
      });
      const rowsNow = selectActivityRows(store.getState()).background;
      expect(rowsNow).toHaveLength(1);
      expect(rowsNow[0]).toMatchObject({ cancellable: true });

      finish();
      await call;
    });

    it("drops the queue row when the invoke ends, before the call settles", async () => {
      const store = makeStore();
      let finish = () => {};
      const call = enqueueLoreCall(
        "q4",
        () =>
          new Promise<string>((resolve) => {
            finish = () => resolve("ok");
          }),
        { activity: activity("queued-4") }
      );
      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);
      await flush();
      expect(store.getState().longRunningOperations.queued).toHaveLength(1);

      endInvoke("queued-4");
      expect(store.getState().longRunningOperations.queued).toEqual([]);

      let finishOther = () => {};
      const other = enqueueLoreCall(
        "q5",
        () =>
          new Promise<string>((resolve) => {
            finishOther = () => resolve("ok");
          }),
        { activity: activity("queued-5") }
      );
      await flush();
      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);
      expect(
        store.getState().longRunningOperations.queued.map((q) => q.commandId)
      ).toEqual(["queued-5"]);

      finish();
      await call;
      finishOther();
      await other;
    });

    it("reveals a younger row at its own threshold after the oldest is removed", async () => {
      const store = makeStore();
      const scope = "/queue-repo-5";
      const busy = queueBehindBusy(scope);
      const controller = new AbortController();
      const older = enqueueLoreCall("q6", () => Promise.resolve("never"), {
        scope,
        signal: controller.signal,
        activity: activity("queued-6"),
      });
      older.catch(() => {});
      await flush();
      vi.advanceTimersByTime(1000);
      const younger = enqueueLoreCall("q7", () => Promise.resolve("ok"), {
        scope,
        activity: activity("queued-7"),
      });
      await flush();

      vi.advanceTimersByTime(1000);
      controller.abort();
      await flush();

      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS - 2000);
      expect(selectActivityRows(store.getState()).background).toEqual([]);

      vi.advanceTimersByTime(999);
      expect(selectActivityRows(store.getState()).background).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(
        selectActivityRows(store.getState()).background.map(
          (row) => row.commandId
        )
      ).toEqual(["queued-7"]);

      await busy.release();
      await younger;
    });

    it("never shows a call aborted while queued", async () => {
      const store = makeStore();
      const scope = "/queue-repo-3";
      const busy = queueBehindBusy(scope);
      const controller = new AbortController();
      const call = enqueueLoreCall("q3", () => Promise.resolve("never"), {
        scope,
        signal: controller.signal,
        activity: activity("queued-3"),
      });
      call.catch(() => {});
      await flush();

      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS - 1);
      controller.abort();
      await flush();
      vi.advanceTimersByTime(LONG_RUNNING_THRESHOLD_MS);
      expect(selectActivityRows(store.getState()).background).toEqual([]);

      await busy.release();
    });
  });

  describe("loaded counts", () => {
    const inFlightRow = (
      commandId: string,
      trigger: "user" | "background",
      command = "revisionHistory"
    ) => ({
      commandId,
      command,
      repositoryPath: REPOSITORY_PATH,
      phase: "working",
      trigger,
      cancellable: true,
      startedAt: 1,
    });

    const countDispatches = () =>
      dispatched.filter((action) => action.type.endsWith("setLoadedCounts"));

    it("publishes nothing for background reads", () => {
      const store = makeStore();
      startInvoke("b-1", "revisionHistory");
      pushInFlight({ commands: [inFlightRow("b-1", "background")] });
      deliver({ commandId: "b-1", events: [revisionEntry(), revisionEntry()] });
      vi.advanceTimersByTime(2000);

      expect(countDispatches()).toEqual([]);
      expect(store.getState().longRunningOperations.loadedCounts).toEqual({});
    });

    it("publishes nothing for commands that own a progress row", () => {
      const store = makeStore();
      startThunkRead("p-1", { showProgress: true });
      startInvoke("p-1", "revisionHistory");
      pushInFlight({ commands: [inFlightRow("p-1", "user")] });
      deliver({ commandId: "p-1", events: [revisionEntry()] });
      vi.advanceTimersByTime(2000);

      expect(countDispatches()).toEqual([]);
      expect(store.getState().longRunningOperations.loadedCounts).toEqual({});
    });

    it.each([
      ["revisionHistory", branchEntry],
      ["branchList", revisionEntry],
    ])("%s ignores the other command's entry events", (command, entry) => {
      const store = makeStore();
      startInvoke("m-1", command);
      pushInFlight({ commands: [inFlightRow("m-1", "user", command)] });
      deliver({ commandId: "m-1", events: [entry(), entry()] });
      vi.advanceTimersByTime(2000);

      expect(countDispatches()).toEqual([]);
      expect(store.getState().longRunningOperations.loadedCounts).toEqual({});
    });

    it("counts branchList entries for a branchList command", () => {
      const store = makeStore();
      startInvoke("m-2", "branchList");
      pushInFlight({ commands: [inFlightRow("m-2", "user", "branchList")] });
      deliver({ commandId: "m-2", events: [branchEntry(), branchEntry()] });
      vi.advanceTimersByTime(600);

      expect(store.getState().longRunningOperations.loadedCounts).toEqual({
        "m-2": 2,
      });
    });

    it("publishes the accumulated count once a user row becomes visible", () => {
      const store = makeStore();
      startInvoke("u-1", "revisionHistory");
      deliver({ commandId: "u-1", events: [revisionEntry(), revisionEntry()] });
      vi.advanceTimersByTime(2000);
      expect(countDispatches()).toEqual([]);

      pushInFlight({ commands: [inFlightRow("u-1", "user")] });
      vi.advanceTimersByTime(600);
      expect(store.getState().longRunningOperations.loadedCounts).toEqual({
        "u-1": 2,
      });
      expect(countDispatches()).toHaveLength(1);

      vi.advanceTimersByTime(2000);
      expect(countDispatches()).toHaveLength(1);
    });
  });

  it("reveals reads after three seconds", () => {
    expect(LONG_RUNNING_THRESHOLD_MS).toBe(3000);
  });
});
