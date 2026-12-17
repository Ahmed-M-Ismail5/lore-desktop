// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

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
import longRunningOperationsReducer, {
  setInFlightCommands,
} from "@renderer/state/slices/longRunningOperationsSlice";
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

const CANCEL_LABEL = "activity.cancel";
const STOP_LABEL = "toast.stop";

let loreCancelMock: ReturnType<typeof vi.fn>;
let cleanupPartialCloneMock: ReturnType<typeof vi.fn>;

const createStore = () =>
  configureStore({
    reducer: {
      backgroundProcesses: backgroundProcessesReducer,
      clone: cloneReducer,
      alertBanners: alertBannersReducer,
      longRunningOperations: longRunningOperationsReducer,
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
  const startCloneAwaitingCommand = async (
    store: ReturnType<typeof createStore>
  ) => {
    let cloneCommandId: string | undefined;
    let rejectClone: ((err: Error) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          cloneCommandId = options.args.commandId;
          return new Promise((_resolve, reject) => {
            rejectClone = reject;
            loreCancelMock.mockImplementation(() =>
              reject(new Error("aborted (worker terminated)"))
            );
          });
        }
        options.onEvent?.({
          tag: LoreEventTag.AUTH_USER_TOKEN,
          data: { id: "user-1", token: "t" },
        } as never);
        return Promise.resolve({ status: 0 });
      }
    );
    let thunk!: ReturnType<typeof startClone>;
    await act(async () => {
      thunk = startClone(store);
      await vi.waitFor(() => expect(cloneCommandId).toBeTruthy());
      store.dispatch(
        setInFlightCommands([
          {
            commandId: cloneCommandId!,
            command: "repositoryClone",
            repositoryPath: "/tmp/clone-cancel",
            phase: "working",
            trigger: "user",
            cancellable: true,
            startedAt: Date.now() - 4000,
          },
        ])
      );
    });
    return {
      thunk,
      cloneCommandId: cloneCommandId!,
      rejectClone: (err: Error) => rejectClone?.(err),
    };
  };

  it("shows a modal clone as a single in-progress entry, its progress row", async () => {
    const store = createStore();
    renderToast(store);
    await startCloneAwaitingCommand(store);

    expect(store.getState().backgroundProcesses.processes).toHaveLength(1);
    expect(Object.keys(store.getState().clone.inFlight)).toHaveLength(1);
    expect(screen.queryByTestId("activity-row")).toBeNull();
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByText(/clone\.toast\.cloningRepository/)).toBeTruthy();
    expect(screen.getByText("clone.toast.progress.discovering")).toBeTruthy();
    expect(screen.queryByRole("button", { name: CANCEL_LABEL })).toBeNull();
    expect(screen.getAllByRole("button", { name: STOP_LABEL })).toHaveLength(1);
  });

  it("shows the bytes downloaded once the clone has found its files", async () => {
    const store = createStore();
    renderToast(store);
    let emit: ((event: unknown) => void) | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryClone") {
          emit = options.onEvent as (event: unknown) => void;
          return new Promise(() => {});
        }
        options.onEvent?.({
          tag: LoreEventTag.AUTH_USER_TOKEN,
          data: { id: "user-1", token: "t" },
        } as never);
        return Promise.resolve({ status: 0 });
      }
    );

    await act(async () => {
      startClone(store);
      await vi.waitFor(() => expect(emit).toBeTruthy());
      emit!({
        tag: LoreEventTag.REPOSITORY_CLONE_PROGRESS,
        data: {
          count: {
            discoveryComplete: 1,
            fileCount: 20,
            fileComplete: 5,
            bytesTransferred: 4_200_000,
            bytesTotal: 16_300_000,
          },
        },
      });
    });

    expect(screen.getByText(/^toast\.progress\.bytes /)).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "26"
    );
  });

  it("cancels a running clone from its progress row", async () => {
    const store = createStore();
    renderToast(store);
    const { thunk, cloneCommandId } = await startCloneAwaitingCommand(store);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: STOP_LABEL }));
      await thunk;
      store.dispatch(setInFlightCommands([]));
    });

    expect(loreCancelMock).toHaveBeenCalledWith(cloneCommandId);
    expect(cleanupPartialCloneMock).toHaveBeenCalledWith(
      "/tmp/clone-cancel",
      expect.any(String)
    );
    const state = store.getState();
    expect(state.backgroundProcesses.processes).toEqual([]);
    expect(state.clone.inFlight).toEqual({});
    expect(state.alertBanners).toEqual(
      alertBannersReducer(undefined, { type: "" })
    );
    expect(screen.queryByTestId("activity-row")).toBeNull();
  });

  it("keeps the failure toast for a modal clone that fails", async () => {
    const store = createStore();
    renderToast(store);
    const { thunk, rejectClone } = await startCloneAwaitingCommand(store);

    await act(async () => {
      rejectClone(new Error("permission denied"));
      await thunk;
      store.dispatch(setInFlightCommands([]));
    });

    expect(store.getState().clone.inFlight).toEqual({});
    expect(store.getState().backgroundProcesses.processes).toEqual([
      expect.objectContaining({
        baseType: "lore/repositoryClone",
        status: ProcessStatus.FAILED,
        messageKey: "clone.toast.cloningRepository",
        messageParams: { repositoryName: "org/repo" },
        errorMessage: "permission denied",
      }),
    ]);
    expect(screen.getByText("permission denied")).toBeTruthy();
    expect(screen.queryByTestId("activity-row")).toBeNull();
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

  it("offers no stop once a clone is opening the repository it wrote", () => {
    const store = createStore();
    store.dispatch(
      addBackgroundProcess({
        id: "clone-opening",
        baseType: "lore/repositoryClone",
        status: ProcessStatus.RUNNING,
        messageKey: "clone.toast.cloning",
        progress: { phase: "finishing" },
      })
    );

    renderToast(store);

    expect(screen.getByText("clone.toast.progress.opening")).toBeTruthy();
    expect(screen.queryByRole("button", { name: STOP_LABEL })).toBeNull();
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

    fireEvent.click(screen.getByRole("button", { name: "toast.stop" }));

    expect(loreCancelMock).toHaveBeenCalledWith("scan-req-1");
  });
});
