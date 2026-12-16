// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { createProcessGone } from "../processGone";
import { setWindowKind, windowKindOf } from "../windowKinds";

import type { ProcessGoneRecord } from "../types";

function setup() {
  const records: ProcessGoneRecord[] = [];
  const gone = createProcessGone({
    emit: (r) => records.push(r),
    nowIso: () => "2026-12-12T00:00:00.000Z",
    schedule: () => () => {},
    kindOf: windowKindOf,
  });
  return { gone, records };
}

function details(over: Partial<Electron.Details> = {}): Electron.Details {
  return { type: "Utility", reason: "crashed", exitCode: 11, ...over };
}

function fakeWindow() {
  return Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
  });
}

describe("child-process-gone", () => {
  it.each([
    [{ type: "GPU" }, "gpu"],
    [{ type: "Utility" }, "utility"],
    [{ type: "Utility", name: "Audio Service" }, "utility"],
    [{ type: "Utility", name: "Network Service" }, "network"],
    [
      { type: "Utility", serviceName: "network.mojom.NetworkService" },
      "network",
    ],
    [{ type: "Zygote" }, "utility"],
    [{ type: "Sandbox helper" }, "utility"],
    [{ type: "Pepper Plugin" }, "utility"],
    [{ type: "Pepper Plugin Broker" }, "utility"],
    [{ type: "Unknown" }, "utility"],
    [
      { type: "Utility", serviceName: "lore-worker-shared" },
      "lore-worker-shared",
    ],
    [
      { type: "Utility", name: "lore-worker-dedicated" },
      "lore-worker-dedicated",
    ],
    [
      { type: "Utility", serviceName: "lore-worker-history" },
      "lore-worker-history",
    ],
  ] as const)("gone: maps %o to %s", (over, role) => {
    const { gone, records } = setup();
    gone.childGone(details(over));
    expect(records).toEqual([
      {
        kind: "processGone",
        schemaVersion: 1,
        timestamp: "2026-12-12T00:00:00.000Z",
        processRole: role,
        reason: "crashed",
        exitCode: 11,
        clean: false,
        expectedExit: false,
      },
    ]);
  });

  it("gone: never records the process name or service name", () => {
    const { gone, records } = setup();
    gone.childGone(
      details({ name: "Some Service", serviceName: "some.mojom.Service" })
    );
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toMatch(/Some Service|some\.mojom/);
  });

  it.each([
    ["clean-exit", true],
    ["abnormal-exit", false],
    ["killed", false],
    ["crashed", false],
    ["oom", false],
    ["launch-failed", false],
    ["integrity-failure", false],
    ["memory-eviction", false],
  ] as const)("gone: %s sets clean to %s", (reason, clean) => {
    const { gone, records } = setup();
    gone.childGone(details({ type: "GPU", reason }));
    expect(records).toMatchObject([{ reason, clean }]);
  });
});

describe("requested worker exits", () => {
  const worker = (over: Partial<Electron.Details> = {}) =>
    details({
      serviceName: "lore-worker-dedicated",
      reason: "killed",
      ...over,
    });

  it("gone: flags a worker exit the manager asked for as expected", () => {
    const { gone, records } = setup();
    gone.noteRequestedWorkerExit("lore-worker-dedicated", 1);
    gone.childGone(worker());
    expect(records).toMatchObject([
      { processRole: "lore-worker-dedicated", expectedExit: true },
    ]);
    expect(records).toHaveLength(1);
  });

  it("gone: flags an unrequested worker exit as unexpected", () => {
    const { gone, records } = setup();
    gone.childGone(worker({ reason: "oom" }));
    expect(records).toMatchObject([
      {
        processRole: "lore-worker-dedicated",
        reason: "oom",
        clean: false,
        expectedExit: false,
      },
    ]);
  });

  it("gone: records both of two requested exits of the same role", () => {
    const { gone, records } = setup();
    gone.noteRequestedWorkerExit("lore-worker-dedicated", 1);
    gone.noteRequestedWorkerExit("lore-worker-dedicated", 2);
    gone.childGone(worker());
    gone.childGone(worker());
    expect(records).toMatchObject([
      { processRole: "lore-worker-dedicated", expectedExit: true },
      { processRole: "lore-worker-dedicated", expectedExit: true },
    ]);
  });

  it("gone: a request for one role does not flag another role's exit", () => {
    const { gone, records } = setup();
    gone.noteRequestedWorkerExit("lore-worker-shared", 1);
    gone.childGone(worker());
    gone.childGone(details({ type: "GPU" }));
    expect(
      records.map(({ processRole, expectedExit }) => [
        processRole,
        expectedExit,
      ])
    ).toEqual([
      ["lore-worker-dedicated", false],
      ["gpu", false],
    ]);
  });
});

