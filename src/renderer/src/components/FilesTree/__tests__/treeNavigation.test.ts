// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  closestNavigableIndex,
  firstChildRowIndex,
  firstNewChildIndex,
  nextNavigableIndex,
  parentRowIndex,
  previousNavigableIndex,
} from "../treeNavigation";

import type { FilesTreeRow } from "../flattenFilesTree";
import type { FsNode } from "@shared/fs";

const node = (key: string, level: number): FilesTreeRow => ({
  kind: "node",
  key,
  node: { fullPath: key } as FsNode,
  level,
  isExpandable: true,
  isOpen: true,
});

// root/            0
//   (empty)        1 (placeholder at its folder's level)
// other/           2
//   child          3
//   Show more      4
const rows: FilesTreeRow[] = [
  node("root", 0),
  { kind: "empty", key: "root\0empty", level: 0 },
  node("other", 0),
  node("child", 1),
  {
    kind: "more",
    key: "other\0more",
    level: 1,
    relativePath: "other",
    remaining: 2,
    isLoading: false,
  },
];

describe("treeNavigation", () => {
  it("skips placeholder rows when moving up and down", () => {
    expect(nextNavigableIndex(rows, 0)).toBe(2);
    expect(previousNavigableIndex(rows, 2)).toBe(0);
  });

  it("stops at either end", () => {
    expect(nextNavigableIndex(rows, 4)).toBe(-1);
    expect(previousNavigableIndex(rows, 0)).toBe(-1);
  });

  it("finds the parent folder of a row and of a show-more row", () => {
    expect(parentRowIndex(rows, 3)).toBe(2);
    expect(parentRowIndex(rows, 4)).toBe(2);
    expect(parentRowIndex(rows, 2)).toBe(-1);
  });

  it("finds no child for a folder that shows only a placeholder", () => {
    expect(firstChildRowIndex(rows, 0)).toBe(-1);
    expect(firstChildRowIndex(rows, 2)).toBe(3);
  });

  it("falls back to the nearest item at or above a removed row", () => {
    expect(closestNavigableIndex(rows, 1)).toBe(0);
    expect(closestNavigableIndex(rows, 10)).toBe(4);
  });

  it("enters a folder past a placeholder to its show-more row", () => {
    const hiddenThenMore: FilesTreeRow[] = [
      node("dir", 0),
      { kind: "hidden", key: "dir\0hidden", level: 0, hiddenCount: 3 },
      {
        kind: "more",
        key: "dir\0more",
        level: 1,
        relativePath: "dir",
        remaining: 2,
        isLoading: false,
      },
    ];
    expect(firstChildRowIndex(hiddenThenMore, 0)).toBe(2);
  });

  it("finds a loaded row that sorted in above rows already shown", () => {
    const child = (relativePath: string): FilesTreeRow => ({
      kind: "node",
      key: `/repo/${relativePath}`,
      node: { relativePath, fullPath: `/repo/${relativePath}` } as FsNode,
      level: 1,
      isExpandable: false,
      isOpen: false,
    });
    const shown: Record<string, true> = Object.create(null);
    shown["/repo/dir/a"] = true;
    shown["/repo/dir/z"] = true;
    shown["/repo/top.txt"] = true;
    const after = [
      child("top.txt"),
      child("dir/a"),
      child("dir/b"),
      child("dir/z"),
    ];
    expect(firstNewChildIndex(after, "dir", shown)).toBe(2);
    expect(firstNewChildIndex(after, "other", shown)).toBe(-1);
  });
});
