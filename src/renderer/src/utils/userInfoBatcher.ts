// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { loreUserInfo } from "../state/actions/loreUserInfo";

import type { AppDispatch, RootState } from "../state/store";

// Branch Explorer fetches revisions one branch at a time, and every fetch
// yields a fresh batch of author ids. Coalescing on a quiet period means the
// single authUserInfo call happens once the revision loads settle, instead of
// one call interleaved between each of them.
const QUIET_MS = 250;
// Ceiling so a long progressive load still shows names before it finishes.
const MAX_WAIT_MS = 2000;
// Auth user service rejects batches above 100 ids ("max 100 ids allowed").
export const MAX_USER_INFO_IDS = 100;

export interface UserInfoBatcherDeps {
  dispatch: AppDispatch;
  getState: () => RootState;
}

interface InFlightBatch {
  ids: Record<string, true>;
  promise: Promise<void>;
}

interface RepoBatchState {
  pending: Record<string, true>;
  pendingPromise: Promise<void> | undefined;
  pendingResolve: (() => void) | undefined;
  quietTimer: ReturnType<typeof setTimeout> | undefined;
  maxTimer: ReturnType<typeof setTimeout> | undefined;
  inFlight: InFlightBatch[];
  // ponytail: session-lifetime negative cache — ids the auth server has no
  // record of are never retried until reload. Add a TTL if stale misses matter.
  unresolvable: Record<string, true>;
}

// Keyed by repository id, a user-controlled string.
let repoStates: Record<string, RepoBatchState> = Object.create(null);

function stateFor(repositoryId: string): RepoBatchState {
  let state = repoStates[repositoryId];
  if (!state) {
    state = {
      pending: Object.create(null),
      pendingPromise: undefined,
      pendingResolve: undefined,
      quietTimer: undefined,
      maxTimer: undefined,
      inFlight: [],
      unresolvable: Object.create(null),
    };
    repoStates[repositoryId] = state;
  }
  return state;
}

function isCached(
  map: Record<string, { name: string }> | undefined,
  id: string
): boolean {
  return !!map && Object.prototype.hasOwnProperty.call(map, id);
}

function scheduleFlush(
  deps: UserInfoBatcherDeps,
  repo: { id: string; repositoryPath: string },
  state: RepoBatchState
): void {
  if (state.quietTimer) clearTimeout(state.quietTimer);
  state.quietTimer = setTimeout(() => {
    void flush(deps, repo, state);
  }, QUIET_MS);

  if (!state.maxTimer) {
    state.maxTimer = setTimeout(() => {
      void flush(deps, repo, state);
    }, MAX_WAIT_MS);
  }
}

async function flush(
  deps: UserInfoBatcherDeps,
  repo: { id: string; repositoryPath: string },
  state: RepoBatchState
): Promise<void> {
  if (state.quietTimer) clearTimeout(state.quietTimer);
  if (state.maxTimer) clearTimeout(state.maxTimer);
  state.quietTimer = undefined;
  state.maxTimer = undefined;

  const userIds = Object.keys(state.pending);
  const resolveWaiters = state.pendingResolve;
  state.pending = Object.create(null);
  state.pendingPromise = undefined;
  state.pendingResolve = undefined;

  if (userIds.length === 0) {
    resolveWaiters?.();
    return;
  }

  const ids: Record<string, true> = Object.create(null);
  for (const id of userIds) ids[id] = true;

  const chunks: string[][] = [];
  for (let i = 0; i < userIds.length; i += MAX_USER_INFO_IDS) {
    chunks.push(userIds.slice(i, i + MAX_USER_INFO_IDS));
  }

  const batch: InFlightBatch = { ids, promise: Promise.resolve() };
  batch.promise = (async () => {
    try {
      for (const chunk of chunks) {
        try {
          await deps
            .dispatch(
              loreUserInfo({
                path: repo.repositoryPath,
                repositoryId: repo.id,
                userIds: chunk,
              })
            )
            .unwrap();

          // Ids the call returned nothing for will never resolve; remember them
          // so the next revision load doesn't ask again. Only on success — a
          // failed call says nothing about whether the id exists.
          const after = deps.getState().users.list[repo.id];
          for (const id of chunk) {
            if (!isCached(after, id)) state.unresolvable[id] = true;
          }
        } catch {
          // Swallowed: a remote failure must not reject callers or surface as
          // an unhandled rejection. Failed chunk ids stay requestable.
        }
      }
    } finally {
      state.inFlight = state.inFlight.filter((entry) => entry !== batch);
    }
  })();

  state.inFlight.push(batch);
  await batch.promise;
  resolveWaiters?.();
}

// Revision metadata `*-by` values can be comma-separated lists
// ("<id>,ai-reviewer"); the whole string never resolves as one user id.
export function splitUserIds(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

// Coalesces user-info requests per repository into a single authUserInfo call.
// Resolves once the batch carrying the caller's ids has completed, so callers
// can read the results out of the users slice afterwards. Never rejects.
export function requestUsers(
  deps: UserInfoBatcherDeps,
  repo: { id: string; repositoryPath: string },
  userIds: Iterable<string>
): Promise<void> {
  const state = stateFor(repo.id);
  const cached = deps.getState().users.list[repo.id];
  const waitOn: Promise<void>[] = [];
  let waitForPending = false;
  let addedNew = false;

  // Single choke point for splitting comma-separated metadata ids, so callers
  // can keep passing the raw value through.
  const normalized: string[] = [];
  const seen: Record<string, true> = Object.create(null);
  for (const raw of userIds) {
    if (!raw) continue;
    for (const id of splitUserIds(raw)) {
      if (seen[id]) continue;
      seen[id] = true;
      normalized.push(id);
    }
  }

  for (const id of normalized) {
    if (isCached(cached, id)) continue;
    if (state.unresolvable[id]) continue;

    if (state.pending[id]) {
      waitForPending = true;
      continue;
    }

    const inFlight = state.inFlight.find((batch) => batch.ids[id]);
    if (inFlight) {
      waitOn.push(inFlight.promise);
      continue;
    }

    state.pending[id] = true;
    waitForPending = true;
    addedNew = true;
  }

  if (waitForPending) {
    if (!state.pendingPromise) {
      state.pendingPromise = new Promise<void>((resolve) => {
        state.pendingResolve = resolve;
      });
    }
    waitOn.push(state.pendingPromise);
  }

  // Only a genuinely new id restarts the quiet period; re-asking for an
  // already-queued id must not defer the flush indefinitely.
  if (addedNew) scheduleFlush(deps, repo, state);

  if (waitOn.length === 0) return Promise.resolve();
  return Promise.all(waitOn).then(() => undefined);
}

export function resetUserInfoBatcher(): void {
  for (const key of Object.keys(repoStates)) {
    const state = repoStates[key];
    if (state.quietTimer) clearTimeout(state.quietTimer);
    if (state.maxTimer) clearTimeout(state.maxTimer);
    state.pendingResolve?.();
  }
  repoStates = Object.create(null);
}
