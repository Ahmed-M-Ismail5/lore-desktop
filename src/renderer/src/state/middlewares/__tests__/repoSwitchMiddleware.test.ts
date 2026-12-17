// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { describe, expect, it, vi } from "vitest";

import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { resetFilesTree } from "../../slices/filesTreeSlice";
import { repoSwitchMiddleware } from "../repoSwitchMiddleware";

const PATH_A = "/repos/a";
const PATH_B = "/repos/b";

function setup(pathname: string, lastHash: string | null) {
  const dispatch = vi.fn();
  const state = {
    repositories: {
      lastLoadedRepositoryHash: lastHash,
      list: {
        [hashRepositoryPath(PATH_B)]: {
          id: "repo-b",
          statusRevision: { branchName: "main" },
        },
      },
    },
    router: { location: { pathname } },
  };
  const next = vi.fn(() => {
    state.repositories.lastLoadedRepositoryHash = hashRepositoryPath(PATH_B);
  });
  const invoke = repoSwitchMiddleware({
    dispatch,
    getState: () => state,
  } as never)(next);
  const fulfilled = loreLoadRepository.fulfilled(
    { repositoryPath: PATH_B } as never,
    "req",
    { path: PATH_B } as never
  );
  return { dispatch, invoke, fulfilled };
}

describe("repoSwitchMiddleware file selection", () => {
  it("resets the tree and leaves a previewed file's route on repo switch", () => {
    const { dispatch, invoke, fulfilled } = setup(
      "/repository/repo-a/files-browser/tree/main/image.png",
      hashRepositoryPath(PATH_A)
    );
    invoke(fulfilled);
    const types = dispatch.mock.calls.map(([a]) => a.type);
    expect(types).toContain(resetFilesTree.type);
    const nav = dispatch.mock.calls
      .map(([a]) => a)
      .find((a) => a.type.includes("CALL_HISTORY_METHOD"));
    expect(nav.payload.args[0]).toBe(buildFileBrowserUrl("repo-b", "main"));
  });

  it("navigates to the new root exactly once when opening a nested repository", () => {
    const { dispatch, invoke, fulfilled } = setup(
      "/repository/repo-a/files-browser/tree/main/nested",
      hashRepositoryPath(PATH_A)
    );
    invoke(fulfilled);
    const navs = dispatch.mock.calls
      .map(([a]) => a)
      .filter((a) => a.type.includes("CALL_HISTORY_METHOD"));
    expect(navs).toHaveLength(1);
    expect(navs[0].payload.args[0]).toBe(buildFileBrowserUrl("repo-b", "main"));
  });

  it("does not navigate when outside a repository route", () => {
    const { dispatch, invoke, fulfilled } = setup(
      "/repositories/local",
      hashRepositoryPath(PATH_A)
    );
    invoke(fulfilled);
    expect(
      dispatch.mock.calls.some(([a]) => a.type.includes("CALL_HISTORY_METHOD"))
    ).toBe(false);
  });

  it("does nothing when reloading the same repository", () => {
    const { dispatch, invoke, fulfilled } = setup(
      "/repository/repo-b/files-browser/tree/main/image.png",
      hashRepositoryPath(PATH_B)
    );
    invoke(fulfilled);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
