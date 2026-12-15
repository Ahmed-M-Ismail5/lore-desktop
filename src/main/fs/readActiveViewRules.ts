// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { constants as fsConstants } from "fs";
import { lstat, open, stat } from "fs/promises";
import path from "path";

import { splitViewFileContent } from "@shared/viewFileRules";
import log from "electron-log";

import { MAX_VIEW_FILE_BYTES, MAX_VIEW_RULES } from "../lore/viewFile";
import {
  isRealPathInsideRoot,
  realpathRootCached,
  realpathWithVfsFallback,
  resolveInsideDirectory,
} from "../utils/resolveInsideDirectory";

import type { ActiveViewFile, ActiveViewRulesResult } from "@shared/fs";

// Where clone --view and view-changing syncs leave the active view; no SDK
// call reports it. .urc is the metadata folder's pre-rename name.
const METADATA_FOLDER_NAMES = [".lore", ".urc"];
const VIEW_FILE_NAME = "view";

// O_NONBLOCK: opening a FIFO for reading would otherwise wait for a writer.
// O_NOFOLLOW: a leaf swapped for a symlink after the lstat below fails with
// ELOOP instead of being followed. Windows defines neither.
const VIEW_FILE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NONBLOCK ?? 0) |
  (fsConstants.O_NOFOLLOW ?? 0);

const ABSENT: ActiveViewFile = { status: "absent" };
const UNREADABLE: ActiveViewFile = { status: "unreadable" };

const errorCode = (err: unknown): string | undefined =>
  err instanceof Error && "code" in err ? String(err.code) : undefined;

const isMissing = (err: unknown): boolean => {
  const code = errorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
};

// The folder's name, absent when neither exists, unreadable when one exists
// but can't be used (not a folder, or stat failed for another reason).
async function findMetadataFolder(
  repositoryPath: string
): Promise<string | ActiveViewFile> {
  for (const name of METADATA_FOLDER_NAMES) {
    try {
      const stats = await stat(path.join(repositoryPath, name));
      if (stats.isDirectory()) return name;
      log.warn("Refused to read the repository's active view file", {
        reason: `${name} is not a folder`,
      });
      return UNREADABLE;
    } catch (err) {
      if (isMissing(err)) continue;
      log.warn("Failed to read the repository's active view file", { err });
      return UNREADABLE;
    }
  }
  return ABSENT;
}

// Absent only when the view file is confirmed missing; every refusal and
// failure is unreadable, so callers never mistake one for "whole repository".
export async function readActiveViewRules(
  repositoryPath: string
): Promise<ActiveViewFile> {
  const folder = await findMetadataFolder(repositoryPath);
  if (typeof folder !== "string") return folder;

  let filePath: string;
  try {
    // A planted symlink at the view file must not make main read, and hand
    // the renderer, a file outside the repository.
    filePath = await resolveInsideDirectory(
      repositoryPath,
      `${folder}/${VIEW_FILE_NAME}`
    );
  } catch (err) {
    // resolveInsideDirectory's realpath also fails this way for a dangling
    // symlink, which is there, just unusable; only a missing entry is absent.
    if (isMissing(err)) {
      try {
        await lstat(path.join(repositoryPath, folder, VIEW_FILE_NAME));
      } catch (lstatErr) {
        if (isMissing(lstatErr)) return ABSENT;
      }
    }
    log.warn("Refused to read the repository's active view file", { err });
    return UNREADABLE;
  }

  // Without O_NOFOLLOW (Windows) open would follow a link whose target is
  // inside the repository and the checks after it would pass, so refuse a
  // link here on every platform. The open flags still cover a later swap.
  try {
    if ((await lstat(filePath)).isSymbolicLink()) {
      log.warn("Refused to read the repository's active view file", {
        reason: "the view file is a symbolic link",
      });
      return UNREADABLE;
    }
  } catch (err) {
    if (isMissing(err)) return ABSENT;
    log.warn("Failed to read the repository's active view file", { err });
    return UNREADABLE;
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, VIEW_FILE_OPEN_FLAGS);
    // fstat on the descriptor, so the type checked is the file that was
    // opened, before anything is allocated or read.
    const stats = await handle.stat();
    if (!stats.isFile()) return UNREADABLE;

    // An intermediate folder can be swapped between the containment check and
    // the open, so re-identify the opened file: its path must still resolve
    // inside the repository, to this same file.
    const realTarget = await realpathWithVfsFallback(filePath);
    const realRoot = await realpathRootCached(repositoryPath);
    if (
      !(await isRealPathInsideRoot(
        repositoryPath,
        realRoot,
        filePath,
        realTarget
      ))
    ) {
      log.warn("Refused to read the repository's active view file", {
        reason: "resolves outside the repository after opening",
      });
      return UNREADABLE;
    }
    const current = await stat(realTarget);
    // Some Windows filesystems report no file index (ino 0); containment
    // above is then the only check available.
    const hasFileIdentity = !(stats.ino === 0 && current.ino === 0);
    if (
      hasFileIdentity &&
      (current.dev !== stats.dev || current.ino !== stats.ino)
    ) {
      log.warn("Refused to read the repository's active view file", {
        reason: "the opened file is not the one at the checked path",
      });
      return UNREADABLE;
    }

    if (stats.size > MAX_VIEW_FILE_BYTES) {
      log.warn(
        `Active view file is ${stats.size} bytes, over the ${MAX_VIEW_FILE_BYTES}-byte limit`
      );
      return UNREADABLE;
    }
    // Bounded by the size just checked, even if the file grows meanwhile.
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
    const rules = splitViewFileContent(buffer.toString("utf8", 0, bytesRead));
    if (rules.length > MAX_VIEW_RULES) {
      log.warn(
        `Active view file has ${rules.length} rules, over the ${MAX_VIEW_RULES} limit`
      );
      return UNREADABLE;
    }
    return { status: "read", rules };
  } catch (err) {
    log.warn("Failed to read the repository's active view file", { err });
    return UNREADABLE;
  } finally {
    await handle?.close();
  }
}

// Takes nothing from the renderer: the root is the repository main has
// loaded, returned alongside so the caller can tell whose view this is.
export function createActiveViewRulesHandler(repositoryPath: string) {
  return async (): Promise<ActiveViewRulesResult> => ({
    repositoryPath,
    ...(await readActiveViewRules(repositoryPath)),
  });
}
