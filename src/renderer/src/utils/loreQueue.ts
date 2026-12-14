// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAbortError } from "./awaitLoreInvoke";
import { hiResNow } from "./hiResNow";

import type { OperationHandle } from "@renderer/observability/operation";
import type {
  InFlightCommand,
  InFlightTrigger,
} from "@shared/inFlightCommands";

// Dedup + short-lived cache for read-only lore calls. An identical key reuses
// the in-flight call, then a result cached within minIntervalMs. This avoids
// spamming expensive online reads. `force` bypasses both the cache and
// in-flight reuse.
//
// Distinct keys run in parallel, up to a per-`scope` (repository path) limit
// for each priority: MAX_CONCURRENT_PER_SCOPE foreground items and, in a
// separate pool, MAX_BACKGROUND_PER_SCOPE background items, so background
// items never take a foreground slot. Foreground items start first. History
// walks run in their own worker process and against the server take as long
// with 39 in flight as with 14, so a low background limit only cuts
// throughput; 64 lets a few hundred branches load at full speed while still
// bounding a burst of thousands (Branch Explorer starts one walk per branch).
// A run holds its slot until fn() settles; Lore calls have no deadline yet, so
// a hung read keeps its slot.
//
// Cancellation invariant: a cancelled run rejects every awaiter of its key
// (in-flight sharers and queued dupes alike) with an AbortError. Callers
// sharing a queue key with a cancellable call must tolerate that — per-repo and
// per-branch triggers match key granularity, so all sharers are equally
// superseded. Status reads do not: the same statusArgs are requested by the
// watcher, the post-write refresh and the metadata watcher, which supersede
// independently. isSoleAwaiter lets such a trigger cancel only a run nobody
// else joined.

// Optional so existing zero-argument fns stay assignable.
export interface LoreQueueCallContext {
  // When the item entered the queue; forwarded to awaitLoreInvoke so main can
  // tell queue wait apart from IPC and SDK time.
  enqueuedAt: number;
  // Forwarded to awaitLoreInvoke as queueRun; the commandIds it reports are
  // what callers joining this run record on their operations.
  run: { reportCommandId(id: string): void };
}

export interface LoreQueueActivity {
  id: string;
  command: string;
  repositoryPath: string;
  trigger: InFlightTrigger;
}

type LoreQueueFn<T> = (context?: LoreQueueCallContext) => Promise<T>;

interface QueueItem {
  key: string;
  fn: LoreQueueFn<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  // Captured at enqueue time so a queued dupe that was waiting behind an
  // in-flight run can be served that run's fresh result instead of re-invoking
  // fn(). force items opt out of this coalescing and always run their own fn().
  minIntervalMs: number;
  force: boolean;
  enqueuedAt: number;
  scope?: string;
  priority: LoreQueuePriority;
  operation?: OperationHandle;
  activity?: LoreQueueActivity;
  seq: number;
  isDequeued: boolean;
}

// Per run rather than per key: a force enqueue can replace the key's run while
// the old one is still reporting.
interface RunReports {
  commandIds: string[];
  joiners: OperationHandle[];
}

export type LoreQueuePriority = "foreground" | "background";

export const MAX_CONCURRENT_PER_SCOPE = 16;

export const MAX_BACKGROUND_PER_SCOPE = 64;

const SCOPE_LIMITS: Record<LoreQueuePriority, number> = {
  foreground: MAX_CONCURRENT_PER_SCOPE,
  background: MAX_BACKGROUND_PER_SCOPE,
};

interface LastResult {
  value: unknown;
  timestamp: number;
}

// Waiting items per priority and scope. Dequeued items stay in `items` until
// the head passes them or a compaction drops them, so removal is O(1) and a
// pass only visits scopes in `availableScopes` (those with a free slot).
interface WaitBucket {
  items: QueueItem[];
  head: number;
  live: number;
}

interface WaitIndex {
  byScope: Record<string, WaitBucket>;
  availableScopes: Set<string>;
  unscoped: WaitBucket;
}

function newBucket(): WaitBucket {
  return { items: [], head: 0, live: 0 };
}

