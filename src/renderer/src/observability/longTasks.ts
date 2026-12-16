// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LONG_TASK_THRESHOLD_MS } from "@shared/observability";

import { operationKindsOverlapping } from "./operation";

import type { LongTasksPayload } from "@shared/observability";

const MINUTE_MS = 60_000;
// Main rejects more than this; one task can outlast the minute and the cap.
const MAX_TOTAL_MS = 60_000 * 10;

let stop: (() => void) | undefined;

function send(payload: LongTasksPayload): void {
  try {
    window.api?.recordObservability?.(payload);
  } catch {
    // Observability is best-effort.
  }
}

// A minute starts at its first long task's startTime, so an idle window runs
// no timer; a task belongs to the minute in which it started.
export function startLongTaskObserver(): void {
  if (stop) return;
  try {
    const Observer = globalThis.PerformanceObserver;
    if (!Observer?.supportedEntryTypes?.includes("longtask")) return;

    let minute: LongTasksPayload | undefined;
    let boundary = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const sendMinute = () => {
      clearTimeout(timer);
      timer = undefined;
      const done = minute;
      minute = undefined;
      if (done) send(done);
    };

    const add = (startTime: number, durationMs: number) => {
      if (minute && startTime >= boundary) sendMinute();
      if (!minute) {
        minute = {
          kind: "longTasks",
          count: 0,
          totalMs: 0,
          longestMs: 0,
          duringOperations: {},
        };
        boundary = startTime + MINUTE_MS;
      }
      minute.count++;
      minute.totalMs = Math.min(MAX_TOTAL_MS, minute.totalMs + durationMs);
      minute.longestMs = Math.min(
        minute.totalMs,
        Math.max(minute.longestMs, durationMs)
      );
      // Entries arrive after the task ended, so kinds are matched by overlap
      // with the task's own interval rather than by what is open on arrival.
      for (const kind of operationKindsOverlapping(
        startTime,
        startTime + durationMs
      )) {
        minute.duringOperations[kind] =
          (minute.duringOperations[kind] ?? 0) + 1;
      }
    };

    const addEntries = (entries: PerformanceEntryList) => {
      for (const entry of entries) {
        if (entry.duration > LONG_TASK_THRESHOLD_MS) {
          add(entry.startTime, Math.round(entry.duration));
        }
      }
    };

    // A task that blocked across the boundary may still be queued for the
    // observer when the timer fires; takeRecords counts it in its own minute.
    const onBoundary = () => {
      timer = undefined;
      addEntries(observer.takeRecords());
      settle();
    };

    const settle = () => {
      if (!minute) return;
      const remaining = boundary - performance.now();
      if (remaining <= 0) sendMinute();
      else timer ??= setTimeout(onBoundary, remaining);
    };

    const flush = () => {
      addEntries(observer.takeRecords());
      sendMinute();
    };

    const observer = new Observer((list) => {
      addEntries(list.getEntries());
      settle();
    });
    observer.observe({ type: "longtask" });
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);

    stop = () => {
      observer.disconnect();
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      clearTimeout(timer);
      stop = undefined;
    };
  } catch {
    // Observability is best-effort.
  }
}

export function stopLongTaskObserverForTests(): void {
  stop?.();
}
