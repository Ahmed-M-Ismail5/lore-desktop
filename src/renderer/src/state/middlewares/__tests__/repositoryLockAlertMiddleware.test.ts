// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Lore emits no "lock acquired" event, only a wait WARN, so the banner's
// lifecycle is inferred: shown on the WARN, cleared on the first non-LOG event
// (past the lock), with LORE_INVOKE_END as the fallback. These pin that
// inference down, including the ordering case where the WARN and the first
// real event land in the same IPC flush, and which lock earns the banner.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import alertBannersReducer from "../../slices/alertBannersSlice";
import longRunningOperationsReducer, {
  selectLongRunningOperationRows,
} from "../../slices/longRunningOperationsSlice";
import { longRunningOperationsMiddleware } from "../longRunningOperationsMiddleware";
import {
  REPOSITORY_LOCKED_ALERT_ID,
  repositoryLockAlertMiddleware,
} from "../repositoryLockAlertMiddleware";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { IpcLoreEventBatch } from "@shared/invoke";
import type { ReactElement } from "react";

// Keys and interpolation values are asserted directly; there is no locale to
// resolve in a unit test.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));

const REPOSITORY_PATH = "/Users/me/projects/game";
const SHARED_STORE_LOCK =
  "/Users/me/Library/Application Support/com.epicgames.lore/shared_store/host/shared_store/immutable/lock";

const lockWaitLog = (
  lockPath = `${REPOSITORY_PATH}/.lore/immutable/lock`
): LoreEvent =>
  ({
    tag: LoreEventTag.LOG,
    data: {
      location: "lore_base::fs::lock",
      message: `Still waiting for lock "${lockPath}" held by another process after 5 seconds`,
    },
  }) as unknown as LoreEvent;

const otherLog = (): LoreEvent =>
  ({
    tag: LoreEventTag.LOG,
    data: { location: "lore_transport::grpc", message: "connecting" },
  }) as unknown as LoreEvent;

const progress = (): LoreEvent =>
  ({ tag: LoreEventTag.PROGRESS, data: {} }) as unknown as LoreEvent;

let pushInFlight: (summary: unknown) => void = () => {};