const waiting: Record<LoreQueuePriority, WaitIndex> = {
  foreground: {
    byScope: Object.create(null),
    availableScopes: new Set(),
    unscoped: newBucket(),
  },
  background: {
    byScope: Object.create(null),
    availableScopes: new Set(),
    unscoped: newBucket(),
  },
};

const runningByScope: Record<LoreQueuePriority, Record<string, number>> = {
  foreground: Object.create(null),
  background: Object.create(null),
};

// Queued items per key and, in enqueue order, those that report activity, so
// dupe draining and activity rows don't walk every waiting item.
const queuedByKey: Record<string, Set<QueueItem> | undefined> =
  Object.create(null);
const queuedWithActivity = new Set<QueueItem>();
let nextSeq = 0;

function bucketOf(item: QueueItem): WaitBucket {
  const index = waiting[item.priority];
  if (item.scope === undefined) return index.unscoped;
  return (index.byScope[item.scope] ??= newBucket());
}

function addToQueue(item: QueueItem): void {
  const bucket = bucketOf(item);
  bucket.items.push(item);
  bucket.live += 1;
  if (
    item.scope !== undefined &&
    (runningByScope[item.priority][item.scope] ?? 0) <
      SCOPE_LIMITS[item.priority]
  ) {
    waiting[item.priority].availableScopes.add(item.scope);
  }
  (queuedByKey[item.key] ??= new Set()).add(item);
  if (item.activity) queuedWithActivity.add(item);
}

function removeFromQueue(item: QueueItem): void {
  item.isDequeued = true;
  const bucket = bucketOf(item);
  bucket.live -= 1;
  const sameKey = queuedByKey[item.key];
  if (sameKey) {
    sameKey.delete(item);
    if (sameKey.size === 0) delete queuedByKey[item.key];
  }
  queuedWithActivity.delete(item);
  if (bucket.live === 0) {
    bucket.items = [];
    bucket.head = 0;
    if (item.scope !== undefined) {
      const index = waiting[item.priority];
      delete index.byScope[item.scope];
      index.availableScopes.delete(item.scope);
    }
  } else {
    compactBucket(bucket);
  }
}

function compactBucket(bucket: WaitBucket): void {
  const { items } = bucket;
  while (bucket.head < items.length && items[bucket.head].isDequeued) {
    bucket.head += 1;
  }
  const span = items.length - bucket.head;
  if (bucket.head > 32 && bucket.head * 2 >= items.length) {
    bucket.items = items.slice(bucket.head);
    bucket.head = 0;
  } else if (span > 32 && bucket.live * 2 < span) {
    bucket.items = items.slice(bucket.head).filter((i) => !i.isDequeued);
    bucket.head = 0;
  }
}

const inFlightByKey: Record<string, Promise<unknown> | undefined> =
  Object.create(null);

const runReportsByKey: Record<string, RunReports | undefined> =
  Object.create(null);

function addJoiner(reports: RunReports, operation: OperationHandle): void {
  for (const id of reports.commandIds) operation.joined(id);
  reports.joiners.push(operation);
}

// A Map for its insertion order: the oldest result is evicted once the cache
// is full. Keys include history pages and branch ids, so a session would
// otherwise keep one entry per page ever read.
const lastResultByKey = new Map<string, LastResult>();
export const MAX_CACHED_RESULTS = 500;

function cacheResult(key: string, value: unknown) {
  lastResultByKey.delete(key);
  lastResultByKey.set(key, { value, timestamp: Date.now() });
  if (lastResultByKey.size > MAX_CACHED_RESULTS) {
    const oldest = lastResultByKey.keys().next().value;
    if (oldest !== undefined) lastResultByKey.delete(oldest);
  }
}

let isPassScheduled = false;

interface RunningActivity {
  activity: LoreQueueActivity;
  startedAt: number;
}

const runningActivitiesByKey: Record<string, RunningActivity | undefined> =
  Object.create(null);

type QueueActivityListener = (rows: InFlightCommand[]) => void;

const activityListeners = new Set<QueueActivityListener>();

let isActivityNotifyScheduled = false;

