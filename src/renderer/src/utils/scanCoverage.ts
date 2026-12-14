// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

const isAtOrUnder = (path: string, folder: string): boolean =>
  folder === "" || path === folder || path.startsWith(`${folder}/`);

export const reconcileRemainingScanPaths = (
  remainingPaths: readonly string[],
  topLevelPaths: readonly string[],
  coveredPaths: readonly string[]
): string[] => {
  const covered = new Set(coveredPaths);
  return Array.from(new Set([...remainingPaths, ...topLevelPaths])).filter(
    (path) => !covered.has(path)
  );
};

export const addCoveredScanPaths = (
  coveredPaths: readonly string[],
  scopePaths: readonly string[]
): string[] => Array.from(new Set([...coveredPaths, ...scopePaths]));

export const uncoverScanPath = (
  coveredPaths: readonly string[] | undefined,
  changedPath: string
): string[] | undefined =>
  coveredPaths?.filter(
    (covered) =>
      !isAtOrUnder(changedPath, covered) && !isAtOrUnder(covered, changedPath)
  );
