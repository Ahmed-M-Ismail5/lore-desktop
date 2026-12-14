// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

type StatusFile = LoreRepositoryStatusFileEventData;

export interface StatusFilesSummary {
  conflictFiles: StatusFile[];
  hasConflict: boolean;
  hasStaged: boolean;
  nonConflictCount: number;
  stagedNonConflictCount: number;
  byPath: Record<string, StatusFile>;
  duplicatesByPath: Record<string, StatusFile[]>;
  conflictPaths: Record<string, true>;
}

// Keyed by array identity: one status update hands the same array to every
// middleware and reducer, so the pass runs once per update, not once each. A
// no-op read keeps the stored array, so it never re-runs.
const summaries = new WeakMap<readonly StatusFile[], StatusFilesSummary>();

export const getStatusFilesSummary = (
  statusFiles: readonly StatusFile[]
): StatusFilesSummary => {
  const cached = summaries.get(statusFiles);
  if (cached) return cached;

  const conflictFiles: StatusFile[] = [];
  let hasStaged = false;
  let stagedNonConflictCount = 0;
  // Null-prototype: keys are user-controlled file paths.
  const byPath: Record<string, StatusFile> = Object.create(null);
  const duplicatesByPath: Record<string, StatusFile[]> = Object.create(null);
  const conflictPaths: Record<string, true> = Object.create(null);
  for (const file of statusFiles) {
    // First entry wins, matching Array.find; later ones are kept apart.
    if (file.path in byPath) {
      (duplicatesByPath[file.path] ??= []).push(file);
    } else {
      byPath[file.path] = file;
    }
    if (file.flagConflict) {
      conflictFiles.push(file);
      conflictPaths[file.path] = true;
    }
    if (file.flagStaged) {
      hasStaged = true;
      if (!file.flagConflict) stagedNonConflictCount += 1;
    }
  }

  const summary: StatusFilesSummary = {
    conflictFiles,
    hasConflict: conflictFiles.length > 0,
    hasStaged,
    nonConflictCount: statusFiles.length - conflictFiles.length,
    stagedNonConflictCount,
    byPath,
    duplicatesByPath,
    conflictPaths,
  };
  summaries.set(statusFiles, summary);
  return summary;
};

export interface ChangedPathSets {
  changed: Record<string, true>;
  conflict: Record<string, true>;
}

const changedSets = new WeakMap<readonly StatusFile[], ChangedPathSets>();

// Separate from the summary: only a context menu being opened needs the
// ancestor-propagated sets, and they cost a split per file.
export const getChangedPathSets = (
  statusFiles: readonly StatusFile[]
): ChangedPathSets => {
  const cached = changedSets.get(statusFiles);
  if (cached) return cached;

  const changed: Record<string, true> = Object.create(null);
  const conflict: Record<string, true> = Object.create(null);
  for (const file of statusFiles) {
    changed[file.path] = true;
    if (file.flagConflict) conflict[file.path] = true;

    // Folder-level Revert is enabled when any descendant qualifies; staged
    // deliberately does not propagate.
    const parts = file.path.split("/");
    let dir = "";
    for (let i = 0; i < parts.length - 1; i++) {
      dir = dir ? `${dir}/${parts[i]}` : parts[i];
      changed[dir] = true;
      if (file.flagConflict) conflict[dir] = true;
    }
  }

  const sets = { changed, conflict };
  changedSets.set(statusFiles, sets);
  return sets;
};
