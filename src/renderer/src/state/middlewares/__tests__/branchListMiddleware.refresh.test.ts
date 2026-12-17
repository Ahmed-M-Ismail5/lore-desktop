// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// A commit or merge re-reads only the current branch; only sync relists the
// remote; concurrent refreshes of one repository share a listing.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchInfoRefresh } from "../../actions/loreBranchInfoRefresh";
import { loreBranchList } from "../../actions/loreBranchList";
import { loreBranchMerge } from "../../actions/loreBranchMerge";
import { loreBranchPush } from "../../actions/loreBranchPush";
import { loreBranchSwitch } from "../../actions/loreBranchSwitch";
import { loreRevisionCommit } from "../../actions/loreRevisionCommit";
import { repositoryRouteExited } from "../../actions/repositoryRouteExited";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import { getRepositoryEntryKey } from "../../slices/repositoriesSlice";
import { branchListMiddleware } from "../branchListMiddleware";
import { forgetInFlightListings } from "../branchListRefreshRules";

import type * as LoreBranchInfoRefreshModule from "../../actions/loreBranchInfoRefresh";
import type * as LoreBranchListModule from "../../actions/loreBranchList";
import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI } from "@reduxjs/toolkit";

vi.mock("../../actions/loreBranchList", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreBranchListModule>();
  return {
    ...actual,
    loreBranchList: Object.assign(
      vi.fn((arg) => ({ type: "lore/branchList/mock", arg })),
      actual.loreBranchList
    ),
  };
});

vi.mock("../../actions/loreBranchInfoRefresh", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreBranchInfoRefreshModule>();
  return {
    ...actual,
    loreBranchInfoRefresh: Object.assign(
      vi.fn((arg) => ({ type: "lore/branchInfoRefresh/mock", arg })),
      actual.loreBranchInfoRefresh
    ),
  };
});

