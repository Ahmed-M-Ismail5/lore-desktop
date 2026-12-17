// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

interface FileWriteQueue {
  tail: Promise<unknown> | null;
  pending: number;
  latest: number;
  contentLatest: number;
  epoch: number;
}

const writeQueues: Record<string, FileWriteQueue> = Object.create(null);

const suspendedRepositories: Record<string, true> = Object.create(null);

const sessions: Record<string, number> = Object.create(null);

// An editor captures the session when it mounts; ending the session rejects
// its saves for good, even after the repository's writes are resumed.
export function getConflictWriteSession(repositoryId: string): number {
  return sessions[repositoryId] ?? 0;
}

export function endConflictWriteSession(repositoryId: string): void {
  sessions[repositoryId] = getConflictWriteSession(repositoryId) + 1;
  delete retries[repositoryId];
  clearEditorDivergence(repositoryId);
}

interface Retry {
  seq: number;
  revision: number;
  contentRevision: number;
  run: (mayFinalize: boolean, renewed?: boolean) => void;
}

const retries: Record<string, Record<string, Retry>> = Object.create(null);

let requestSeq = 0;

// Bumped on every invalidation so a retry made before newer content existed
// is never replayed as if it were current.
const revisions: Record<string, number> = Object.create(null);

// Bumped only when the file's content went stale. Unresolve bumps `revisions`
// alone: queued text is still valid and must be replayed, just not finalized.
const contentRevisions: Record<string, number> = Object.create(null);

// Keeps the rejected save requested last (by request order, not by when its
// cancellation settles) so a failed merge abort can replay it on resume.
function registerRetry(
  repositoryId: string,
  filePath: string,
  seq: number,
  revision: number,
  contentRevision: number,
  run: (mayFinalize: boolean, renewed?: boolean) => void,
  session?: number
): void {
  if (!suspendedRepositories[repositoryId]) return;
  if (
    session !== undefined &&
    session !== getConflictWriteSession(repositoryId)
  )
    return;
  const byFile = (retries[repositoryId] ??= Object.create(null));
  const existing = byFile[filePath];
  if (!existing || existing.seq < seq)
    byFile[filePath] = { seq, revision, contentRevision, run };
}

const queueKey = (repositoryId: string, filePath: string) =>
  `${repositoryId}\0${filePath}`;

// Saves run one at a time per file so an older write can never land after a
// newer one. `isLatest` is true only for the most recently queued write.
// Resolves to null when the write was cancelled before it started.
export function enqueueFileWrite(
  repositoryId: string,
  filePath: string,
  write: () => Promise<number>,
  session?: number,
  retry?: (mayFinalize: boolean, renewed?: boolean) => void
): Promise<{
  size: number;
  isLatest: boolean;
  wroteCurrentContent: boolean;
  acceptedWhilePending: boolean;
} | null> {
  if (
    session !== undefined &&
    session !== getConflictWriteSession(repositoryId)
  )
    return Promise.resolve(null);
  const seq = ++requestSeq;
  unsavedWrites[queueKey(repositoryId, filePath)] = true;
  const revision = revisions[queueKey(repositoryId, filePath)] ?? 0;
  const contentRevision =
    contentRevisions[queueKey(repositoryId, filePath)] ?? 0;
  if (suspendedRepositories[repositoryId]) {
    if (retry)
      registerRetry(
        repositoryId,
        filePath,
        seq,
        revision,
        contentRevision,
        retry,
        session
      );
    return Promise.resolve(null);
  }
  const queue = (writeQueues[queueKey(repositoryId, filePath)] ??= {
    tail: null,
    pending: 0,
    latest: 0,
    contentLatest: 0,
    epoch: 0,
  });
  const id = ++queue.latest;
  const contentId = ++queue.contentLatest;
  const epoch = queue.epoch;
  const guarded = () => {
    if (queue.epoch === epoch) return write();
    if (retry)
      registerRetry(
        repositoryId,
        filePath,
        seq,
        revision,
        contentRevision,
        retry,
        session
      );
    return null;
  };
  // Start immediately when idle so the first write stays synchronous.
  const run: Promise<number | null> =
    queue.pending === 0 ? write() : queue.tail!.then(guarded);
  queue.pending++;
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  queue.tail = settled;
  void settled.then(() => {
    queue.pending--;
  });
  const key = queueKey(repositoryId, filePath);
  void run.then(undefined, () => {
    if (retry && queue.contentLatest === contentId) failedRetries[key] = retry;
  });
  return run.then((size) => {
    if (size === null) return null;
    const isLatest = queue.latest === id;
    // Unresolve only revokes finalization; the text still reached disk.
    const wroteCurrentContent = queue.contentLatest === contentId;
    if (wroteCurrentContent) {
      delete unsavedWrites[key];
      delete failedRetries[key];
    }
    const acceptedWhilePending = wroteCurrentContent && key in acceptedWrites;
    if (acceptedWhilePending) delete acceptedWrites[key];
    return { size, isLatest, wroteCurrentContent, acceptedWhilePending };
  });
}

// Set when a save is requested or scheduled; cleared only by a successful
// latest save, so pending, cancelled and failed saves all stay unsaved.
const unsavedWrites: Record<string, true> = Object.create(null);

export function markWriteUnsaved(repositoryId: string, filePath: string): void {
  unsavedWrites[queueKey(repositoryId, filePath)] = true;
}

// An unchanged Accept All clicked while a save is pending: that save, once it
// writes the current content, finalizes the file even if Unresolve revoked it.
// Cleared by any later invalidation (newer edit or Unresolve).
const acceptedWrites: Record<string, true> = Object.create(null);

