// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Conflict backups live outside the per-load temp root: initConflictFile reads
// the marker copy back after merge middleware has overwritten the working copy,
// and a merge can be resumed after a restart, when the temp root is gone.

import { createHash, randomUUID } from "crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "fs";
import { lstat, readdir, rename, rm } from "fs/promises";
import path from "path";

export const CONFLICT_BACKUPS_DIR = "conflict-backups";

let conflictBackupDir: string | null = null;

// Stable per repository so the next load finds the same backups.
export function createConflictBackupDir(
  userDataPath: string,
  repositoryPath: string,
  isCanonical = false
): string {
  conflictBackupDir = null;
  const root = path.join(userDataPath, CONFLICT_BACKUPS_DIR);
  const dir = path.join(root, conflictBackupId(repositoryPath, isCanonical));
  ensurePrivateDirectory(root);
  ensurePrivateDirectory(dir);
  conflictBackupDir = dir;
  return dir;
}

export async function removeConflictBackups(
  userDataPath: string,
  repositoryPath: string,
  isCanonical = false
): Promise<void> {
  const root = path.join(userDataPath, CONFLICT_BACKUPS_DIR);
  if (!(await isPlainDirectoryAsync(root))) return;
  const dir = path.join(root, conflictBackupId(repositoryPath, isCanonical));
  if (!(await existsOrLinkAsync(dir))) return;
  await assertPlainDirectoryAsync(dir);
  await rm(dir, { recursive: true, force: true });
}

// The target's folder may already exist (created on load, or left by a repository
// that used the path before). The source is the moved repository's own data, so it
// wins a file collision; target-only files stay. Merged per directory.
export async function migrateConflictBackups(
  userDataPath: string,
  sourcePath: string,
  targetPath: string,
  isCanonical = false
): Promise<void> {
  const root = path.join(userDataPath, CONFLICT_BACKUPS_DIR);
  const sourceDir = path.join(root, conflictBackupId(sourcePath, isCanonical));
  const targetDir = path.join(root, conflictBackupId(targetPath, isCanonical));
  if (sourceDir === targetDir || !(await existsOrLinkAsync(sourceDir))) return;
  await assertPlainDirectoryAsync(root);
  await assertPlainDirectoryAsync(sourceDir);
  if (!(await existsOrLinkAsync(targetDir))) {
    await rename(sourceDir, targetDir);
    return;
  }
  await assertPlainDirectoryAsync(targetDir);
  await mergeDirectory(
    sourceDir,
    targetDir,
    path.join(root, `${conflictBackupId(targetPath, isCanonical)}.displaced`)
  );
  await rm(sourceDir, { recursive: true, force: true });
}

async function mergeDirectory(
  sourceDir: string,
  targetDir: string,
  displacedDir: string
): Promise<void> {
  for (const entry of await readdir(sourceDir)) {
    const from = path.join(sourceDir, entry);
    const to = path.join(targetDir, entry);
    if (!(await existsOrLinkAsync(to))) {
      await rename(from, to);
      continue;
    }
    const fromStats = await lstat(from);
    const toStats = await lstat(to);
    const fromIsDir = fromStats.isDirectory() && !fromStats.isSymbolicLink();
    const toIsDir = toStats.isDirectory() && !toStats.isSymbolicLink();
    if (fromIsDir && toIsDir) {
      await mergeDirectory(from, to, displacedDir);
      continue;
    }
    if (toIsDir || fromIsDir) {
      // A rename cannot replace across file/directory kinds; keep the target
      // rather than deleting backups whose paths do not collide.
      ensurePrivateDirectory(displacedDir);
      await rename(
        to,
        path.join(displacedDir, `${Date.now()}-${randomUUID()}`)
      );
    }
    // File over file: rename replaces atomically, so a failure leaves the
    // target copy intact.
    await rename(from, to);
  }
}

async function existsOrLinkAsync(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

async function isPlainDirectoryAsync(p: string): Promise<boolean> {
  if (!(await existsOrLinkAsync(p))) return false;
  await assertPlainDirectoryAsync(p);
  return true;
}

async function assertPlainDirectoryAsync(dir: string): Promise<void> {
  const stats = await lstat(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `conflict backup path ${dir} is not a plain directory; refusing to use it`
    );
  }
}

function assertPlainDirectory(dir: string): void {
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `conflict backup path ${dir} is not a plain directory; refusing to use it`
    );
  }
}

// "" while no repository is loaded or the directory was refused; callers treat as refusal.
export function getConflictBackupDir(): string {
  return conflictBackupDir ?? "";
}

// Leaves the backups on disk: merge abort, file reset and the merge commit
// remove them through REMOVE_TEMP_FILE.
export function forgetConflictBackupDir(): void {
  conflictBackupDir = null;
}

// Hashed so the folder name is fixed-length and carries no user path text.
// Realpath so a symlinked or differently spelled path to the same repository
// finds the same backups.
// isCanonical skips the sync realpath, which can block the main thread on a
// stalled mount, when the caller already resolved the path asynchronously.
function conflictBackupId(repositoryPath: string, isCanonical = false): string {
  let canonicalPath: string;
  if (isCanonical) {
    canonicalPath = repositoryPath;
  } else {
    try {
      canonicalPath = realpathSync.native(repositoryPath);
    } catch {
      // A moved or deleted repository no longer exists; canonicalise its parent
      // so the id matches the one hashed while it still did.
      const resolved = path.resolve(repositoryPath);
      try {
        canonicalPath = path.join(
          realpathSync.native(path.dirname(resolved)),
          path.basename(resolved)
        );
      } catch {
        canonicalPath = resolved;
      }
    }
  }
  return createHash("sha256").update(canonicalPath).digest("hex");
}

// One level at a time, not mkdirSync({ recursive: true }), which accepts a
// symlink already planted at the leaf. mkdir's mode does not apply to an
// existing directory, so an existing one is tightened to 0700.
// Residual TOCTOU: a same-user process can still swap a level after the check.
function ensurePrivateDirectory(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  assertPlainDirectory(dir);
  const stats = lstatSync(dir);
  if (process.platform !== "win32" && (stats.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
  }
}