describe("repositoryLockAlertMiddleware", () => {
  let deliver: (batch: IpcLoreEventBatch) => void;
  let startInvoke: (commandId: string, loreLibCall?: string) => void;
  let endInvoke: (commandId: string) => void;

  beforeEach(() => {
    resetLoreEventDispatcher();
    const invokeListeners: Array<(args: unknown) => void> = [];
    const endListeners: Array<(args: unknown) => void> = [];
    window.api = {
      onLoreEvent: vi.fn((cb) => {
        deliver = (batch) => cb(batch);
        return vi.fn();
      }),
      onLoreInvoke: vi.fn((cb) => {
        invokeListeners.push(cb);
        return vi.fn();
      }),
      onLoreInFlight: vi.fn((cb: (summary: unknown) => void) => {
        pushInFlight = (summary) => cb(summary);
        return vi.fn();
      }),
      onLoreInvokeEnd: vi.fn((cb) => {
        endListeners.push(cb);
        return vi.fn();
      }),
    } as unknown as typeof window.api;
    startInvoke = (commandId, loreLibCall = "repositoryStatus") => {
      for (const cb of invokeListeners) {
        cb({
          commandId,
          loreLibCall,
          repositoryPath: REPOSITORY_PATH,
          loreLibArgs: {},
        });
      }
    };
    endInvoke = (commandId) => {
      for (const cb of endListeners) cb({ commandId });
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const makeStore = () =>
    configureStore({
      reducer: {
        alertBanners: alertBannersReducer,
        longRunningOperations: longRunningOperationsReducer,
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(
          repositoryLockAlertMiddleware,
          longRunningOperationsMiddleware
        ),
    });

  const alertIds = (store: ReturnType<typeof makeStore>) =>
    store.getState().alertBanners.alerts.map((alert) => alert.id);

  it("shows the banner on a lock-wait warning", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("clears the banner on the first non-LOG event, before the command ends", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-1", events: [progress()] });

    expect(alertIds(store)).toEqual([]);
  });

  it("keeps the banner while only LOG events arrive", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-1", events: [otherLog()] });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("ignores events from other commands when deciding to clear", () => {
    const store = makeStore();
    startInvoke("cmd-1");
    startInvoke("cmd-2");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-2", events: [progress()] });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("never shows the banner when the lock was acquired within the same flush", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog(), progress()] });

    expect(alertIds(store)).toEqual([]);
  });

  it("shows the banner when a second wait follows progress in the same flush", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({
      commandId: "cmd-1",
      events: [lockWaitLog(), progress(), lockWaitLog()],
    });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("keeps the banner until every waiting command has proceeded", () => {
    const store = makeStore();
    startInvoke("cmd-1");
    startInvoke("cmd-2");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-2", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-1", events: [progress()] });
    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);

    deliver({ commandId: "cmd-2", events: [progress()] });
    expect(alertIds(store)).toEqual([]);
  });

  it("clears the banner on invoke end for commands that stay silent", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    endInvoke("cmd-1");

    expect(alertIds(store)).toEqual([]);
  });

  it("re-shows the banner when the same command waits on the lock again", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-1", events: [progress()] });
    expect(alertIds(store)).toEqual([]);

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("f26887-3: a shared-store lock wait shows no repository-locked banner", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog(SHARED_STORE_LOCK)] });

    expect(alertIds(store)).toEqual([]);
  });

  it("f26887-3: the shared-store wait keeps a toast row naming the operation since it started", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const store = makeStore();
    startInvoke("cmd-1", "repositoryStatus");
    vi.setSystemTime(1_006_000);

    deliver({ commandId: "cmd-1", events: [lockWaitLog(SHARED_STORE_LOCK)] });

    expect(selectLongRunningOperationRows(store.getState())).toEqual([
      expect.objectContaining({
        loreCall: "repositoryStatus",
        repositoryPath: REPOSITORY_PATH,
        startedAt: 1_000_000,
      }),
    ]);
  });

  it("f26887-3: a shared-store wait does not clear a repository wait's banner", () => {
    const store = makeStore();
    startInvoke("cmd-1");
    startInvoke("cmd-2");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
    deliver({ commandId: "cmd-2", events: [lockWaitLog(SHARED_STORE_LOCK)] });
    deliver({ commandId: "cmd-2", events: [progress()] });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("f26887-4: the open repository's own lock shows the banner with a ticking elapsed time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({ commandId: "cmd-1", events: [lockWaitLog()] });

    const [alert] = store.getState().alertBanners.alerts;
    expect(alert?.id).toBe(REPOSITORY_LOCKED_ALERT_ID);
    const { container } = render(alert?.message as ReactElement);
    // The WARN reports a wait already 5 s old.
    expect(container.textContent).toBe(
      `repositoryLock.banner.waiting ${JSON.stringify({ seconds: 5 })}`
    );

    act(() => {
      vi.advanceTimersByTime(7000);
    });
    expect(container.textContent).toBe(
      `repositoryLock.banner.waiting ${JSON.stringify({ seconds: 12 })}`
    );
  });

  it("f26887-4: an unrecognised lock still shows the banner, never hidden", () => {
    const store = makeStore();
    startInvoke("cmd-1");

    deliver({
      commandId: "cmd-1",
      events: [lockWaitLog("/somewhere/else/lock")],
    });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  it("f26887-4: a repository lock on a command whose start was never seen still shows the banner", () => {
    const store = makeStore();

    deliver({ commandId: "cmd-unseen", events: [lockWaitLog()] });

    expect(alertIds(store)).toEqual([REPOSITORY_LOCKED_ALERT_ID]);
  });

  describe("who holds the lock", () => {
    const waiting = (holders: unknown[]) => ({
      commands: [
        {
          commandId: "cmd-1",
          command: "repositoryStatus",
          repositoryPath: REPOSITORY_PATH,
          phase: "waitingForLock",
          trigger: "background",
          cancellable: true,
          startedAt: 1,
          lockHolders: holders,
        },
      ],
    });

    const bannerText = (store: ReturnType<typeof makeStore>) => {
      const [alert] = store.getState().alertBanners.alerts;
      return render(alert?.message as ReactElement).container;
    };

    it("blames another process when Desktop has no candidate", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      act(() => pushInFlight(waiting([])));

      expect(bannerText(store).textContent).toBe(
        `repositoryLock.banner.waiting ${JSON.stringify({ seconds: 5 })}`
      );
    });

    it("names Desktop's own oldest candidate", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      act(() =>
        pushInFlight(
          waiting([
            { command: "branchSwitch", trigger: "user", startedAt: 1 },
            { command: "branchList", trigger: "background", startedAt: 2 },
          ])
        )
      );

      const text = bannerText(store).textContent;
      expect(text).toContain("repositoryLock.banner.waitingOwn");
      expect(text).toContain("activity.name.branchSwitch");
      expect(text).not.toContain("activity.name.branchList");
      expect(text).not.toContain("activity.background");
    });

    it("marks a background candidate as such", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      act(() =>
        pushInFlight(
          waiting([
            {
              command: "repositoryStatus",
              trigger: "background",
              startedAt: 1,
            },
          ])
        )
      );

      const text = bannerText(store).textContent;
      expect(text).toContain("activity.background");
      expect(text).toContain("activity.name.repositoryStatus");
    });

    it("updates the shown banner when the candidate arrives after it", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      const container = bannerText(store);
      expect(container.textContent).toContain("repositoryLock.banner.waiting ");

      act(() =>
        pushInFlight(
          waiting([{ command: "branchSwitch", trigger: "user", startedAt: 1 }])
        )
      );
      expect(container.textContent).toContain(
        "repositoryLock.banner.waitingOwn"
      );

      act(() => pushInFlight({ commands: [] }));
      expect(container.textContent).toContain("repositoryLock.banner.waiting ");
    });

    it("follows the oldest command still waiting when the first one ends", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      startInvoke("cmd-2");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      deliver({ commandId: "cmd-2", events: [lockWaitLog()] });
      const container = bannerText(store);

      endInvoke("cmd-1");
      act(() =>
        pushInFlight({
          commands: [
            {
              ...waiting([
                { command: "branchSwitch", trigger: "user", startedAt: 1 },
              ]).commands[0],
              commandId: "cmd-2",
            },
          ],
        })
      );
      expect(container.textContent).toContain(
        "repositoryLock.banner.waitingOwn"
      );
    });

    it("ignores a malformed push", () => {
      const store = makeStore();
      startInvoke("cmd-1");
      deliver({ commandId: "cmd-1", events: [lockWaitLog()] });
      act(() => pushInFlight({ commands: [{ commandId: 5 }, "x", null] }));
      expect(bannerText(store).textContent).toContain(
        "repositoryLock.banner.waiting "
      );
    });
  });
});
