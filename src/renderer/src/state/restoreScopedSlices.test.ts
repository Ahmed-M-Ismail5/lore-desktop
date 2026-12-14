// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { combineReducers } from "@reduxjs/toolkit";
import { describe, expect, it } from "vitest";

import { restoreScopedSlices } from "./restoreScopedSlices";
import pendingViewApplyReducer from "./slices/pendingViewApplySlice";
import repositoriesReducer from "./slices/repositoriesSlice";
import repositoryViewReducer from "./slices/repositoryViewSlice";

import type { RootState } from "./store";

const combined = combineReducers({
  repositories: repositoriesReducer,
  repositoryView: repositoryViewReducer,
  pendingViewApply: pendingViewApplyReducer,
});
const defaults = combined(undefined, { type: "@@INIT" });

const viewOf = (rules: string[]) => ({ kind: "custom", name: null, rules });

const live = {
  ...defaults,
  repositories: { ...defaults.repositories, lastLoadedRepositoryHash: "hb" },
  repositoryView: {
    byRepositoryPath: { hb: viewOf(["/b"]), ha: viewOf(["/stale"]) },
  },
  pendingViewApply: {
    pending: {
      repositoryPath: "/repos/b",
      repositoryId: "b",
      view: viewOf(["/b"]),
    },
  },
};

const restore = (slices: Record<string, unknown>) =>
  restoreScopedSlices(
    live as unknown as RootState,
    slices,
    defaults as unknown as RootState
  ) as unknown as typeof live;

describe("restoreScopedSlices", () => {
  it("replaces the view and pending apply with the repository's saved ones", () => {
    const saved = {
      repositoryView: { byRepositoryPath: { ha: viewOf(["/a"]) } },
      pendingViewApply: {
        pending: {
          repositoryPath: "/repos/a",
          repositoryId: "a",
          view: viewOf(["/a"]),
        },
      },
    };

    const next = restore(saved);

    // Replaced, not merged: merging would keep hb and concatenate ha's rules.
    expect(next.repositoryView).toEqual(saved.repositoryView);
    expect(next.pendingViewApply).toEqual(saved.pendingViewApply);
  });

  it("clears a live pending apply the repository has none for", () => {
    expect(
      restore({ pendingViewApply: { pending: null } }).pendingViewApply
    ).toEqual({
      pending: null,
    });
  });

  it("keeps slices the repository has no saved copy of, and never the repository list", () => {
    const next = restore({
      repositories: { lastLoadedRepositoryHash: "ha" },
      repositoryView: "not a slice",
    });

    expect(next.repositoryView).toBe(live.repositoryView);
    expect(next.pendingViewApply).toBe(live.pendingViewApply);
    expect(next.repositories).toBe(live.repositories);
  });
});
