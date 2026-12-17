// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { BranchPush, BranchPushBatch } from "@shared/branchPushes";

export const BRANCH_PUSH_COALESCE_MS = 3_000;
export const MAX_PENDING_BRANCH_PUSHES = 100;
export const RESUBSCRIBE_DELAYS_MS = [5_000, 30_000, 120_000, 300_000];
export const QUIT_CLOSE_CAP_MS = 1_000;
export const IDLE_RESUBSCRIBE_MS = 120_000;
export const UNSUBSCRIBE_TIMEOUT_MS = 10_000;
export const IDLE_RECONCILE_MIN_MS = 900_000;

export interface BranchPushSubscriptionDeps {
  subscribe(repositoryPath: string): AsyncIterable<LoreEvent>;
  unsubscribe(repositoryPath: string): Promise<void>;
  send(batch: BranchPushBatch): void;
  log: { warn(message: string, ...rest: unknown[]): void };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
}

export interface BranchPushSubscription {
  open(repositoryPath: string): void;
  close(): Promise<void>;
  closeWithin(ms: number): Promise<boolean>;
}

interface Session {
  repositoryPath: string;
  closed: boolean;
  failures: number;
  pending: Record<string, BranchPush>;
  pendingCount: number;
  overflowed: boolean;
  flushTimer: unknown;
  retryTimer: unknown;
  idleTimer: unknown;
  deferTimer: unknown;
  reconcileOnSubscribed: boolean;
}

function resetPending(session: Session): void {
  session.pending = Object.create(null);
  session.pendingCount = 0;
  session.overflowed = false;
}

