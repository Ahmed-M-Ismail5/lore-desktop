// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { FsNode } from "@shared/fs";

// Leading-slash paths of the directories whose children the tree has loaded
// at or under `scope` ("/" for the repo root).
export const loadedDirectoriesUnder = (
  nodes: readonly FsNode[],
  scope: string
): string[] => {
  const dirs: string[] = scope === "/" ? ["/"] : [];
  const prefix = scope === "/" ? "/" : `${scope}/`;
  const walk = (list: readonly FsNode[]) => {
    for (const node of list) {
      if (node.type !== "directory" || !node.children) continue;
      const path = `/${node.relativePath}`;
      if (path === scope || path.startsWith(prefix)) dirs.push(path);
      walk(node.children);
    }
  };
  walk(nodes);
  return dirs;
};

// Repo-relative paths to scope a manual "Scan now" to on repositories over
// SCAN_AUTO_THRESHOLD, avoiding an unscoped walk of the entire tree.
// Prefers top-most loaded subdirectories (a parent already covers its children),
// and falls back to loaded top-level entries when only the root listing exists.
export const collectScanScopePaths = (nodes: readonly FsNode[]): string[] => {
  const loadedSubdirs = loadedDirectoriesUnder(nodes, "/")
    .filter((dir) => dir !== "/")
    .map((dir) => dir.slice(1));

  if (loadedSubdirs.length > 0) {
    // Keep only top-most loaded folders: scanning `a` already covers `a/b`.
    const set = new Set(loadedSubdirs);
    return loadedSubdirs.filter((dir) => {
      let idx = dir.lastIndexOf("/");
      while (idx > 0) {
        if (set.has(dir.slice(0, idx))) return false;
        idx = dir.lastIndexOf("/", idx - 1);
      }
      return true;
    });
  }

  return nodes
    .filter((node) => !node.isNestedRepository && !node.isTrackedOnly)
    .map((node) => node.relativePath)
    .filter(Boolean);
};

export const collectTopLevelScanPaths = (nodes: readonly FsNode[]): string[] =>
  nodes
    .filter((node) => !node.isNestedRepository && !node.isTrackedOnly)
    .map((node) => node.relativePath)
    .filter(Boolean);

export const collectRemainingScanPaths = (
  nodes: readonly FsNode[],
  coveredPaths: readonly string[]
): string[] => {
  const topLevel = collectTopLevelScanPaths(nodes);
  if (coveredPaths.length === 0) return topLevel;
  const covered = new Set(coveredPaths);
  return topLevel.filter((path) => !covered.has(path));
};

export const scanScopeKey = (paths: readonly string[]): string =>
  JSON.stringify([...paths].sort());

// Compact human-readable duration for scan elapsed / ETA labels (e.g. "45s",
// "2m 10s", "1h 5m").
export const formatScanDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
};
