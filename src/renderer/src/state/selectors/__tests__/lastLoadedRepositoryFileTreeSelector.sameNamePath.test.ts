// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "@renderer/state/slices/repositoriesSlice";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositoryConflictsFileTreeSelector } from "../lastLoadedRepositoryConflictsFileTreeSelector";
import { lastLoadedRepositoryFileTreeSelector } from "../lastLoadedRepositoryFileTreeSelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "../lastLoadedRepositoryStatusFileIndexesSelector";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { RootState } from "@renderer/state/store";
import type { FsNode } from "@shared/fs";

const REPO_PATH = "/repos/same-name";
const REVISION = "rev-local-1";

type StatusFile = SliceRepository["statusFiles"][number];

const makeStatusFile = (
  path: string,
  action: LoreFileAction,
  type: LoreNodeType
): StatusFile =>
  ({
    path,
    size: 1,
    action,
    type,
    flagStaged: 1,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 0,
    fromPath: "",
  }) as unknown as StatusFile;

const fileNode = (relativePath: string): FsNode =>
  ({
    name: relativePath.split("/").pop(),
    relativePath,
    fullPath: `${REPO_PATH}/${relativePath}`,
    type: "file",
    isFetched: true,
  }) as unknown as FsNode;

const directoryNode = (relativePath: string, children: FsNode[]): FsNode =>
  ({
    name: relativePath.split("/").pop(),
    relativePath,
    fullPath: `${REPO_PATH}/${relativePath}`,
    type: "directory",
    isFetched: true,
    children,
  }) as unknown as FsNode;

const buildState = (
  fsNodes: FsNode[],
  statusFiles: StatusFile[]
): RootState => {
  const repositories = repositoriesReducer(
    repositoriesInitialState,
    loreLoadRepository.fulfilled(
      {
        id: "repo-same-name",
        repositoryPath: REPO_PATH,
        repositoryName: "same-name",
        statusRevision: {
          repository: "repo-same-name",
          branch: "branch-1",
          branchName: "main",
          revision: REVISION,
          revisionNumber: 1,
          revisionLocal: REVISION,
          revisionLocalNumber: 1,
        },
        statusFiles,
        ignoredPaths: [],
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
      list: { [REVISION]: fsNodes },
      files: {},
      staleFiles: {},
      filters: { onlyModifiedFiles: false },
      isLoadingStagedFolders: false,
      trackedChildren: {},
    },
    submitFlow: { conflictResolutions: {}, optimisticStaging: {} },
  } as unknown as RootState;
};

// Lore reports a file replaced by a same-named folder (or the reverse) as a
// delete and an add at one path.
describe("same-named file and folder at one path", () => {
  it("keeps the added folder and its file when it replaces a same-named file", () => {
    const state = buildState(
      [directoryNode("text.txt", [fileNode("text.txt/text.txt")])],
      [
        makeStatusFile("text.txt", LoreFileAction.ADD, LoreNodeType.DIRECTORY),
        makeStatusFile("text.txt", LoreFileAction.DELETE, LoreNodeType.FILE),
        makeStatusFile(
          "text.txt/text.txt",
          LoreFileAction.ADD,
          LoreNodeType.FILE
        ),
      ]
    );

    for (const forceOnlyModified of [false, true]) {
      const tree = lastLoadedRepositoryFileTreeSelector(
        state,
        forceOnlyModified
      );

      expect(tree).toHaveLength(1);
      expect(tree[0].type).toBe("directory");
      expect(tree[0].status?.action).toBe(LoreFileAction.ADD);
      expect(tree[0].children?.map((n) => n.relativePath)).toEqual([
        "text.txt/text.txt",
      ]);
    }
  });

  it("keeps the added file when it replaces a same-named folder", () => {
    const state = buildState(
      [fileNode("text.txt")],
      [
        makeStatusFile(
          "text.txt",
          LoreFileAction.DELETE,
          LoreNodeType.DIRECTORY
        ),
        makeStatusFile("text.txt", LoreFileAction.ADD, LoreNodeType.FILE),
        makeStatusFile(
          "text.txt/text.txt",
          LoreFileAction.DELETE,
          LoreNodeType.FILE
        ),
      ]
    );

    const tree = lastLoadedRepositoryFileTreeSelector(state);

    expect(tree).toHaveLength(1);
    expect(tree[0].type).toBe("file");
    expect(tree[0].status?.action).toBe(LoreFileAction.ADD);
  });

  it("indexes the surviving entry for the shared path whatever the event order", () => {
    const added = makeStatusFile(
      "text.txt",
      LoreFileAction.ADD,
      LoreNodeType.DIRECTORY
    );
    const deleted = makeStatusFile(
      "text.txt",
      LoreFileAction.DELETE,
      LoreNodeType.FILE
    );

    for (const statusFiles of [
      [added, deleted],
      [deleted, added],
    ]) {
      const indexes = selectLastLoadedRepositoryStatusFileIndexes(
        buildState([], statusFiles)
      );
      expect(indexes?.statusByPath["text.txt"]?.action).toBe(
        LoreFileAction.ADD
      );
    }
  });

  it("keeps the last non-delete entry for a path, as before", () => {
    const untracked = makeStatusFile(
      "text.txt",
      LoreFileAction.ADD,
      LoreNodeType.FILE
    );
    const conflict = {
      ...makeStatusFile("text.txt", LoreFileAction.MODIFY, LoreNodeType.FILE),
      flagConflict: 1,
      flagConflictUnresolved: 1,
    } as unknown as StatusFile;

    const indexes = selectLastLoadedRepositoryStatusFileIndexes(
      buildState([], [untracked, conflict])
    );

    expect(indexes?.statusByPath["text.txt"]).toBe(conflict);
  });

  it("keeps a conflicting delete listed after an add at the same path", () => {
    const added = makeStatusFile(
      "text.txt",
      LoreFileAction.ADD,
      LoreNodeType.FILE
    );
    const conflictingDelete = {
      ...makeStatusFile("text.txt", LoreFileAction.DELETE, LoreNodeType.FILE),
      flagConflict: 1,
      flagConflictUnresolved: 1,
    } as unknown as StatusFile;

    for (const statusFiles of [
      [added, conflictingDelete],
      [conflictingDelete, added],
    ]) {
      const state = buildState([fileNode("text.txt")], statusFiles);

      const indexes = selectLastLoadedRepositoryStatusFileIndexes(state);
      expect(indexes?.statusByPath["text.txt"]).toBe(conflictingDelete);
      expect(indexes?.unresolvedConflictPathsSet.has("text.txt")).toBe(true);

      const conflicts = lastLoadedRepositoryConflictsFileTreeSelector(state);
      expect(conflicts.map((n) => n.relativePath)).toEqual(["text.txt"]);
      expect(conflicts[0].isConflict).toBeTruthy();
      expect(conflicts[0].isConflictUnresolved).toBe(true);
    }
  });
});
