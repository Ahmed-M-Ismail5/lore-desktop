// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import reducer, { type IInitialStateType } from "./branchesSlice";
import { loreBranchInfoRefresh } from "../actions/loreBranchInfoRefresh";

import type { LoreBranchInfoEventData } from "@lore-vcs/sdk/types/events";

const arg = { repositoryId: "repo-1", path: "/repo", branch: "main" };

function stateWithLocal(entry: Record<string, unknown>): IInitialStateType {
  const initial = reducer(undefined, { type: "init" });
  return {
    ...initial,
    list: {
      "repo-1": {
        local: { [entry.id as string]: entry },
        remote: {},
        isListingBranches: false,
      },
    } as unknown as IInitialStateType["list"],
  };
}

const info = (overrides: Record<string, unknown>) =>
  ({
    id: "b1",
    name: "main",
    category: "",
    latest: "new-tip",
    creator: "u",
    created: 1,
    stack: [],
    ...overrides,
  }) as unknown as LoreBranchInfoEventData;

describe("branchesSlice loreBranchInfoRefresh", () => {
  it("moves the listed branch's tip and keeps its listing-only fields", () => {
    const before = stateWithLocal({
      id: "b1",
      name: "main",
      latest: "old-tip",
      isCurrent: true,
      location: 0,
      archived: false,
    });

    const after = reducer(
      before,
      loreBranchInfoRefresh.fulfilled(info({}), "req", arg)
    );

    expect(after.list["repo-1"].local.b1).toMatchObject({
      latest: "new-tip",
      isCurrent: true,
      location: 0,
    });
  });

  it("leaves the state alone when nothing changed", () => {
    const before = stateWithLocal({
      id: "b1",
      name: "main",
      category: "",
      latest: "new-tip",
      creator: "u",
      created: 1,
      stack: [],
      isCurrent: true,
    });

    const after = reducer(
      before,
      loreBranchInfoRefresh.fulfilled(info({}), "req", arg)
    );

    expect(after.list["repo-1"].local.b1).toBe(before.list["repo-1"].local.b1);
  });

  it("does not add a branch the listing has not reported", () => {
    const before = stateWithLocal({ id: "other", name: "other" });

    const after = reducer(
      before,
      loreBranchInfoRefresh.fulfilled(info({}), "req", arg)
    );

    expect(Object.keys(after.list["repo-1"].local)).toEqual(["other"]);
  });

  it("ignores an empty result", () => {
    const before = stateWithLocal({ id: "b1", name: "main" });
    const after = reducer(
      before,
      loreBranchInfoRefresh.fulfilled(null, "req", arg)
    );
    expect(after).toBe(before);
  });
});
