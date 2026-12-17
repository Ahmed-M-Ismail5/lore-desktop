// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONFLICT_BACKUPS_DIR,
  createConflictBackupDir,
  forgetConflictBackupDir,
  getConflictBackupDir,
  migrateConflictBackups,
  removeConflictBackups,
} from "./conflictBackupDir";
import {
  createTmpFilesDir,
  getTmpFilesDir,
  removeTmpFilesDir,
} from "./tmpFilesDir";

import type * as FsPromisesModule from "fs/promises";

const renameFailure = vi.hoisted(() => ({ fail: false }));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  const rename: typeof actual.rename = async (from, to) => {
    if (renameFailure.fail) throw new Error("EBUSY: simulated locked file");
    return actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, rename }, rename };
});

const isPosix = process.platform !== "win32";

let userData: string;
let repoRoot: string;

beforeEach(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), "conflict-backup-userdata-"));
  repoRoot = mkdtempSync(path.join(os.tmpdir(), "conflict-backup-repos-"));
});

afterEach(() => {
  renameFailure.fail = false;
  forgetConflictBackupDir();
  removeTmpFilesDir();
  rmSync(userData, { recursive: true, force: true });
  rmSync(repoRoot, { recursive: true, force: true });
});

function makeRepo(...segments: string[]): string {
  const dir = path.join(repoRoot, ...segments);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("conflictBackupDir", () => {
  it("is empty while no repository is loaded", () => {
    expect(getConflictBackupDir()).toBe("");
  });

  it("creates a private per-repository directory under userData", () => {
    const dir = createConflictBackupDir(userData, makeRepo("game"));

    expect(path.dirname(dir)).toBe(path.join(userData, CONFLICT_BACKUPS_DIR));
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{64}$/);
    expect(getConflictBackupDir()).toBe(dir);
    if (isPosix) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.dirname(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it("gives two repositories with the same folder name different directories", () => {
    const first = createConflictBackupDir(userData, makeRepo("team-a", "game"));
    const second = createConflictBackupDir(
      userData,
      makeRepo("team-b", "game")
    );

    expect(second).not.toBe(first);
  });

  it("keeps a backup across a temp-root teardown and a new load", async () => {
    const repo = makeRepo("game");
    const firstTmp = createTmpFilesDir(repo);
    const firstBackupDir = createConflictBackupDir(userData, repo);
    writeFileSync(path.join(firstBackupDir, "a.txt"), "<<<<<<< ours");

    await removeTmpFilesDir();
    forgetConflictBackupDir();
    const secondTmp = createTmpFilesDir(repo);
    const secondBackupDir = createConflictBackupDir(userData, repo);

    expect(getTmpFilesDir()).toBe(secondTmp);
    expect(secondTmp).not.toBe(firstTmp);
    expect(existsSync(firstTmp)).toBe(false);
    expect(secondBackupDir).toBe(firstBackupDir);
    expect(readFileSync(path.join(secondBackupDir, "a.txt"), "utf-8")).toBe(
      "<<<<<<< ours"
    );
  });

  it.runIf(isPosix)(
    "finds the same directory through a symlinked repository path",
    () => {
      const repo = makeRepo("game");
      const link = path.join(repoRoot, "game-link");
      symlinkSync(repo, link, "dir");

      expect(createConflictBackupDir(userData, link)).toBe(
        createConflictBackupDir(userData, repo)
      );
    }
  );

  it.runIf(isPosix)("refuses a symlinked backups root", () => {
    const elsewhere = makeRepo("elsewhere");
    symlinkSync(elsewhere, path.join(userData, CONFLICT_BACKUPS_DIR), "dir");

    expect(() => createConflictBackupDir(userData, makeRepo("game"))).toThrow(
      /not a plain directory/
    );
    expect(getConflictBackupDir()).toBe("");
  });

  it.runIf(isPosix)("refuses a symlinked per-repository directory", () => {
    const repo = makeRepo("game");
    const dir = createConflictBackupDir(userData, repo);
    rmSync(dir, { recursive: true });
    symlinkSync(makeRepo("elsewhere"), dir, "dir");

    expect(() => createConflictBackupDir(userData, repo)).toThrow(
      /not a plain directory/
    );
    expect(getConflictBackupDir()).toBe("");
  });

  it("refuses a file in place of the backups root", () => {
    writeFileSync(path.join(userData, CONFLICT_BACKUPS_DIR), "x");

    expect(() => createConflictBackupDir(userData, makeRepo("game"))).toThrow(
      /not a plain directory/
    );
  });

  it.runIf(isPosix)("tightens an existing directory to 0700", () => {
    const repo = makeRepo("game");
    const dir = createConflictBackupDir(userData, repo);
    chmodSync(dir, 0o755);

    createConflictBackupDir(userData, repo);

    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  describe("migrateConflictBackups", () => {
    function backupFile(repo: string, rel: string, content: string): void {
      const file = path.join(createConflictBackupDir(userData, repo), rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }

    it("is a no-op when the source has no backups", async () => {
      await expect(
        migrateConflictBackups(userData, makeRepo("a"), makeRepo("b"))
      ).resolves.toBeUndefined();
    });

    it("moves the folder when the target has none", async () => {
      const source = makeRepo("a");
      const target = makeRepo("b");
      backupFile(source, "x.txt", "one");

      await migrateConflictBackups(userData, source, target);

      const dir = createConflictBackupDir(userData, target);
      expect(readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("one");
    });

    it("keeps a target directory when a source file takes its name", async () => {
      const source = makeRepo("a");
      const target = makeRepo("b");
      backupFile(source, "assets", "source-file");
      backupFile(target, "assets/scene.txt", "target-scene");

      await migrateConflictBackups(userData, source, target);

      const dir = createConflictBackupDir(userData, target);
      expect(readFileSync(path.join(dir, "assets"), "utf8")).toBe(
        "source-file"
      );
      const displaced = `${path.basename(dir)}.displaced`;
      const root = path.join(userData, CONFLICT_BACKUPS_DIR, displaced);
      const [entry] = readdirSync(root);
      expect(readFileSync(path.join(root, entry, "scene.txt"), "utf8")).toBe(
        "target-scene"
      );
    });

    it("keeps the target copy when installing a colliding source file fails", async () => {
      const source = makeRepo("a");
      const target = makeRepo("b");
      backupFile(source, "x.txt", "source-x");
      backupFile(target, "x.txt", "target-x");

      renameFailure.fail = true;
      await expect(
        migrateConflictBackups(userData, source, target)
      ).rejects.toThrow(/EBUSY/);
      renameFailure.fail = false;

      const dir = createConflictBackupDir(userData, target);
      expect(readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("target-x");
    });

    it("keeps distinct files under a shared parent and lets the source win a collision", async () => {
      const source = makeRepo("a");
      const target = makeRepo("b");
      const sourceDir = createConflictBackupDir(userData, source);
      backupFile(source, "src/a.txt", "source-a");
      backupFile(source, "src/same.txt", "source-same");
      backupFile(target, "src/b.txt", "target-b");
      backupFile(target, "src/same.txt", "target-same");

      await migrateConflictBackups(userData, source, target);

      const dir = createConflictBackupDir(userData, target);
      const read = (f: string): string =>
        readFileSync(path.join(dir, "src", f), "utf8");
      expect(read("a.txt")).toBe("source-a");
      expect(read("b.txt")).toBe("target-b");
      expect(read("same.txt")).toBe("source-same");
      expect(existsSync(sourceDir)).toBe(false);
    });

    it.runIf(isPosix)("refuses a symlinked target directory", async () => {
      const source = makeRepo("a");
      const target = makeRepo("b");
      backupFile(source, "x.txt", "one");
      const targetDir = createConflictBackupDir(userData, target);
      const outside = mkdtempSync(path.join(os.tmpdir(), "outside-"));
      rmSync(targetDir, { recursive: true });
      symlinkSync(outside, targetDir);

      try {
        await expect(
          migrateConflictBackups(userData, source, target)
        ).rejects.toThrow(/not a plain directory/);
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it.runIf(isPosix)("refuses a symlinked backups root", async () => {
      const source = makeRepo("a");
      backupFile(source, "x.txt", "one");
      const outside = mkdtempSync(path.join(os.tmpdir(), "outside-"));
      const root = path.join(userData, CONFLICT_BACKUPS_DIR);
      renameSync(root, outside + "-real");
      symlinkSync(outside + "-real", root);

      try {
        await expect(
          migrateConflictBackups(userData, source, makeRepo("b"))
        ).rejects.toThrow(/not a plain directory/);
        await expect(removeConflictBackups(userData, source)).rejects.toThrow(
          /not a plain directory/
        );
        expect(readdirSync(outside + "-real")).toHaveLength(1);
      } finally {
        rmSync(outside, { recursive: true, force: true });
        rmSync(outside + "-real", { recursive: true, force: true });
      }
    });
  });

  describe("removeConflictBackups", () => {
    it("removes a plain backup folder and ignores a missing one", async () => {
      const repo = makeRepo("a");
      const dir = createConflictBackupDir(userData, repo);

      await removeConflictBackups(userData, repo);
      await removeConflictBackups(userData, repo);

      expect(existsSync(dir)).toBe(false);
    });

    it.runIf(isPosix)("refuses a symlinked backup folder", async () => {
      const repo = makeRepo("a");
      const dir = createConflictBackupDir(userData, repo);
      const outside = mkdtempSync(path.join(os.tmpdir(), "outside-"));
      writeFileSync(path.join(outside, "keep.txt"), "x");
      rmSync(dir, { recursive: true });
      symlinkSync(outside, dir);

      try {
        await expect(removeConflictBackups(userData, repo)).rejects.toThrow(
          /not a plain directory/
        );
        expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});