export function createBranchPushSubscription(
  deps: BranchPushSubscriptionDeps
): BranchPushSubscription {
  const schedule =
    deps.setTimeout ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  const cancel =
    deps.clearTimeout ??
    ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));
  let session: Session | null = null;
  // Paths whose unsubscribe is in flight; it is path-scoped and would stop a replacement stream.
  const tearingDown: Record<string, number> = Object.create(null);
  // Paths with an unsubscribe that has not settled, even past its timeout; at most one per path.
  const unsettled: Record<string, boolean> = Object.create(null);
  // Path to reopen once its teardown settles.
  let reopenPath: string | null = null;
  let reopenReconcile = true;
  // Idle recycles on a quiet repo would otherwise force a remote branch listing every cycle.
  const lastIdleReconcileAt: Record<string, number> = Object.create(null);
  // Time a cooldown-suppressed reconcile becomes due; sent once the replacement is subscribed.
  const deferredReconcileAt: Record<string, number> = Object.create(null);
  let runningCalls = 0;
  let idleWaiters: (() => void)[] = [];

  const callStarted = (): void => {
    runningCalls++;
  };

  const callEnded = (): void => {
    runningCalls--;
    if (runningCalls > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const wake of waiters) wake();
  };

  const whenIdle = (): Promise<void> =>
    runningCalls === 0
      ? Promise.resolve()
      : new Promise((resolve) => idleWaiters.push(resolve));

  const flush = (current: Session): void => {
    current.flushTimer = undefined;
    if (current.closed) return;
    const pushes = Object.values(current.pending);
    const { overflowed } = current;
    resetPending(current);
    if (overflowed) {
      deps.send({
        repositoryPath: current.repositoryPath,
        pushes: [],
        overflowed: true,
      });
    } else if (pushes.length > 0) {
      deps.send({ repositoryPath: current.repositoryPath, pushes });
    }
  };

  const record = (current: Session, push: BranchPush): void => {
    if (!current.overflowed) {
      const known = current.pending[push.branch];
      if (!known && current.pendingCount >= MAX_PENDING_BRANCH_PUSHES) {
        resetPending(current);
        current.overflowed = true;
      } else {
        if (!known) current.pendingCount++;
        current.pending[push.branch] = push;
      }
    }
    current.flushTimer ??= schedule(
      () => flush(current),
      BRANCH_PUSH_COALESCE_MS
    );
  };

  const stopIdleTimer = (current: Session): void => {
    if (current.idleTimer === undefined) return;
    cancel(current.idleTimer);
    current.idleTimer = undefined;
  };

  const armDeferredReconcile = (current: Session): void => {
    const dueAt = deferredReconcileAt[current.repositoryPath];
    if (dueAt === undefined || current.deferTimer !== undefined) return;
    current.deferTimer = schedule(
      () => {
        current.deferTimer = undefined;
        if (current.closed) return;
        if (deferredReconcileAt[current.repositoryPath] === undefined) return;
        delete deferredReconcileAt[current.repositoryPath];
        lastIdleReconcileAt[current.repositoryPath] = Date.now();
        deps.send({
          repositoryPath: current.repositoryPath,
          pushes: [],
          overflowed: true,
        });
      },
      Math.max(0, dueAt - Date.now())
    );
  };

  const armIdleTimer = (current: Session): void => {
    stopIdleTimer(current);
    current.idleTimer = schedule(() => {
      current.idleTimer = undefined;
      void recycle(current);
    }, IDLE_RESUBSCRIBE_MS);
  };

  const run = async (current: Session): Promise<void> => {
    callStarted();
    armIdleTimer(current);
    try {
      for await (const event of deps.subscribe(current.repositoryPath)) {
        if (current.closed) break;
        armIdleTimer(current);
        if (event.tag === LoreEventTag.NOTIFICATION_SUBSCRIBED) {
          current.failures = 0;
          if (current.reconcileOnSubscribed) {
            current.reconcileOnSubscribed = false;
            delete deferredReconcileAt[current.repositoryPath];
            lastIdleReconcileAt[current.repositoryPath] = Date.now();
            // Pushes during the recycle gap are lost; overflow makes the renderer refetch tips.
            deps.send({
              repositoryPath: current.repositoryPath,
              pushes: [],
              overflowed: true,
            });
          }
          armDeferredReconcile(current);
        } else if (event.tag === LoreEventTag.NOTIFICATION_BRANCH_PUSHED) {
          const { branch, revision, revisionNumber } = event.data;
          if (branch && revision) {
            record(current, { branch, revision, revisionNumber });
          }
        }
      }
    } catch (error) {
      deps.log.warn("Branch push subscription failed", error);
    } finally {
      stopIdleTimer(current);
      callEnded();
    }
    if (current.closed) return;
    const delay =
      RESUBSCRIBE_DELAYS_MS[
        Math.min(current.failures, RESUBSCRIBE_DELAYS_MS.length - 1)
      ];
    current.failures++;
    // The gap before the retry connects can drop pushes; refresh branch tips on the next ack.
    current.reconcileOnSubscribed = true;
    current.retryTimer = schedule(() => {
      current.retryTimer = undefined;
      if (!current.closed) void run(current);
    }, delay);
  };

  const closeSession = async (current: Session): Promise<void> => {
    current.closed = true;
    if (current.flushTimer !== undefined) cancel(current.flushTimer);
    if (current.retryTimer !== undefined) cancel(current.retryTimer);
    stopIdleTimer(current);
    if (current.deferTimer !== undefined) cancel(current.deferTimer);
    current.deferTimer = undefined;
    resetPending(current);
    const { repositoryPath } = current;
    tearingDown[repositoryPath] = (tearingDown[repositoryPath] ?? 0) + 1;
    callStarted();
    let released = false;
    let release = (): void => {};
    const done = new Promise<void>((resolve) => {
      release = () => {
        if (released) return;
        released = true;
        if (--tearingDown[repositoryPath] === 0) {
          delete tearingDown[repositoryPath];
        }
        resolve();
      };
    });
    if (unsettled[repositoryPath]) {
      callEnded();
      release();
    } else {
      unsettled[repositoryPath] = true;
      const timer = schedule(release, UNSUBSCRIBE_TIMEOUT_MS);
      deps
        .unsubscribe(repositoryPath)
        .catch((error: unknown) => {
          deps.log.warn("Branch push unsubscribe failed", error);
        })
        .finally(() => {
          delete unsettled[repositoryPath];
          cancel(timer);
          callEnded();
          release();
        });
    }
    await done;
    if (reopenPath === repositoryPath && !tearingDown[repositoryPath]) {
      reopenPath = null;
      const reconcile = reopenReconcile;
      reopenReconcile = true;
      open(repositoryPath, reconcile);
    }
  };

  const close = async (): Promise<void> => {
    const cancelledReopen = reopenPath;
    reopenPath = null;
    if (cancelledReopen) delete deferredReconcileAt[cancelledReopen];
    const current = session;
    if (!current) return;
    session = null;
    delete deferredReconcileAt[current.repositoryPath];
    await closeSession(current);
  };

  const recycle = async (current: Session): Promise<void> => {
    if (current.closed || session !== current) return;
    if (unsettled[current.repositoryPath]) {
      // A timed-out unsubscribe is still pending; another cycle would pile up SDK calls.
      armIdleTimer(current);
      return;
    }
    session = null;
    reopenPath = current.repositoryPath;
    const now = Date.now();
    const last = lastIdleReconcileAt[current.repositoryPath];
    reopenReconcile = last === undefined || now - last >= IDLE_RECONCILE_MIN_MS;
    if (reopenReconcile) {
      delete deferredReconcileAt[current.repositoryPath];
    } else {
      deferredReconcileAt[current.repositoryPath] =
        (last ?? now) + IDLE_RECONCILE_MIN_MS;
    }
    await closeSession(current);
  };

  const closeWithin = async (ms: number): Promise<boolean> => {
    let timer: unknown;
    const capped = new Promise<boolean>((resolve) => {
      timer = schedule(() => resolve(false), ms);
    });
    const settled = close()
      .then(whenIdle)
      .then(() => true);
    const idle = await Promise.race([settled, capped]);
    cancel(timer);
    return idle;
  };

  const open = (repositoryPath: string, reconcile = false): void => {
    if (session?.repositoryPath === repositoryPath) return;
    if (reopenPath === repositoryPath) return;
    void close();
    if (!repositoryPath) return;
    if (tearingDown[repositoryPath]) {
      reopenPath = repositoryPath;
      reopenReconcile = true;
      return;
    }
    const current: Session = {
      repositoryPath,
      closed: false,
      failures: 0,
      pending: Object.create(null),
      pendingCount: 0,
      overflowed: false,
      flushTimer: undefined,
      retryTimer: undefined,
      idleTimer: undefined,
      deferTimer: undefined,
      reconcileOnSubscribed: reconcile,
    };
    session = current;
    void run(current);
  };

  return { open, close, closeWithin };
}