function queueActivityRows(): InFlightCommand[] {
  const rows: InFlightCommand[] = [];
  const claimed: Record<string, true> = Object.create(null);
  for (const key of Object.keys(runningActivitiesByKey)) {
    const running = runningActivitiesByKey[key];
    if (!running) continue;
    claimed[key] = true;
    rows.push({
      commandId: running.activity.id,
      command: running.activity.command,
      repositoryPath: running.activity.repositoryPath,
      phase: "working",
      trigger: running.activity.trigger,
      cancellable: false,
      startedAt: running.startedAt,
    });
  }
  for (const item of queuedWithActivity) {
    if (!item.activity) continue;
    if (!item.force) {
      if (claimed[item.key] || inFlightByKey[item.key]) continue;
      // An earlier queued non-force item of the key (activity or not) claims it.
      let isClaimedEarlier = false;
      for (const other of queuedByKey[item.key] ?? []) {
        if (other === item) break;
        if (!other.force) {
          isClaimedEarlier = true;
          break;
        }
      }
      if (isClaimedEarlier) {
        claimed[item.key] = true;
        continue;
      }
      claimed[item.key] = true;
    }
    rows.push({
      commandId: item.activity.id,
      command: item.activity.command,
      repositoryPath: item.activity.repositoryPath,
      phase: "queued",
      trigger: item.activity.trigger,
      cancellable: false,
      startedAt: item.enqueuedAt,
    });
  }
  return rows;
}

function notifyActivityListeners() {
  if (activityListeners.size === 0 || isActivityNotifyScheduled) return;
  isActivityNotifyScheduled = true;
  queueMicrotask(() => {
    isActivityNotifyScheduled = false;
    const rows = queueActivityRows();
    for (const listener of activityListeners) listener(rows);
  });
}

export function subscribeQueueActivity(
  listener: QueueActivityListener
): () => void {
  activityListeners.add(listener);
  listener(queueActivityRows());
  return () => {
    activityListeners.delete(listener);
  };
}

// Callers handed an in-flight run's promise instead of starting their own.
const joinersByKey: Record<string, number | undefined> = Object.create(null);

// True when aborting `key`'s in-flight run would reject nobody but its own
// starter; queued non-force dupes count, since rejectQueuedDupes fails them
// with the run. Only valid once the caller's own item has left the queue
// (processQueue dequeues before invoking fn(); an external trigger asks after
// the run is already in flight) — earlier it counts itself and answers false.
// Errs towards false: a run stranded by a `force` enqueue keeps its joiners
// counted, so callers decline to cancel rather than abort a run someone
// still awaits.
export function isSoleAwaiter(key: string): boolean {
  if ((joinersByKey[key] ?? 0) > 0) return false;
  for (const item of queuedByKey[key] ?? []) {
    if (!item.force) return false;
  }
  return true;
}

// Remove and resolve every queued non-force item sharing `key`, using the
// just-settled run's `result`. force items stay queued so they run their own
// fn().
function drainQueuedDupes(key: string, result: unknown) {
  for (const item of [...(queuedByKey[key] ?? [])]) {
    if (item.force) continue;
    removeFromQueue(item);
    item.resolve(result);
  }
}

// Reject every queued non-force item sharing `key` with the run's error, so a
// failed run doesn't leave dupes to re-invoke the same failing fn() serially.
function rejectQueuedDupes(key: string, err: unknown) {
  for (const item of [...(queuedByKey[key] ?? [])]) {
    if (item.force) continue;
    removeFromQueue(item);
    item.reject(err);
  }
}

function schedulePass() {
  if (isPassScheduled) return;
  isPassScheduled = true;
  queueMicrotask(() => {
    isPassScheduled = false;
    processQueue();
  });
}

