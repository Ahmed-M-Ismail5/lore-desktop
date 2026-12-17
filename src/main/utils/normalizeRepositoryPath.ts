// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import fs from "fs";
import path from "path";

// Canonical absolute path for a repository:
// 1. `path.resolve` produces an absolute path, normalizes separators, and
//    drops trailing separators.
// 2. `fs.realpathSync.native` resolves symlinks and, on case-insensitive
//    filesystems (macOS APFS, Windows NTFS), restores the on-disk casing.
//    Best-effort: if the path doesn't exist yet, fall back to the resolved
//    string so we still get the separator/trailing-slash benefits.
export function normalizeRepositoryPath(p: string): string {
  if (!p) return p;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

// Async twin for callers on Electron's main thread, where a stalled network
// mount would block the sync realpath and freeze the process.
export async function normalizeRepositoryPathAsync(p: string): Promise<string> {
  if (!p) return p;
  const resolved = path.resolve(p);
  try {
    return await fs.promises.realpath(resolved, { encoding: "utf8" });
  } catch {
    return resolved;
  }
}