vi.mock("../../actions/loreBranchListArchived", () => ({
  loreBranchListArchived: vi.fn((arg) => ({ type: "archived/mock", arg })),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => {
  const lastLoadedRepositorySelector = vi.fn();
  return {
    lastLoadedRepositorySelector,
    lastLoadedRepositoryIdSelector: (state: unknown) =>
      lastLoadedRepositorySelector(state)?.id,
  };
});

const repo = {
  id: "repo-1",
  repositoryPath: "/repo",
  statusRevision: { branch: "main" },
} as unknown as SliceRepository;

const REMOTE_ON = { local: true, remote: true, archived: false };

function setup(withCurrentBranch: boolean) {
  const state = {
    repositories: { list: { [getRepositoryEntryKey(repo)]: repo } },
    global: { branchFilter: REMOTE_ON },
    branches: {
      list: {
        "repo-1": {
          local: withCurrentBranch
            ? { b1: { id: "b1", name: "main", isCurrent: true } }
            : {},
          remote: {},
        },
      },
    },
  } as unknown as RootState;
  const getState = () => state;
  const dispatch: ReturnType<typeof vi.fn> = vi.fn((action: unknown) =>
    typeof action === "function" ? action(dispatch, getState) : action
  );
  vi.mocked(lastLoadedRepositorySelector).mockReturnValue(repo);
  return {
    dispatch,
    storeApi: { getState, dispatch } as unknown as MiddlewareAPI<
      AppDispatch,
      RootState
    >,
  };
}

const commit = () =>
  loreRevisionCommit.fulfilled(undefined, "req-c", {
    repositoryId: "repo-1",
    repositoryPath: "/repo",
    message: "m",
  });

describe("branchListMiddleware single-branch refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts no refresh after the repository route has exited", () => {
    const { storeApi } = setup(true);
    const run = branchListMiddleware(storeApi)(vi.fn());

    run(repositoryRouteExited());
    run(commit());
    run(
      loreBranchPush.fulfilled(undefined, "req-p", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
      } as never)
    );

    expect(loreBranchInfoRefresh).not.toHaveBeenCalled();
    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("reads only the current branch after a commit", () => {
    const { storeApi } = setup(true);
    vi.mocked(loreBranchInfoRefresh).mockImplementation(
      () =>
        Promise.resolve({
          type: loreBranchInfoRefresh.fulfilled.type,
          payload: { id: "b1" },
        }) as never
    );

    branchListMiddleware(storeApi)(vi.fn())(commit());

    expect(loreBranchInfoRefresh).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      branch: "main",
      operation: "op-1",
    });
    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("reads only the current branch after a merge", () => {
    const { storeApi } = setup(true);

    branchListMiddleware(storeApi)(vi.fn())(
      loreBranchMerge.fulfilled(undefined, "req-m", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
        branch: "feature",
        message: "m",
      } as never)
    );

    expect(loreBranchInfoRefresh).toHaveBeenCalledTimes(1);
    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("relists local when the branch read fails", async () => {
    const { storeApi } = setup(true);
    vi.mocked(loreBranchInfoRefresh).mockImplementation(
      () =>
        Promise.resolve({
          type: loreBranchInfoRefresh.rejected.type,
          error: { message: "x" },
        }) as never
    );

    branchListMiddleware(storeApi)(vi.fn())(commit());
    await vi.waitFor(() => expect(loreBranchList).toHaveBeenCalled());

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  it("relists local when the current branch is not listed yet", () => {
    const { storeApi } = setup(false);

    branchListMiddleware(storeApi)(vi.fn())(commit());

    expect(loreBranchInfoRefresh).not.toHaveBeenCalled();
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
  });

  it("relists remote once a switch that cancelled it settles", () => {
    const { storeApi } = setup(true);
    const run = branchListMiddleware(storeApi)(vi.fn());
    const arg = {
      repositoryId: "repo-1",
      repositoryPath: "/repo",
      branch: "other",
    };

    run(loreBranchSwitch.pending("req-s", arg));
    run({
      type: loreBranchList.rejected.type,
      error: { name: "AbortError" },
      meta: { arg: { path: "/repo", location: "remote" } },
    });
    expect(loreBranchList).not.toHaveBeenCalled();
    run(loreBranchSwitch.fulfilled(undefined, "req-s", arg));

    expect(loreBranchList).toHaveBeenCalledTimes(1);
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote", force: true })
    );
  });

  it("does not relist remote after a switch that cancelled nothing", () => {
    const { storeApi } = setup(true);
    const run = branchListMiddleware(storeApi)(vi.fn());
    const arg = {
      repositoryId: "repo-1",
      repositoryPath: "/repo",
      branch: "other",
    };

    run(loreBranchSwitch.pending("req-s", arg));
    run(loreBranchSwitch.fulfilled(undefined, "req-s", arg));

    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("relists only local after a push", () => {
    const { storeApi } = setup(true);

    branchListMiddleware(storeApi)(vi.fn())(
      loreBranchPush.fulfilled(undefined, "req-p", {
        repositoryPath: "/repo",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  it("gives a refresh landing mid-listing one follow-up listing, shared by later ones", async () => {
    const { storeApi } = setup(false);
    const finishers: Array<(value: unknown) => void> = [];
    vi.mocked(loreBranchList).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishers.push(resolve);
        }) as never
    );
    const handler = branchListMiddleware(storeApi)(vi.fn());

    handler(commit());
    handler(commit());
    handler(commit());
    expect(loreBranchList).toHaveBeenCalledTimes(1);

    finishers[0]({});
    await vi.waitFor(() => expect(loreBranchList).toHaveBeenCalledTimes(2));
    finishers[1]({});
    await Promise.resolve();
    await Promise.resolve();
    expect(loreBranchList).toHaveBeenCalledTimes(2);
  });

  it("drops a scheduled forced follow-up when the in-flight listing is forgotten", async () => {
    const { storeApi } = setup(false);
    const finishers: Array<(value: unknown) => void> = [];
    vi.mocked(loreBranchList).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishers.push(resolve);
        }) as never
    );
    const handler = branchListMiddleware(storeApi)(vi.fn());

    handler(commit());
    handler(commit());
    expect(loreBranchList).toHaveBeenCalledTimes(1);

    forgetInFlightListings("/repo", "local");
    finishers[0]({});
    await Promise.resolve();
    await Promise.resolve();
    expect(loreBranchList).toHaveBeenCalledTimes(1);
  });
});
