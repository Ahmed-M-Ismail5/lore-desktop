// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export interface Limiter {
  // Rejects when the backlog is full or the limiter is closed.
  run<T>(task: () => Promise<T>): Promise<T>;
  // Rejects every task that has not started and refuses new ones.
  close(): void;
  // Settles once the tasks already running have finished.
  drain(): Promise<void>;
}

export const LIMITER_FULL = "Too many pending requests";
export const LIMITER_CLOSED = "Shutting down";

// Runs at most `limit` tasks at once; up to `maxPending` more wait in arrival
// order. The renderer is untrusted, so the backlog must not grow without bound.
export function createLimiter(limit: number, maxPending: number): Limiter {
  let active = 0;
  let closed = false;
  const waiting: Array<{ start: () => void; abort: (e: Error) => void }> = [];
  let idle: Array<() => void> = [];

  const release = () => {
    const next = waiting.shift();
    // The slot passes straight to the waiter so a run() call cannot slip in.
    if (next) {
      next.start();
      return;
    }
    active -= 1;
    if (active === 0) {
      const resolvers = idle;
      idle = [];
      for (const resolve of resolvers) resolve();
    }
  };

  return {
    async run(task) {
      if (closed) throw new Error(LIMITER_CLOSED);
      if (active >= limit) {
        if (waiting.length >= maxPending) throw new Error(LIMITER_FULL);
        await new Promise<void>((resolve, reject) =>
          waiting.push({ start: resolve, abort: reject })
        );
      } else {
        active += 1;
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
    close() {
      closed = true;
      for (const entry of waiting.splice(0)) {
        entry.abort(new Error(LIMITER_CLOSED));
      }
    },
    drain() {
      if (active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idle.push(resolve));
    },
  };
}
