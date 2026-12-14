// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Registry of in-flight cancellable read invokes, so supersession triggers
// (repository switch, branch switch) can cancel reads they did not dispatch.
// Thunks register an abort callback when their invoke starts and unregister
// when it settles; triggers cancel by domain and predicate.
//
// Entries hold an AbortController's abort, not a bare commandId: aborting the
// signal makes awaitLoreInvoke send lore:invoke:cancel AND reject immediately. The
// SDK has no native cancellation, so a directly-cancelled command's reply only
// arrives when the call completes on its own — rejecting through the signal is
// what releases the caller (and its loreQueue key) right away. Only
// worker-routed reads ever register, so a cancel can never reach a write.
//
// Surfaces also own a scope. Closing one cancels what is running AND refuses
// what arrives next, so a read born while a page deactivates is rejected on
// arrival rather than chased by a second, time-delayed sweep.

import type { LoreCancelReason } from "@shared/loreWorker";

export type CancellableReadDomain =
  | "branchList"
  | "revisionHistory"
  | "repositoryStatus";

// The UI surface a read was started for. Page-scoped triggers cancel only
// reads that opt in — "cancel unless excluded" would sweep up background
// refreshes and plugin reads sharing the domain. Repo- and branch-switch
// triggers ignore this and cancel regardless.
export type ReadSurface = "revisionsPage" | "branchExplorer";

export interface CancellableRead {
  // Aborts the signal the read's awaitLoreInvoke was given.
  abort: (reason?: LoreCancelReason) => void;
  repositoryPath: string;
  surface?: ReadSurface;
  // The read's loreQueue key. Lets a trigger spare a run the superseding read
  // is about to join, and ask isSoleAwaiter whether aborting hits anyone else.
  queueKey?: string;
}

const ALL_DOMAINS: CancellableReadDomain[] = [
  "branchList",
  "revisionHistory",
  "repositoryStatus",
];

const readsByDomain: Record<CancellableReadDomain, CancellableRead[]> = {
  branchList: [],
  revisionHistory: [],
  repositoryStatus: [],
};

// Open until a surface's owner closes it. Reads carrying no surface are
// unscoped and always admitted.
const closedSurfaces: Record<ReadSurface, boolean> = {
  revisionsPage: false,
  branchExplorer: false,
};

let scopeClosedListeners: Array<(surface: ReadSurface) => void> = [];

// Returns an unsubscribe function.
export function onReadScopeClosed(
  listener: (surface: ReadSurface) => void
): () => void {
  scopeClosedListeners.push(listener);
  return () => {
    scopeClosedListeners = scopeClosedListeners.filter((l) => l !== listener);
  };
}

// Reads admitted after this belong to the new activation, not the cancelled one.
export function openReadScope(surface: ReadSurface): void {
  closedSurfaces[surface] = false;
}

// Refuses further reads and cancels the in-flight ones. Refusal is set first,
// so a read registering mid-sweep is rejected rather than missed.
export function closeReadScope(surface: ReadSurface): void {
  closedSurfaces[surface] = true;
  for (const domain of ALL_DOMAINS) {
    cancelReads(domain, (read) => read.surface === surface);
  }
  for (const listener of scopeClosedListeners) listener(surface);
}

export function isReadScopeOpen(surface: ReadSurface): boolean {
  return !closedSurfaces[surface];
}

// Returns an unregister function, or null when the surface scope is closed —
// null means the caller must not run the read at all. Callers must unregister
// on settle or the entry leaks. Surfaceless reads can never be refused, hence
// the non-null overload.
export function registerCancellableRead(
  domain: CancellableReadDomain,
  read: CancellableRead & { surface?: undefined }
): () => void;
export function registerCancellableRead(
  domain: CancellableReadDomain,
  read: CancellableRead
): (() => void) | null;
export function registerCancellableRead(
  domain: CancellableReadDomain,
  read: CancellableRead
): (() => void) | null {
  if (read.surface && closedSurfaces[read.surface]) return null;
  const list = readsByDomain[domain];
  list.push(read);
  return () => {
    const index = list.indexOf(read);
    if (index !== -1) list.splice(index, 1);
  };
}

// Cancels (and unregisters) every in-flight read in `domain` matching
// `predicate` (all when omitted).
export function cancelReads(
  domain: CancellableReadDomain,
  predicate?: (read: CancellableRead) => boolean,
  reason?: LoreCancelReason
): void {
  const list = readsByDomain[domain];
  for (let i = list.length - 1; i >= 0; i--) {
    if (predicate && !predicate(list[i])) continue;
    const [read] = list.splice(i, 1);
    if (reason) read.abort(reason);
    else read.abort();
  }
}

// Path equality tolerant of a trailing-separator mismatch (both `/` and the
// Windows `\`) between raw dispatch args and the normalized paths reads
// register with. Callers must pass paths from the same normalization source
// (realpath'd or persisted state) — this deliberately does not case-fold.
export function isSameRepositoryPath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "");
}

// Test-only — reopens every scope so a closed one can't leak between cases.
export function __resetReadScopesForTests(): void {
  for (const surface of Object.keys(closedSurfaces) as ReadSurface[]) {
    closedSurfaces[surface] = false;
  }
}
