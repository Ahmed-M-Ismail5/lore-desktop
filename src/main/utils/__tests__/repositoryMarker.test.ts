// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { stat } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { REPOSITORY_METADATA_FOLDER_NAMES } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hasRepositoryMarker,
  hasRepositoryMarkerAsync,
} from "../repositoryMarker";

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, stat: vi.fn(actual.stat as typeof stat) };
});

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "repository-marker-"));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("hasRepositoryMarker", () => {
  it("accepts the current .lore folder", () => {
    mkdirSync(path.join(repo, ".lore"));
    expect(hasRepositoryMarker(repo)).toBe(true);
  });

  it("accepts the legacy .urc folder", () => {
    mkdirSync(path.join(repo, ".urc"));
    expect(hasRepositoryMarker(repo)).toBe(true);
  });

  it("rejects a folder whose metadata was deleted", () => {
    mkdirSync(path.join(repo, ".lore"));
    rmSync(path.join(repo, ".lore"), { recursive: true });
    expect(hasRepositoryMarker(repo)).toBe(false);
  });

  it("rejects a regular file in place of the folder", () => {
    writeFileSync(path.join(repo, ".lore"), "");
    expect(hasRepositoryMarker(repo)).toBe(false);
  });

  it("accepts a symlink to a metadata folder", () => {
    mkdirSync(path.join(repo, "real-lore"));
    symlinkSync(path.join(repo, "real-lore"), path.join(repo, ".lore"));
    expect(hasRepositoryMarker(repo)).toBe(true);
  });

  it("returns false instead of throwing for a file path", () => {
    writeFileSync(path.join(repo, "file.txt"), "");
    expect(hasRepositoryMarker(path.join(repo, "file.txt"))).toBe(false);
  });

  it("still accepts the repo while one of two markers remains", () => {
    mkdirSync(path.join(repo, ".lore"));
    mkdirSync(path.join(repo, ".urc"));
    rmSync(path.join(repo, ".urc"), { recursive: true });
    expect(hasRepositoryMarker(repo)).toBe(true);
  });
});

describe("hasRepositoryMarkerAsync", () => {
  it("accepts .lore and the legacy .urc folder", async () => {
    mkdirSync(path.join(repo, ".urc"));
    expect(await hasRepositoryMarkerAsync(repo)).toBe(true);
  });

  it("rejects a marker that is a file and a missing directory", async () => {
    writeFileSync(path.join(repo, ".lore"), "");
    expect(await hasRepositoryMarkerAsync(repo)).toBe(false);
    expect(await hasRepositoryMarkerAsync(path.join(repo, "nope"))).toBe(false);
  });

  it("stops at the first valid marker without probing the second", async () => {
    mkdirSync(path.join(repo, REPOSITORY_METADATA_FOLDER_NAMES[0]));
    vi.mocked(stat).mockClear();
    expect(await hasRepositoryMarkerAsync(repo)).toBe(true);
    expect(stat).toHaveBeenCalledTimes(1);
  });
});
