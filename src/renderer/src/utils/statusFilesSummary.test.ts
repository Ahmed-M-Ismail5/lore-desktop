// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  getChangedPathSets,
  getStatusFilesSummary,
} from "./statusFilesSummary";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

const file = (
  path: string,
  flags: { flagConflict?: number; flagStaged?: number } = {}
) =>
  ({
    path,
    flagConflict: 0,
    flagStaged: 0,
    ...flags,
  }) as unknown as LoreRepositoryStatusFileEventData;

describe("getStatusFilesSummary", () => {
  const files = [
    file("a/b.ts", { flagStaged: 1 }),
    file("a/c.ts", { flagConflict: 1 }),
    file("toString"),
  ];

  it("indexes conflicts, staging and paths in one pass", () => {
    const summary = getStatusFilesSummary(files);

    expect(summary.hasConflict).toBe(true);
    expect(summary.conflictFiles).toEqual([files[1]]);
    expect(summary.hasStaged).toBe(true);
    expect(summary.nonConflictCount).toBe(2);
    expect(summary.stagedNonConflictCount).toBe(1);
    expect(summary.byPath["toString"]).toBe(files[2]);
    expect(summary.byPath["missing"]).toBeUndefined();
    expect(summary.conflictPaths["a/c.ts"]).toBe(true);
  });

  it("returns the same index for the same array and rescans a new one", () => {
    const first = getStatusFilesSummary(files);

    expect(getStatusFilesSummary(files)).toBe(first);
    expect(getStatusFilesSummary([...files])).not.toBe(first);
  });

  it("keeps the first entry for a duplicated path and the rest apart", () => {
    const conflict = file("dup.ts", { flagConflict: 1 });
    const untracked = file("dup.ts");
    const summary = getStatusFilesSummary([conflict, untracked]);

    expect(summary.byPath["dup.ts"]).toBe(conflict);
    expect(summary.duplicatesByPath["dup.ts"]).toEqual([untracked]);
    expect(summary.conflictPaths["dup.ts"]).toBe(true);
  });

  it("reports no conflicts for an empty list", () => {
    expect(getStatusFilesSummary([]).hasConflict).toBe(false);
  });
});

describe("getChangedPathSets", () => {
  it("propagates changed and conflict paths to ancestors, cached per array", () => {
    const files = [file("a/b/c.ts", { flagConflict: 1 }), file("d.ts")];
    const sets = getChangedPathSets(files);

    expect(Object.keys(sets.changed).sort()).toEqual([
      "a",
      "a/b",
      "a/b/c.ts",
      "d.ts",
    ]);
    expect(Object.keys(sets.conflict).sort()).toEqual(["a", "a/b", "a/b/c.ts"]);
    expect(getChangedPathSets(files)).toBe(sets);
  });
});
