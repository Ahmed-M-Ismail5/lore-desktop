// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type {
  FreezeContext,
  WindowKind,
  WindowUnresponsiveRecord,
} from "./types";

type Listener = () => void;

export interface WatchableWindow {
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

export interface WindowResponsivenessDeps {
  emit(record: WindowUnresponsiveRecord): void;
  now(): number;
  nowIso(): string;
  context(): FreezeContext;
  kindOf(window: object): WindowKind;
}

interface Watch {
  window: WatchableWindow;
  unresponsiveSince?: number;
  listeners: Array<[string, Listener]>;
}

export function createWindowResponsiveness(deps: WindowResponsivenessDeps) {
  const watches = new Set<Watch>();

  function guard(fn: () => void) {
    try {
      fn();
    } catch {
      // Diagnostics must never break the window they observe.
    }
  }

  function base(w: Watch) {
    return {
      kind: "windowUnresponsive",
      schemaVersion: 1,
      timestamp: deps.nowIso(),
      // Read at event time: browser-window-created fires inside the
      // constructor, before a creation site can tag the window.
      windowKind: deps.kindOf(w.window),
    } as const;
  }

  function durationSince(since: number): number {
    return Math.max(0, Math.round(deps.now() - since));
  }

  function unwatch(w: Watch) {
    for (const [event, listener] of w.listeners) {
      guard(() => w.window.removeListener(event, listener));
    }
    watches.delete(w);
  }

  return {
    watch(window: WatchableWindow): void {
      guard(() => {
        const w: Watch = { window, listeners: [] };
        const onUnresponsive = () =>
          guard(() => {
            if (w.unresponsiveSince !== undefined) return;
            w.unresponsiveSince = deps.now();
            const { commandsInFlight, openOperations } = deps.context();
            deps.emit({
              ...base(w),
              event: "unresponsive",
              commandsInFlight,
              openOperations,
            });
          });
        const onResponsive = () =>
          guard(() => {
            const since = w.unresponsiveSince;
            if (since === undefined) return;
            w.unresponsiveSince = undefined;
            deps.emit({
              ...base(w),
              event: "responsive",
              durationMs: durationSince(since),
            });
          });
        // window-all-closed, which starts shutdown on Windows and Linux,
        // fires after every closed, so flush() would no longer see the window.
        const onClosed = () => {
          const since = w.unresponsiveSince;
          if (since !== undefined) {
            w.unresponsiveSince = undefined;
            guard(() =>
              deps.emit({
                ...base(w),
                event: "closedWhileUnresponsive",
                durationMs: durationSince(since),
              })
            );
          }
          unwatch(w);
        };
        w.listeners = [
          ["unresponsive", onUnresponsive],
          ["responsive", onResponsive],
          ["closed", onClosed],
        ];
        for (const [event, listener] of w.listeners) window.on(event, listener);
        watches.add(w);
      });
    },

    // At quit, before the journal closes: these windows never recovered.
    flush(): void {
      for (const w of watches) {
        const since = w.unresponsiveSince;
        if (since === undefined) continue;
        w.unresponsiveSince = undefined;
        guard(() =>
          deps.emit({
            ...base(w),
            event: "stillUnresponsiveAtQuit",
            durationMs: durationSince(since),
          })
        );
      }
    },

    stop(): void {
      for (const w of [...watches]) unwatch(w);
    },
  };
}