function processQueue() {
  const toRun: QueueItem[] = [];

  // Walks from the head, taking runnable items until `free` are taken; items
  // blocked by an in-flight, `blocked` or already taken key stay queued.
  const takeFrom = (
    bucket: WaitBucket,
    free: number,
    blocked: Set<string>
  ): QueueItem[] => {
    const { items } = bucket;
    const taken: QueueItem[] = [];
    const takenKeys = new Set<string>();
    for (let i = bucket.head; i < items.length && taken.length < free; i++) {
      const item = items[i];
      if (
        item.isDequeued ||
        inFlightByKey[item.key] ||
        blocked.has(item.key) ||
        takenKeys.has(item.key)
      ) {
        continue;
      }
      takenKeys.add(item.key);
      taken.push(item);
    }
    return taken;
  };

  for (const priority of ["foreground", "background"] as const) {
    const index = waiting[priority];
    const limit = SCOPE_LIMITS[priority];
    interface Slot {
      scope: string | undefined;
      bucket: WaitBucket;
      free: number;
      blocked: Set<string>;
      taken: QueueItem[];
    }
    const slots: Slot[] = [];
    if (index.unscoped.live > 0) {
      slots.push({
        scope: undefined,
        bucket: index.unscoped,
        free: Infinity,
        blocked: new Set(),
        taken: [],
      });
    }
    for (const scope of index.availableScopes) {
      const bucket = index.byScope[scope];
      const running = runningByScope[priority][scope] ?? 0;
      if (!bucket || running >= limit) {
        index.availableScopes.delete(scope);
        continue;
      }
      slots.push({
        scope,
        bucket,
        free: limit - running,
        blocked: new Set(),
        taken: [],
      });
    }
    for (const slot of slots) {
      slot.taken = takeFrom(slot.bucket, slot.free, slot.blocked);
    }
    // The earliest enqueued item owns a key shared across buckets; losers
    // block the key in their bucket and refill from the items behind it.
    for (let dirty = slots; dirty.length > 0; ) {
      const owners: Record<string, QueueItem> = Object.create(null);
      for (const slot of slots) {
        for (const item of slot.taken) {
          const owner = owners[item.key];
          if (!owner || item.seq < owner.seq) owners[item.key] = item;
        }
      }
      const next: Slot[] = [];
      for (const slot of slots) {
        let isLoser = false;
        for (const item of slot.taken) {
          if (owners[item.key] !== item) {
            slot.blocked.add(item.key);
            isLoser = true;
          }
        }
        if (isLoser) {
          slot.taken = takeFrom(slot.bucket, slot.free, slot.blocked);
          next.push(slot);
        }
      }
      dirty = next;
    }
    const picked: QueueItem[] = [];
    for (const slot of slots) {
      if (slot.scope !== undefined && slot.taken.length > 0) {
        const nextRunning =
          (runningByScope[priority][slot.scope] ?? 0) + slot.taken.length;
        runningByScope[priority][slot.scope] = nextRunning;
        if (nextRunning >= limit) index.availableScopes.delete(slot.scope);
      }
      for (const item of slot.taken) picked.push(item);
    }
    picked.sort((a, b) => a.seq - b.seq);
    for (const item of picked) {
      toRun.push(item);
      removeFromQueue(item);
    }
  }

  for (const item of toRun) {
    const {
      key,
      fn,
      resolve,
      reject,
      minIntervalMs,
      enqueuedAt,
      scope,
      priority,
      activity,
    } = item;

    const reports: RunReports = { commandIds: [], joiners: [] };
    // Queued non-force dupes settle with this run (drain/rejectQueuedDupes),
    // so they are joiners of it just like an in-flight join.
    for (const queued of queuedByKey[key] ?? []) {
      if (!queued.force && queued.operation) {
        addJoiner(reports, queued.operation);
      }
    }
    const run = {
      reportCommandId(id: string): void {
        reports.commandIds.push(id);
        for (const joiner of reports.joiners) joiner.joined(id);
      },
    };

    // Register the in-flight promise synchronously (before any await) so a
    // fast-settling fn() can't delete the slot before it's assigned.
    const runItem = async (): Promise<unknown> => {
      try {
        const result = await fn({ enqueuedAt, run });
        // Only cache for callers that can actually be served from it. A
        // minIntervalMs of 0 never reads the cache, and path-scoped status reads
        // mint a fresh key per path set — storing those would grow unbounded
        // over a session for entries nothing can ever read.
        if (minIntervalMs > 0) {
          cacheResult(key, result);
        }
        resolve(result);
        // Coalesce same-tick same-key dupes that piled up behind this run:
        // drain every queued non-force item with this key and resolve it from
        // this fresh result, instead of letting the queue re-invoke fn() once
        // per dupe as it drains. Independent of minIntervalMs, so it also
        // coalesces in-flight-dedup-only call sites (minIntervalMs 0).
        drainQueuedDupes(key, result);
        return result;
      } catch (err) {
        reject(err);
        // Reject the queued dupes too — they were waiting on this same run, so
        // failing them here avoids a serial retry storm of the same failing fn.
        rejectQueuedDupes(key, err);
        throw err;
      } finally {
        if (scope !== undefined) {
          const running = runningByScope[priority];
          const nextRunning = running[scope] - 1;
          if (nextRunning === 0) {
            delete running[scope];
          } else {
            running[scope] = nextRunning;
          }
          const index = waiting[priority];
          if (nextRunning < SCOPE_LIMITS[priority] && index.byScope[scope]) {
            index.availableScopes.add(scope);
          }
        }
        // Only clear if the slot still points at this run; a force enqueue
        // may have replaced it with a newer run for the same key.
        if (inFlightByKey[key] === promise) {
          delete inFlightByKey[key];
          delete joinersByKey[key];
          delete runReportsByKey[key];
        }
        if (runningActivitiesByKey[key]?.activity === activity) {
          delete runningActivitiesByKey[key];
        }
        notifyActivityListeners();
        // Scheduled, not called: a burst of runs settling together
        // shares one pass.
        schedulePass();
      }
    };

    const promise = runItem();
    inFlightByKey[key] = promise;
    runReportsByKey[key] = reports;
    if (activity) {
      runningActivitiesByKey[key] = { activity, startedAt: enqueuedAt };
    }

    // No-op catch so an unawaited rejected `promise` isn't flagged unhandled;
    // callers still get the rejection via reject() / awaiting `promise`.
    promise.catch(() => {});
  }
  if (toRun.length > 0) notifyActivityListeners();
}

