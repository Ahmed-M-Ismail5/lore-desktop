// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreMiddleware } from "@renderer/state/middlewares/loreMiddleware";
import branchesReducer, {
  initialState as branchesInitialState,
  loreBranchListBegin,
  loreBranchListEntries,
} from "@renderer/state/slices/branchesSlice";
import globalReducer, {
  initialState as globalInitialState,
} from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import i18n from "@renderer/utils/i18n";
import { resetLoreEventDispatcher } from "@renderer/utils/loreEventDispatcher";
import { cancelReads } from "@renderer/utils/loreReadCancellation";
import { render, screen } from "@testing-library/react";
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BranchSwitcherConnected } from "../BranchSwitcherConnected";
import { stubVirtuaLayout } from "./stubVirtuaLayout";

import type {
  LoreBranchListEntryEventData,
  LoreEvent,
} from "@lore-vcs/sdk/types/events";
import type { Middleware } from "@reduxjs/toolkit";
import type { IInitialStateType } from "@renderer/state/slices/branchesSlice";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { IpcLoreEventBatch, LoreInvokeResult } from "@shared/invoke";

// loreQueue caches per branchList:<repositoryId> for 60s with no reset hook, so
// a shared id would serve later tests from an earlier one's result.
let repoCounter = 0;

const loadingLabel = i18n.t("branches.selector.loading");

const branchDefaults = {
  category: "feature",
  latest: "rev-1",
  stack: [],
  creator: "user-hash",
  created: 1728900000000,
  isCurrent: false,
};

const localBranch = (id: string, name: string): LoreBranchListEntryEventData =>
  ({
    ...branchDefaults,
    id,
    name,
    location: LoreBranchLocation.LOCAL,
  }) as LoreBranchListEntryEventData;

const statusRead = (repositoryId: string, repositoryPath: string) =>
  loreLoadRepository.fulfilled(
    {
      id: repositoryId,
      repositoryPath,
      repositoryName: "branch-switcher",
      statusRevision: {
        repository: repositoryId,
        branch: "branch-main",
        branchName: "main",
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
    { path: repositoryPath }
  );

// The invoke reply is held open so "in flight" is observable; events are
// delivered through the single onLoreEvent listener the dispatcher installs.
const mockApi = () => {
  let deliver!: (batch: IpcLoreEventBatch) => void;
  let settleInvoke!: (result: LoreInvokeResult) => void;
  const reply = new Promise<LoreInvokeResult>((resolve) => {
    settleInvoke = resolve;
  });

  window.api = {
    loreInvoke: vi.fn(() => reply),
    onLoreEvent: vi.fn((cb) => {
      deliver = (batch) => cb(batch);
      return () => {};
    }),
    onLoreInvokeEnd: vi.fn(() => () => {}),
    loreCancel: vi.fn(),
  } as unknown as typeof window.api;

  return {
    deliver: (batch: IpcLoreEventBatch) => deliver(batch),
    settleInvoke: (result: LoreInvokeResult) => settleInvoke(result),
  };
};

type RecordedAction = { type: string; meta?: { requestId?: string } };

const makeStore = (list: IInitialStateType["list"] = {}) => {
  const dispatched: RecordedAction[] = [];
  const recorder: Middleware = () => (next) => (action) => {
    dispatched.push(action as RecordedAction);
    return next(action);
  };

  const store = configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    preloadedState: {
      global: {
        ...globalInitialState,
        branchFilter: { local: true, remote: true, archived: false },
      },
      branches: { ...branchesInitialState, list },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: false,
      }).concat(recorder, loreMiddleware),
  });

  const branchListTypes = () =>
    dispatched
      .map((action) => action.type)
      .filter((type) => type.startsWith("lore/branchList/"));

  const branchListRequestId = () =>
    dispatched.find((action) => action.type === "lore/branchList/pending")?.meta
      ?.requestId ?? "";

  const branchListPendingArgs = () =>
    dispatched
      .filter((action) => action.type === "lore/branchList/pending")
      .map((action) => action.meta?.arg);

  return {
    store,
    branchListTypes,
    branchListRequestId,
    branchListPendingArgs,
  };
};

const renderSwitcher = (store: ReturnType<typeof makeStore>["store"]) => {
  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <BranchSwitcherConnected />
      </Provider>
    </I18nextProvider>
  );
};

const openPopover = () => {
  act(() => {
    screen.getByRole("button").click();
  });
};

const branchListEvents = (
  branches: LoreBranchListEntryEventData[]
): LoreEvent[] =>
  [
    { tag: LoreEventTag.BRANCH_LIST_BEGIN, data: { location: 0 } },
    ...branches.map((branch) => ({
      tag: LoreEventTag.BRANCH_LIST_ENTRY,
      data: branch,
    })),
    { tag: LoreEventTag.BRANCH_LIST_END, data: { location: 0 } },
  ] as unknown as LoreEvent[];

