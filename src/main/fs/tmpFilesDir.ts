// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Per-repository temp directory main owns and confines fileWrite.output to.
// In its own module so loreInvokePolicy can confine paths here without
// importing fs.ts (electron, watcher, uasset worker).

import { mkdtempSync } from "fs";
import { lstat, readdir, rm } from "fs/promises";
import os from "os";
import path from "path";

let tmpFilesDir: string | null = null;

// Distinct from the other lore-desktop-* temp folders (view files, preview
// clones, plugin installs), so the sweep below can only match these.
export const TMP_FILES_DIR_PREFIX = "lore-desktop-files-";

// A load's folder is removed at unload; one left by a crash is removed by a
// later load once the process named in it is gone. Folder times can't show
// liveness: writes to files already inside don't update the folder's mtime.
const OWNER_PID = new RegExp(`^${TMP_FILES_DIR_PREFIX}(\\d+)-`);

// EPERM means the pid now belongs to another user's process, so the instance
// that made the folder (same user, checked below) is gone.
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function sweepStaleTmpFilesDirs(): Promise<void> {
  const root = os.tmpdir();
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    const ownerPid = Number(OWNER_PID.exec(name)?.[1]);
    if (!ownerPid || isProcessAlive(ownerPid)) continue;
    const dir = path.join(root, name);
    try {
      const stats = await lstat(dir);
      // The temp root is shared: skip links and anything another user owns.
      if (!stats.isDirectory() || (uid !== undefined && stats.uid !== uid)) {
        continue;
      }
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a folder that cannot be checked or removed is left.
    }
  }
}

// A fresh, private (0700) directory per load and per app instance, named with
// this process's pid for the sweep. A name derived from the repository would
// be shared by two repositories with the same folder name and by concurrent
// instances, and predictable to anything else on the machine.
export function createTmpFilesDir(repositoryPath: string): string {
  void removeTmpFilesDir();
  // Async so a large stale tree or stalled temp filesystem cannot block the
  // event loop during activation.
  void sweepStaleTmpFilesDirs();
  const repoName = path.basename(repositoryPath).replace(/[^\w.-]/g, "_");
  tmpFilesDir = mkdtempSync(
    path.join(os.tmpdir(), `${TMP_FILES_DIR_PREFIX}${process.pid}-${repoName}-`)
  );
  return tmpFilesDir;
}

// "" while no repository is loaded: no directory to write into; callers treat as refusal.
export function getTmpFilesDir(): string {
  return tmpFilesDir ?? "";
}

// Recursive: the directory is this load's alone, so whatever is left in it is
// ours to remove. The path is forgotten synchronously and the delete runs
// async, so a large tree cannot block the event loop.
export async function removeTmpFilesDir(): Promise<void> {
  const dir = tmpFilesDir;
  if (!dir) return;
  tmpFilesDir = null;
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Ignore errors during cleanup
  }
}
