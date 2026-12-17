// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Long Lore reads used to look like a frozen app. The toast names what the
// app is doing rather than that it is waiting, so the wording is asserted in
// the real locale.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { backgroundProcessesMiddleware } from "@renderer/state/middlewares/backgroundProcessesMiddleware";
import { longRunningOperationsMiddleware } from "@renderer/state/middlewares/longRunningOperationsMiddleware";
import { repositoryLockAlertMiddleware } from "@renderer/state/middlewares/repositoryLockAlertMiddleware";
import alertBannersReducer, {
  initialState as alertBannersInitialState,
} from "@renderer/state/slices/alertBannersSlice";
import backgroundProcessesReducer, {
  setBackgroundProcessRequestCount,
} from "@renderer/state/slices/backgroundProcessesSlice";
import longRunningOperationsReducer, {
  addLongRunningOperation,
} from "@renderer/state/slices/longRunningOperationsSlice";
import i18n from "@renderer/utils/i18n";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import {
  releaseProgressRowCommand,
  runProgressRowCommand,
} from "@renderer/utils/loreProgressRowCommands";
import { act, cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundProcessesToastConnected } from "../BackgroundProcessesToastConnected";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { ILongRunningOperation } from "@renderer/state/slices/longRunningOperationsSlice";
import type { IpcLoreEventBatch } from "@shared/invoke";

const NOW = 1_700_000_000_000;
const REPOSITORY_PATH = "/Users/me/projects/game";

function renderToast(operations: Record<string, ILongRunningOperation>) {
  const store = configureStore({
    reducer: {
      backgroundProcesses: backgroundProcessesReducer,
      longRunningOperations: longRunningOperationsReducer,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }),
  });
  for (const [commandId, operation] of Object.entries(operations)) {
    store.dispatch(addLongRunningOperation({ commandId, operation }));
  }
  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <BackgroundProcessesToastConnected />
      </Provider>
    </I18nextProvider>
  );
  return store;
}

