// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "@renderer/state/slices/repositoriesSlice";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositoryFileTreeSelector } from "../lastLoadedRepositoryFileTreeSelector";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { RootState } from "@renderer/state/store";
import type { FsNode } from "@shared/fs";

const REPO_PATH = "/repos/with-nested-repo";
const REVISION = "rev-local-1";

const makeStatusFile = (path: string): SliceRepository["statusFiles"][number] =>
  ({
    path,
    size: 1,
    action: LoreFileAction.MODIFY,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

// isExpandableNode alone returns false for a nested repository (a boundary,
// not a leaf) — the sort can't rely on it alone to split folders from files.
// Names are chosen so alphabetical luck can't mask a mis-bucketed node:
// "a-file.txt" sorts before "vendor-repo", "zz-plain-dir" after.
const makeFsNodes = (): FsNode[] =>
  [
    {
      name: "zz-plain-dir",
      relativePath: "zz-plain-dir",
      fullPath: `${REPO_PATH}/zz-plain-dir`,
      type: "directory",
      isFetched: true,
      children: [],
    },
    {
      name: "vendor-repo",
      relativePath: "vendor-repo",
      fullPath: `${REPO_PATH}/vendor-repo`,
      type: "directory",
      isNestedRepository: true,
    },
    {
      name: "a-file.txt",
      relativePath: "a-file.txt",
      fullPath: `${REPO_PATH}/a-file.txt`,
      type: "file",
      isFetched: true,
    },
  ] as unknown as FsNode[];

const buildState = (): RootState => {
  const repositories = repositoriesReducer(
    repositoriesInitialState,
    loreLoadRepository.fulfilled(
      {
        id: "repo-with-nested-repo",
        repositoryPath: REPO_PATH,
        repositoryName: "with-nested-repo",
        statusRevision: {
          repository: "repo-with-nested-repo",
          branch: "branch-1",
          branchName: "main",
          revision: REVISION,
          revisionNumber: 1,
          revisionLocal: REVISION,
          revisionLocalNumber: 1,
        },
        statusFiles: [makeStatusFile("zz-plain-dir/x.txt")],
        ignoredPaths: [],
        outOfViewPaths: [],
        orgName: null,
        serverUrl: null,
      } as unknown as SliceRepository,
      "req",
      { path: REPO_PATH }
    )
  );

  return {
    repositories,
    filesTree: {
      list: { [REVISION]: makeFsNodes() },
      files: {},
      staleFiles: {},
      filters: { onlyModifiedFiles: false },
      isLoadingStagedFolders: false,
      trackedChildren: {},
    },
    submitFlow: {
      conflictResolutions: {},
      blockConflictResolutions: {},
      optimisticStaging: {},
    },
  } as unknown as RootState;
};

describe("lastLoadedRepositoryFileTreeSelector nested-repository sort order", () => {
  it("sorts a nested repository with other folders, not after files", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState());
    const names = tree.map((n) => n.relativePath);

    expect(names.indexOf("vendor-repo")).toBeLessThan(
      names.indexOf("a-file.txt")
    );
  });
});
