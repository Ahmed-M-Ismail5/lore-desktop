// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONFLICT_BACKUPS_DIR,
  createConflictBackupDir,
} from "./conflictBackupDir";
import { migrateMovedRepository } from "./migrateMovedRepository";

const {
  admitRepository,
  forgetKnownRepositoriesByPath,
  addRecentProject,
  removeRecentProject,
  migrateReduxStateScope,
  logError,
  userData,
} = vi.hoisted(() => ({
  admitRepository: vi.fn(),
  forgetKnownRepositoriesByPath: vi.fn(),
  addRecentProject: vi.fn(),
  removeRecentProject: vi.fn(),
  migrateReduxStateScope: vi.fn(),
  logError: vi.fn(),
  userData: { dir: "" },
}));

vi.mock("electron", () => ({ app: { getPath: () => userData.dir } }));

vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: logError, info: vi.fn() },
}));
vi.mock("./repositoryRegistry", () => ({
  admitRepository,
  forgetKnownRepositoriesByPath,
}));
vi.mock("../database/database", () => ({
  addRecentProject,
  removeRecentProject,
  migrateReduxStateScope,
}));

const root = mkdtempSync(path.join(tmpdir(), "migrate-moved-repo-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  userData.dir = mkdtempSync(path.join(root, "userdata-"));
  migrateReduxStateScope.mockReset();
  admitRepository.mockReset();
  forgetKnownRepositoriesByPath.mockReset();
  addRecentProject.mockReset();
  removeRecentProject.mockReset();
  logError.mockClear();
});

describe("migrateMovedRepository", () => {
  it("admits the target, drops the source's registry rows, and moves the recent-projects entry", () => {
    const sourcePath = path.join(root, "source");
    const targetPath = path.join(root, "target");

    migrateMovedRepository(sourcePath, targetPath);

    expect(admitRepository).toHaveBeenCalledExactlyOnceWith(
      targetPath,
      "confirmed"
    );
    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledExactlyOnceWith(
      sourcePath
    );
    expect(removeRecentProject).toHaveBeenCalledExactlyOnceWith(sourcePath);
    expect(addRecentProject).toHaveBeenCalledExactlyOnceWith(
      targetPath,
      "target"
    );
  });

  it("still runs the remaining steps when a step throws", () => {
    admitRepository.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    const sourcePath = path.join(root, "source-2");
    const targetPath = path.join(root, "target-2");

    expect(() => migrateMovedRepository(sourcePath, targetPath)).not.toThrow();

    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledOnce();
    expect(removeRecentProject).toHaveBeenCalledOnce();
    expect(addRecentProject).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledOnce();
  });

  it("re-keys the scoped Redux state from the source to the target", () => {
    const sourcePath = path.join(root, "source-3");
    const targetPath = path.join(root, "target-3");

    migrateMovedRepository(sourcePath, targetPath);

    expect(migrateReduxStateScope).toHaveBeenCalledExactlyOnceWith(
      sourcePath,
      targetPath
    );
  });

  it("moves the conflict backups to the target's folder", () => {
    const sourcePath = path.join(root, "source-4");
    const targetPath = path.join(root, "target-4");
    mkdirSync(sourcePath);
    const sourceDir = createConflictBackupDir(userData.dir, sourcePath);
    writeFileSync(path.join(sourceDir, "mine.txt"), "mine");
    rmSync(sourcePath, { recursive: true });
    mkdirSync(targetPath);

    migrateMovedRepository(sourcePath, targetPath);

    const targetDir = createConflictBackupDir(userData.dir, targetPath);
    expect(targetDir).not.toBe(sourceDir);
    expect(existsSync(sourceDir)).toBe(false);
    expect(readFileSync(path.join(targetDir, "mine.txt"), "utf8")).toBe("mine");
  });

  it("merges into an existing target folder with the moved repository's files winning a collision", () => {
    const sourcePath = path.join(root, "source-5");
    const targetPath = path.join(root, "target-5");
    mkdirSync(sourcePath);
    mkdirSync(targetPath);
    const sourceDir = createConflictBackupDir(userData.dir, sourcePath);
    writeFileSync(path.join(sourceDir, "a.txt"), "source-a");
    writeFileSync(path.join(sourceDir, "b.txt"), "source-b");
    const targetDir = createConflictBackupDir(userData.dir, targetPath);
    writeFileSync(path.join(targetDir, "a.txt"), "target-a");
    rmSync(sourcePath, { recursive: true });

    migrateMovedRepository(sourcePath, targetPath);

    expect(readFileSync(path.join(targetDir, "a.txt"), "utf8")).toBe(
      "source-a"
    );
    expect(readFileSync(path.join(targetDir, "b.txt"), "utf8")).toBe(
      "source-b"
    );
    expect(existsSync(sourceDir)).toBe(false);
    expect(existsSync(path.join(userData.dir, CONFLICT_BACKUPS_DIR))).toBe(
      true
    );
  });
});
