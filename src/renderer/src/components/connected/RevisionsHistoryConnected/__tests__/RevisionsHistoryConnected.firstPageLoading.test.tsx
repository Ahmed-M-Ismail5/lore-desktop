// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { configureStore, createAsyncThunk } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionHistory } from "@renderer/state/actions/loreRevisionHistory";
import branchesReducer, {
  initialState as branchesInitialState,
} from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import globalReducer from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer, {
  selectRevisionsBranch,
} from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import usersReducer from "@renderer/state/slices/usersSlice";
import i18n from "@renderer/utils/i18n";
import { render, screen, within } from "@testing-library/react";
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("virtua", () => ({
  Virtualizer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@renderer/components/RevisionHistoryItem", () => ({
  RevisionHistoryItem: () => null,
}));

const pendingReads = vi.hoisted(
  () =>
    [] as Array<{
      branch: string;
      local: boolean;
      resolve: () => void;
      reject: (error: Error) => void;
    }>
);

vi.mock("@renderer/state/actions/loreRevisionHistory", () => ({
  loreRevisionHistory: createAsyncThunk(
    "lore/revisionHistory",
    (arg: { branch: string; globalArgs: { local?: boolean } }) =>
      new Promise<{ stoppedAtCache: boolean }>((resolve, reject) => {
        pendingReads.push({
          branch: arg.branch,
          local: !!arg.globalArgs.local,
          resolve: () => resolve({ stoppedAtCache: false }),
          reject,
        });
      })
  ),
}));

const { RevisionsHistoryConnected } =
  await import("../RevisionsHistoryConnected");

const REPO_PATH = "/repos/switching";
const REPO_ID = "repo-switching";
const OLD_BRANCH = "branch-old";
const OTHER_BRANCH = "branch-other";

const statusRead = () =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "switching",
      statusRevision: {
        repository: REPO_ID,
        branch: OLD_BRANCH,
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
    { path: REPO_PATH }
  );

const makeStore = (extraBranches: Record<string, unknown> = {}) =>
  configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    preloadedState: {
      branches: {
        ...branchesInitialState,
        list: {
          [REPO_ID]: {
            local: {
              ...extraBranches,
              [OLD_BRANCH]: { id: OLD_BRANCH, name: "main" },
              [OTHER_BRANCH]: { id: OTHER_BRANCH, name: "other" },
            },
            remote: {},
          },
        },
      },
    } as never,
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => next(action)
      ),
  });

const renderList = (store: ReturnType<typeof makeStore>) =>
  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <RevisionsHistoryConnected />
      </Provider>
    </I18nextProvider>
  );

describe("RevisionsHistoryConnected first-page loading", () => {
  it("shows the loading row as soon as the first page is requested", () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead());
    });
    renderList(store);

    expect(screen.getByRole("status").textContent).toBe("Loading revisions…");
    expect(
      within(screen.getByRole("status")).getByRole("progressbar", {
        name: "Loading revisions…",
      })
    ).toBeTruthy();
    expect(
      store.getState().revisions.pendingFirstPageReads[
        `${REPO_ID}:${OLD_BRANCH}`
      ]
    ).toBeGreaterThan(0);
  });

  it("does not wait for a 12,000-branch list before showing it", () => {
    const local: Record<string, unknown> = {};
    for (let i = 0; i < 12_000; i++) {
      local[`b${i}`] = { id: `b${i}`, name: `branch-${i}` };
    }
    local[OLD_BRANCH] = { id: OLD_BRANCH, name: "main" };
    const store = makeStore(local);
    act(() => {
      store.dispatch(statusRead());
    });
    const started = performance.now();
    renderList(store);
    expect(screen.getByRole("status").textContent).toBe("Loading revisions…");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

const readOf = (branch: string, local: boolean) => {
  const read = pendingReads.find(
    (r) => r.branch === branch && r.local === local
  );
  if (!read) throw new Error(`no read for ${branch}`);
  return read;
};

const loadingRow = () => screen.queryByRole("status");

const settle = async (fn: () => void) => {
  await act(async () => {
    fn();
  });
};

describe("RevisionsHistoryConnected first-page loading lifecycle", () => {
  beforeEach(() => {
    pendingReads.length = 0;
  });

  const mount = () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead());
    });
    renderList(store);
    return store;
  };

  it("clears after local then remote settle", async () => {
    mount();
    await settle(() => readOf(OLD_BRANCH, true).resolve());
    expect(loadingRow()?.textContent).toBe("Loading revisions…");
    await settle(() => readOf(OLD_BRANCH, false).resolve());
    expect(loadingRow()).toBeNull();
  });

  it("clears after remote then local settle", async () => {
    mount();
    await settle(() => readOf(OLD_BRANCH, false).resolve());
    expect(loadingRow()?.textContent).toBe("Loading revisions…");
    await settle(() => readOf(OLD_BRANCH, true).resolve());
    expect(loadingRow()).toBeNull();
  });

  it("clears when both reads are rejected", async () => {
    const store = mount();
    await settle(() => readOf(OLD_BRANCH, true).reject(new Error("boom")));
    await settle(() => readOf(OLD_BRANCH, false).reject(new Error("boom")));
    expect(loadingRow()).toBeNull();
    expect(store.getState().revisions.pendingFirstPageReads).toEqual({});
  });

  it("clears when both reads are cancelled", async () => {
    mount();
    const abort = () =>
      Object.assign(new Error("Aborted"), { name: "AbortError" });
    await settle(() => readOf(OLD_BRANCH, true).reject(abort()));
    await settle(() => readOf(OLD_BRANCH, false).reject(abort()));
    expect(loadingRow()).toBeNull();
  });

  it("shows no loading row after an empty successful result", async () => {
    const store = mount();
    await settle(() => readOf(OLD_BRANCH, true).resolve());
    await settle(() => readOf(OLD_BRANCH, false).resolve());
    expect(loadingRow()).toBeNull();
    expect(store.getState().revisions.pendingFirstPageReads).toEqual({});
  });

  it("does not keep the new branch loading while the previous branch is pending", async () => {
    const store = mount();
    await settle(() => {
      store.dispatch(selectRevisionsBranch(OTHER_BRANCH));
    });
    expect(loadingRow()?.textContent).toBe("Loading revisions…");
    await settle(() => readOf(OTHER_BRANCH, true).reject(new Error("boom")));
    await settle(() => readOf(OTHER_BRANCH, false).reject(new Error("boom")));
    expect(loadingRow()).toBeNull();
    expect(
      store.getState().revisions.pendingFirstPageReads[
        `${REPO_ID}:${OLD_BRANCH}`
      ]
    ).toBe(2);
  });
});

