// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addRepositoryViewPath } from "./addRepositoryViewPath";

import type { RootState } from "../store";

const REPOSITORY_PATH = "/repos/fortnite";

const applyRepositoryViewMock = vi.fn();
const unwrapMock = vi.fn();

// Mirrors the real createAsyncThunk shape: dispatching the returned thunk
// function yields a Promise, and `.unwrap` lives on THAT promise.
vi.mock("./applyRepositoryView", () => ({
  applyRepositoryView: (args: unknown) => () => {
    applyRepositoryViewMock(args);
    const promise = Promise.resolve({
      type: "fulfilled",
    }) as Promise<unknown> & { unwrap: () => Promise<void> };
    promise.unwrap = unwrapMock;
    return promise;
  },
}));

function stateWith(
  repositoryId: string,
  outOfViewPaths: string[],
  view?: {
    kind: "whole" | "named" | "custom";
    name: string | null;
    rules: string[];
  },
  // Defaults to none staged, so every pre-existing test keeps exercising the
  // apply path without opting in to the staged-sync pre-check.
  statusFiles: { path: string; flagStaged?: boolean }[] = []
): RootState {
  return {
    repositories: {
      list: {
        "hash-1": { id: repositoryId, outOfViewPaths, statusFiles },
      },
      lastLoadedRepositoryHash: "hash-1",
    },
    // repositoryViewSelector is keyed by the repository's hashed local
    // path, not its id — two clones can share an id but never this hash.
    repositoryView: {
      byRepositoryPath: view
        ? { [hashRepositoryPath(REPOSITORY_PATH)]: view }
        : {},
    },
    // Read by lastLoadedRepositoryStagingCountSelector's own inputs
    // (selectLastLoadedRepositoryStatusFileIndexes) regardless of whether
    // anything is staged.
    submitFlow: {
      conflictResolutions: {},
      blockConflictResolutions: {},
      optimisticStaging: {},
    },
  } as unknown as RootState;
}

function dispatchThatRunsThunks() {
  const dispatch = vi.fn((thunkOrAction: unknown) => {
    if (typeof thunkOrAction === "function") {
      return (thunkOrAction as (...a: unknown[]) => unknown)(
        dispatch,
        () => getStateRef,
        undefined
      );
    }
    return thunkOrAction;
  });
  return dispatch;
}

let getStateRef: RootState;

beforeEach(() => {
  applyRepositoryViewMock.mockReset();
  unwrapMock.mockReset();
  unwrapMock.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("addRepositoryViewPath", () => {
  it("applies a widened view built from outOfViewPaths when no view is recorded yet", async () => {
    getStateRef = stateWith("repo-1", ["Plugins"]);
    const dispatch = dispatchThatRunsThunks();

    const action = await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Plugins",
    })(dispatch, () => getStateRef, undefined);

    expect(addRepositoryViewPath.fulfilled.match(action)).toBe(true);
    expect(applyRepositoryViewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryPath: "/repos/fortnite",
        repositoryId: "repo-1",
        view: expect.objectContaining({ kind: "custom", rules: [] }),
      })
    );
  });

  it("widens the recorded view's own rules rather than outOfViewPaths once a view has been applied", async () => {
    getStateRef = stateWith("repo-1", ["Engine", "Source"], {
      kind: "custom",
      name: null,
      rules: ["/Engine", "/Source"],
    });
    const dispatch = dispatchThatRunsThunks();

    await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Engine",
    })(dispatch, () => getStateRef, undefined);

    expect(applyRepositoryViewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        view: expect.objectContaining({ rules: ["/Source"] }),
      })
    );
  });

  // A --view clone: the view file lists folders with nothing on disk, so
  // outOfViewPaths can't; rebuilding from it alone would drop "/Art" too.
  it("widens the repository's view file when no view is recorded, keeping exclusions outOfViewPaths can't see", async () => {
    getStateRef = stateWith("repo-1", []);
    (
      getStateRef.repositories.list["hash-1"] as { activeViewRules?: string[] }
    ).activeViewRules = ["/Audio", "/Art"];
    const dispatch = dispatchThatRunsThunks();

    await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Audio",
    })(dispatch, () => getStateRef, undefined);

    expect(applyRepositoryViewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        view: expect.objectContaining({ rules: ["/Art"] }),
      })
    );
  });

  it("widens the view file rather than a saved record it no longer matches", async () => {
    getStateRef = stateWith("repo-1", [], {
      kind: "named",
      name: "art.view",
      rules: ["/Engine"],
    });
    (
      getStateRef.repositories.list["hash-1"] as { activeViewRules?: string[] }
    ).activeViewRules = ["/Audio", "/Art"];
    const dispatch = dispatchThatRunsThunks();

    await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Audio",
    })(dispatch, () => getStateRef, undefined);

    expect(applyRepositoryViewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        view: expect.objectContaining({ rules: ["/Art"] }),
      })
    );
  });

  it("returns unrepresentable without applying anything for free-text rules", async () => {
    getStateRef = stateWith("repo-1", [], {
      kind: "named",
      name: "LoreViews/art.view",
      rules: ["/Plugins", "**"],
    });
    const dispatch = dispatchThatRunsThunks();

    const action = await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Plugins",
    })(dispatch, () => getStateRef, undefined);

    expect(addRepositoryViewPath.fulfilled.match(action)).toBe(true);
    if (addRepositoryViewPath.fulfilled.match(action)) {
      expect(action.payload).toEqual({ unrepresentable: true });
    }
    expect(applyRepositoryViewMock).not.toHaveBeenCalled();
  });

  it("blocks up front with the friendly staged-sync message when the repository has staged changes, without attempting the sync", async () => {
    getStateRef = stateWith("repo-1", ["Plugins"], undefined, [
      { path: "src/other.ts", flagStaged: true },
    ]);
    const dispatch = dispatchThatRunsThunks();

    const action = await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Plugins",
    })(dispatch, () => getStateRef, undefined);

    expect(addRepositoryViewPath.rejected.match(action)).toBe(true);
    expect(applyRepositoryViewMock).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alertBannersSlice/addAlertBanner",
        payload: expect.objectContaining({
          status: "warning",
          message:
            "Unable to sync when there is a staged state. Commit or unstage your changes before syncing to a revision.",
        }),
      })
    );
  });

  it("surfaces Lore's own refusal text in the error banner when applying the widened view fails", async () => {
    unwrapMock.mockRejectedValueOnce(
      new Error("Local modifications prevent synchronization")
    );
    getStateRef = stateWith("repo-1", ["Plugins"]);
    const dispatch = dispatchThatRunsThunks();

    const action = await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Plugins",
    })(dispatch, () => getStateRef, undefined);

    expect(addRepositoryViewPath.rejected.match(action)).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alertBannersSlice/addAlertBanner",
        payload: expect.objectContaining({
          status: "critical",
          message: expect.stringContaining(
            "Local modifications prevent synchronization"
          ),
        }),
      })
    );
  });

  // Not every rejection carries a readable .message (e.g. a thrown plain
  // object) — must not crash and must fall back to the generic banner
  // rather than showing "undefined".
  it("falls back to the generic error banner when the rejection carries no message", async () => {
    unwrapMock.mockRejectedValueOnce({});
    getStateRef = stateWith("repo-1", ["Plugins"]);
    const dispatch = dispatchThatRunsThunks();

    await addRepositoryViewPath({
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      path: "Plugins",
    })(dispatch, () => getStateRef, undefined);

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alertBannersSlice/addAlertBanner",
        payload: expect.objectContaining({
          status: "critical",
          message: "Couldn't add that path to the repository view",
        }),
      })
    );
  });
});
