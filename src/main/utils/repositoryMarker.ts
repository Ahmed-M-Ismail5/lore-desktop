// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { statSync } from "fs";
import { stat } from "fs/promises";
import path from "path";

import { REPOSITORY_METADATA_FOLDER_NAMES } from "@shared/fs";

// Repository announces itself with .lore (or .urc from before the rename).
// Cheap and spoofable: only decides whether a folder may be opened, not
// whether it may be deleted (DELETE_REPOSITORY checks with the SDK instead).
// stat, not lstat: a symlinked metadata folder still counts.
function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    // Missing, or `directory` is itself a file (ENOTDIR): not a repository.
    return false;
  }
}

export function hasRepositoryMarker(directory: string): boolean {
  return REPOSITORY_METADATA_FOLDER_NAMES.some((name) =>
    isDirectory(path.join(directory, name))
  );
}
async function isDirectoryAsync(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch (error) {
    // Only confirmed absence counts; EACCES/EIO etc. leave the check inconclusive.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

// Async twin for callers under a timeout: a stalled share must not block the
// main thread, or the timer could never fire.
export async function hasRepositoryMarkerAsync(
  directory: string
): Promise<boolean> {
  // Sequential on purpose: a valid first marker must not wait on a stalled second.
  for (const name of REPOSITORY_METADATA_FOLDER_NAMES) {
    if (await isDirectoryAsync(path.join(directory, name))) return true;
  }
  return false;
}
