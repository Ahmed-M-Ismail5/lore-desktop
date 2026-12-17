// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lstatSync, realpathSync } from "fs";
import { lstat } from "fs/promises";
import path from "path";

import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import log from "electron-log";

import { isScratchClonePath } from "./scratchCloneDirectory";
import {
  addKnownRepository,
  backfillKnownRepositoryIdentity,
  findKnownRepositoryPath,
  findKnownRepositoryRecord as findRecordByKey,
  removeKnownRepository,
  removeKnownRepositoriesByPath,
  type FolderIdentity,
  type KnownRepositoryRecord,
} from "../database/database";
import { displayPath } from "../utils/displayPath";
import { hasLaunchableName } from "../utils/launchableName";
import {
  normalizeRepositoryPath,
  normalizeRepositoryPathAsync,
} from "../utils/normalizeRepositoryPath";
import { isSafeRepositoryPathShape } from "../utils/untrustedRepositoryPath";

// Main's list of repositories Open folder and Delete may act on, keyed like the
// renderer's list (hash of main's normalised path). The renderer names an entry
// by key and never supplies the path acted on, so a path enters only through a
// flow main itself witnessed: its own folder dialog, a clone or create into a
// folder picked in that dialog, a repository opened from the CLI / second
// instance / menu Open, a nested open inside a registered repository, or the
// user's answer to main's own confirmation dialog.
// Never through LOAD_REPOSITORY or Open Recent alone: the renderer drives both.
// Read from the database on every lookup so concurrent instances agree.
export type AdmissionSource =
  | "dialog"
  | "clone"
  | "create"
  | "cli"
  | "second-instance"
  | "menu-open"
  | "nested"
  | "confirmed";

export interface AdmissibleRepository {
  key: string;
  path: string;
}

// The checks every admission shares, on both spellings: a symlink can hide a
// launchable name behind an innocent one.
export function checkAdmissible(rawPath: unknown): AdmissibleRepository | null {
  if (!isSafeRepositoryPathShape(rawPath)) return null;
  const normalized = normalizeRepositoryPath(rawPath);
  if (!isSafeRepositoryPathShape(normalized)) return null;
  if (hasLaunchableName(rawPath) || hasLaunchableName(normalized)) return null;
  return { key: hashRepositoryPath(normalized), path: normalized };
}

// Async twin for the main thread: the sync realpath stalls it on a dead mount.
async function checkAdmissibleAsync(
  rawPath: unknown
): Promise<AdmissibleRepository | null> {
  if (!isSafeRepositoryPathShape(rawPath)) return null;
  const normalized = await normalizeRepositoryPathAsync(rawPath);
  if (!isSafeRepositoryPathShape(normalized)) return null;
  if (hasLaunchableName(rawPath) || hasLaunchableName(normalized)) return null;
  return { key: hashRepositoryPath(normalized), path: normalized };
}

