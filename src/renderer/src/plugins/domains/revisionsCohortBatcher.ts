// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Microtask-coalescing batcher for the streaming `repository.fetchRevisions`
// command. Requests enqueued within the same microtask with identical opts
// (`{ date, length }`) coalesce into ONE cohort; branch ids are deduped
// per cohort. Each cohort dispatches `loreRevisionHistory` per branch in
// parallel (the thunk is per-branch). Distinct opts produce separate cohorts
// that also run in parallel.
//
// Paged reads (`date` or `revision` set) always force-fetch — the
// cached snapshot would defeat the paging and loop the progressive-load saga
// (mirrors repositoryNamespace.ts:213-221). Pages fold into the Redux revisions
// slice via the thunk, so the parameterized `repository.revisions` data
// key re-emits automatically.

import {
  DEFAULT_REVISIONS_LIST,
  loreRevisionHistory,
} from "@renderer/state/actions/loreRevisionHistory";
import { selectRevisionsForBranch } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";
import { getBranchRevisions } from "@renderer/state/slices/revisionShards";
import {
  isReadScopeOpen,
  onReadScopeClosed,
} from "@renderer/utils/loreReadCancellation";
import {
  hasPendingRepositoryWrite,
  onRepositoryWritesIdle,
} from "@renderer/utils/repositoryWrites";
import { getErrorMessage } from "@shared/loreErrors";

import type { Revision } from "@lore-vcs/desktop-plugins-sdk";
import type { AppDispatch, RootState } from "@renderer/state/store";

export const HISTORY_WALK_CONCURRENCY = 16;

// Pause new walk launches after this window so in-flight walks drain to zero
// and the history worker releases `.lore/immutable/lock` for other processes.
export const HISTORY_WALK_LOCK_WINDOW_MS = 2_000;
export const HISTORY_WALK_LOCK_YIELD_MS = 50;

export const HISTORY_WALK_INACTIVITY_TIMEOUT_MS = 30_000;
export const HISTORY_WALK_PROGRESS_POLL_MS = 1_000;
const HISTORY_WALK_MAX_IDLE_POLLS = Math.ceil(
  HISTORY_WALK_INACTIVITY_TIMEOUT_MS / HISTORY_WALK_PROGRESS_POLL_MS
);
const HISTORY_WALK_IDLE_MS =
  HISTORY_WALK_MAX_IDLE_POLLS * HISTORY_WALK_PROGRESS_POLL_MS;

