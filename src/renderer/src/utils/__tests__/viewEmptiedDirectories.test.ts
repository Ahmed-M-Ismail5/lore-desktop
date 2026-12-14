// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import {
  filterViewEmptiedDeletedDirectories,
  findStagedTopLevelDeletedFolders,
} from "../viewEmptiedDirectories";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

const makeStatus = (
  path: string,
  action: LoreFileAction,
  type: LoreNodeType,
  flagStaged = false
): LoreRepositoryStatusFileEventData =>
  ({
    path,
    size: 0,
    action,
    type,
    flagStaged,
    flagMerged: false,
    flagConflict: false,
    flagConflictUnresolved: false,
    flagDirty: true,
    fromPath: "",
  }) as unknown as LoreRepositoryStatusFileEventData;

describe("filterViewEmptiedDeletedDirectories", () => {
  it("excludes deleted directories whose children are all excluded by activeViewRules", () => {
    const keptFile = makeStatus(
      "Engine/Source/main.cpp",
      LoreFileAction.MODIFY,
      LoreNodeType.FILE
    );
    const outOfViewDeletedDir = makeStatus(
      "ExcludedTop",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY
    );
    const partiallyInViewDeletedDir = makeStatus(
      "Engine",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY
    );
    const statusFiles = [
      keptFile,
      outOfViewDeletedDir,
      partiallyInViewDeletedDir,
    ];

    const filtered = filterViewEmptiedDeletedDirectories(
      statusFiles,
      ["**", "!/Engine/Source"],
      []
    );

    expect(filtered).toEqual([keptFile, partiallyInViewDeletedDir]);
  });

  it("excludes deleted directories listed in outOfViewPaths even without activeViewRules", () => {
    const file = makeStatus(
      "src/a.ts",
      LoreFileAction.MODIFY,
      LoreNodeType.FILE
    );
    const dir = makeStatus(
      "Assets/Excluded",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY
    );
    const nestedDir = makeStatus(
      "Assets/Excluded/Sub",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY
    );

    const filtered = filterViewEmptiedDeletedDirectories(
      [file, dir, nestedDir],
      null,
      ["Assets/Excluded"]
    );

    expect(filtered).toEqual([file]);
  });

  it("keeps deleted regular files and returns the original array reference when nothing is filtered", () => {
    const deletedFile = makeStatus(
      "ExcludedTop/file.txt",
      LoreFileAction.DELETE,
      LoreNodeType.FILE
    );
    const addedDir = makeStatus(
      "ExcludedTop/NewDir",
      LoreFileAction.ADD,
      LoreNodeType.DIRECTORY
    );
    const statusFiles = [deletedFile, addedDir];

    const filtered = filterViewEmptiedDeletedDirectories(
      statusFiles,
      ["/ExcludedTop"],
      []
    );

    expect(filtered).toBe(statusFiles);
  });
});

describe("filterViewEmptiedDeletedDirectories with staged entries", () => {
  it("keeps view-emptied deleted directories that are already staged", () => {
    const stagedDelete = makeStatus(
      "ExcludedTop",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY,
      true
    );
    const unstagedDelete = makeStatus(
      "Assets/Excluded",
      LoreFileAction.DELETE,
      LoreNodeType.DIRECTORY
    );

    const filtered = filterViewEmptiedDeletedDirectories(
      [stagedDelete, unstagedDelete],
      ["/ExcludedTop", "/Assets/Excluded"],
      []
    );

    expect(filtered).toEqual([stagedDelete]);
  });
});

describe("findStagedTopLevelDeletedFolders", () => {
  it("returns staged top-level deleted directories and ignores nested folders or files", () => {
    const files = [
      makeStatus(
        "TopDelete",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        true
      ),
      makeStatus(
        "TopUnstaged",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        false
      ),
      makeStatus(
        "TopOptimistic",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        false
      ),
      makeStatus(
        "Top/Nested",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        true
      ),
      makeStatus("README.md", LoreFileAction.DELETE, LoreNodeType.FILE, true),
    ];

    expect(
      findStagedTopLevelDeletedFolders(files, {
        TopOptimistic: true,
        TopDelete: true,
      })
    ).toEqual(["TopDelete", "TopOptimistic"]);
  });

  it("respects optimistic unstaging", () => {
    const files = [
      makeStatus(
        "TopDelete",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        true
      ),
    ];

    expect(
      findStagedTopLevelDeletedFolders(files, { TopDelete: false })
    ).toEqual([]);
  });
});
