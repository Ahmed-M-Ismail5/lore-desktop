// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// "N folders hidden by your repository view" bar count (ref 25652). Counts
// boundary directly-excluded paths — the topmost excluded entry per
// branch, not every excluded descendant too, since hiding the parent
// already hides those.
//
// Reads outOfViewPaths directly, not a flagged tree node (ref 25827
// follow-up): a sparse-deleted folder has none to walk to. The tree is
// only consulted to rule out a known file — not a folder, doesn't count
// (see the file card's Add to view action) — everything else counts.

import { createSelector } from "@reduxjs/toolkit";

import { lastLoadedRepositoryFileTreeSelector } from "./lastLoadedRepositoryFileTreeSelector";
import { lastLoadedRepositoryOutOfViewPathsSelector } from "./lastLoadedRepositorySelector";

import type { FsNode } from "@shared/fs";

function collectNodeTypes(
  nodes: readonly FsNode[],
  into: Map<string, FsNode["type"]>
): Map<string, FsNode["type"]> {
  for (const node of nodes) {
    if (!into.has(node.relativePath)) into.set(node.relativePath, node.type);
    if (node.children) collectNodeTypes(node.children, into);
  }
  return into;
}

// A descendant of another excluded path is already covered by hiding that
// ancestor — only the topmost entry per branch should add to the count.
function isBoundaryPath(path: string, excluded: ReadonlySet<string>): boolean {
  for (
    let slash = path.lastIndexOf("/");
    slash > 0;
    slash = path.lastIndexOf("/", slash - 1)
  ) {
    if (excluded.has(path.slice(0, slash))) return false;
  }
  return true;
}

export const hiddenFolderBoundaryPathsSelector = createSelector(
  [lastLoadedRepositoryOutOfViewPathsSelector],
  (outOfViewPaths) => {
    const excluded = new Set(outOfViewPaths);
    return outOfViewPaths.filter((path) => isBoundaryPath(path, excluded));
  }
);

export const lastLoadedRepositoryHiddenFolderCountSelector = createSelector(
  [hiddenFolderBoundaryPathsSelector, lastLoadedRepositoryFileTreeSelector],
  (boundaryPaths, tree) => {
    if (boundaryPaths.length === 0) return 0;
    const types = collectNodeTypes(tree, new Map());
    let count = 0;
    for (const path of boundaryPaths) {
      if (types.get(path) !== "file") count += 1;
    }
    return count;
  }
);
