// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  addCoveredScanPaths,
  reconcileRemainingScanPaths,
  uncoverScanPath,
} from "../scanCoverage";

describe("reconcileRemainingScanPaths", () => {
  it("adds top-level folders no completed scan has covered", () => {
    expect(
      reconcileRemainingScanPaths(
        ["Source"],
        ["Content", "Source", "Tools"],
        ["Content"]
      )
    ).toEqual(["Source", "Tools"]);
  });

  it("drops covered paths and duplicates", () => {
    expect(
      reconcileRemainingScanPaths(
        ["Source", "Content"],
        ["Content", "Source"],
        ["Content", "Source"]
      )
    ).toEqual([]);
  });
});

describe("addCoveredScanPaths", () => {
  it("unions without duplicates", () => {
    expect(addCoveredScanPaths(["Content"], ["Content", "Source"])).toEqual([
      "Content",
      "Source",
    ]);
  });
});

describe("uncoverScanPath", () => {
  it("uncovers the folder containing the change", () => {
    expect(uncoverScanPath(["Content", "Source"], "Content/Maps")).toEqual([
      "Source",
    ]);
  });

  it("uncovers folders under a changed ancestor and everything for the root", () => {
    expect(uncoverScanPath(["Content/Maps", "Source"], "Content")).toEqual([
      "Source",
    ]);
    expect(uncoverScanPath(["Content", "Source"], "")).toEqual([]);
  });

  it("does not treat a sibling with a shared prefix as covered", () => {
    expect(uncoverScanPath(["Content"], "ContentExtra")).toEqual(["Content"]);
  });

  it("keeps undefined when nothing is tracked", () => {
    expect(uncoverScanPath(undefined, "Content")).toBeUndefined();
  });
});
