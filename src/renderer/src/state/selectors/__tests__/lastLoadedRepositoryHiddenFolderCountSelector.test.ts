// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  hiddenFolderBoundaryPathsSelector,
  lastLoadedRepositoryHiddenFolderCountSelector,
} from "../lastLoadedRepositoryHiddenFolderCountSelector";

import type { FsNode } from "@shared/fs";

const countHiddenFolders = (
  outOfViewPaths: readonly string[],
  tree: readonly FsNode[]
): number =>
  lastLoadedRepositoryHiddenFolderCountSelector.resultFunc(
    hiddenFolderBoundaryPathsSelector.resultFunc(outOfViewPaths),
    tree
  );

const dir = (relativePath: string, children?: FsNode[]): FsNode => ({
  name: relativePath.split("/").pop()!,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "directory",
  children,
});

const file = (relativePath: string): FsNode => ({
  name: relativePath.split("/").pop()!,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "file",
});

describe("lastLoadedRepositoryHiddenFolderCountSelector", () => {
  it("returns 0 when nothing is excluded", () => {
    expect(countHiddenFolders([], [dir("src"), file("README.md")])).toBe(0);
  });

  it("counts an excluded folder that's still present in the tree", () => {
    expect(countHiddenFolders(["Plugins"], [dir("Plugins")])).toBe(1);
  });

  it("does not count a lone excluded file — only the card, no folder", () => {
    expect(countHiddenFolders(["secrets.txt"], [file("secrets.txt")])).toBe(0);
  });

  // ref 25827: a sparse-deleted folder has no tree node — defaults to
  // counted rather than disappearing from the total.
  it("counts an excluded folder that's been fully sparse-deleted (absent from the tree)", () => {
    expect(countHiddenFolders(["Content"], [dir("Engine")])).toBe(1);
  });

  it("does not double-count a nested path under an already-excluded ancestor", () => {
    expect(
      countHiddenFolders(["Plugins", "Plugins/GameFeatures"], [dir("Plugins")])
    ).toBe(1);
  });

  it("counts multiple independent excluded paths", () => {
    expect(
      countHiddenFolders(
        ["Plugins", "Content"],
        [dir("Plugins"), dir("Source")]
      )
    ).toBe(2);
  });

  it("counts a sparse-deleted path alongside a still-present excluded folder", () => {
    expect(countHiddenFolders(["Plugins", "Content"], [dir("Source")])).toBe(2);
  });

  it("does not count a path nested several levels under an excluded ancestor", () => {
    expect(
      countHiddenFolders(
        ["Game/Content", "Game/Content/Maps/Arena", "Game/ContentExtra"],
        []
      )
    ).toBe(2);
  });

  it("matches the pairwise definition on mixed nested paths", () => {
    const paths = [
      "A",
      "A/b",
      "A/b/c.txt",
      "B/x",
      "B/x/y",
      "B/xy",
      "C/file.ini",
      "D",
      "D",
      "E/f/g",
    ];
    const tree = [
      dir("A", [dir("A/b", [file("A/b/c.txt")])]),
      dir("C", [file("C/file.ini")]),
      dir("E", [dir("E/f", [file("E/f/g")])]),
    ];
    const typeOf = (
      nodes: readonly FsNode[],
      p: string
    ): string | undefined => {
      for (const node of nodes) {
        if (node.relativePath === p) return node.type;
        const found = node.children && typeOf(node.children, p);
        if (found) return found;
      }
      return undefined;
    };
    const expected = paths.filter(
      (p) =>
        !paths.some((o) => o !== p && p.startsWith(`${o}/`)) &&
        typeOf(tree, p) !== "file"
    ).length;
    expect(countHiddenFolders(paths, tree)).toBe(expected);
  });

  it("stays linear at the size a full scan of a large repository reports", () => {
    const paths: string[] = [];
    const tree: FsNode[] = [];
    for (let d = 0; d < 700; d++) {
      const folder = `Game/Plugins/P${d}`;
      const children: FsNode[] = [];
      for (let f = 0; f < 100; f++) {
        paths.push(`${folder}/f${f}.uasset`);
        children.push(file(`${folder}/f${f}.uasset`));
      }
      tree.push(dir(folder, children));
    }
    expect(countHiddenFolders(paths, tree)).toBe(0);
  }, 10_000);
});
