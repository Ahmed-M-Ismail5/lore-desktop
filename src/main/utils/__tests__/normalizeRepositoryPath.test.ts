// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  normalizeRepositoryPath,
  normalizeRepositoryPathAsync,
} from "../normalizeRepositoryPath";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "normalize-repo-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("normalizeRepositoryPathAsync", () => {
  it("resolves a symlinked parent like the sync version", async () => {
    mkdirSync(path.join(root, "real"));
    symlinkSync(path.join(root, "real"), path.join(root, "link"));
    const input = path.join(root, "link") + path.sep;

    expect(await normalizeRepositoryPathAsync(input)).toBe(
      path.join(root, "real")
    );
    expect(await normalizeRepositoryPathAsync(input)).toBe(
      normalizeRepositoryPath(input)
    );
  });

  it("falls back to the resolved path when it does not exist", async () => {
    const missing = path.join(root, "missing", "..", "gone");
    expect(await normalizeRepositoryPathAsync(missing)).toBe(
      path.join(root, "gone")
    );
  });

  it("returns an empty path unchanged", async () => {
    expect(await normalizeRepositoryPathAsync("")).toBe("");
  });
});
