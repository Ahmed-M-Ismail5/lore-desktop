// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";

import { createIsPathExcluded } from "./createIsPathExcluded";
import { parseViewFilterPathspec } from "./viewFilterPathspec";
import { getCheckState } from "./viewFilterSelection";

import type { ViewFilterSelections } from "./viewFilterSelection";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

// Builds a predicate identifying deleted directories whose entire subtree is
// excluded by the repository view (no child can be in view), or that appear in
// outOfViewPaths. Older LoreCore builds emit these view-emptied directories as
// DELETE during a scan; staging them would remove content from the revision.
export function createIsViewEmptiedDeletedDirectory(
  activeViewRules: readonly string[] | null | undefined,
  outOfViewPaths: readonly string[]
): (statusFile: LoreRepositoryStatusFileEventData) => boolean {
  let selections: ViewFilterSelections | undefined;
  if (activeViewRules && activeViewRules.length > 0) {
    selections = parseViewFilterPathspec(activeViewRules.join("\n")).selections;
  }
  const hasOutOfView = outOfViewPaths.length > 0;
  if (!selections && !hasOutOfView) {
    return () => false;
  }
  const isOutOfView = hasOutOfView
    ? createIsPathExcluded(outOfViewPaths)
    : undefined;

  return (statusFile) => {
    if (
      statusFile.action !== LoreFileAction.DELETE ||
      statusFile.type !== LoreNodeType.DIRECTORY
    ) {
      return false;
    }
    if (isOutOfView?.(statusFile.path)) return true;
    // getCheckState returns false only when the directory and every descendant
    // are excluded (no re-included child under it); "indeterminate" means at
    // least one descendant is in view, so a deletion there may be real.
    if (selections && getCheckState(selections, statusFile.path) === false) {
      return true;
    }
    return false;
  };
}

// Filters out unstaged view-emptied deleted directories from statusFiles, preserving
// the input array reference when nothing is filtered so memoized selectors
// downstream keep their identity.
export function filterViewEmptiedDeletedDirectories(
  statusFiles: LoreRepositoryStatusFileEventData[],
  activeViewRules: readonly string[] | null | undefined,
  outOfViewPaths: readonly string[]
): LoreRepositoryStatusFileEventData[] {
  if (statusFiles.length === 0) return statusFiles;
  const isViewEmptied = createIsViewEmptiedDeletedDirectory(
    activeViewRules,
    outOfViewPaths
  );
  let filtered: LoreRepositoryStatusFileEventData[] | null = null;
  for (let i = 0; i < statusFiles.length; i++) {
    const file = statusFiles[i];
    if (!file.flagStaged && isViewEmptied(file)) {
      if (filtered === null) filtered = statusFiles.slice(0, i);
    } else if (filtered !== null) {
      filtered.push(file);
    }
  }
  return filtered ?? statusFiles;
}

// Top-level directories (single path segment, no "/") that are staged for
// deletion and would remove a root folder from the revision on commit.
export function findStagedTopLevelDeletedFolders(
  statusFiles: readonly LoreRepositoryStatusFileEventData[],
  optimisticStaging: Readonly<Record<string, boolean | undefined>>
): string[] {
  const folders: string[] = [];
  for (const file of statusFiles) {
    if (
      file.action !== LoreFileAction.DELETE ||
      file.type !== LoreNodeType.DIRECTORY ||
      file.path.includes("/")
    ) {
      continue;
    }
    const optimistic = optimisticStaging[file.path];
    const isStaged =
      optimistic !== undefined ? optimistic : Boolean(file.flagStaged);
    if (isStaged) folders.push(file.path);
  }
  return folders;
}
