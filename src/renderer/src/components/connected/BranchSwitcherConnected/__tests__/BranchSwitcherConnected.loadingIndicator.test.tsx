// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The Branches tab shows "Fetching branches" while loreBranchList is in
// flight because it dispatches with showProgress: true, which the
// backgroundProcessesMiddleware turns into a RUNNING process. This asserts
// the File Browser's branch dropdown gets the same treatment, and that the
// row goes away when the fetch settles.
//
// loreInvoke is mocked with a deferred promise so the fetch stays in flight
// for the RUNNING assertion and the test controls when it fulfils — without
// it the thunk rejects on an undefined loreInvoke right after the assertion
// and leaves the middleware's 5s banner timer running past the test.
//
// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreBranchList } from "@renderer/state/actions/loreBranchList";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { backgroundProcessesMiddleware } from "@renderer/state/middlewares/backgroundProcessesMiddleware";
import backgroundProcessesReducer, {
  ProcessStatus,
} from "@renderer/state/slices/backgroundProcessesSlice";
import branchesReducer, {
  initialState as branchesInitialState,
} from "@renderer/state/slices/branchesSlice";
import globalReducer, {
  initialState as globalInitialState,
} from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import { render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BranchSwitcherConnected } from "../BranchSwitcherConnected";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { Middleware } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { IpcLoreEventBatch, LoreInvokeResult } from "@shared/invoke";

const REPO_PATH = "/repos/branch-switcher";

const statusRead = (repositoryId: string) =>
  loreLoadRepository.fulfilled(
    {
      id: repositoryId,
      repositoryPath: REPO_PATH,
      repositoryName: "branch-switcher",
      statusRevision: {
        repository: repositoryId,
        branch: "",
        branchName: "",
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles: [],
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

const makeStore = () => {
  const dispatched: { type: string; meta?: { requestId?: string } }[] = [];
  const recorder: Middleware = () => (next) => (action) => {
    dispatched.push(action as { type: string });
    return next(action);
  };

  const store = configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      backgroundProcesses: backgroundProcessesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    preloadedState: {
      global: {
        ...globalInitialState,
        branchFilter: { local: true, remote: true, archived: false },
      },
      branches: { ...branchesInitialState, defaultBranchName: "" },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: false,
      }).concat(recorder, backgroundProcessesMiddleware),
  });

  // Each location runs its own invoke under its own commandId; a coalesced
  // second dispatch settles off the first one's call.
  const branchListRequestIds = () =>
    dispatched
      .filter((action) => action.type === "lore/branchList/pending")
      .map((action) => action.meta?.requestId ?? "");

  return { store, branchListRequestIds };
};

// Holds the invoke open until the test settles it, so "in flight" is a state
// the test can observe rather than a race. The event listener is captured so
// the stream's terminal COMPLETE — what the thunk actually resolves on — can
// be delivered.
const mockLoreInvoke = () => {
  let settle!: (result: LoreInvokeResult) => void;
  let deliver!: (batch: IpcLoreEventBatch) => void;
  const reply = new Promise<LoreInvokeResult>((resolve) => {
    settle = resolve;
  });
  window.api = {
    loreInvoke: vi.fn(() => reply),
    onLoreEvent: vi.fn((cb) => {
      deliver = (batch) => cb(batch);
      return () => {};
    }),
    loreCancel: vi.fn(),
  } as unknown as typeof window.api;
  return {
    settle: (result: LoreInvokeResult) => settle(result),
    deliver: (batch: IpcLoreEventBatch) => deliver(batch),
  };
};

const complete = (status: number): LoreEvent =>
  ({ tag: LoreEventTag.COMPLETE, data: { status } }) as unknown as LoreEvent;

// The branch list settles on its stream's COMPLETE, not on the invoke reply.
const settleFetch = async (
  api: ReturnType<typeof mockLoreInvoke>,
  commandIds: string[]
) => {
  // loreQueue starts the invoke in a microtask, and only then does it subscribe
  // to its commandId — events delivered before that reach nobody.
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    for (const commandId of commandIds) {
      api.deliver({ commandId, events: [complete(0)] });
    }
    api.settle({ status: 0 });
  });
};

const openPopover = () => {
  act(() => {
    screen.getByRole("button").click();
  });
};

const fetchingProcesses = (
  processes: { messageKey?: string; status: ProcessStatus }[]
) =>
  processes.filter(
    (process) =>
      process.messageKey === "branches.toast.fetching" &&
      process.status === ProcessStatus.RUNNING
  );

beforeEach(() => {
  resetLoreEventDispatcher();
});

afterEach(() => {
  resetLoreEventDispatcher();
});

describe("BranchSwitcherConnected loading indicator", () => {
  it("shows the fetching-branches process while the branch list loads, like the Branches tab", async () => {
    const api = mockLoreInvoke();
    const { store, branchListRequestIds } = makeStore();
    act(() => {
      store.dispatch(statusRead("repo-branch-switcher"));
    });

    render(
      <Provider store={store}>
        <BranchSwitcherConnected />
      </Provider>
    );
    openPopover();

    expect(
      fetchingProcesses(store.getState().backgroundProcesses.processes)
    ).toHaveLength(1);

    await settleFetch(api, branchListRequestIds());

    expect(store.getState().backgroundProcesses.processes).toEqual([]);
  });

  // On the Branches tab this dropdown's open-fetch and BranchesListConnected's
  // mount-fetch can land in the same tick. The second dispatch is coalesced by
  // loreQueue but still produces its own pending action, so without the slice's
  // collapse the toast rendered two identical rows for the length of the fetch.
  it("shows one row when the Branches tab fetches the same list in the same tick", async () => {
    const api = mockLoreInvoke();
    const { store, branchListRequestIds } = makeStore();
    const repositoryId = "repo-branch-switcher-duplicate";
    act(() => {
      store.dispatch(statusRead(repositoryId));
    });

    render(
      <Provider store={store}>
        <BranchSwitcherConnected />
      </Provider>
    );
    openPopover();
    act(() => {
      store.dispatch(
        loreBranchList({
          repositoryId,
          path: REPO_PATH,
          location: "local",
          showProgress: true,
        })
      );
      store.dispatch(
        loreBranchList({
          repositoryId,
          path: REPO_PATH,
          location: "remote",
          showProgress: true,
        })
      );
    });

    expect(
      fetchingProcesses(store.getState().backgroundProcesses.processes)
    ).toHaveLength(1);

    // Both dispatches settle off the one coalesced call, and the shared row
    // goes away once the last of them has released it.
    await settleFetch(api, branchListRequestIds());

    expect(store.getState().backgroundProcesses.processes).toEqual([]);
  });
});
