// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  hasPendingRepositoryWrite,
  onRepositoryWritesIdle,
} from "./repositoryWrites";

type UnloadArgs = Parameters<typeof unloadWhenWritesSettle>[0];

let generation = 0;
let waiting: { args: UnloadArgs; generation: number } | null = null;
// Unload set aside by in-flight replacement attempts; it survives until one
// attempt activates, so overlapping failed attempts can still re-arm it.
let parked: UnloadArgs | null = null;
let attempts = 0;

// A repository mounting again supersedes a waiting unload, which would
// otherwise unload the repository that is now showing.
export function cancelDeferredUnload(): void {
  generation += 1;
  waiting = null;
  parked = null;
}

// A replacement is about to be activated in main, so the waiting unload must
// not fire. `restore` re-arms it when the attempt fails and no other attempt is
// pending; `commit` drops it for good once a replacement activated.
export function beginUnloadHandoff(): {
  restore: () => void;
  commit: () => void;
  rollback: () => boolean;
  writesSettled: (isWriteInFlight?: () => boolean) => Promise<boolean>;
} {
  if (waiting && waiting.generation === generation) {
    parked = waiting.args;
    waiting = null;
    generation += 1;
  }
  attempts += 1;
  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    attempts -= 1;
    return true;
  };
  return {
    restore: () => {
      if (!settle() || attempts > 0 || !parked) return;
      unloadWhenWritesSettle(parked);
    },
    commit: () => {
      if (!settle()) return;
      parked = null;
      // An unload queued mid-handoff targets the replaced repository, not the
      // one main now has loaded.
      if (waiting) cancelDeferredUnload();
    },
    // Resolves once the writes holding the parked unload finish, so main is
    // not switched away from the repository mid-write. True if it waited.
    writesSettled: (isWriteInFlight) => {
      // With no parked unload (in-place switch, route still mounted) the
      // caller's own thunk-level flags stand in; they have no store
      // subscription here, so they are polled.
      const args =
        parked ??
        (isWriteInFlight
          ? {
              isWriteInFlight,
              subscribe: (listener: () => void) => {
                const timer = setInterval(listener, 50);
                return () => clearInterval(timer);
              },
              unload: () => {},
            }
          : null);
      if (!args) return Promise.resolve(false);
      let waited = false;
      return new Promise<boolean>((resolve) => {
        let stopStore = () => {};
        let stopWrites = () => {};
        let done = false;
        const check = () => {
          if (done) return;
          if (hasPendingRepositoryWrite() || args.isWriteInFlight()) {
            waited = true;
            stopWrites();
            stopWrites = onRepositoryWritesIdle(check);
            return;
          }
          done = true;
          stopStore();
          stopWrites();
          resolve(waited);
        };
        stopStore = args.subscribe(check);
        stopWrites = onRepositoryWritesIdle(check);
        check();
      });
    },
    // Undoes an activation: the parked unload resumes behind the writes.
    // False when none is parked, so the caller unloads at once.
    rollback: () => {
      if (!settle()) return false;
      if (parked) {
        if (attempts === 0) unloadWhenWritesSettle(parked);
        return true;
      }
      // Route exit during the handoff queued its own unload; keep it.
      return waiting !== null && waiting.generation === generation;
    },
  };
}

// Unloading mid-write makes main refuse the write's remaining steps and leaves
// the repository half-changed, so the unload waits until the writes settle.
export function unloadWhenWritesSettle({
  isWriteInFlight,
  subscribe,
  unload,
}: {
  isWriteInFlight: () => boolean;
  subscribe: (listener: () => void) => () => void;
  unload: () => void;
}): void {
  generation += 1;
  parked = null;
  const mine = generation;
  waiting = { args: { isWriteInFlight, subscribe, unload }, generation: mine };
  const isBusy = () => hasPendingRepositoryWrite() || isWriteInFlight();
  if (!isBusy()) {
    waiting = null;
    unload();
    return;
  }

  let done = false;
  let stopStore = () => {};
  let stopWrites = () => {};
  const finish = () => {
    done = true;
    if (waiting?.generation === mine) waiting = null;
    stopStore();
    stopWrites();
  };
  const check = () => {
    if (done) return;
    if (mine !== generation) {
      finish();
      return;
    }
    if (isBusy()) {
      // The write counter fires once, so re-arm it while a thunk flag holds.
      stopWrites();
      stopWrites = onRepositoryWritesIdle(check);
      return;
    }
    finish();
    unload();
  };
  stopStore = subscribe(check);
  stopWrites = onRepositoryWritesIdle(check);
}