export function acceptPendingWrite(
  repositoryId: string,
  filePath: string
): void {
  acceptedWrites[queueKey(repositoryId, filePath)] = true;
}

// Latest save that failed, kept so Accept All can retry the same content
// (Monaco's closure carries the editor text; nothing is rebuilt from choices).
const failedRetries: Record<
  string,
  (mayFinalize: boolean, renewed?: boolean) => void
> = Object.create(null);

// Re-submits the failed latest save; false when there is none or one is in flight.
export function retryFailedWrite(
  repositoryId: string,
  filePath: string
): boolean {
  const key = queueKey(repositoryId, filePath);
  const retry = failedRetries[key];
  if (!retry || (writeQueues[key]?.pending ?? 0) > 0) return false;
  delete failedRetries[key];
  retry(true, true);
  return true;
}

export function hasUnsavedWrite(
  repositoryId: string,
  filePath: string
): boolean {
  return queueKey(repositoryId, filePath) in unsavedWrites;
}

// Makes every queued or in-flight save for the file report `isLatest: false`,
// e.g. once the editor has newer content than they carry.
export function invalidateFileWrites(
  repositoryId: string,
  filePath: string,
  options?: { contentUnchanged?: boolean }
): void {
  const key = queueKey(repositoryId, filePath);
  revisions[key] = (revisions[key] ?? 0) + 1;
  delete acceptedWrites[key];
  if (!options?.contentUnchanged) {
    delete failedRetries[key];
    contentRevisions[key] = (contentRevisions[key] ?? 0) + 1;
  }
  const queue = writeQueues[key];
  if (queue) {
    queue.latest++;
    if (!options?.contentUnchanged) queue.contentLatest++;
  }
}

const dirtyEditors: Record<string, true> = Object.create(null);

// The editor holds user edits that no save has carried to disk yet; selector
// saves cannot represent them and must not finalize the file.
export function setEditorDirty(
  repositoryId: string,
  filePath: string,
  dirty: boolean
): void {
  const key = queueKey(repositoryId, filePath);
  if (dirty) {
    dirtyEditors[key] = true;
    divergedEditors[key] = true;
  } else delete dirtyEditors[key];
}

// Sticky: once edited, the result may contain text the selector cannot rebuild
// (e.g. edits outside conflict blocks), even after the edit was saved.
const divergedEditors: Record<string, true> = Object.create(null);

export function clearEditorDivergence(repositoryId: string): void {
  const prefix = `${repositoryId}\0`;
  for (const key of Object.keys(divergedEditors)) {
    if (key.startsWith(prefix)) delete divergedEditors[key];
  }
  for (const key of Object.keys(unsavedWrites)) {
    if (key.startsWith(prefix)) delete unsavedWrites[key];
  }
  for (const key of Object.keys(acceptedWrites)) {
    if (key.startsWith(prefix)) delete acceptedWrites[key];
  }
  for (const key of Object.keys(failedRetries)) {
    if (key.startsWith(prefix)) delete failedRetries[key];
  }
  for (const key of Object.keys(dirtyEditors)) {
    if (key.startsWith(prefix)) delete dirtyEditors[key];
  }
}

export function hasEditorDiverged(
  repositoryId: string,
  filePath: string
): boolean {
  return queueKey(repositoryId, filePath) in divergedEditors;
}

export function isEditorDirty(repositoryId: string, filePath: string): boolean {
  return queueKey(repositoryId, filePath) in dirtyEditors;
}

export function getFileWriteRevision(
  repositoryId: string,
  filePath: string
): number {
  return revisions[queueKey(repositoryId, filePath)] ?? 0;
}

const supersedeRevisions: Record<string, number> = Object.create(null);

// An explicit whole-file choice replaces the result; editor drafts scheduled
// before it must be dropped, not flushed behind the side write.
export function supersedeFileWrites(
  repositoryId: string,
  filePath: string
): void {
  const key = queueKey(repositoryId, filePath);
  supersedeRevisions[key] = (supersedeRevisions[key] ?? 0) + 1;
}

export function getFileSupersedeRevision(
  repositoryId: string,
  filePath: string
): number {
  return supersedeRevisions[queueKey(repositoryId, filePath)] ?? 0;
}

export function resumeConflictFileWrites(repositoryId: string): void {
  delete suspendedRepositories[repositoryId];
  const pending = retries[repositoryId];
  delete retries[repositoryId];
  if (!pending) return;
  for (const [filePath, retry] of Object.entries(pending)) {
    const key = queueKey(repositoryId, filePath);
    if (retry.contentRevision !== (contentRevisions[key] ?? 0)) continue;
    retry.run(retry.revision === (revisions[key] ?? 0));
  }
}

// Rejects new saves for the repository until resumed, cancels saves that have
// not started and waits for the in-flight ones, so a merge abort can restore
// the working tree without a late editor flush landing after.
export async function drainConflictFileWrites(
  repositoryId: string
): Promise<void> {
  await Promise.all(suspendConflictFileWrites(repositoryId));
}

// Like drain, but returns the in-flight tails so callers with nothing in
// flight can proceed without yielding.
export function suspendConflictFileWrites(
  repositoryId: string
): Promise<unknown>[] {
  suspendedRepositories[repositoryId] = true;
  const prefix = `${repositoryId}\0`;
  const tails: Promise<unknown>[] = [];
  for (const key of Object.keys(writeQueues)) {
    if (!key.startsWith(prefix)) continue;
    const queue = writeQueues[key];
    queue.epoch++;
    if (queue.tail) tails.push(queue.tail);
  }
  return tails;
}
