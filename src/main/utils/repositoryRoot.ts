// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Whether a path shapes a real repository: the on-disk marker first (cheap,
// and fakeable by creating a `.lore`/`.urc` folder anywhere), then a
// short-lived cache of paths the SDK already verified, then the SDK itself
// (timeout-bounded so a dead network share can't hang every caller). Passing
// either only proves the path is *some* real repository, not one this caller
// was granted — callers (admission, activation, the renderer-targeted IPC
// gate) decide authorization themselves. One copy, so there's one cache to
// write, read, and evict.

import log from "electron-log";

import { displayPath } from "./displayPath";
import {
  isRepositoryWithTimeout,
  REPOSITORY_CHECK_TIMEOUT_MS,
} from "./isRepositoryWithTimeout";
import {
  normalizeRepositoryPath,
  normalizeRepositoryPathAsync,
} from "./normalizeRepositoryPath";
import { hasRepositoryMarkerAsync } from "./repositoryMarker";

import type { RepositoryCheckOutcome } from "./isRepositoryWithTimeout";

// Keyed by normalized path, a user-controlled string — Object.create(null)
// avoids prototype-name collisions (e.g. a folder named "constructor").
const VERIFIED_ROOT_CACHE_TTL_MS = 5 * 60_000;
const verifiedRootCache: Record<string, number> = Object.create(null);

function isFreshlyVerifiedRoot(normalizedPath: string): boolean {
  const verifiedAt = verifiedRootCache[normalizedPath];
  return (
    verifiedAt !== undefined &&
    Date.now() - verifiedAt < VERIFIED_ROOT_CACHE_TTL_MS
  );
}

// isRepositoryRoot, minus the collapse to boolean — for callers that offer a
// retry and need the "inconclusive" outcome kept distinct.
export async function checkRepositoryRoot(
  repoPath: string,
  isRepository: (repoPath: string) => Promise<boolean>
): Promise<RepositoryCheckOutcome> {
  // One deadline over the marker and realpath probes too, so a stalled share
  // cannot hold callers before the SDK check's own timer starts.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<RepositoryCheckOutcome>((resolve) => {
    timer = setTimeout(() => {
      log.warn(
        `Repository check timed out after ${REPOSITORY_CHECK_TIMEOUT_MS / 1000} s (${displayPath(repoPath)})`
      );
      resolve("inconclusive");
    }, REPOSITORY_CHECK_TIMEOUT_MS);
  });
  const check = async (): Promise<RepositoryCheckOutcome> => {
    if (await hasRepositoryMarkerAsync(repoPath)) return "repository";
    const normalized = await normalizeRepositoryPathAsync(repoPath);
    if (isFreshlyVerifiedRoot(normalized)) return "repository";
    const outcome = await isRepositoryWithTimeout(repoPath, isRepository);
    if (outcome === "repository") verifiedRootCache[normalized] = Date.now();
    return outcome;
  };
  const pending = check().catch((error: unknown): RepositoryCheckOutcome => {
    log.warn(`Repository check failed (${displayPath(repoPath)}):`, error);
    return "inconclusive";
  });
  return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

export async function isRepositoryRoot(
  repoPath: string,
  isRepository: (repoPath: string) => Promise<boolean>
): Promise<boolean> {
  return (await checkRepositoryRoot(repoPath, isRepository)) === "repository";
}

// Called on a successful DELETE_REPOSITORY so a folder recreated at the same
// path within the TTL above is re-verified rather than waved through on the
// deleted folder's stale "yes".
// shortcut: a deletion the app never sees (Finder, CLI, another instance)
// still leaves the stale entry until the TTL expires; upgrade to binding
// cache entries to folder identity (dev/inode) if that gap bites in practice.
export function evictVerifiedRoot(rawPath: unknown): void {
  if (typeof rawPath !== "string" || !rawPath) return;
  evictVerifiedRootByKey(normalizeRepositoryPath(rawPath));
}

// For callers that already hold the normalized path and must not resolve it
// again on the main thread.
export function evictVerifiedRootByKey(normalizedPath: string): void {
  delete verifiedRootCache[normalizedPath];
}
