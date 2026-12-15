// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore } from "@reduxjs/toolkit";
import { getBranchRevisions } from "@renderer/state/slices/revisionShards";
import { describe, expect, it } from "vitest";

import branchesReducer from "../../slices/branchesSlice";
import repositoriesReducer from "../../slices/repositoriesSlice";
import revisionsReducer, {
  loreRevisionHistoryEntries,
  MAX_REVISION_BRANCHES_PER_REPOSITORY,
} from "../../slices/revisionsSlice";
import { repositoryStatePruneMiddleware } from "../repositoryStatePruneMiddleware";

describe("repositoryStatePruneMiddleware with the real reducers", () => {
  it("keeps the current branch's bucket and tracks it as active past the cap", () => {
    const store = configureStore({
      reducer: {
        repositories: repositoriesReducer,
        branches: branchesReducer,
        revisions: revisionsReducer,
      },
      preloadedState: {
        repositories: {
          list: { k1: { id: "repo-1" } },
          lastLoadedRepositoryHash: "k1",
        },
        branches: {
          ...branchesReducer(undefined, { type: "init" }),
          selectedBranchId: "current",
        },
      } as never,
      middleware: (getDefault) =>
        getDefault({
          serializableCheck: false,
          immutableCheck: false,
        }).concat(repositoryStatePruneMiddleware),
    });
    const write = (branches: string[]) =>
      store.dispatch(
        loreRevisionHistoryEntries({
          entries: branches.map((branch) => ({
            event: { revision: `${branch}-rev` } as never,
            metadata: { repositoryId: "repo-1", branch } as never,
          })),
        })
      );

    write(["current"]);
    expect(store.getState().revisions.activeRevisionsBranch).toEqual({
      repositoryId: "repo-1",
      branchId: "current",
    });
    for (let i = 0; i <= MAX_REVISION_BRANCHES_PER_REPOSITORY; i++) {
      write([`other-${i}`]);
    }

    const { revisions } = store.getState();
    expect(
      getBranchRevisions(revisions.list["repo-1"], "current")
    ).toBeDefined();
    expect(
      getBranchRevisions(revisions.list["repo-1"], "other-0")
    ).toBeUndefined();
    expect(revisions.activeRevisionsBranch).toEqual({
      repositoryId: "repo-1",
      branchId: "current",
    });
  });
});
