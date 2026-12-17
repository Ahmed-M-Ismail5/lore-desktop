// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lstat } from "fs/promises";
import path from "path";

import { shell } from "electron";
import log from "electron-log";

import { findKnownRepository } from "./repositoryRegistry";

import type { RepositoryActionResult } from "@shared/fs";

// Reveals rather than opens: showItemInFolder only selects the item in Finder
// or Explorer, so a path swapped for an executable, .app or symlink to one
// (e.g. on a network share, after registration) is shown, never launched. The
// probes are async so an offline share cannot block the main process.
type Probe = "directory" | "rejected" | "missing" | "error";

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function probeDirectory(candidate: string): Promise<Probe> {
  // lstat follows links in earlier components, so every ancestor is checked:
  // a link above the candidate would reveal an unrelated location.
  let current = candidate;
  for (;;) {
    try {
      const stats = await lstat(current);
      if (!stats.isDirectory() || stats.isSymbolicLink()) return "rejected";
    } catch (error) {
      return isAbsent(error) ? "missing" : "error";
    }
    const parent = path.dirname(current);
    if (parent === current) return "directory";
    current = parent;
  }
}

async function exists(candidate: string): Promise<boolean | "error"> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    return isAbsent(error) ? false : "error";
  }
}

// A missing entry (renamed or moved folder) reveals its own nearest existing
// parent, never another clone of the same repository: lookup is by the entry's
// key, which hashes its path. A probe failure other than absence stops the
// walk, since a closer parent may exist that cannot be inspected.
async function revealNearestExistingParent(
  missingPath: string
): Promise<boolean> {
  let current = path.dirname(missingPath);
  for (;;) {
    const probe = await probeDirectory(current);
    if (probe === "directory") break;
    if (probe === "error") return false;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  shell.showItemInFolder(current);
  return true;
}

export async function openRepositoryFolder(
  key: unknown
): Promise<RepositoryActionResult> {
  const repoPath = findKnownRepository(key);
  if (!repoPath) {
    log.warn("Refused to open repository folder: not a known repository");
    return { ok: false, reason: "not-registered" };
  }
  const present = await exists(repoPath);
  if (present === "error") return { ok: false, reason: "not-a-repository" };
  if (present) {
    shell.showItemInFolder(repoPath);
    return { ok: true };
  }
  if (!(await revealNearestExistingParent(repoPath))) {
    return { ok: false, reason: "not-a-repository" };
  }
  return { ok: true };
}