async function readFolderIdentityAsync(
  repoPath: string
): Promise<FolderIdentity | null> {
  try {
    const stats = await lstat(repoPath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return { dev: stats.dev.toString(), ino: stats.ino.toString() };
  } catch {
    return null;
  }
}

// The folder a path names right now: a real directory (never a symlink),
// identified by device and inode. bigint, because inode numbers can exceed 2^53.
export function readFolderIdentity(repoPath: string): FolderIdentity | null {
  try {
    const stats = lstatSync(repoPath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return { dev: stats.dev.toString(), ino: stats.ino.toString() };
  } catch {
    return null;
  }
}

export function sameFolder(a: FolderIdentity, b: FolderIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function writeAdmission(
  admissible: AdmissibleRepository,
  source: AdmissionSource,
  identity: FolderIdentity | null,
  aliasKey?: string
): string | null {
  // A nested open is driven by the renderer, so it must not replace an identity.
  const refreshIdentity = source !== "nested";
  // Admission rides on flows that already succeeded (a clone, a load, app
  // startup); a registry write failure must not fail them.
  try {
    addKnownRepository(
      admissible.key,
      admissible.path,
      source,
      identity,
      refreshIdentity
    );
    if (aliasKey && aliasKey !== admissible.key) {
      addKnownRepository(
        aliasKey,
        admissible.path,
        source,
        identity,
        refreshIdentity
      );
    }
  } catch (error) {
    log.error(
      `Failed to register repository ${displayPath(admissible.path)}:`,
      error
    );
    return null;
  }
  return admissible.key;
}

function warnRefused(rawPath: unknown, source: AdmissionSource): void {
  log.warn(
    `Refused to register repository from ${source}: ${displayPath(rawPath)}`
  );
}

// aliasKey also files the path under a key the renderer already uses for it,
// when that key hashes an older spelling of the same folder.
export function admitRepository(
  rawPath: unknown,
  source: AdmissionSource,
  aliasKey?: string
): string | null {
  const admissible = checkAdmissible(rawPath);
  if (!admissible) {
    warnRefused(rawPath, source);
    return null;
  }
  // Recorded at admission so a later delete can tell whether the path still
  // names the folder the user admitted, not whichever one it resolves to now.
  return writeAdmission(
    admissible,
    source,
    readFolderIdentity(admissible.path),
    aliasKey
  );
}

// All filesystem reads happen here; the returned commit only writes the
// registry. Null when the path is not admissible.
export async function prepareAdmissionAsync(
  rawPath: unknown,
  source: AdmissionSource,
  signal?: AbortSignal
): Promise<(() => string | null) | null> {
  const admissible = await checkAdmissibleAsync(rawPath);
  if (!admissible) {
    warnRefused(rawPath, source);
    return null;
  }
  const identity = await readFolderIdentityAsync(admissible.path);
  signal?.throwIfAborted();
  return () => writeAdmission(admissible, source, identity);
}

export function findKnownRepository(key: unknown): string | null {
  if (typeof key !== "string" || !key) return null;
  return findKnownRepositoryPath(key);
}

export function findKnownRepositoryRecord(
  key: unknown
): KnownRepositoryRecord | null {
  if (typeof key !== "string" || !key) return null;
  return findRecordByKey(key);
}

// Rows admitted before identities were recorded get one the first time main
// loads them. Best-effort: a failure leaves the row as it was.
export function recordMissingIdentity(rawPath: unknown): void {
  if (!isSafeRepositoryPathShape(rawPath)) return;
  const normalized = normalizeRepositoryPath(rawPath);
  const identity = readFolderIdentity(normalized);
  if (!identity) return;
  try {
    backfillKnownRepositoryIdentity(normalized, identity);
  } catch (error) {
    log.warn(
      `Failed to record the identity of ${displayPath(normalized)}:`,
      error
    );
  }
}

export function isKnownRepositoryPath(rawPath: string): boolean {
  if (!rawPath) return false;
  return (
    findKnownRepositoryPath(
      hashRepositoryPath(normalizeRepositoryPath(rawPath))
    ) !== null
  );
}

export function forgetKnownRepository(key: string): void {
  removeKnownRepository(key);
}

// Also drops legacy alias rows, which forgetKnownRepository needs named.
export function forgetKnownRepositoriesByPath(repoPath: string): void {
  removeKnownRepositoriesByPath(normalizeRepositoryPath(repoPath));
}

// For callers holding an already-normalized path: no sync resolution.
export function forgetKnownRepositoriesByNormalizedPath(
  normalizedPath: string
): void {
  removeKnownRepositoriesByPath(normalizedPath);
}

// A pick from main's folder dialog grants what the dialog was opened for, and
// main titled the dialog for that purpose (openDirectoryDialog.ts), so the
// user saw what they were picking: an existing repository is admitted when it
// is first read (a short ticket); a new-repository location becomes a standing
// parent (lastPickedParent). Anything else grants nothing.
const DIALOG_TICKET_TTL_MS = 2 * 60_000;
const CONFIRMED_TARGET_TTL_MS = 10 * 60_000;

const dialogTickets: Record<string, number> = Object.create(null);
// Target -> expiry for a target the user approved in main's confirmation
// dialog, so the clone's retries and the create's post-login retry keep it.
const claimedTargets: Record<string, number> = Object.create(null);

// The latest new-repository-location pick. Both forms prefill it as last-used
// on later opens, so it stays a parent until the next pick replaces it rather
// than being spent by one target. Normalised at pick time: the grant is for the
// folder the user saw, not whatever the path resolves to later. Memory only:
// the remembered last-used value is renderer-persisted state main cannot trust,
// so after a restart that folder needs the confirmation once more.
let lastPickedParent = "";

function dropExpired(store: Record<string, number>, now: number): void {
  for (const entry of Object.keys(store)) {
    if (store[entry] <= now) delete store[entry];
  }
}

export function recordDialogPick(rawPath: string, purpose: unknown): void {
  const now = Date.now();
  dropExpired(dialogTickets, now);
  if (!isSafeRepositoryPathShape(rawPath)) return;
  if (purpose === "new-repository-location") {
    lastPickedParent = normalizeRepositoryPath(rawPath);
  } else if (purpose === "existing-repository") {
    // Checked now: redemption sees only the normalised path, not the raw pick.
    const admissible = checkAdmissible(rawPath);
    if (admissible) {
      dialogTickets[admissible.path] = now + DIALOG_TICKET_TTL_MS;
    }
  }
}

// Parent canonicalised, leaf kept: the target does not exist yet when the
// attempt starts but does when it succeeds (same reasoning as cloneTargets.ts).
function targetKey(target: string): string {
  const resolved = path.resolve(target);
  return path.join(
    normalizeRepositoryPath(path.dirname(resolved)),
    path.basename(resolved)
  );
}

// The default clone/create location main computes and hands out itself. Never
// spent and never set from a renderer value. Kept as main spelled it and
// normalised at each claim, exactly as the target's parent is: the folder may
// not exist when granted, and normalisation only realpaths an existing path.
let standingParent = "";

export function grantStandingParentCapability(folder: string): void {
  standingParent = folder;
}

function isStandingParent(normalizedParent: string): boolean {
  return (
    (standingParent !== "" &&
      normalizeRepositoryPath(standingParent) === normalizedParent) ||
    (lastPickedParent !== "" && lastPickedParent === normalizedParent)
  );
}

// A real directory, never a symlink (lstat), that resolves to exactly
// expectedRealpath. Anything unreadable fails closed.
export function isPlainDirectory(
  target: string,
  expectedRealpath: string
): boolean {
  try {
    const stats = lstatSync(target);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    return realpathSync.native(target) === expectedRealpath;
  } catch {
    return false;
  }
}

// The parent is canonicalised but the leaf is not, so an existing leaf could be
// a symlink the SDK follows out of the authorised parent. The target must be
// absent, or a real directory directly inside it. key is the authorised
// parent's realpath joined with the leaf (targetKey) whenever the target can
// exist, so it is the exact realpath such a directory must have.
function isAbsentOrPlainChild(key: string): boolean {
  try {
    lstatSync(key);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return isPlainDirectory(key, key);
}

// Called when a clone or create starts, before it is dispatched. True if the
// target's parent is main's default location or the user's latest pick in
// main's dialog for a new repository, or the user approved this exact target.
// Checked again at every start, retries included, since the leaf can change.
export function claimParentCapability(target: unknown): boolean {
  if (!isSafeRepositoryPathShape(target)) return false;
  const now = Date.now();
  dropExpired(claimedTargets, now);
  const key = targetKey(target);
  if (!isAbsentOrPlainChild(key)) {
    log.warn(
      `Clone/create target is not a plain folder; it will not be registered: ${displayPath(target)}`
    );
    return false;
  }
  if ((claimedTargets[key] ?? 0) > now) return true;

  return isStandingParent(path.dirname(key));
}

// For a target no capability covers (a typed location): main asked the user in
// its own dialog, showing this exact target, and they agreed. Kept for the
// target's retries.
export function claimConfirmedTarget(target: unknown): boolean {
  if (!isSafeRepositoryPathShape(target)) return false;
  const key = targetKey(target);
  if (!isAbsentOrPlainChild(key)) return false;
  claimedTargets[key] = Date.now() + CONFIRMED_TARGET_TTL_MS;
  return true;
}

// Whether redeemDialogTicket would admit rawPath now, without spending it.
export function hasDialogTicket(rawPath: unknown): boolean {
  if (typeof rawPath !== "string" || !rawPath) return false;
  const expiresAt = dialogTickets[normalizeRepositoryPath(rawPath)];
  return expiresAt !== undefined && expiresAt > Date.now();
}

// Single use, and only for exactly the path the user picked.
export function redeemDialogTicket(rawPath: unknown): void {
  if (typeof rawPath !== "string" || !rawPath) return;
  const normalized = normalizeRepositoryPath(rawPath);
  const expiresAt = dialogTickets[normalized];
  if (expiresAt === undefined) return;
  delete dialogTickets[normalized];
  if (expiresAt > Date.now()) admitRepository(normalized, "dialog");
}

function admitCreatedTarget(
  target: string,
  heldParentCapability: boolean,
  source: "clone" | "create"
): void {
  if (!heldParentCapability) return;
  const key = targetKey(target);
  delete claimedTargets[key];
  // The claim authorised exactly this target; a leaf swapped for a symlink
  // during the command resolves elsewhere, even to a sibling in the same parent.
  // key is also the form the registry stores once realpath'd.
  if (!isPlainDirectory(key, key)) {
    log.warn(
      `Clone/create target is not a real folder at its own path; not registering: ${displayPath(target)}`
    );
    return;
  }
  admitRepository(target, source);
}

// Hooks LORE_INVOKE outcomes that main witnessed succeed. Open Folder and
// "add existing" both read the picked path's status before anything else, and
// "add existing" never sends LOAD_REPOSITORY, so a successful status or info
// read is what redeems the dialog ticket.
export function admitAfterLoreSuccess(
  loreLibCall: string,
  repositoryPath: string,
  heldParentCapability: boolean
): void {
  switch (loreLibCall) {
    case "repositoryClone":
      // Preview clones are main's own throwaways, deleted by their own route.
      if (!isScratchClonePath(repositoryPath)) {
        admitCreatedTarget(repositoryPath, heldParentCapability, "clone");
      }
      return;
    case "repositoryCreate":
      admitCreatedTarget(repositoryPath, heldParentCapability, "create");
      return;
    case "repositoryStatus":
    case "repositoryInfo":
      redeemDialogTicket(repositoryPath);
      return;
  }
}
