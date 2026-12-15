// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { BranchPush, BranchPushBatch } from "@shared/branchPushes";

export const BRANCH_PUSH_COALESCE_MS = 3_000;
export const MAX_PENDING_BRANCH_PUSHES = 100;
export const RESUBSCRIBE_DELAYS_MS = [5_000, 30_000, 120_000, 300_000];
export const QUIT_CLOSE_CAP_MS = 1_000;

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

  const run = async (current: Session): Promise<void> => {
    callStarted();
    try {
      for await (const event of deps.subscribe(current.repositoryPath)) {
        if (current.closed) break;
        if (event.tag === LoreEventTag.NOTIFICATION_SUBSCRIBED) {
          current.failures = 0;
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
      callEnded();
    }
    if (current.closed) return;
    const delay =
      RESUBSCRIBE_DELAYS_MS[
        Math.min(current.failures, RESUBSCRIBE_DELAYS_MS.length - 1)
      ];
    current.failures++;
    current.retryTimer = schedule(() => {
      current.retryTimer = undefined;
      if (!current.closed) void run(current);
    }, delay);
  };

  const close = async (): Promise<void> => {
    const current = session;
    if (!current) return;
    session = null;
    current.closed = true;
    if (current.flushTimer !== undefined) cancel(current.flushTimer);
    if (current.retryTimer !== undefined) cancel(current.retryTimer);
    resetPending(current);
    callStarted();
    try {
      await deps.unsubscribe(current.repositoryPath);
    } catch (error) {
      deps.log.warn("Branch push unsubscribe failed", error);
    } finally {
      callEnded();
    }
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

  const open = (repositoryPath: string): void => {
    if (session?.repositoryPath === repositoryPath) return;
    void close();
    if (!repositoryPath) return;
    const current: Session = {
      repositoryPath,
      closed: false,
      failures: 0,
      pending: Object.create(null),
      pendingCount: 0,
      overflowed: false,
      flushTimer: undefined,
      retryTimer: undefined,
    };
    session = current;
    void run(current);
  };

  return { open, close, closeWithin };
}
