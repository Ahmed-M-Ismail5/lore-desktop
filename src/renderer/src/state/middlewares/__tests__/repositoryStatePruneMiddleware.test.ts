// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { shardBranchRevisions } from "@renderer/state/slices/revisionShards";
import { describe, expect, it, vi } from "vitest";

import { loreBranchList } from "../../actions/loreBranchList";
import {
  repositoryStateRemoved,
  revisionBucketsPruned,
} from "../../actions/repositoryState";
import { loreBranchListEntries } from "../../slices/branchesSlice";
import { removeRepository } from "../../slices/repositoriesSlice";
import { loreRevisionHistoryEntries } from "../../slices/revisionsSlice";
import { loreUserInfoEntry } from "../../slices/usersSlice";
import { repositoryStatePruneMiddleware } from "../repositoryStatePruneMiddleware";

import type { AppDispatch, RootState } from "../../store";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";

const withBaseState = (state: RootState) =>
  ({
    ...state,
    repositories: {
      list: {},
      lastLoadedRepositoryHash: null,
      ...state.repositories,
    },
    branches: { selectedBranchId: null, ...state.branches },
    revisions: {
      list: {},
      selectedRevisionsBranchId: null,
      activeRevisionsBranch: null,
      recency: {},
      ...state.revisions,
    },
  }) as RootState;

