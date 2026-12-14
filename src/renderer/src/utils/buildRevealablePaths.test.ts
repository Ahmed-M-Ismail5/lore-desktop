// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { buildRevealablePaths } from "./buildRevealablePaths";

const pairwise = (path: string, outOfViewPaths: readonly string[]) =>
  outOfViewPaths.some(
    (excluded) => excluded === path || excluded.startsWith(`${path}/`)
  );

describe("buildRevealablePaths", () => {
  it("holds each excluded path and every folder above it", () => {
    const set = buildRevealablePaths(["Game/Content/Maps", "Docs"]);
    expect([...set].sort()).toEqual([
      "Docs",
      "Game",
      "Game/Content",
      "Game/Content/Maps",
    ]);
  });

  it("does not treat a name prefix as a parent folder", () => {
    const set = buildRevealablePaths(["Game/ContentExtra/a"]);
    expect(set.has("Game/Content")).toBe(false);
    expect(set.has("Game/ContentExtra")).toBe(true);
  });

  it("agrees with the pairwise check on mixed paths", () => {
    const excluded = ["A/b/c", "A/b", "B/x/y", "C", "D/e/f/g", "D/e2"];
    const set = buildRevealablePaths(excluded);
    const candidates = [
      "A",
      "A/b",
      "A/b/c",
      "A/bc",
      "B",
      "B/x",
      "B/x/y",
      "B/x/y/z",
      "C",
      "C/d",
      "D",
      "D/e",
      "D/e/f",
      "D/e2",
      "E",
    ];
    for (const path of candidates) {
      expect(set.has(path), path).toBe(pairwise(path, excluded));
    }
  });

  it("returns an empty set for no exclusions", () => {
    expect(buildRevealablePaths([]).size).toBe(0);
  });
});
