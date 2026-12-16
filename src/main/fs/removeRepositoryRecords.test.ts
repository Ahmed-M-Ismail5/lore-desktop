// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { removeRepositoryRecords } from "./removeRepositoryRecords";

const { forgetKnownRepositoriesByPath, removeRecentProject, logError } =
  vi.hoisted(() => ({
    forgetKnownRepositoriesByPath: vi.fn(),
    removeRecentProject: vi.fn(),
    logError: vi.fn(),
  }));

vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: logError, info: vi.fn() },
}));
vi.mock("./repositoryRegistry", () => ({ forgetKnownRepositoriesByPath }));
vi.mock("../database/database", () => ({ removeRecentProject }));

const root = mkdtempSync(path.join(tmpdir(), "remove-deleted-repo-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  forgetKnownRepositoriesByPath.mockReset();
  removeRecentProject.mockReset();
  logError.mockClear();
});

describe("removeRepositoryRecords", () => {
  it("drops the registry rows and the recent-projects entry", () => {
    const repoPath = path.join(root, "deleted");

    removeRepositoryRecords(repoPath);

    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledExactlyOnceWith(
      repoPath
    );
    expect(removeRecentProject).toHaveBeenCalledExactlyOnceWith(repoPath);
  });

  it("still runs the remaining step when a step throws", () => {
    forgetKnownRepositoriesByPath.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    const repoPath = path.join(root, "deleted-2");

    expect(() => removeRepositoryRecords(repoPath)).not.toThrow();

    expect(removeRecentProject).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledOnce();
  });
});
