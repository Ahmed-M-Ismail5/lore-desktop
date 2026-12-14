// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  collectMissingTrackedTopLevelPaths,
  collectRemainingScanPaths,
  collectScanScopePaths,
  createIsTopLevelPathInView,
  formatScanDuration,
  scanScopeKey,
} from "../scanScope";

import type { FsNode } from "@shared/fs";

const dir = (relativePath: string, children?: FsNode[]): FsNode => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "directory",
  ...(children !== undefined ? { children } : {}),
});

const file = (relativePath: string): FsNode => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "file",
});

describe("collectScanScopePaths", () => {
  it("returns top-most loaded subdirectories and omits children covered by a loaded parent", () => {
    const nodes = [
      dir("Content", [dir("Content/Maps", [file("Content/Maps/Main.umap")])]),
      dir("Source", [file("Source/Game.cpp")]),
      dir("Tools"),
    ];

    expect(collectScanScopePaths(nodes)).toEqual(["Content", "Source"]);
  });

  it("falls back to top-level loaded entries when no subdirectory is expanded", () => {
    const nodes = [
      dir("Content"),
      dir("Source"),
      file("README.md"),
      { ...dir("SubRepo"), isNestedRepository: true },
      { ...dir("OutOfView"), isTrackedOnly: true },
    ];

    expect(collectScanScopePaths(nodes)).toEqual([
      "Content",
      "Source",
      "README.md",
    ]);
  });

  it("returns an empty array when the tree has no loaded entries", () => {
    expect(collectScanScopePaths([])).toEqual([]);
  });
});

describe("collectRemainingScanPaths", () => {
  it("returns top-level entries not covered by the scanned scopes", () => {
    const nodes = [
      dir("Content", [file("Content/Main.umap")]),
      dir("Source", [file("Source/Game.cpp")]),
      dir("Tools"),
      file("README.md"),
      { ...dir("SubRepo"), isNestedRepository: true },
      { ...dir("OutOfView"), isTrackedOnly: true },
    ];

    expect(collectRemainingScanPaths(nodes, ["Content", "Source"])).toEqual([
      "Tools",
      "README.md",
    ]);
  });

  it("returns an empty array when all top-level entries are covered", () => {
    const nodes = [dir("Content", []), dir("Source", [])];

    expect(collectRemainingScanPaths(nodes, ["Content", "Source"])).toEqual([]);
  });
});

describe("collectRemainingScanPaths with tracked folders missing on disk", () => {
  it("keeps a tracked top-level folder missing on disk in the remaining folders", () => {
    const nodes = [dir("Content", []), dir("Source")];

    expect(collectRemainingScanPaths(nodes, ["Content"], ["Deleted"])).toEqual([
      "Source",
      "Deleted",
    ]);
  });
});

describe("collectMissingTrackedTopLevelPaths", () => {
  const inView = () => true;

  it("returns tracked names with no top-level node on disk", () => {
    const nodes = [
      dir("Content", []),
      { ...dir("SubRepo"), isNestedRepository: true },
      file("README.md"),
    ];

    expect(
      collectMissingTrackedTopLevelPaths(
        nodes,
        ["Content", "Deleted", "SubRepo", "README.md", "Gone.txt"],
        inView
      )
    ).toEqual(["Deleted", "Gone.txt"]);
  });

  it("returns nothing when every tracked entry exists on disk", () => {
    const nodes = [dir("Content", []), dir("Source")];

    expect(
      collectMissingTrackedTopLevelPaths(nodes, ["Content", "Source"], inView)
    ).toEqual([]);
  });

  it("drops tracked entries outside the view", () => {
    expect(
      collectMissingTrackedTopLevelPaths(
        [],
        ["Deleted", "Excluded"],
        (path) => path !== "Excluded"
      )
    ).toEqual(["Deleted"]);
  });

  it("handles prototype-named entries", () => {
    expect(
      collectMissingTrackedTopLevelPaths([], ["toString", "__proto__"], inView)
    ).toEqual(["toString", "__proto__"]);
  });
});

describe("createIsTopLevelPathInView", () => {
  it("is undefined until the view file has been read", () => {
    expect(createIsTopLevelPathInView(undefined, [])).toBeUndefined();
  });

  it("includes everything but outOfViewPaths without a view", () => {
    const isInView = createIsTopLevelPathInView([], ["Excluded"]);

    expect(isInView?.("Content")).toBe(true);
    expect(isInView?.("Excluded")).toBe(false);
  });

  it("is undefined when a missing view file is contradicted by outOfViewPaths", () => {
    expect(createIsTopLevelPathInView(null, ["Excluded"])).toBeUndefined();
    expect(createIsTopLevelPathInView(null, [])?.("Content")).toBe(true);
  });

  it("follows tree-shaped view rules, keeping folders with an in-view descendant", () => {
    const isInView = createIsTopLevelPathInView(
      ["/Excluded", "/Partial", "!/Partial/Kept"],
      []
    );

    expect(isInView?.("Content")).toBe(true);
    expect(isInView?.("Excluded")).toBe(false);
    expect(isInView?.("Partial")).toBe(true);
  });

  it("is undefined for rules it cannot resolve per folder", () => {
    expect(createIsTopLevelPathInView(["*.tmp"], [])).toBeUndefined();
  });
});

describe("formatScanDuration", () => {
  it("formats seconds, minutes, and hours compactly", () => {
    expect(formatScanDuration(0)).toBe("0s");
    expect(formatScanDuration(45_000)).toBe("45s");
    expect(formatScanDuration(120_000)).toBe("2m");
    expect(formatScanDuration(130_000)).toBe("2m 10s");
    expect(formatScanDuration(3_600_000)).toBe("1h");
    expect(formatScanDuration(3_900_000)).toBe("1h 5m");
  });
});

describe("scanScopeKey", () => {
  it("ignores order", () => {
    expect(scanScopeKey(["b", "a"])).toBe(scanScopeKey(["a", "b"]));
  });

  it("keeps a path containing a newline apart from separate paths", () => {
    expect(scanScopeKey(["a\nb"])).not.toBe(scanScopeKey(["a", "b"]));
  });
});
