// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The X replaces the modal's Cancel, so it must match it: kill the command,
// remove the partial folder, and leave no FAILED or "Cloning…" row.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreRepositoryClone } from "@renderer/state/actions/loreRepositoryClone";
import { backgroundProcessesMiddleware } from "@renderer/state/middlewares/backgroundProcessesMiddleware";
import alertBannersReducer from "@renderer/state/slices/alertBannersSlice";
import backgroundProcessesReducer, {
  addBackgroundProcess,
  ProcessStatus,
} from "@renderer/state/slices/backgroundProcessesSlice";
import cloneReducer from "@renderer/state/slices/cloneSlice";
import { trackCloneCancellation } from "@renderer/utils/cloneCancellation";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BackgroundProcessesToastConnected } from "../BackgroundProcessesToastConnected";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () =>
    Object.assign(new Error("Aborted"), { name: "AbortError" }),
}));

vi.mock("@renderer/state/actions/clearAuthIdentity", () => ({
  clearAuthIdentity: vi.fn(),
}));

vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: Object.assign(
    () => ({ type: "lore/loadRepository/fulfilled" }),
    { fulfilled: { match: () => true } }
  ),
}));

const CANCEL_LABEL = "clone.toast.cancel";

let loreCancelMock: ReturnType<typeof vi.fn>;
let cleanupPartialCloneMock: ReturnType<typeof vi.fn>;

const createStore = () =>
  configureStore({
    reducer: {
      backgroundProcesses: backgroundProcessesReducer,
      clone: cloneReducer,
      alertBanners: alertBannersReducer,
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        backgroundProcessesMiddleware
      ),
  });

const startClone = (store: ReturnType<typeof createStore>) =>
  store.dispatch(
    loreRepositoryClone({
      repositoryName: "org/repo",
      repositoryUrl: "lores://lore.example.com/org/repo",
      serverUrl: "https://lore.example.com",
      localPath: "/tmp/clone-cancel",
      showProgress: true,
    })
  );

const renderToast = (store: ReturnType<typeof createStore>) =>
  render(
    <Provider store={store}>
      <BackgroundProcessesToastConnected />
    </Provider>
  );

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
  loreCancelMock = vi.fn();
  cleanupPartialCloneMock = vi.fn().mockResolvedValue(undefined);
  (window as unknown as { api: Record<string, unknown> }).api = {
    onSetProcessMonitorExpanded: vi.fn(() => vi.fn()),
    sendProcessesStateToConsole: vi.fn(),
    loreCancel: loreCancelMock,
    cleanupPartialClone: cleanupPartialCloneMock,
  };
});

describe("BackgroundProcessesToastConnected — cancel", () => {
  it("cancels a running clone the same way the modal's Cancel did", async () => {
    let cloneCommandId: string | undefined;
    let rejectClone: ((err: Error) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          cloneCommandId = options.args.commandId;
          return new Promise((_resolve, reject) => {
            rejectClone = reject;
          });
        }
        options.onEvent?.({
          tag: LoreEventTag.AUTH_USER_TOKEN,
          data: { id: "user-1", token: "t" },
        } as never);
        return Promise.resolve({ status: 0 });
      }
    );

    const store = createStore();
    renderToast(store);
    let thunk!: ReturnType<typeof startClone>;
    await act(async () => {
      thunk = startClone(store);
      trackCloneCancellation(thunk);
      await vi.waitFor(() => expect(cloneCommandId).toBeTruthy());
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: CANCEL_LABEL }));
    });

    expect(loreCancelMock).toHaveBeenCalledWith(cloneCommandId);
    // Killing the worker surfaces as a failed invoke.
    await act(async () => {
      rejectClone?.(new Error("aborted (worker terminated)"));
      await thunk;
      await vi.waitFor(() =>
        expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
          "/tmp/clone-cancel",
          expect.any(String)
        )
      );
    });
    const state = store.getState();
    expect(state.backgroundProcesses.processes).toEqual([]);
    expect(state.clone.inFlight).toEqual({});
    expect(state.alertBanners).toEqual(
      alertBannersReducer(undefined, { type: "" })
    );
    expect(screen.queryByRole("button", { name: CANCEL_LABEL })).toBeNull();
  });

  it("shows no X on rows it cannot cancel", () => {
    const store = createStore();
    store.dispatch(
      addBackgroundProcess({
        id: "switch",
        baseType: "lore/branchSwitch",
        status: ProcessStatus.RUNNING,
        messageKey: "branches.toast.switching",
      })
    );
    store.dispatch(
      addBackgroundProcess({
        id: "failed-clone",
        baseType: "lore/repositoryClone",
        status: ProcessStatus.FAILED,
        messageKey: "clone.toast.cloning",
        errorMessage: "boom",
      })
    );

    renderToast(store);

    expect(screen.queryByRole("button", { name: CANCEL_LABEL })).toBeNull();
  });

  it("cancels a running repository scan via window.api.loreCancel", () => {
    const store = createStore();
    store.dispatch(
      addBackgroundProcess({
        id: "scan-req-1",
        baseType: "lore/repositoryScan",
        status: ProcessStatus.RUNNING,
        messageKey: "filesTree.toast.scanning",
      })
    );

    renderToast(store);

    fireEvent.click(
      screen.getByRole("button", { name: "filesTree.scanBanner.stop" })
    );

    expect(loreCancelMock).toHaveBeenCalledWith("scan-req-1");
  });
});
