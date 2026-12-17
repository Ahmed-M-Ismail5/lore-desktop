// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createConflictBackupDir } from "./conflictBackupDir";
import { removeRepositoryRecords } from "./removeRepositoryRecords";

const {
  forgetKnownRepositoriesByPath,
  removeRecentProject,
  logError,
  userData,
} = vi.hoisted(() => ({
  forgetKnownRepositoriesByPath: vi.fn(),
  removeRecentProject: vi.fn(),
  logError: vi.fn(),
  userData: { dir: "" },
}));

vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));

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
  userData.dir = mkdtempSync(path.join(root, "userdata-"));
  forgetKnownRepositoriesByPath.mockReset();
  removeRecentProject.mockReset();
  logError.mockClear();
});

describe("removeRepositoryRecords", () => {
  it("drops the registry rows and the recent-projects entry", async () => {
    const repoPath = path.join(root, "deleted");

    await removeRepositoryRecords(repoPath, { removeBackups: true });

    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledExactlyOnceWith(
      repoPath
    );
    expect(removeRecentProject).toHaveBeenCalledExactlyOnceWith(repoPath);
  });

  it("still runs the remaining step when a step throws", async () => {
    forgetKnownRepositoriesByPath.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    const repoPath = path.join(root, "deleted-2");

    await expect(
      removeRepositoryRecords(repoPath, { removeBackups: true })
    ).resolves.toBeUndefined();

    expect(removeRecentProject).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledOnce();
  });

  it("removes the repository's conflict backups folder", async () => {
    const repoPath = path.join(root, "deleted-3");
    mkdirSync(repoPath);
    const backupDir = createConflictBackupDir(userData.dir, repoPath);
    rmSync(repoPath, { recursive: true });

    await removeRepositoryRecords(repoPath, { removeBackups: true });

    expect(existsSync(backupDir)).toBe(false);
    expect(logError).not.toHaveBeenCalled();
  });

  it("keeps the conflict backups when removeBackups is false", async () => {
    const repoPath = path.join(root, "moved");
    mkdirSync(repoPath);
    const backupDir = createConflictBackupDir(userData.dir, repoPath);
    rmSync(repoPath, { recursive: true });

    await removeRepositoryRecords(repoPath, { removeBackups: false });

    expect(existsSync(backupDir)).toBe(true);
    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledOnce();
    expect(removeRecentProject).toHaveBeenCalledOnce();
  });

  it("ignores a repository that has no conflict backups folder", async () => {
    await removeRepositoryRecords(path.join(root, "never-backed-up"), {
      removeBackups: true,
    });

    expect(logError).not.toHaveBeenCalled();
  });
});
