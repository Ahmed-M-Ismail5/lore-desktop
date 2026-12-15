// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { changelogGroups, isMainVersionBump } from "../changelogGroups";

const headings = {
  features: "Features",
  fixes: "Fixes",
  upgradeNotes: "Upgrade notes",
};

describe("changelogGroups", () => {
  it("is empty for an undefined entry", () => {
    expect(changelogGroups(undefined, headings)).toEqual([]);
  });

  it("renders a legacy flat-items entry as one unheaded group", () => {
    const entry = { version: "0.15.0", date: "2026-12-09", items: ["a", "b"] };
    expect(changelogGroups(entry, headings)).toEqual([{ items: ["a", "b"] }]);
  });

  it("renders a features/fixes entry as two headed groups", () => {
    const entry = {
      version: "0.15.1",
      date: "2026-12-15",
      features: ["new thing"],
      fixes: ["fixed thing"],
    };
    expect(changelogGroups(entry, headings)).toEqual([
      { heading: "Features", items: ["new thing"] },
      { heading: "Fixes", items: ["fixed thing"] },
    ]);
  });

  it("drops an empty features or fixes group rather than showing an empty heading", () => {
    const entry = { version: "0.15.1", date: "2026-12-15", features: ["x"] };
    expect(changelogGroups(entry, headings)).toEqual([
      { heading: "Features", items: ["x"] },
    ]);
  });

  it("puts upgradeNotes first, ahead of features/fixes or legacy items", () => {
    const withNew = {
      version: "0.16.0",
      date: "2026-12-20",
      upgradeNotes: ["re-authenticate after this update"],
      features: ["x"],
    };
    expect(changelogGroups(withNew, headings)).toEqual([
      {
        heading: "Upgrade notes",
        items: ["re-authenticate after this update"],
      },
      { heading: "Features", items: ["x"] },
    ]);

    const withLegacy = {
      version: "0.17.0",
      date: "2026-12-16",
      upgradeNotes: ["re-authenticate after this update"],
      items: ["y"],
    };
    expect(changelogGroups(withLegacy, headings)).toEqual([
      {
        heading: "Upgrade notes",
        items: ["re-authenticate after this update"],
      },
      { items: ["y"] },
    ]);
  });

  it("drops upgradeNotes on an interim patch release, even when authored", () => {
    const entry = {
      version: "0.15.1",
      date: "2026-12-15",
      upgradeNotes: ["re-authenticate after this update"],
      features: ["x"],
    };
    expect(changelogGroups(entry, headings)).toEqual([
      { heading: "Features", items: ["x"] },
    ]);
  });

  it("drops upgradeNotes on a nightly build, even with a stable-looking prefix", () => {
    const entry = {
      version: "0.15.0-nightly.3245",
      date: "2026-12-15",
      upgradeNotes: ["re-authenticate after this update"],
      features: ["x"],
    };
    expect(changelogGroups(entry, headings)).toEqual([
      { heading: "Features", items: ["x"] },
    ]);
  });

  it("is empty when the entry carries no items at all", () => {
    const entry = { version: "0.15.1", date: "2026-12-15" };
    expect(changelogGroups(entry, headings)).toEqual([]);
  });
});

describe("isMainVersionBump", () => {
  it("is true when the patch digit is a multiple of 100 (the SDK itself moved)", () => {
    expect(isMainVersionBump("0.15.0")).toBe(true);
    expect(isMainVersionBump("0.8.200")).toBe(true);
    expect(isMainVersionBump("0.8.300")).toBe(true);
  });

  it("is false for an interim patch-only release", () => {
    expect(isMainVersionBump("0.15.1")).toBe(false);
    expect(isMainVersionBump("0.8.201")).toBe(false);
    expect(isMainVersionBump("0.8.501")).toBe(false);
  });

  it("is false for an unparseable version", () => {
    expect(isMainVersionBump("not-a-version")).toBe(false);
  });

  it("is false for a nightly build, even with a stable-looking prefix", () => {
    expect(isMainVersionBump("0.15.0-nightly.3245")).toBe(false);
    expect(isMainVersionBump("0.8.200-nightly.42")).toBe(false);
  });
});