describe("revisionsSlice first-page read counter", () => {
  const arg = (extra: object = {}) => ({
    repositoryId: REPO_ID,
    path: REPO_PATH,
    surface: "revisionsPage" as const,
    branch: OLD_BRANCH,
    ...extra,
  });

  const key = `${REPO_ID}:${OLD_BRANCH}`;

  it("counts only revisions-page reads without a paging cursor and never goes negative", () => {
    let state = revisionsReducer(undefined, { type: "init" });
    const pending = (a: object, id: string) =>
      loreRevisionHistory.pending(id, a as never);
    state = revisionsReducer(state, pending(arg(), "a"));
    state = revisionsReducer(state, pending(arg({ fromRevision: "x" }), "b"));
    state = revisionsReducer(
      state,
      pending({ ...arg(), surface: undefined }, "c")
    );
    expect(state.pendingFirstPageReads).toEqual({ [key]: 1 });

    state = revisionsReducer(
      state,
      loreRevisionHistory.fulfilled(
        { stoppedAtCache: false },
        "a",
        arg() as never
      )
    );
    expect(state.pendingFirstPageReads).toEqual({});
    state = revisionsReducer(
      state,
      loreRevisionHistory.rejected(new Error("x"), "a", arg() as never)
    );
    expect(state.pendingFirstPageReads).toEqual({});
  });
  it("keys the counter per repository for the same branch id", () => {
    const pending = (a: object, id: string) =>
      loreRevisionHistory.pending(id, a as never);
    const otherKey = `other-repo:${OLD_BRANCH}`;
    let state = revisionsReducer(undefined, { type: "init" });
    state = revisionsReducer(state, pending(arg(), "a"));
    state = revisionsReducer(
      state,
      pending(arg({ repositoryId: "other-repo" }), "b")
    );
    expect(state.pendingFirstPageReads).toEqual({ [key]: 1, [otherKey]: 1 });

    state = revisionsReducer(
      state,
      loreRevisionHistory.fulfilled(
        { stoppedAtCache: false },
        "a",
        arg() as never
      )
    );
    expect(state.pendingFirstPageReads).toEqual({ [otherKey]: 1 });
  });

  it("prefers branchKey over branch for the counter key", () => {
    const withKey = arg({ branch: "storage-branch", branchKey: OTHER_BRANCH });
    let state = revisionsReducer(
      undefined,
      loreRevisionHistory.pending("a", withKey as never)
    );
    expect(state.pendingFirstPageReads).toEqual({
      [`${REPO_ID}:${OTHER_BRANCH}`]: 1,
    });
    state = revisionsReducer(
      state,
      loreRevisionHistory.rejected(new Error("x"), "a", withKey as never)
    );
    expect(state.pendingFirstPageReads).toEqual({});
  });
});
