// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Counts repository writes in flight so background history walks can stand
// aside: a walk holds a worker lane and the store lock, and a queued write
// (branch create, commit, switch) waits behind it.
//
// fileDirty and repositoryStatus (checkDirty/scan) also take the store lock
// but are left out: the watcher sends them for every batch of outside edits,
// so counting them would park walks for as long as an editor or build writes.

const WRITE_CALLS: Record<string, true> = Object.assign(Object.create(null), {
  branchArchive: true,
  branchCreate: true,
  branchMergeAbort: true,
  branchMergeInto: true,
  branchMergeResolve: true,
  branchMergeResolveMine: true,
  branchMergeResolveTheirs: true,
  branchMergeRestart: true,
  branchMergeStart: true,
  branchMergeUnresolve: true,
  branchPush: true,
  branchReset: true,
  branchSwitch: true,
  fileReset: true,
  fileResetToLastMerged: true,
  fileStage: true,
  fileStageMerge: true,
  fileStageMove: true,
  fileUnstage: true,
  repositoryInstanceDelete: true,
  repositoryInstanceMove: true,
  revisionAmend: true,
  revisionCommit: true,
  revisionRestore: true,
  revisionRevert: true,
  revisionSync: true,
});

let inFlight = 0;
// Bumped when a write begins or ends, so a reader can tell whether one overlapped it.
let writeEpoch = 0;
// Bumped by the test reset, so a write begun before it cannot end after it.
let generation = 0;
let idleListeners: Array<() => void> = [];

export function isRepositoryWriteCall(loreLibCall: string): boolean {
  return !!WRITE_CALLS[loreLibCall];
}

export function getRepositoryWriteEpoch(): number {
  return writeEpoch;
}

export function hasPendingRepositoryWrite(): boolean {
  return inFlight > 0;
}

// A write that shows no activity for this long stops holding walks back, so
// an invoke that never settles cannot park them for the session. A live but
// silent write only costs lock contention once released, not correctness.
export const REPOSITORY_WRITE_INACTIVITY_MS = 30_000;

export interface RepositoryWrite {
  // Idempotent, so every settle path may call it.
  end(): void;
  // Pushes the inactivity deadline back; call on each event of the write.
  touch(): void;
}

// `untimed` is for a guard whose owner always calls end() (a thunk's finally),
// so a long silent step cannot expire it mid-operation.
export function beginRepositoryWrite(
  options: { untimed?: boolean } = {}
): RepositoryWrite {
  inFlight += 1;
  writeEpoch += 1;
  const writeGeneration = generation;
  let ended = false;
  let lastActivity = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const end = (): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    if (writeGeneration !== generation) return;
    inFlight -= 1;
    writeEpoch += 1;
    if (inFlight > 0) return;
    const listeners = idleListeners;
    idleListeners = [];
    for (const listener of listeners) listener();
  };

  // Rescheduled lazily from the last activity, so frequent events cost no
  // timer churn.
  const checkDeadline = (): void => {
    const remaining =
      lastActivity + REPOSITORY_WRITE_INACTIVITY_MS - Date.now();
    if (remaining <= 0) {
      end();
      return;
    }
    timer = setTimeout(checkDeadline, remaining);
  };
  if (!options.untimed) {
    timer = setTimeout(checkDeadline, REPOSITORY_WRITE_INACTIVITY_MS);
  }

  return {
    end,
    touch: () => {
      lastActivity = Date.now();
    },
  };
}

// Calls `listener` once, the next time no write is pending. Returns a cancel.
export function onRepositoryWritesIdle(listener: () => void): () => void {
  idleListeners.push(listener);
  return () => {
    idleListeners = idleListeners.filter((l) => l !== listener);
  };
}

export function whenRepositoryWritesIdle(signal?: AbortSignal): Promise<void> {
  if (!hasPendingRepositoryWrite()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const cancel = onRepositoryWritesIdle(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
    const onAbort = () => {
      cancel();
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function __resetRepositoryWritesForTests(): void {
  generation += 1;
  inFlight = 0;
  idleListeners = [];
}
