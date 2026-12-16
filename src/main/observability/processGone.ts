// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { processRoleOf } from "./processSample";

import type { ProcessGoneRecord, ProcessRole, WindowKind } from "./types";
import type { LoreWorkerRole } from "@shared/loreWorker";

type Listener = (...args: never[]) => void;

interface Subscribable {
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

export interface GoneWatchableWindow extends Subscribable {
  webContents: Subscribable;
}

type GoneDetails = Pick<Electron.Details, "reason" | "exitCode">;

// child-process-gone carries no pid and may arrive before or after the worker's
// own exit, so a mark is made when the manager requests the exit, matched by
// role, and kept until a short window after that exit (a clean exit emits no
// child-process-gone) or a hard cap if the exit is never seen. A record is never
// dropped: a wrong match mislabels it instead of losing it.
//
// With several requested exits of one role in flight, child-process-gone takes
// the mark of a worker that has already exited, else the oldest. A mark taken
// before its worker exited is held for the match window: if a different worker
// exits inside it, the child-process-gone was that worker's, so the two marks
// swap and the held one goes back to waiting for its own worker.
const REQUESTED_EXIT_MATCH_MS = 1_000;
const REQUESTED_EXIT_MAX_MS = 30_000;

interface RequestedExit {
  // The manager's key for the worker, never recorded.
  worker: number;
  exited: boolean;
  cancelExpiry: () => void;
  cancelHold?: () => void;
}

interface RoleMarks {
  // Oldest request first.
  waiting: RequestedExit[];
  // Taken by a child-process-gone before their worker exited.
  held: RequestedExit[];
}

function remove(list: RequestedExit[], mark: RequestedExit): boolean {
  const at = list.indexOf(mark);
  if (at === -1) return false;
  list.splice(at, 1);
  return true;
}

export function createProcessGone(deps: {
  emit(record: ProcessGoneRecord): void;
  nowIso(): string;
  schedule(fn: () => void, ms: number): () => void;
  kindOf(window: object): WindowKind;
}) {
  const requestedExits: Partial<Record<ProcessRole, RoleMarks>> = {};
  const unwatches = new Set<() => void>();

  function guard(fn: () => void) {
    try {
      fn();
    } catch {
      // Diagnostics must never break the process they observe.
    }
  }

  function record(
    processRole: ProcessRole,
    details: GoneDetails,
    expectedExit: boolean,
    windowKind?: WindowKind
  ) {
    deps.emit({
      kind: "processGone",
      schemaVersion: 1,
      timestamp: deps.nowIso(),
      processRole,
      ...(windowKind === undefined ? {} : { windowKind }),
      reason: details.reason,
      exitCode: details.exitCode,
      clean: details.reason === "clean-exit",
      expectedExit,
    });
  }

  function discard(marks: RoleMarks, mark: RequestedExit) {
    remove(marks.waiting, mark);
    remove(marks.held, mark);
    guard(mark.cancelExpiry);
    if (mark.cancelHold) guard(mark.cancelHold);
    mark.cancelHold = undefined;
  }

  function watchRenderer(
    webContents: Subscribable,
    kindOf: () => WindowKind,
    owner: Subscribable,
    endEvent: "closed" | "destroyed"
  ) {
    const onGone = (_event: unknown, details: GoneDetails) =>
      guard(() => record("renderer", details, false, kindOf()));
    const unwatch = () => {
      unwatches.delete(unwatch);
      guard(() => webContents.removeListener("render-process-gone", onGone));
      guard(() => owner.removeListener(endEvent, unwatch));
    };
    webContents.on("render-process-gone", onGone);
    owner.on(endEvent, unwatch);
    unwatches.add(unwatch);
  }

  function expireIn(marks: RoleMarks, mark: RequestedExit, ms: number) {
    mark.cancelExpiry = deps.schedule(() => discard(marks, mark), ms);
  }

  function takeRequestedExit(role: ProcessRole): boolean {
    const marks = requestedExits[role];
    const mark = marks?.waiting.find((m) => m.exited) ?? marks?.waiting[0];
    if (!marks || !mark) return false;
    if (mark.exited) {
      discard(marks, mark);
      return true;
    }
    remove(marks.waiting, mark);
    marks.held.push(mark);
    mark.cancelHold = deps.schedule(
      () => discard(marks, mark),
      REQUESTED_EXIT_MATCH_MS
    );
    return true;
  }

  return {
    noteRequestedWorkerExit(role: LoreWorkerRole, worker: number): void {
      guard(() => {
        const marks = (requestedExits[role] ??= { waiting: [], held: [] });
        const mark: RequestedExit = {
          worker,
          exited: false,
          cancelExpiry: () => {},
        };
        expireIn(marks, mark, REQUESTED_EXIT_MAX_MS);
        marks.waiting.push(mark);
      });
    },

    noteRequestedWorkerExited(role: LoreWorkerRole, worker: number): void {
      guard(() => {
        const marks = requestedExits[role];
        if (!marks) return;
        const ownHeld = marks.held.find((m) => m.worker === worker);
        if (ownHeld) {
          discard(marks, ownHeld);
          return;
        }
        const own = marks.waiting.find((m) => m.worker === worker && !m.exited);
        if (!own) return;
        const other = marks.held.at(-1);
        if (other) {
          discard(marks, own);
          remove(marks.held, other);
          if (other.cancelHold) guard(other.cancelHold);
          other.cancelHold = undefined;
          marks.waiting.unshift(other);
          return;
        }
        own.exited = true;
        guard(own.cancelExpiry);
        expireIn(marks, own, REQUESTED_EXIT_MATCH_MS);
      });
    },

    childGone(details: Electron.Details): void {
      guard(() => {
        const role = processRoleOf(details);
        record(role, details, takeRequestedExit(role));
      });
    },

    watch(window: GoneWatchableWindow): void {
      guard(() =>
        // Read at event time: browser-window-created fires inside the
        // constructor, before a creation site can tag the window.
        watchRenderer(
          window.webContents,
          () => deps.kindOf(window),
          window,
          "closed"
        )
      );
    },

    // An embedded view is not a window, so browser-window-created never sees
    // it; its creator hands its webContents over instead.
    watchView(webContents: Subscribable, kind: WindowKind): void {
      guard(() =>
        watchRenderer(webContents, () => kind, webContents, "destroyed")
      );
    },

    stop(): void {
      for (const unwatch of [...unwatches]) unwatch();
      for (const marks of Object.values(requestedExits)) {
        for (const mark of [...marks.waiting, ...marks.held]) {
          discard(marks, mark);
        }
      }
    },
  };
}
