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

const REPO_PATH = "/repos/page-order";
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

// Mirrors readDirTree's page order: a later page must append, never insert
// above loaded rows.
const makeFsNodes = (): FsNode[] =>
  [
    { name: "file10.txt", type: "file" },
    {
      name: "link-dir",
      type: "symlink",
      symlinkTargetType: "directory",
      sortsAfterFiles: true,
    },
    { name: "file2.txt", type: "file" },
    { name: "zz-dir", type: "directory", isFetched: true, children: [] },
  ].map((n) => ({
    ...n,
    relativePath: n.name,
    fullPath: `${REPO_PATH}/${n.name}`,
  })) as unknown as FsNode[];

const buildState = (nodes: FsNode[] = makeFsNodes()): RootState => {
  const repositories = repositoriesReducer(
    repositoriesInitialState,
    loreLoadRepository.fulfilled(
      {
        id: "repo-page-order",
        repositoryPath: REPO_PATH,
        repositoryName: "page-order",
        statusRevision: {
          repository: "repo-page-order",
          branch: "branch-1",
          branchName: "main",
          revision: REVISION,
          revisionNumber: 1,
          revisionLocal: REVISION,
          revisionLocalNumber: 1,
        },
        statusFiles: [makeStatusFile("zz-dir/x.txt")],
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
      list: { [REVISION]: nodes },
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

describe("lastLoadedRepositoryFileTreeSelector page order", () => {
  it("orders folders, then files by numeric name, then entries readDirTree ranked after files", () => {
    const tree = lastLoadedRepositoryFileTreeSelector(buildState());

    expect(tree.map((n) => n.name)).toEqual([
      "zz-dir",
      "file2.txt",
      "file10.txt",
      "link-dir",
    ]);
  });

  it("keeps loaded rows in place as pages arrive, with mixed-case and numerically equal names", () => {
    const node = (name: string, extra: object = {}) =>
      ({
        name,
        type: "file",
        relativePath: name,
        fullPath: `${REPO_PATH}/${name}`,
        ...extra,
      }) as unknown as FsNode;
    const pages = [
      [node("File2.txt"), node("file02.txt")],
      [node("file2.txt"), node("file10.txt")],
      [node("link-dir", { type: "symlink", sortsAfterFiles: true })],
    ];

    let loaded: FsNode[] = [];
    let previous: string[] = [];
    for (const page of pages) {
      loaded = [...loaded, ...page];
      const names = lastLoadedRepositoryFileTreeSelector(
        buildState(loaded)
      ).map((n) => n.name);
      expect(names.slice(0, previous.length)).toEqual(previous);
      previous = names;
    }

    expect(previous).toEqual([
      "File2.txt",
      "file02.txt",
      "file2.txt",
      "file10.txt",
      "link-dir",
    ]);
  });
});