const watchForStalledWalk = <Progress>(
  readProgress: () => Progress,
  onStall: (polls: number, progress: Progress) => void
): (() => void) => {
  let lastProgress = readProgress();
  let polls = 0;
  let idlePolls = 0;
  let timer: ReturnType<typeof setTimeout>;
  const poll = (): void => {
    polls += 1;
    const progress = readProgress();
    idlePolls = progress === lastProgress ? idlePolls + 1 : 0;
    lastProgress = progress;
    if (idlePolls < HISTORY_WALK_MAX_IDLE_POLLS) {
      timer = setTimeout(poll, HISTORY_WALK_PROGRESS_POLL_MS);
      return;
    }
    onStall(polls, progress);
  };
  timer = setTimeout(poll, HISTORY_WALK_PROGRESS_POLL_MS);
  return () => clearTimeout(timer);
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CohortBatcherOpts {
  // Lower bound: the walk stops at revisions created before this (Unix ms).
  readonly date?: number;
  // Walk start hash; omitted → the branch tip.
  readonly revision?: string;
  readonly length?: number;
  readonly onlyBranch?: boolean;
}

export interface CohortBatcherResult {
  readonly branchId: string;
  readonly revisions: Revision[];
}

interface PendingRequest {
  readonly branchId: string;
  readonly opts: CohortBatcherOpts;
  readonly resolve: (result: CohortBatcherResult) => void;
  readonly reject: (err: unknown) => void;
  readonly signal?: AbortSignal;
  readonly repositoryId: string | null;
  readonly repositoryPath: string | null;
}

interface QueuedWalk {
  readonly start: () => void;
  readonly urgent: boolean;
}

export interface CohortBatcherDeps {
  readonly dispatch: AppDispatch;
  readonly getState: () => RootState;
  readonly getRepo: () => { id: string; repositoryPath: string } | null;
  // Project a revision entry's metadata.message with the host's derived
  // title (plain text) when the SDK leaves it empty.
  readonly projectRevision: (entry: Revision) => Revision;
  // Injected so the module stays free of electron-log imports, which leak
  // into vitest projects.
  readonly log: { warn(message: string): void };
}

export interface RevisionsCohortBatcher {
  request(
    branchId: string,
    opts: CohortBatcherOpts,
    signal?: AbortSignal
  ): Promise<CohortBatcherResult>;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Cohort key — canonical field order so { date: 1, length: 2 } and
// { length: 2, date: 1 } produce the same key.
// ---------------------------------------------------------------------------

function cohortKey(opts: CohortBatcherOpts): string {
  return JSON.stringify({
    date: opts.date,
    length: opts.length,
    onlyBranch: opts.onlyBranch,
    revision: opts.revision,
  });
}

// ---------------------------------------------------------------------------
// Result window
// ---------------------------------------------------------------------------

type SliceRevision = ReturnType<typeof selectRevisionsForBranch>[number];

// The revisions slice keeps every page walked this session, so returning all of
// it ties the result to cache history, not the window: a warm cache moves the
// explorer's cutoff back and its count drifts. `sorted` is newest first.
function windowRevisions(
  sorted: SliceRevision[],
  opts: CohortBatcherOpts,
  effectiveLimit: number
): SliceRevision[] {
  // A `revision` anchors the window at that hash rather than the
  // tip, so a top-up past the limit extends history instead of replaying the
  // newest page. A hash the slice doesn't hold yet → tip-anchored fallback.
  let window = sorted;
  if (opts.revision !== undefined) {
    const at = sorted.findIndex((rev) => rev.revision === opts.revision);
    if (at >= 0) window = sorted.slice(at);
  }

  if (opts.date === undefined) return window.slice(0, effectiveLimit);

  // The SDK stops the walk at revisions created before `date`, so the window is
  // ts >= date.
  // No length cap: a progressive-load chunk must keep every entry in range.
  const floor = opts.date;
  return window.filter((rev) => {
    const ts = rev.metadata?.timestamp;
    // Keep entries with a missing/non-numeric timestamp rather than drop data.
    return typeof ts !== "number" || ts >= floor;
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createRevisionsCohortBatcher(
  deps: CohortBatcherDeps
): RevisionsCohortBatcher {
  let pending: PendingRequest[] = [];
  let flushScheduled = false;
  let disposed = false;
  let activeWalks = 0;
  let burstStartedAt: number | null = null;
  let drainingForYield = false;
  let yieldTimer: ReturnType<typeof setTimeout> | null = null;
  const walkQueue: QueuedWalk[] = [];

  function shouldYieldBeforeNextLaunch(): boolean {
    return (
      burstStartedAt !== null &&
      activeWalks > 0 &&
      performance.now() - burstStartedAt >= HISTORY_WALK_LOCK_WINDOW_MS
    );
  }

  // A hidden graph still drains its queue: those walks end at once without
  // reading, and holding them would hang their callers.
  function writeHoldsWalks(): boolean {
    return hasPendingRepositoryWrite() && isReadScopeOpen("branchExplorer");
  }

  let stopWaitingForWrites: (() => void) | null = null;
  function resumeWhenWritesSettle(): void {
    if (stopWaitingForWrites) return;
    stopWaitingForWrites = onRepositoryWritesIdle(() => {
      stopWaitingForWrites = null;
      pumpWalkQueue();
    });
  }

  const stopListeningForScopeClose = onReadScopeClosed((surface) => {
    if (surface === "branchExplorer") pumpWalkQueue();
  });

  function pumpWalkQueue(): void {
    if (disposed || drainingForYield || yieldTimer !== null) return;
    if (walkQueue.length > 0 && writeHoldsWalks()) {
      resumeWhenWritesSettle();
      return;
    }
    while (activeWalks < HISTORY_WALK_CONCURRENCY && walkQueue.length > 0) {
      if (shouldYieldBeforeNextLaunch()) {
        drainingForYield = true;
        return;
      }
      const next = walkQueue.shift();
      if (!next) break;
      next.start();
    }
  }

  function runWithWalkSlot<T>(
    task: () => Promise<T>,
    urgent: boolean
  ): Promise<T> {
    if (disposed) return task();
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        if (activeWalks === 0) {
          burstStartedAt = performance.now();
        }
        activeWalks += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            activeWalks -= 1;
            if (activeWalks === 0) {
              if (drainingForYield && walkQueue.length > 0 && !disposed) {
                drainingForYield = false;
                burstStartedAt = null;
                yieldTimer = setTimeout(() => {
                  yieldTimer = null;
                  pumpWalkQueue();
                }, HISTORY_WALK_LOCK_YIELD_MS);
                return;
              }
              drainingForYield = false;
              burstStartedAt = null;
            } else if (
              !drainingForYield &&
              walkQueue.length > 0 &&
              shouldYieldBeforeNextLaunch()
            ) {
              drainingForYield = true;
              return;
            }
            pumpWalkQueue();
          });
      };
      const canStartImmediately =
        !writeHoldsWalks() &&
        !drainingForYield &&
        yieldTimer === null &&
        activeWalks < HISTORY_WALK_CONCURRENCY &&
        !shouldYieldBeforeNextLaunch();
      if (canStartImmediately) {
        start();
      } else {
        if (
          !drainingForYield &&
          yieldTimer === null &&
          shouldYieldBeforeNextLaunch()
        ) {
          drainingForYield = true;
        }
        if (writeHoldsWalks()) resumeWhenWritesSettle();
        const entry = { start, urgent };
        const firstRelaxed = walkQueue.findIndex((queued) => !queued.urgent);
        if (urgent && firstRelaxed >= 0) {
          walkQueue.splice(firstRelaxed, 0, entry);
        } else {
          walkQueue.push(entry);
        }
      }
    });
  }

  function isStale(req: PendingRequest): boolean {
    if (req.repositoryId === null) return false;
    const repo = deps.getRepo();
    return (
      repo?.id !== req.repositoryId ||
      repo.repositoryPath !== req.repositoryPath
    );
  }

  function isDead(req: PendingRequest): boolean {
    return !!req.signal?.aborted || isStale(req);
  }

  function scheduleFlush(): void {
    if (flushScheduled || disposed) return;
    flushScheduled = true;
    queueMicrotask(() => {
      void flush();
    });
  }

  async function flush(): Promise<void> {
    flushScheduled = false;
    if (disposed || pending.length === 0) return;

    const batch = pending;
    pending = [];

    // Group by cohort key. Requests with the same opts share a single
    // set of per-branch fetches; distinct opts get separate cohorts.
    const cohorts: Record<string, PendingRequest[]> = Object.create(null);
    for (const req of batch) {
      const key = cohortKey(req.opts);
      if (!cohorts[key]) cohorts[key] = [];
      cohorts[key].push(req);
    }

    const selectedBranchId = deps.getState().branches.selectedBranchId;
    const holdsSelected = (reqs: PendingRequest[]): boolean =>
      !!selectedBranchId && reqs.some((r) => r.branchId === selectedBranchId);
    const ordered = Object.values(cohorts).sort(
      (a, b) => Number(holdsSelected(b)) - Number(holdsSelected(a))
    );

    // Run cohorts in parallel — they don't share state at the host level.
    await Promise.all(ordered.map((reqs) => processCohort(reqs)));
  }

  // Resolve the tip revision hash for a branch from the branches slice.
  // Legacy repositoryNamespace.fetchRevisionsForBranch anchored walks at
  // the tip hash (fromRevision) — branch:-anchored SDK walks silently
  // return empty for most remote branches. Checks local first, then
  // remote (merged view, matching legacy behavior).
  function readBranchLatestHash(
    state: RootState,
    repositoryId: string,
    branchId: string
  ): string | undefined {
    const repo = state.branches.list[repositoryId];
    if (!repo) return undefined;
    const entry = repo.local[branchId] ?? repo.remote[branchId];
    if (!entry) return undefined;
    const latest = entry.latest;
    if (typeof latest !== "string" || latest.length === 0) return undefined;
    // Empty branches report a zero tip — treat as "no tip".
    if (/^0+$/.test(latest)) return undefined;
    return latest;
  }

  async function processCohort(reqs: PendingRequest[]): Promise<void> {
    if (reqs.length === 0) return;

    const repo = deps.getRepo();
    if (!repo) {
      for (const req of reqs) {
        if (isDead(req)) {
          req.reject(new DOMException("Aborted", "AbortError"));
        } else {
          req.resolve({ branchId: req.branchId, revisions: [] });
        }
      }
      return;
    }

    // Cohort opts are identical across all requests in this cohort.
    const cohortOpts = reqs[0].opts;

    // Dedup branch ids within the cohort. Multiple requests for the same
    // branch share one fetch, and all of them resolve from it.
    const uniqueBranchIds: string[] = [];
    const reqsByBranch: Record<string, PendingRequest[]> = Object.create(null);
    for (const req of reqs) {
      if (!reqsByBranch[req.branchId]) {
        reqsByBranch[req.branchId] = [];
        uniqueBranchIds.push(req.branchId);
      }
      reqsByBranch[req.branchId].push(req);
    }

    // Check if any request in the cohort is already aborted.
    const liveReqs = reqs.filter((r) => !isDead(r));
    if (liveReqs.length === 0) {
      for (const req of reqs) {
        req.reject(new DOMException("Aborted", "AbortError"));
      }
      return;
    }

    // Resolution is per-branch, not per-cohort: a branch's requests settle as
    // soon as its own fetch does, so the visualizer renders branches as they
    // arrive instead of waiting for the cohort's slowest walk. State is read at
    // start, not per cohort: the pool below can start a branch much later.
    const runBranch = async (branchId: string): Promise<void> => {
      // Scope closed as the page deactivated, so a walk would be refused anyway.
      const graphHidden = !isReadScopeOpen("branchExplorer");
      // An explicit `revision` wins over the tip; otherwise legacy-parity:
      // anchor at the branch's tip hash when known. branch:-anchored SDK
      // walks silently return empty for most remote branches;
      // hash-anchored walks return real data.
      const anchor =
        cohortOpts.revision ??
        readBranchLatestHash(deps.getState(), repo.id, branchId);
      const thunkArgs = {
        path: repo.repositoryPath,
        repositoryId: repo.id,
        ...(anchor ? { fromRevision: anchor } : { branch: branchId }),
        branchKey: branchId,
        ...(cohortOpts.length !== undefined
          ? { length: cohortOpts.length }
          : {}),
        ...(cohortOpts.onlyBranch !== undefined
          ? { onlyBranch: cohortOpts.onlyBranch }
          : {}),
        force:
          cohortOpts.date !== undefined || cohortOpts.revision !== undefined,
        ...(cohortOpts.date !== undefined ? { date: cohortOpts.date } : {}),
        fromRevisionIsCursor: cohortOpts.revision !== undefined,
        // Branch Explorer is this command's only consumer; the tag is what
        // lets pluginPageActivationMiddleware cancel these on nav-away.
        surface: "branchExplorer" as const,
      };
      const branchReqs = reqsByBranch[branchId];
      const thunkPromise = graphHidden
        ? undefined
        : deps.dispatch(loreRevisionHistory(thunkArgs));

      // Forward cancellation into the thunk: aborting it trips
      // thunkAPI.signal, which cancels the Lore IPC stream and stops host
      // ingestion. Only when EVERY request for this branch has aborted —
      // the fetch is shared, so one joiner leaving must not cancel it.
      let cancelled = false;
      const detachers: Array<() => void> = [];
      const detachAbortListeners = (): void => {
        for (const detach of detachers) detach();
        detachers.length = 0;
      };
      for (const req of branchReqs) {
        const signal = req.signal;
        if (!signal) continue;
        const onAbort = (): void => {
          if (cancelled) return;
          // A request without a signal can never abort, so it keeps the
          // fetch alive — intended, it still needs the result.
          if (branchReqs.some((r) => !isDead(r))) return;
          cancelled = true;
          thunkPromise?.abort();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        detachers.push(() => signal.removeEventListener("abort", onAbort));
      }

      let stopWatchdog = (): void => {};
      let fetchResult: { error?: unknown } = {};
      try {
        // .unwrap() is required: dispatching a thunk resolves with the
        // rejected ACTION, it never rejects, so without unwrap a failed
        // walk would look like a success and skip the fail-soft warn.
        if (thunkPromise) {
          const stalled = new Promise<void>((resolve) => {
            stopWatchdog = watchForStalledWalk(
              () =>
                getBranchRevisions(
                  deps.getState().revisions.list[repo.id],
                  branchId
                ),
              (polls, progress) => {
                const elapsedMs = polls * HISTORY_WALK_PROGRESS_POLL_MS;
                const entries = progress ? Object.keys(progress).length : 0;
                deps.log.warn(
                  `[revisionsCohortBatcher] branch ${branchId} history walk timed out (resolving from slice): no event for ${HISTORY_WALK_IDLE_MS}ms (elapsed ${elapsedMs}ms, last event at +${elapsedMs - HISTORY_WALK_IDLE_MS}ms, ${entries} revisions in slice)`
                );
                resolve();
                thunkPromise.abort();
              }
            );
          });
          await Promise.race([thunkPromise.unwrap(), stalled]);
        }
      } catch (err) {
        fetchResult = { error: err };
      } finally {
        stopWatchdog();
        detachAbortListeners();
      }

      // Cancellation is not a failed fetch: skip the fail-soft slice
      // resolution and its warn, and reject outright. A scope close aborts
      // the thunk without any request signal firing, so check the error too.
      // .unwrap() throws a plain SerializedError, hence the structural check.
      const abortedByScope =
        (fetchResult.error as { name?: string } | undefined)?.name ===
        "AbortError";
      if (cancelled || abortedByScope) {
        for (const req of branchReqs) {
          req.reject(new DOMException("Aborted", "AbortError"));
        }
        return;
      }

      const afterState = deps.getState();

      // Fail-soft: a rejected per-branch fetch does NOT reject the
      // request. Partial entries streamed before the failure are already
      // in the Redux slice (loreMiddleware ingests REVISION_HISTORY_ENTRY
      // events as they arrive, independent of thunk resolution), so
      // resolve with whatever the slice has.
      if (fetchResult.error) {
        // .unwrap() throws a SerializedError (plain { name, message }), so
        // read `.message` structurally — `instanceof Error` misses it.
        const msg =
          getErrorMessage(fetchResult.error) ?? String(fetchResult.error);
        deps.log.warn(
          `[revisionsCohortBatcher] branch ${branchId} fetch failed (resolving from slice): ${msg}`
        );
      }

      // When `cohortOpts.length` is omitted the thunk applies its own default
      // page size (`DEFAULT_REVISIONS_LIST`); the result window must
      // measure against that same effective limit.
      const effectiveLimit = cohortOpts.length ?? DEFAULT_REVISIONS_LIST;

      const sorted = selectRevisionsForBranch(afterState, repo.id, branchId);
      const revisions: Revision[] = windowRevisions(
        sorted,
        cohortOpts,
        effectiveLimit
      ).map(deps.projectRevision);

      for (const req of reqsByBranch[branchId]) {
        if (isDead(req)) {
          req.reject(new DOMException("Aborted", "AbortError"));
          continue;
        }
        req.resolve({ branchId, revisions });
      }
    };

    // A pool at a time: Branch Explorer asks for every branch at once, and each
    // thunk left waiting in loreQueue costs two actions when the graph cancels.
    const selectedBranchId = deps.getState().branches.selectedBranchId;
    const order = selectedBranchId
      ? [
          ...uniqueBranchIds.filter((id) => id === selectedBranchId),
          ...uniqueBranchIds.filter((id) => id !== selectedBranchId),
        ]
      : uniqueBranchIds;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < order.length) {
        const branchId = order[next++];
        const branchReqs = reqsByBranch[branchId];
        if (branchReqs.every(isDead)) {
          for (const req of branchReqs) {
            req.reject(new DOMException("Aborted", "AbortError"));
          }
          continue;
        }
        try {
          await runWithWalkSlot(() => {
            if (disposed || branchReqs.every(isDead)) {
              for (const req of branchReqs) {
                req.reject(
                  disposed
                    ? new Error("Batcher disposed")
                    : new DOMException("Aborted", "AbortError")
                );
              }
              return Promise.resolve();
            }
            return runBranch(branchId);
          }, branchId === selectedBranchId);
        } catch (err) {
          // A throw must not stop the worker, or every branch behind it hangs.
          for (const req of branchReqs) req.reject(err);
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(HISTORY_WALK_CONCURRENCY, order.length) },
        worker
      )
    );
  }

  return {
    request(
      branchId: string,
      opts: CohortBatcherOpts,
      signal?: AbortSignal
    ): Promise<CohortBatcherResult> {
      if (disposed) {
        return Promise.reject(new Error("Batcher disposed"));
      }
      if (signal?.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      return new Promise<CohortBatcherResult>((resolve, reject) => {
        const req: PendingRequest = {
          branchId,
          opts,
          resolve,
          reject,
          signal,
          repositoryId: deps.getRepo()?.id ?? null,
          repositoryPath: deps.getRepo()?.repositoryPath ?? null,
        };

        // If the signal aborts before the flush, reject immediately and
        // remove from the pending queue.
        if (signal) {
          const onAbort = (): void => {
            signal.removeEventListener("abort", onAbort);
            const idx = pending.indexOf(req);
            if (idx >= 0) pending.splice(idx, 1);
            reject(new DOMException("Aborted", "AbortError"));
          };
          signal.addEventListener("abort", onAbort);
        }

        pending.push(req);
        scheduleFlush();
      });
    },

    dispose() {
      disposed = true;
      stopListeningForScopeClose();
      stopWaitingForWrites?.();
      stopWaitingForWrites = null;
      if (yieldTimer !== null) {
        clearTimeout(yieldTimer);
        yieldTimer = null;
      }
      drainingForYield = false;
      burstStartedAt = null;
      const queued = walkQueue.splice(0, walkQueue.length);
      for (const entry of queued) {
        entry.start();
      }
      // Reject all pending requests.
      for (const req of pending) {
        req.reject(new Error("Batcher disposed"));
      }
      pending = [];
    },
  };
}
