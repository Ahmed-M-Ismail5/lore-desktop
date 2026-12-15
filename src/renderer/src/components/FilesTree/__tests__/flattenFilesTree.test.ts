// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { flattenFilesTree, folderOpenStateKey } from "../flattenFilesTree";

import type { FsNode } from "@shared/fs";

const file = (relativePath: string, extra: Partial<FsNode> = {}): FsNode => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "file",
  ...extra,
});

const dir = (
  relativePath: string,
  children: FsNode[] | undefined,
  extra: Partial<FsNode> = {}
): FsNode => ({
  ...file(relativePath),
  type: "directory",
  children,
  isFetched: children !== undefined,
  ...extra,
});

const allOpen = () => true;
const noneOpen = () => false;

const summarize = (rows: ReturnType<typeof flattenFilesTree>) =>
  rows.map((row) =>
    row.kind === "node"
      ? `${row.level}:${row.node.relativePath}${row.isOpen ? "/" : ""}`
      : `${row.level}:<${row.kind}${row.kind === "hidden" ? ` ${row.hiddenCount}` : ""}${row.kind === "more" ? ` ${row.remaining}${row.isLoading ? " loading" : ""}` : ""}>`
  );

describe("flattenFilesTree", () => {
  const tree = [
    dir("src", [dir("src/lib", [file("src/lib/a.ts")]), file("src/b.ts")]),
    file("README.md"),
  ];

  it("lists open folders depth-first with their level", () => {
    expect(
      summarize(
        flattenFilesTree(tree, { showOutOfView: false, isOpen: allOpen })
      )
    ).toEqual([
      "0:src/",
      "1:src/lib/",
      "2:src/lib/a.ts",
      "1:src/b.ts",
      "0:README.md",
    ]);
  });

  it("skips the children of closed folders", () => {
    expect(
      summarize(
        flattenFilesTree(tree, { showOutOfView: false, isOpen: noneOpen })
      )
    ).toEqual(["0:src", "0:README.md"]);
  });

  it("asks only about expandable nodes, by folder key", () => {
    const asked: string[] = [];
    flattenFilesTree(tree, {
      showOutOfView: false,
      isOpen: (node) => {
        asked.push(folderOpenStateKey(node));
        return node.relativePath === "src";
      },
    });
    expect(asked).toEqual(["/src/", "/src/lib/"]);
  });

  it("adds an empty row for an open, fetched folder with no children", () => {
    expect(
      summarize(
        flattenFilesTree([dir("empty", [])], {
          showOutOfView: false,
          isOpen: allOpen,
        })
      )
    ).toEqual(["0:empty/", "0:<empty>"]);
  });

  it("adds nothing below an open folder that isn't fetched yet", () => {
    expect(
      summarize(
        flattenFilesTree([dir("later", undefined)], {
          showOutOfView: false,
          isOpen: allOpen,
        })
      )
    ).toEqual(["0:later/"]);
  });

  it("hides out-of-view children and counts them when none are left", () => {
    const outOfView = { isOutOfView: true, isDirectlyOutOfView: true };
    const nodes = [
      dir("mixed", [file("mixed/in.ts"), file("mixed/out.ts", outOfView)]),
      dir("all-out", [
        file("all-out/a.ts", outOfView),
        file("all-out/b.ts", outOfView),
      ]),
      file("root-out.ts", outOfView),
    ];
    expect(
      summarize(
        flattenFilesTree(nodes, { showOutOfView: false, isOpen: allOpen })
      )
    ).toEqual(["0:mixed/", "1:mixed/in.ts", "0:all-out/", "0:<hidden 2>"]);
    expect(
      flattenFilesTree(nodes, { showOutOfView: true, isOpen: allOpen })
    ).toHaveLength(7);
  });

  it("never opens a nested repository or a symlink to a file", () => {
    const nodes = [
      dir("nested", [file("nested/x.ts")], { isNestedRepository: true }),
      file("link", { type: "symlink", symlinkTargetType: "file" }),
    ];
    const rows = flattenFilesTree(nodes, {
      showOutOfView: false,
      isOpen: allOpen,
    });
    expect(summarize(rows)).toEqual(["0:nested", "0:link"]);
    expect(rows.every((row) => row.kind === "node" && !row.isExpandable)).toBe(
      true
    );
  });

  it("opens a symlink to a directory", () => {
    const link = dir("link", [file("link/x.ts")], {
      type: "symlink",
      symlinkTargetType: "directory",
    });
    expect(
      summarize(
        flattenFilesTree([link], { showOutOfView: false, isOpen: allOpen })
      )
    ).toEqual(["0:link/", "1:link/x.ts"]);
  });

  it("gives each row a unique key", () => {
    const rows = flattenFilesTree([dir("a", []), dir("b", [file("b/c")])], {
      showOutOfView: false,
      isOpen: allOpen,
    });
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
  });
});

describe("flattenFilesTree pagination", () => {
  const tree = [dir("big", [file("big/a"), file("big/b")]), file("z")];
  const progress = (loaded: number, total: number, isLoadingMore = false) => ({
    total,
    loaded,
    isLoadingMore,
  });

  it("ends an open truncated folder with a show-more row at its children's level", () => {
    expect(
      summarize(
        flattenFilesTree(tree, {
          showOutOfView: false,
          isOpen: allOpen,
          pagination: { big: progress(2, 7) },
        })
      )
    ).toEqual(["0:big/", "1:big/a", "1:big/b", "1:<more 5>", "0:z"]);
  });

  it("omits the row once everything is loaded or when the folder is closed", () => {
    expect(
      summarize(
        flattenFilesTree(tree, {
          showOutOfView: false,
          isOpen: allOpen,
          pagination: { big: progress(7, 7) },
        })
      )
    ).not.toContain("1:<more 0>");
    expect(
      summarize(
        flattenFilesTree(tree, {
          showOutOfView: false,
          isOpen: noneOpen,
          pagination: { big: progress(2, 7) },
        })
      )
    ).toEqual(["0:big", "0:z"]);
  });

  it("adds a root row after the top-level entries and reports loading", () => {
    expect(
      summarize(
        flattenFilesTree(tree, {
          showOutOfView: false,
          isOpen: noneOpen,
          pagination: { "": progress(2, 10, true) },
        })
      )
    ).toEqual(["0:big", "0:z", "0:<more 8 loading>"]);
  });
});
