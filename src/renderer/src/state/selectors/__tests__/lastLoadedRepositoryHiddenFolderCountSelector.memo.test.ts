// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import type { FsNode } from "@shared/fs";

interface FakeState {
  outOfViewPaths: readonly string[];
  tree: readonly FsNode[];
}

vi.mock("../lastLoadedRepositorySelector", () => ({
  lastLoadedRepositoryOutOfViewPathsSelector: (state: FakeState) =>
    state.outOfViewPaths,
}));
vi.mock("../lastLoadedRepositoryFileTreeSelector", () => ({
  lastLoadedRepositoryFileTreeSelector: (state: FakeState) => state.tree,
}));

const {
  hiddenFolderBoundaryPathsSelector,
  lastLoadedRepositoryHiddenFolderCountSelector,
} = await import("../lastLoadedRepositoryHiddenFolderCountSelector");

const node = (relativePath: string, type: FsNode["type"]): FsNode => ({
  name: relativePath.split("/").pop()!,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type,
});

describe("lastLoadedRepositoryHiddenFolderCountSelector memoization", () => {
  it("keeps the boundary paths across tree-only updates while the count follows the tree", () => {
    const outOfViewPaths = ["A", "A/deep", "B", "notes.txt"];
    const first = {
      outOfViewPaths,
      tree: [node("A", "directory"), node("B", "directory")],
    };
    const second = {
      outOfViewPaths,
      tree: [
        node("A", "directory"),
        node("B", "directory"),
        node("notes.txt", "file"),
      ],
    };

    const boundaryBefore = hiddenFolderBoundaryPathsSelector(first as never);
    expect(lastLoadedRepositoryHiddenFolderCountSelector(first as never)).toBe(
      3
    );

    const boundaryAfter = hiddenFolderBoundaryPathsSelector(second as never);
    expect(boundaryAfter).toBe(boundaryBefore);
    expect(boundaryAfter).toEqual(["A", "B", "notes.txt"]);
    expect(lastLoadedRepositoryHiddenFolderCountSelector(second as never)).toBe(
      2
    );
  });
});