const run = (
  states: [RootState, RootState] | RootState,
  action: UnknownAction
) => {
  const [before, after] = (
    Array.isArray(states) ? states : [states, states]
  ).map(withBaseState);
  let calls = 0;
  const dispatch = vi.fn();
  const next = vi.fn();
  const storeApi = {
    dispatch,
    getState: () => (calls++ === 0 ? before : after),
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  repositoryStatePruneMiddleware(storeApi)(next)(action);
  return Object.assign(dispatch, { next });
};

const repositories = (entries: Record<string, { id: string }>) =>
  ({ repositories: { list: entries } }) as unknown as RootState;

describe("repositoryStatePruneMiddleware", () => {
  it("drops a repository's state when its last entry is removed", () => {
    const dispatch = run(
      [repositories({ k1: { id: "repo-1" } }), repositories({})],
      removeRepository("k1")
    );
    expect(dispatch).toHaveBeenCalledWith(
      repositoryStateRemoved({ repositoryId: "repo-1" })
    );
  });

  it("keeps it while another clone with the same id is listed", () => {
    const dispatch = run(
      [
        repositories({ k1: { id: "repo-1" }, k2: { id: "repo-1" } }),
        repositories({ k2: { id: "repo-1" } }),
      ],
      removeRepository("k1")
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  const branchState = (isListingBranches: boolean) =>
    ({
      branches: {
        list: {
          "repo-1": {
            local: { live: {} },
            remote: { remoteLive: {} },
            isListingBranches,
          },
        },
      },
      archivedBranches: { list: { "repo-1": { archived: {} } } },
      revisions: {
        selectedRevisionsBranchId: "selected",
        list: {
          "repo-1": shardBranchRevisions({
            live: {},
            remoteLive: {},
            archived: {},
            selected: {},
            gone: {},
          }),
        },
      },
    }) as unknown as RootState;

  const listed = loreBranchList.fulfilled(undefined, "req", {
    repositoryId: "repo-1",
    path: "/repo",
  });

  it("prunes revision histories of branches that are gone after a full listing", () => {
    const dispatch = run(branchState(false), listed);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const action = dispatch.mock.calls[0][0];
    expect(revisionBucketsPruned.match(action)).toBe(true);
    expect([...action.payload.keepBranchIds].sort()).toEqual(
      ["archived", "live", "remoteLive", "selected"].sort()
    );
  });

  it("does not prune while a listing is still running", () => {
    expect(run(branchState(true), listed)).not.toHaveBeenCalled();
  });

  it("does not prune before the archived list is loaded", () => {
    const state = { ...branchState(false), archivedBranches: { list: {} } };
    expect(run(state, listed)).not.toHaveBeenCalled();
  });

  it("keeps the current branch's history even when it is in no list", () => {
    const state = branchState(false);
    const dispatch = run(
      {
        ...state,
        branches: { ...state.branches, selectedBranchId: "current" },
      },
      listed
    );
    expect(dispatch.mock.calls[0][0].payload.keepBranchIds).toContain(
      "current"
    );
  });

  describe("late Lore events", () => {
    const listedRepo = repositories({ k1: { id: "repo-1" } });
    const metadata = (repositoryId: string) => ({ repositoryId }) as never;

    it("drops branch and user events for a repository no entry owns", () => {
      for (const action of [
        loreBranchListEntries({
          commandId: "c",
          events: [],
          metadata: metadata("gone"),
        }),
        loreUserInfoEntry({
          commandId: "c",
          event: {} as never,
          metadata: metadata("gone"),
        }),
      ]) {
        expect(run(listedRepo, action).next).not.toHaveBeenCalled();
      }
    });

    it("passes events for a listed repository through unchanged", () => {
      const action = loreUserInfoEntry({
        commandId: "c",
        event: {} as never,
        metadata: metadata("repo-1"),
      });
      expect(run(listedRepo, action).next).toHaveBeenCalledWith(action);
    });

    it("keeps only revision entries of listed repositories", () => {
      const entry = (repositoryId: string) => ({
        event: {} as never,
        metadata: metadata(repositoryId),
      });
      const { next } = run(
        listedRepo,
        loreRevisionHistoryEntries({
          entries: [entry("repo-1"), entry("gone")],
        })
      );
      expect(next.mock.calls[0][0].payload.entries).toEqual([entry("repo-1")]);

      const allGone = run(
        listedRepo,
        loreRevisionHistoryEntries({ entries: [entry("gone")] })
      );
      expect(allGone.next).not.toHaveBeenCalled();
    });
  });

  describe("selector release", () => {
    const mocks = vi.hoisted(() => ({ release: vi.fn() }));
    vi.mock("../../selectors/lastLoadedRepositoryRevisionsSelector", () => ({
      releaseEvictedRevisionSelectors: mocks.release,
    }));

    const entries = (branches: string[]) =>
      loreRevisionHistoryEntries({
        entries: branches.map((branch) => ({
          event: { revision: `${branch}-rev` } as never,
          metadata: { repositoryId: "repo-1", branch } as never,
        })),
      });
    const listedRepo = repositories({ k1: { id: "repo-1" } });
    const withRecency = (evictions: number | undefined) =>
      ({
        ...listedRepo,
        revisions: { recency: { "repo-1": { evictions } } },
      }) as unknown as RootState;

    const flush = (before: RootState, after: RootState) => {
      let written = false;
      const storeApi = {
        dispatch: vi.fn(),
        getState: () => withBaseState(written ? after : before),
      } as unknown as MiddlewareAPI<AppDispatch, RootState>;
      repositoryStatePruneMiddleware(storeApi)(() => {
        written = true;
      })(entries(["a"]));
    };

    it("skips the slot scan when a flush evicts nothing", () => {
      mocks.release.mockClear();
      flush(withRecency(1), withRecency(1));
      flush(withRecency(undefined), withRecency(undefined));
      expect(mocks.release).not.toHaveBeenCalled();
    });

    it("scans when a flush evicts a bucket", () => {
      mocks.release.mockClear();
      flush(withRecency(1), withRecency(2));
      expect(mocks.release).toHaveBeenCalledTimes(1);
    });

    it("scans after a prune or repository removal", () => {
      mocks.release.mockClear();
      run(
        branchState(false),
        revisionBucketsPruned({ repositoryId: "repo-1", keepBranchIds: [] })
      );
      run(listedRepo, repositoryStateRemoved({ repositoryId: "repo-1" }));
      expect(mocks.release).toHaveBeenCalledTimes(2);
    });
  });
});
