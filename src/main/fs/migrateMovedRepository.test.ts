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
import { prepareMovedRepository } from "./migrateMovedRepository";

const {
  prepareAdmissionAsync,
  forgetKnownRepositoriesByPath,
  addRecentProject,
  removeRecentProject,
  migrateReduxStateScope,
  logError,
  userData,
} = vi.hoisted(() => ({
  prepareAdmissionAsync: vi.fn(),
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
  prepareAdmissionAsync,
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
  prepareAdmissionAsync.mockReset();
  forgetKnownRepositoriesByPath.mockReset();
  addRecentProject.mockReset();
  removeRecentProject.mockReset();
  logError.mockClear();
});

describe("prepareMovedRepository", () => {
  it("writes nothing until the returned commit runs", async () => {
    const commitAdmission = vi.fn();
    prepareAdmissionAsync.mockResolvedValue(commitAdmission);
    const sourcePath = path.join(root, "source");
    const targetPath = path.join(root, "target");

    const commit = await prepareMovedRepository(sourcePath, targetPath);

    expect(prepareAdmissionAsync).toHaveBeenCalledExactlyOnceWith(
      targetPath,
      "confirmed",
      undefined
    );
    expect(commitAdmission).not.toHaveBeenCalled();
    expect(forgetKnownRepositoriesByPath).not.toHaveBeenCalled();
    expect(removeRecentProject).not.toHaveBeenCalled();
    expect(addRecentProject).not.toHaveBeenCalled();

    await commit();

    expect(commitAdmission).toHaveBeenCalledOnce();
    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledExactlyOnceWith(
      sourcePath
    );
    expect(removeRecentProject).toHaveBeenCalledExactlyOnceWith(sourcePath);
    expect(addRecentProject).toHaveBeenCalledExactlyOnceWith(
      targetPath,
      "target"
    );
  });

  it("still runs the remaining commit steps when a step throws", async () => {
    prepareAdmissionAsync.mockResolvedValue(() => {
      throw new Error("database is locked");
    });
    const commit = await prepareMovedRepository(
      path.join(root, "source-2"),
      path.join(root, "target-2")
    );

    await commit();

    expect(forgetKnownRepositoriesByPath).toHaveBeenCalledOnce();
    expect(removeRecentProject).toHaveBeenCalledOnce();
    expect(addRecentProject).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledOnce();
  });
  it("rejects when aborted during preparation, leaving nothing to commit", async () => {
    const controller = new AbortController();
    prepareAdmissionAsync.mockImplementation(async () => {
      controller.abort();
      return vi.fn();
    });

    await expect(
      prepareMovedRepository(
        path.join(root, "s"),
        path.join(root, "t"),
        controller.signal
      )
    ).rejects.toThrow();
    expect(forgetKnownRepositoriesByPath).not.toHaveBeenCalled();
  });

  it("re-keys the scoped Redux state from the source to the target", async () => {
    const sourcePath = path.join(root, "source-3");
    const targetPath = path.join(root, "target-3");

    const commit = await prepareMovedRepository(sourcePath, targetPath);
    await commit();

    expect(migrateReduxStateScope).toHaveBeenCalledExactlyOnceWith(
      sourcePath,
      targetPath
    );
  });

  it("moves the conflict backups to the target's folder", async () => {
    const sourcePath = path.join(root, "source-4");
    const targetPath = path.join(root, "target-4");
    mkdirSync(sourcePath);
    const sourceDir = createConflictBackupDir(userData.dir, sourcePath);
    writeFileSync(path.join(sourceDir, "mine.txt"), "mine");
    rmSync(sourcePath, { recursive: true });
    mkdirSync(targetPath);

    const commit = await prepareMovedRepository(sourcePath, targetPath);
    await commit();

    const targetDir = createConflictBackupDir(userData.dir, targetPath);
    expect(targetDir).not.toBe(sourceDir);
    expect(existsSync(sourceDir)).toBe(false);
    expect(readFileSync(path.join(targetDir, "mine.txt"), "utf8")).toBe("mine");
  });

  it("merges into an existing target folder with the moved repository's files winning a collision", async () => {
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

    const commit = await prepareMovedRepository(sourcePath, targetPath);
    await commit();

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
