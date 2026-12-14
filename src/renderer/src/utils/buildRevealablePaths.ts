// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export function buildRevealablePaths(
  outOfViewPaths: readonly string[]
): ReadonlySet<string> {
  const revealable = new Set<string>();
  for (const excluded of outOfViewPaths) {
    revealable.add(excluded);
    for (
      let slash = excluded.lastIndexOf("/");
      slash > 0;
      slash = excluded.lastIndexOf("/", slash - 1)
    ) {
      const ancestor = excluded.slice(0, slash);
      if (revealable.has(ancestor)) break;
      revealable.add(ancestor);
    }
  }
  return revealable;
}
