// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// lastLoadedRepositoryFileTreeSelector reads state.filesTree.list raw — it only
// wraps the array in an Immer draft when there are deletions — and store.ts
// excludes that path from Redux's immutableCheck for performance. This pins the
// contract the dev-only check no longer enforces: deep-freeze the input so any
// write throws in strict mode, and run both branches.

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "@renderer/state/slices/repositoriesSlice";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositoryFileTreeSelector } from "../lastLoadedRepositoryFileTreeSelector";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { RootState } from "@renderer/state/store";
import type { FsNode } from "@shared/fs";

const REPO_PATH = "/repos/frozen";
const REVISION = "rev-local-1";

const filePaths = [
  "src/a.ts",
  "src/nested/b.ts",
  "src/nested/deeper/c.ts",
  "root.ts",
];

const makeStatusFile = (
  path: string,
  action: LoreFileAction,
  type: LoreNodeType = LoreNodeType.FILE
): SliceRepository["statusFiles"][number] =>
  ({
    path,
    size: 1,
    action,
    type,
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

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

// Mirrors the shape setDirectoryListings produces: a nested tree under one
// revisionLocal bucket.
const makeFsNodes = (): FsNode[] =>
  [
    {
      name: "src",
      relativePath: "src",
      fullPath: `${REPO_PATH}/src`,
      type: "directory",
      isFetched: true,
      children: [
        {
          name: "a.ts",
          relativePath: "src/a.ts",
          fullPath: `${REPO_PATH}/src/a.ts`,
          type: "file",
          isFetched: true,
        },
        {
          name: "nested",
          relativePath: "src/nested",
          fullPath: `${REPO_PATH}/src/nested`,
          type: "directory",
          isFetched: true,
          children: [
            {
              name: "b.ts",
              relativePath: "src/nested/b.ts",
              fullPath: `${REPO_PATH}/src/nested/b.ts`,
              type: "file",
              isFetched: true,
            },
          ],
        },
      ],
    },
    {
      name: "root.ts",
      relativePath: "root.ts",
      fullPath: `${REPO_PATH}/root.ts`,
      type: "file",
      isFetched: true,
    },
  ] as unknown as FsNode[];

const buildState = (statusFiles: SliceRepository["statusFiles"]): RootState => {
  const repositories = repositoriesReducer(
    repositoriesInitialState,
    loreLoadRepository.fulfilled(
      {
        id: "repo-frozen",
        repositoryPath: REPO_PATH,
        repositoryName: "frozen",
        statusRevision: {
          repository: "repo-frozen",
          branch: "branch-1",
          branchName: "main",
          revision: REVISION,
          revisionNumber: 1,
          revisionLocal: REVISION,
          revisionLocalNumber: 1,
        },
        statusFiles,
        ignoredPaths: ["node_modules"],
        orgName: null,
        serverUrl: null,
      } as unknown as SliceRepository,
      "req",
      { path: REPO_PATH }
    )
  );

  return deepFreeze({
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
  }) as unknown as RootState;
};

describe("lastLoadedRepositoryFileTreeSelector immutability", () => {
  // The hasDeletions === false branch hands fsNodes straight to decorateNodes,
  // with no Immer draft between the selector and store state.
  it("does not mutate filesTree.list when there are no deletions", () => {
    const state = buildState(
      filePaths.map((p) => makeStatusFile(p, LoreFileAction.MODIFY))
    );

    const tree = lastLoadedRepositoryFileTreeSelector(state);

    expect(tree.length).toBeGreaterThan(0);
    expect(Object.isFrozen(state.filesTree.list[REVISION])).toBe(true);
  });

  it("does not mutate filesTree.list in the forceOnlyModified variant", () => {
    const state = buildState(
      filePaths.map((p) => makeStatusFile(p, LoreFileAction.MODIFY))
    );

    expect(() =>
      lastLoadedRepositoryFileTreeSelector(state, true)
    ).not.toThrow();
  });

  // The deletion branch does mutate — populateDeletedNodes pushes nodes — so
  // it must be doing it to a draft, never to the frozen store array.
  it("confines deletion grafting to the Immer draft", () => {
    const state = buildState([
      ...filePaths.map((p) => makeStatusFile(p, LoreFileAction.MODIFY)),
      makeStatusFile("src/nested/gone.ts", LoreFileAction.DELETE),
      makeStatusFile(
        "src/nested/deeper",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY
      ),
      makeStatusFile("deleted-root.ts", LoreFileAction.DELETE),
    ]);

    const tree = lastLoadedRepositoryFileTreeSelector(state);

    const src = state.filesTree.list[REVISION].find(
      (n) => n.relativePath === "src"
    );
    const nested = src?.children?.find((n) => n.relativePath === "src/nested");
    expect(nested?.children).toHaveLength(1);
    expect(state.filesTree.list[REVISION]).toHaveLength(2);

    // The graft still happened, just on the copy the selector returns.
    const collect = (nodes: FsNode[]): string[] =>
      nodes.flatMap((n) => [
        n.relativePath,
        ...(n.children ? collect(n.children) : []),
      ]);
    expect(collect(tree)).toContain("src/nested/gone.ts");
  });
});
