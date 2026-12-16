// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { realpathSync } from "fs";

import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import log from "electron-log";

import {
  findKnownRepository,
  findKnownRepositoryRecord,
  forgetKnownRepository,
  readFolderIdentity,
  sameFolder,
} from "./repositoryRegistry";
import { removeRecentProject } from "../database/database";
import { displayPath } from "../utils/displayPath";
import { isRepositoryWithTimeout } from "../utils/isRepositoryWithTimeout";
import { evictVerifiedRoot } from "../utils/repositoryRoot";

import type { RepositoryActionResult } from "@shared/fs";

export interface DeleteConfirmation {
  shownPath: string;
  // null when main could not count them.
  uncommittedChanges: number | null;
}

export interface DeleteRepositoryDeps {
  isRepository: (repoPath: string) => Promise<boolean>;
  countUncommittedChanges: (repoPath: string) => Promise<number | null>;
  // Main's own native dialog: the renderer's dialog is UI, not authority.
  confirm: (confirmation: DeleteConfirmation) => Promise<boolean>;
  // The OS Trash, never fs.rm: if the folder is swapped between the checks
  // and the move (a network share can do this), what moves is recoverable.
  moveToTrash: (repoPath: string) => Promise<void>;
}

type DirectoryIdentity = NonNullable<ReturnType<typeof readFolderIdentity>>;

function realpathOrNull(repoPath: string): string | null {
  try {
    return realpathSync.native(repoPath);
  } catch {
    return null;
  }
}

// The stored path was realpath'd at admission, so it has no symlink in it; if
// it resolves elsewhere now, an ancestor was swapped for a link since. Rows
// from before identities were recorded (backfilled on their next load) get only
// that check. Otherwise the inode must match, plus the device or the realpath:
// a remount can renumber the device, and a case-only rename changes the
// realpath's spelling, but neither alone moves the path to another folder.
function stillTheAdmittedFolder(
  record: NonNullable<ReturnType<typeof findKnownRepositoryRecord>>,
  current: DirectoryIdentity
): boolean {
  const pathUnchanged = realpathOrNull(record.path) === record.path;
  if (!record.identity) return pathUnchanged;
  if (record.identity.ino !== current.ino) return false;
  return record.identity.dev === current.dev || pathUnchanged;
}

// One confirmation per path at a time, so a second request cannot ride on a
// dialog the user is answering for the first.
const deletesInFlight: Record<string, true> = Object.create(null);

// The registry decides WHICH path; the SDK check still decides whether it is a
// repository now, because a registered path can since hold unrelated data. The
// folder's identity is taken before the user is asked and must be unchanged
// after, so the confirmation applies to the folder that was checked.
export async function deleteRepository(
  key: unknown,
  deps: DeleteRepositoryDeps
): Promise<RepositoryActionResult> {
  const record = findKnownRepositoryRecord(key);
  if (!record) {
    log.warn("Refused to delete: not a known repository");
    return { ok: false, reason: "not-registered" };
  }
  const repoPath = record.path;
  if (deletesInFlight[repoPath]) {
    log.warn(`Refused to delete: already deleting (${displayPath(repoPath)})`);
    return { ok: false, reason: "busy" };
  }
  deletesInFlight[repoPath] = true;
  try {
    return await confirmAndTrash(key as string, record, deps);
  } finally {
    delete deletesInFlight[repoPath];
  }
}

async function confirmAndTrash(
  key: string,
  record: NonNullable<ReturnType<typeof findKnownRepositoryRecord>>,
  deps: DeleteRepositoryDeps
): Promise<RepositoryActionResult> {
  const repoPath = record.path;
  const checked = await checkedIdentity(repoPath, deps.isRepository);
  if (!checked) return { ok: false, reason: "not-a-repository" };
  if (!stillTheAdmittedFolder(record, checked)) {
    log.warn(
      `Refused to delete: the path no longer names the folder that was admitted (${displayPath(repoPath)})`
    );
    return { ok: false, reason: "changed" };
  }

  const uncommittedChanges = await deps
    .countUncommittedChanges(repoPath)
    .catch(() => null);
  const confirmed = await deps
    .confirm({ shownPath: displayPath(repoPath), uncommittedChanges })
    .catch((error: unknown) => {
      log.error("Delete confirmation failed:", error);
      return false;
    });
  if (!confirmed) return { ok: false, reason: "declined" };

  // The dialog can stay open indefinitely; re-check everything it vouched for.
  const now = await checkedIdentity(repoPath, deps.isRepository);
  if (
    findKnownRepository(key) !== repoPath ||
    !now ||
    !sameFolder(now, checked) ||
    !stillTheAdmittedFolder(record, now)
  ) {
    log.warn(
      `Refused to delete: the folder changed while the user was asked (${displayPath(repoPath)})`
    );
    return { ok: false, reason: "changed" };
  }

  try {
    await deps.moveToTrash(repoPath);
  } catch (error) {
    // No fallback to a permanent delete: the user agreed to a recoverable one.
    log.error(
      `Failed to move the repository to the Trash (${displayPath(repoPath)}):`,
      error
    );
    return { ok: false, reason: "trash-failed" };
  }
  // The folder is gone, so the delete succeeded: reporting otherwise would
  // leave the renderer listing it. Stale bookkeeping is only logged.
  evictVerifiedRoot(repoPath);
  // A confirmed legacy entry is filed under two keys (repositoryRegistry.ts).
  bestEffort("drop the registry row", () => forgetKnownRepository(key));
  const canonicalKey = hashRepositoryPath(repoPath);
  if (canonicalKey !== key) {
    bestEffort("drop the canonical registry row", () =>
      forgetKnownRepository(canonicalKey)
    );
  }
  bestEffort("drop the recent-projects entry", () =>
    removeRecentProject(repoPath)
  );
  return { ok: true };
}

async function checkedIdentity(
  repoPath: string,
  isRepository: (repoPath: string) => Promise<boolean>
): Promise<DirectoryIdentity | null> {
  // Taken on both sides of the SDK check, so the check vouches for this folder.
  const before = readFolderIdentity(repoPath);
  const isRepo =
    before !== null &&
    (await isRepositoryWithTimeout(repoPath, isRepository)) === "repository";
  const identity = isRepo ? readFolderIdentity(repoPath) : null;
  if (!before || !identity || !sameFolder(before, identity)) {
    log.warn(
      `Refused to delete: not a valid repository (${displayPath(repoPath)})`
    );
    return null;
  }
  return identity;
}

function bestEffort(what: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    log.error(`Deleted the repository but failed to ${what}:`, error);
  }
}