export function enqueueLoreCall<T>(
  key: string,
  fn: LoreQueueFn<T>,
  options?: {
    minIntervalMs?: number;
    force?: boolean;
    // Repository path; omit for calls not bound to one repository, or that run
    // in their own worker (the scan).
    scope?: string;
    priority?: LoreQueuePriority;
    // Drops the call from the queue on abort; once started, fn() owns the
    // cancellation.
    signal?: AbortSignal;
    // Only joiners and cache hits report here; the starter's command is tied
    // to its operation in main through the invoke's operationId.
    operation?: OperationHandle;
    activity?: LoreQueueActivity;
  }
): Promise<T> {
  const {
    minIntervalMs = 0,
    force = false,
    scope: scopePath,
    priority = "foreground",
    signal,
    operation,
    activity,
  } = options ?? {};
  // Same normalisation as isSameRepositoryPath, so one repository is one scope.
  const scope = scopePath?.replace(/[\\/]+$/, "");

  // Reuse an in-flight call for the same key unless force bypasses dedup.
  const inFlight = inFlightByKey[key];
  if (inFlight && !force) {
    joinersByKey[key] = (joinersByKey[key] ?? 0) + 1;
    const reports = runReportsByKey[key];
    if (operation && reports) addJoiner(reports, operation);
    return inFlight as Promise<T>;
  }

  // Serve a result cached within minIntervalMs unless force bypasses it.
  const last = lastResultByKey.get(key);
  if (last && !force && Date.now() - last.timestamp < minIntervalMs) {
    operation?.cached();
    return Promise.resolve(last.value as T);
  }

  if (signal?.aborted) return Promise.reject(createAbortError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (item.isDequeued) return;
      removeFromQueue(item);
      notifyActivityListeners();
      reject(createAbortError());
    };
    const item: QueueItem = {
      key,
      fn: fn as LoreQueueFn<unknown>,
      resolve: (value: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value as T);
      },
      reject: (reason?: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        reject(reason);
      },
      minIntervalMs,
      force,
      enqueuedAt: hiResNow(),
      scope,
      priority,
      operation,
      activity,
      seq: nextSeq++,
      isDequeued: false,
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    addToQueue(item);
    if (activity) notifyActivityListeners();
    // Microtask dispatch so the first batch of distinct-key reads starts this
    // tick instead of after a macrotask timer.
    schedulePass();
  });
}