const complete = (status: number): LoreEvent =>
  ({ tag: LoreEventTag.COMPLETE, data: { status } }) as unknown as LoreEvent;

// Production ordering: the stream prunes on END, the terminal COMPLETE settles
// the thunk, and the invoke reply lands on an already-settled call.
const streamBranchList = async (
  api: ReturnType<typeof mockApi>,
  commandId: string,
  repositoryId: string,
  branches: LoreBranchListEntryEventData[]
) => {
  // loreQueue starts the invoke in a microtask, and only then does it subscribe
  // to its commandId — events delivered before that reach nobody.
  await act(async () => {
    await Promise.resolve();
  });

  await act(async () => {
    api.deliver({
      commandId,
      metadata: { repositoryId },
      events: branchListEvents(branches),
    });
    api.deliver({
      commandId,
      metadata: { repositoryId },
      events: [complete(0)],
    });
    api.settleInvoke({ status: 0 });
  });
};

stubVirtuaLayout({ viewportHeight: 340, rowHeight: 34 });

beforeEach(() => {
  resetLoreEventDispatcher();
});

afterEach(() => {
  resetLoreEventDispatcher();
});

describe("BranchSwitcherConnected branch-list refetch", () => {
  it("shows the loading state, then the branches the open-triggered fetch streams", async () => {
    repoCounter += 1;
    const repositoryId = `repo-stream-${repoCounter}`;
    const repositoryPath = `/repos/stream-${repoCounter}`;
    const api = mockApi();
    const { store, branchListTypes, branchListRequestId } = makeStore();
    act(() => {
      store.dispatch(statusRead(repositoryId, repositoryPath));
    });

    // Mounting alone must not fetch: the list is nobody's concern until the
    // popover opens.
    renderSwitcher(store);
    expect(branchListTypes()).toEqual([]);

    openPopover();
    expect(branchListTypes()).toContain("lore/branchList/pending");
    expect(loadingLabel).toBe("Fetching branches");
    expect(screen.getByText(loadingLabel)).toBeTruthy();

    await streamBranchList(api, branchListRequestId(), repositoryId, [
      localBranch("branch-main", "main"),
      localBranch("branch-feature", "feature/x"),
    ]);

    expect(store.getState().branches.list[repositoryId]).toMatchObject({
      isListingBranches: false,
      hasCompletedBranchList: true,
    });
    expect(screen.getByText("feature/x")).toBeTruthy();
    expect(screen.queryByText(loadingLabel)).toBeNull();
  });

  it("opening the switcher lists throttled", () => {
    repoCounter += 1;
    mockApi();
    const { store, branchListPendingArgs } = makeStore();
    act(() => {
      store.dispatch(
        statusRead(`repo-view-${repoCounter}`, `/repos/view-${repoCounter}`)
      );
    });
    renderSwitcher(store);

    openPopover();

    expect(branchListPendingArgs()).toEqual([
      expect.objectContaining({ location: "local", force: false }),
      expect.objectContaining({ location: "remote", force: false }),
    ]);
  });

  it("does not fetch again when the popover opens on a completed list", () => {
    repoCounter += 1;
    const repositoryId = `repo-complete-${repoCounter}`;
    const repositoryPath = `/repos/complete-${repoCounter}`;
    mockApi();
    const { store, branchListTypes } = makeStore({
      [repositoryId]: {
        local: { "branch-main": localBranch("branch-main", "main") },
        remote: {},
        isListingBranches: false,
        hasCompletedBranchList: true,
      },
    });
    act(() => {
      store.dispatch(statusRead(repositoryId, repositoryPath));
    });

    renderSwitcher(store);
    openPopover();

    expect(branchListTypes()).toEqual([]);
  });

  it("retries on open when the last remote listing failed", () => {
    repoCounter += 1;
    const repositoryId = `repo-remote-failed-${repoCounter}`;
    const repositoryPath = `/repos/remote-failed-${repoCounter}`;
    mockApi();
    const { store, branchListPendingArgs } = makeStore({
      [repositoryId]: {
        local: { "branch-main": localBranch("branch-main", "main") },
        remote: {},
        isListingBranches: false,
        hasCompletedBranchList: true,
        listStatus: {
          local: {
            listing: false,
            completedOnce: true,
            error: null,
            listedAt: 1,
          },
          remote: {
            listing: false,
            completedOnce: true,
            error: { message: "Disconnected from server", at: 2 },
            listedAt: null,
          },
        },
      },
    });
    act(() => {
      store.dispatch(statusRead(repositoryId, repositoryPath));
    });

    renderSwitcher(store);
    openPopover();

    expect(
      branchListPendingArgs().some(
        (arg) => (arg as { location?: string })?.location === "remote"
      )
    ).toBe(true);
  });

  it("recovers a branch list hidden by a stuck isListingBranches restored from persistence", async () => {
    repoCounter += 1;
    const repositoryId = `repo-stuck-${repoCounter}`;
    const repositoryPath = `/repos/stuck-${repoCounter}`;
    const api = mockApi();
    // Persisted shape: the flag survives a restart, the command-id maps do not.
    const { store, branchListTypes, branchListRequestId } = makeStore({
      [repositoryId]: {
        local: {
          "branch-main": localBranch("branch-main", "main"),
          "branch-release": localBranch("branch-release", "release/1.0"),
        },
        remote: {},
        isListingBranches: true,
        hasCompletedBranchList: true,
      },
    });
    act(() => {
      store.dispatch(statusRead(repositoryId, repositoryPath));
    });

    renderSwitcher(store);
    openPopover();

    // A completed list stays visible under the stuck flag; the refetch is what
    // clears the flag.
    expect(screen.getByText("release/1.0")).toBeTruthy();
    expect(screen.queryByText(loadingLabel)).toBeNull();
    expect(branchListTypes()).toContain("lore/branchList/pending");

    // Re-streams what the repo already had, so the END prune cannot be what
    // makes a branch visible or invisible here.
    await streamBranchList(api, branchListRequestId(), repositoryId, [
      localBranch("branch-main", "main"),
      localBranch("branch-release", "release/1.0"),
    ]);

    expect(store.getState().branches.list[repositoryId].isListingBranches).toBe(
      false
    );
    expect(screen.getByText("release/1.0")).toBeTruthy();
  });

  it("withholds the partial list an aborted first fetch left behind, and refetches on reopen", async () => {
    repoCounter += 1;
    const repositoryId = `repo-aborted-${repoCounter}`;
    const repositoryPath = `/repos/aborted-${repoCounter}`;
    mockApi();
    const { store, branchListTypes, branchListRequestId } = makeStore();
    act(() => {
      store.dispatch(statusRead(repositoryId, repositoryPath));
    });
    const pendings = () =>
      branchListTypes().filter((type) => type === "lore/branchList/pending")
        .length;

    renderSwitcher(store);
    openPopover();
    expect(pendings()).toBe(2);

    await streamPartialThenAbort(
      store,
      branchListRequestId(),
      repositoryId,
      repositoryPath,
      [localBranch("branch-partial", "partial/only")]
    );
    expect(store.getState().branches.list[repositoryId]).toMatchObject({
      isListingBranches: false,
      local: { "branch-partial": expect.anything() },
    });
    expect(
      store.getState().branches.list[repositoryId].hasCompletedBranchList
    ).toBeUndefined();

    expect(screen.queryByText("partial/only")).toBeNull();
    expect(screen.queryByText(loadingLabel)).toBeNull();
    expect(screen.getByText(i18n.t("noResults"))).toBeTruthy();

    // The open popover adds the filter chips as more buttons.
    act(() => {
      screen.getAllByRole("button")[0].click();
    });
    openPopover();

    expect(pendings()).toBe(4);
    expect(screen.getByText(loadingLabel)).toBeTruthy();
    expect(screen.queryByText("partial/only")).toBeNull();
  });
});

// BEGIN and part of the entries, then the cancel a repository switch issues;
// the cancelled stream never sends END, so the stored list is partial.
const streamPartialThenAbort = async (
  store: ReturnType<typeof makeStore>["store"],
  commandId: string,
  repositoryId: string,
  repositoryPath: string,
  branches: LoreBranchListEntryEventData[]
) => {
  const metadata = { repositoryId };
  await act(async () => {
    store.dispatch(
      loreBranchListBegin({
        commandId,
        metadata,
        event: {
          tag: LoreEventTag.BRANCH_LIST_BEGIN,
          data: { location: LoreBranchLocation.LOCAL },
        },
      } as unknown as Parameters<typeof loreBranchListBegin>[0])
    );
    store.dispatch(
      loreBranchListEntries({
        commandId,
        metadata,
        events: branches.map((data) => ({
          tag: LoreEventTag.BRANCH_LIST_ENTRY,
          data,
        })),
      } as unknown as Parameters<typeof loreBranchListEntries>[0])
    );
    cancelReads("branchList", (read) => read.repositoryPath === repositoryPath);
    // Entry batches notify subscribers a frame later; the rejection settles
    // after the queue's microtasks.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};
