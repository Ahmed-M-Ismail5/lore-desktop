// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { migrateMovedRepository } from "./migrateMovedRepository";

const {
  admitRepository,
  forgetKnownRepositoriesByPath,
  addRecentProject,
  removeRecentProject,
  logError,
} = vi.hoisted(() => ({
  admitRepository: vi.fn(),
  forgetKnownRepositoriesByPath: vi.fn(),
  addRecentProject: vi.fn(),
  removeRecentProject: vi.fn(),
  logError: vi.fn(),
}));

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
}));

const root = mkdtempSync(path.join(tmpdir(), "migrate-moved-repo-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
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
});