const read = (
  loreCall: string,
  secondsAgo: number,
  extra: Partial<ILongRunningOperation> = {}
): ILongRunningOperation => ({
  loreCall,
  repositoryPath: REPOSITORY_PATH,
  startedAt: NOW - secondsAgo * 1000,
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  (window as unknown as { api: Record<string, unknown> }).api = {
    onSetProcessMonitorExpanded: vi.fn(() => vi.fn()),
    sendProcessesStateToConsole: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("BackgroundProcessesToastConnected — long-running reads", () => {
  it("f26887-3: a call waiting on the shared-store lock keeps a row with its name and elapsed time", () => {
    renderToast({
      "cmd-1": read("repositoryStatus", 8, {
        lockWait: { kind: "shared-store", since: NOW - 5000 },
      }),
    });

    expect(screen.getByText("Checking repository status… 8 s")).toBeTruthy();
    expect(screen.queryByText(/cancel/i)).toBeNull();
  });

  it("f26887-3: a call without its own label falls back to a generic one", () => {
    renderToast({
      "cmd-1": read("fileLog", 8, {
        lockWait: { kind: "shared-store", since: NOW - 5000 },
      }),
    });

    expect(screen.getByText("Running Lore operation… 8 s")).toBeTruthy();
  });

  it("f26887-4: a repository lock wait leaves an uncounted call to the banner, not the toast", () => {
    renderToast({
      "cmd-1": read("repositoryStatus", 8, {
        lockWait: { kind: "repository", since: NOW - 5000 },
      }),
    });

    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});

type IpcCallback = (args: unknown) => void;

describe("BackgroundProcessesToastConnected — reads that already have a row", () => {
  let deliver: (batch: IpcLoreEventBatch) => void;
  let startInvoke: (commandId: string, loreLibCall: string) => void;
  let endInvoke: (commandId: string) => void;

  beforeEach(() => {
    resetLoreEventDispatcher();
    (window as unknown as { api: Record<string, unknown> }).api = {
      onSetProcessMonitorExpanded: vi.fn(() => vi.fn()),
      sendProcessesStateToConsole: vi.fn(),
      onLoreEvent: vi.fn((cb: IpcCallback) => {
        deliver = (batch) => cb(batch);
        return vi.fn();
      }),
      onLoreInvoke: vi.fn((cb: IpcCallback) => {
        startInvoke = (commandId, loreLibCall) =>
          cb({ commandId, loreLibCall, repositoryPath: REPOSITORY_PATH });
        return vi.fn();
      }),
      onLoreInFlight: vi.fn(() => vi.fn()),
      onLoreInvokeEnd: vi.fn((cb: IpcCallback) => {
        endInvoke = (commandId) => cb({ commandId });
        return vi.fn();
      }),
    };
  });

  // The real middlewares, so a duplicate row or banner would actually appear.
  function renderWithMiddlewares() {
    const store = configureStore({
      reducer: {
        backgroundProcesses: backgroundProcessesReducer,
        longRunningOperations: longRunningOperationsReducer,
        alertBanners: alertBannersReducer,
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }).concat(
          backgroundProcessesMiddleware,
          longRunningOperationsMiddleware,
          repositoryLockAlertMiddleware
        ),
    });
    render(
      <I18nextProvider i18n={i18n}>
        <Provider store={store}>
          <BackgroundProcessesToastConnected />
        </Provider>
      </I18nextProvider>
    );
    return store;
  }

  const thunkAction = (
    loreLibCall: string,
    requestStatus: "pending" | "fulfilled" | "rejected",
    requestId: string,
    arg: Record<string, unknown>
  ) => ({
    type: `lore/${loreLibCall}/${requestStatus}`,
    meta: { arg, requestId, requestStatus },
  });

  // What the row-owning thunk does around its invoke.
  const registerRowOwningInvoke = (commandId: string) => {
    let settle!: () => void;
    const run = runProgressRowCommand(
      { commandId, ownsRow: true, signal: new AbortController().signal },
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    return async () => {
      settle();
      await run;
    };
  };

  afterEach(() => {
    releaseProgressRowCommand("cmd-1");
  });

  it.each([["showProgress"], ["showDeferredProgress"]])(
    "f26887-1: a revisions read dispatched with %s shows exactly one row, with its elapsed time after 3 s",
    (flag) => {
      const store = renderWithMiddlewares();
      act(() => {
        store.dispatch(
          thunkAction("revisionHistory", "pending", "req-1", { [flag]: true })
        );
        registerRowOwningInvoke("cmd-1");
        startInvoke("cmd-1", "revisionHistory");
        store.dispatch(
          setBackgroundProcessRequestCount({
            id: "req-1",
            count: 1200,
            countKind: "revisions",
          })
        );
      });

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getAllByRole("progressbar")).toHaveLength(1);
      expect(screen.getByText("Loading revisions")).toBeTruthy();

      // A deferred row mounts 750 ms in, so its label ticks out of phase.
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getAllByRole("progressbar")).toHaveLength(1);
      expect(screen.getByText(/^Loading revisions… [34] s$/)).toBeTruthy();
      expect(screen.getByText("1200 revisions loaded")).toBeTruthy();
    }
  );

  it("f26887-2: an existing row's elapsed time keeps counting, and the row goes when the read finishes", () => {
    const store = renderWithMiddlewares();
    const arg = { showProgress: true, location: "remote" };
    act(() => {
      store.dispatch(thunkAction("branchList", "pending", "req-1", arg));
      registerRowOwningInvoke("cmd-1");
      startInvoke("cmd-1", "branchList");
    });

    act(() => {
      vi.advanceTimersByTime(45_000);
    });
    expect(screen.getByText("Fetching remote branches… 45 s")).toBeTruthy();

    act(() => {
      store.dispatch(thunkAction("branchList", "fulfilled", "req-1", arg));
      endInvoke("cmd-1");
    });
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("f26887-3: a shared-store wait on a read that already has a row shows one row, with its name and elapsed time", () => {
    const store = renderWithMiddlewares();
    act(() => {
      store.dispatch(
        thunkAction("branchList", "pending", "req-1", { showProgress: true })
      );
      registerRowOwningInvoke("cmd-1");
      startInvoke("cmd-1", "branchList");
      deliver({
        commandId: "cmd-1",
        events: [
          {
            tag: LoreEventTag.LOG,
            data: {
              location: "lore_base::fs::lock",
              message:
                'Still waiting for lock "/x/shared_store/immutable/lock" held by another process after 5 seconds',
            },
          } as unknown as LoreEvent,
        ],
      });
    });

    act(() => {
      vi.advanceTimersByTime(8000);
    });

    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByText("Fetching branches… 8 s")).toBeTruthy();
    expect(store.getState().alertBanners).toEqual(alertBannersInitialState);
  });

  describe("loaded count on activity rows", () => {
    const summary = (
      commandId: string,
      command: string,
      trigger: "user" | "background"
    ) => ({
      commandId,
      command,
      repositoryPath: REPOSITORY_PATH,
      phase: "working",
      trigger,
      cancellable: true,
      startedAt: NOW - 4000,
    });

    const entries = (tag: LoreEventTag, count: number) =>
      Array.from({ length: count }, () => ({ tag }) as unknown as LoreEvent);

    const setup = () => {
      let pushSummary!: (commands: unknown[]) => void;
      (window.api as unknown as { onLoreInFlight: unknown }).onLoreInFlight =
        vi.fn((cb: IpcCallback) => {
          pushSummary = (commands) => cb({ commands });
          return vi.fn();
        });
      const store = renderWithMiddlewares();
      return {
        store,
        pushSummary: (commands: unknown[]) => act(() => pushSummary(commands)),
      };
    };

    it.each([
      ["branchList", LoreEventTag.BRANCH_LIST_ENTRY, "branches loaded"],
      [
        "revisionHistory",
        LoreEventTag.REVISION_HISTORY_ENTRY,
        "revisions loaded",
      ],
    ])("shows a growing count on a user %s row", (call, tag, suffix) => {
      const { pushSummary } = setup();
      act(() => {
        startInvoke("u-1", call);
      });
      pushSummary([summary("u-1", call, "user")]);
      expect(screen.getAllByRole("progressbar")).toHaveLength(1);
      expect(screen.getByTestId("activity-row").textContent).not.toContain(
        "loaded"
      );

      act(() => {
        deliver({ commandId: "u-1", events: entries(tag, 3) });
        vi.advanceTimersByTime(600);
      });
      expect(screen.getByTestId("activity-row").textContent).toContain(
        `3 ${suffix}`
      );

      act(() => {
        deliver({ commandId: "u-1", events: entries(tag, 4) });
        vi.advanceTimersByTime(600);
      });
      expect(screen.getByTestId("activity-row").textContent).toContain(
        `7 ${suffix}`
      );
      expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    });

    it("keeps one background entry without per-command counts", () => {
      const { pushSummary } = setup();
      act(() => {
        startInvoke("b-1", "branchList");
        startInvoke("b-2", "revisionHistory");
      });
      pushSummary([
        summary("b-1", "branchList", "background"),
        summary("b-2", "revisionHistory", "background"),
      ]);
      act(() => {
        deliver({
          commandId: "b-1",
          events: entries(LoreEventTag.BRANCH_LIST_ENTRY, 5),
        });
        vi.advanceTimersByTime(600);
      });
      const rows = screen.getAllByTestId("activity-row");
      expect(rows).toHaveLength(1);
      expect(rows[0].textContent).toContain("Refreshing in the background");
      expect(rows[0].textContent).not.toContain("loaded");
    });

    it("drops the count once the command ends", () => {
      const { store } = setup();
      act(() => {
        startInvoke("u-2", "branchList");
        deliver({
          commandId: "u-2",
          events: entries(LoreEventTag.BRANCH_LIST_ENTRY, 2),
        });
        vi.advanceTimersByTime(600);
        endInvoke("u-2");
        vi.advanceTimersByTime(600);
      });
      expect(store.getState().longRunningOperations.loadedCounts).toEqual({});
    });
  });
});