describe("requested exit ordering and expiry", () => {
  function timedSetup() {
    const records: ProcessGoneRecord[] = [];
    let now = 0;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    const gone = createProcessGone({
      emit: (r) => records.push(r),
      nowIso: () => "2026-12-12T00:00:00.000Z",
      schedule: (fn, ms) => {
        const timer = { at: now + ms, fn, live: true };
        timers.push(timer);
        return () => {
          timer.live = false;
        };
      },
      kindOf: windowKindOf,
    });
    const advance = (ms: number) => {
      now += ms;
      for (const t of timers) {
        if (t.live && t.at <= now) {
          t.live = false;
          t.fn();
        }
      }
    };
    const live = () => timers.filter((t) => t.live).length;
    return { gone, records, advance, live };
  }
  const killed = details({
    serviceName: "lore-worker-history",
    reason: "killed",
  });
  const expected = (records: ProcessGoneRecord[]) =>
    records.map((r) => r.expectedExit);

  it("gone: flags a requested exit whose child-process-gone arrives before the worker's exit", () => {
    const { gone, records, advance, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    advance(5_000);
    gone.childGone(killed);
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    expect(expected(records)).toEqual([true]);
    expect(live()).toBe(0);
  });

  it("gone: flags a requested exit whose child-process-gone arrives after the worker's exit", () => {
    const { gone, records, advance } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    advance(5_000);
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    advance(500);
    gone.childGone(killed);
    expect(expected(records)).toEqual([true]);
  });

  it("gone: does not flag an unrequested crash", () => {
    const { gone, records } = timedSetup();
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    gone.childGone(details({ serviceName: "lore-worker-history" }));
    expect(expected(records)).toEqual([false]);
  });

  it("gone: a requested exit of one role does not flag another role", () => {
    const { gone, records } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-shared", 1);
    gone.noteRequestedWorkerExited("lore-worker-shared", 1);
    gone.childGone(killed);
    expect(records).toMatchObject([
      { processRole: "lore-worker-history", expectedExit: false },
    ]);
  });

  it("gone: a mark whose worker exited cleanly expires and does not flag a later crash", () => {
    const { gone, records, advance, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    advance(1_000);
    expect(live()).toBe(0);
    gone.childGone(details({ serviceName: "lore-worker-history" }));
    expect(expected(records)).toEqual([false]);
  });

  it("gone: a mark whose exit is never seen expires at the hard cap", () => {
    const { gone, records, advance, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    advance(29_999);
    expect(live()).toBe(1);
    advance(1);
    expect(live()).toBe(0);
    gone.childGone(killed);
    expect(expected(records)).toEqual([false]);
  });

  it("gone: a mark is consumed by only one child-process-gone", () => {
    const { gone, records } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    gone.childGone(killed);
    gone.childGone(killed);
    expect(expected(records)).toEqual([true, false]);
  });

  describe("two requested exits of the same role, the later-requested exiting first", () => {
    const SLOW = 1;
    const FAST = 2;
    const requestBoth = (gone: ReturnType<typeof createProcessGone>) => {
      gone.noteRequestedWorkerExit("lore-worker-history", SLOW);
      gone.noteRequestedWorkerExit("lore-worker-history", FAST);
    };

    it("gone: flags both when each child-process-gone follows its worker's exit", () => {
      const { gone, records, advance } = timedSetup();
      requestBoth(gone);
      advance(100);
      gone.noteRequestedWorkerExited("lore-worker-history", FAST);
      gone.childGone(killed);
      advance(5_000);
      gone.noteRequestedWorkerExited("lore-worker-history", SLOW);
      gone.childGone(killed);
      expect(expected(records)).toEqual([true, true]);
    });

    it("gone: flags the slow one when the first exits cleanly with no child-process-gone", () => {
      const { gone, records, advance } = timedSetup();
      requestBoth(gone);
      advance(100);
      gone.noteRequestedWorkerExited("lore-worker-history", FAST);
      advance(5_000);
      gone.noteRequestedWorkerExited("lore-worker-history", SLOW);
      gone.childGone(killed);
      expect(expected(records)).toEqual([true]);
    });

    it("gone: flags both when the first one's child-process-gone precedes its exit", () => {
      const { gone, records, advance, live } = timedSetup();
      requestBoth(gone);
      advance(100);
      gone.childGone(killed);
      gone.noteRequestedWorkerExited("lore-worker-history", FAST);
      advance(5_000);
      gone.noteRequestedWorkerExited("lore-worker-history", SLOW);
      gone.childGone(killed);
      expect(expected(records)).toEqual([true, true]);
      advance(1_000);
      expect(live()).toBe(0);
    });

    // Oldest-first would give the fast worker's gone the slow worker's mark,
    // leaving none for the slow worker's gone that precedes its exit.
    it("gone: takes an exited worker's mark before an older waiting one", () => {
      const { gone, records, advance, live } = timedSetup();
      requestBoth(gone);
      advance(100);
      gone.noteRequestedWorkerExited("lore-worker-history", FAST);
      gone.childGone(killed);
      advance(2_000);
      gone.childGone(killed);
      gone.noteRequestedWorkerExited("lore-worker-history", SLOW);
      expect(expected(records)).toEqual([true, true]);
      expect(live()).toBe(0);
    });

    it.each([
      ["the first-requested", [SLOW, FAST]],
      ["the later-requested", [FAST, SLOW]],
    ])(
      "gone: reconciles two marks held by early child-process-gones when %s exits first",
      (_label, order) => {
        const { gone, records, live } = timedSetup();
        requestBoth(gone);
        gone.childGone(killed);
        gone.childGone(killed);
        for (const worker of order) {
          gone.noteRequestedWorkerExited("lore-worker-history", worker);
        }
        expect(live()).toBe(0);
        gone.childGone(details({ serviceName: "lore-worker-history" }));
        expect(expected(records)).toEqual([true, true, false]);
      }
    );
  });

  it("gone: a held mark whose worker never exits is consumed at the end of the window", () => {
    const { gone, records, advance, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    gone.childGone(killed);
    advance(999);
    expect(live()).toBe(2);
    advance(1);
    expect(live()).toBe(0);
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    gone.childGone(killed);
    expect(expected(records)).toEqual([true, false]);
  });

  it("gone: stop clears waiting and held marks with their timers", () => {
    const { gone, records, advance, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    gone.noteRequestedWorkerExit("lore-worker-history", 2);
    gone.childGone(killed);
    expect(live()).toBeGreaterThan(0);
    gone.stop();
    expect(live()).toBe(0);
    advance(30_000);
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    gone.childGone(killed);
    expect(expected(records)).toEqual([true, false]);
  });

  it("gone: an unrequested crash while a mark is held is unexpected and leaves the held mark to its worker", () => {
    const { gone, records, live } = timedSetup();
    gone.noteRequestedWorkerExit("lore-worker-history", 1);
    gone.childGone(killed);
    gone.childGone(details({ serviceName: "lore-worker-history" }));
    gone.noteRequestedWorkerExited("lore-worker-history", 1);
    expect(expected(records)).toEqual([true, false]);
    expect(live()).toBe(0);
  });
});

describe("render-process-gone", () => {
  it("gone: records the window kind, reason and exit code", () => {
    const { gone, records } = setup();
    const win = fakeWindow();
    gone.watch(win);
    // Tagged after watch, as creation sites do.
    setWindowKind(win, "main");
    win.webContents.emit(
      "render-process-gone",
      {},
      { reason: "oom", exitCode: 5 }
    );
    expect(records).toEqual([
      {
        kind: "processGone",
        schemaVersion: 1,
        timestamp: "2026-12-12T00:00:00.000Z",
        processRole: "renderer",
        windowKind: "main",
        reason: "oom",
        exitCode: 5,
        clean: false,
        expectedExit: false,
      },
    ]);
  });

  it("gone: marks a clean renderer exit clean", () => {
    const { gone, records } = setup();
    const win = fakeWindow();
    gone.watch(win);
    win.webContents.emit(
      "render-process-gone",
      {},
      { reason: "clean-exit", exitCode: 0 }
    );
    expect(records).toMatchObject([{ windowKind: "other", clean: true }]);
  });

  it("gone: removes the window's listeners when it closes", () => {
    const { gone, records } = setup();
    const win = fakeWindow();
    gone.watch(win);
    win.emit("closed");
    expect(win.webContents.listenerCount("render-process-gone")).toBe(0);
    expect(win.listenerCount("closed")).toBe(0);
    win.webContents.emit(
      "render-process-gone",
      {},
      { reason: "crashed", exitCode: 1 }
    );
    expect(records).toEqual([]);
  });

  it("gone: a window whose listeners throw on removal does not break stop", () => {
    const { gone } = setup();
    const win = fakeWindow();
    gone.watch(win);
    win.webContents.removeListener = vi.fn(() => {
      throw new Error("destroyed");
    });
    expect(() => gone.stop()).not.toThrow();
    expect(win.listenerCount("closed")).toBe(0);
  });
});

describe("render-process-gone of an embedded view", () => {
  it("gone: records every crash of a watched view, which is reloaded in place, with its kind", () => {
    const { gone, records } = setup();
    const view = new EventEmitter();
    gone.watchView(view, "console");
    view.emit("render-process-gone", {}, { reason: "crashed", exitCode: 3 });
    view.emit("render-process-gone", {}, { reason: "oom", exitCode: 7 });
    const record = (reason: string, exitCode: number) => ({
      kind: "processGone",
      schemaVersion: 1,
      timestamp: "2026-12-12T00:00:00.000Z",
      processRole: "renderer",
      windowKind: "console",
      reason,
      exitCode,
      clean: false,
      expectedExit: false,
    });
    expect(records).toEqual([record("crashed", 3), record("oom", 7)]);
  });

  it("gone: stops watching a view when its webContents is destroyed", () => {
    const { gone, records } = setup();
    const view = new EventEmitter();
    gone.watchView(view, "console");
    view.emit("destroyed");
    expect(view.listenerCount("render-process-gone")).toBe(0);
    expect(view.listenerCount("destroyed")).toBe(0);
    view.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    expect(records).toEqual([]);
  });

  it("gone: stop removes a watched view's listeners", () => {
    const { gone, records } = setup();
    const view = new EventEmitter();
    gone.watchView(view, "console");
    gone.stop();
    expect(view.listenerCount("render-process-gone")).toBe(0);
    expect(view.listenerCount("destroyed")).toBe(0);
    view.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    expect(records).toEqual([]);
  });
});
