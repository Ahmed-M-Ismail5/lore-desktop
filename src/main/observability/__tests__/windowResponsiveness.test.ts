// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { setWindowKind, windowKindOf } from "../windowKinds";
import { createWindowResponsiveness } from "../windowResponsiveness";

import type { FreezeContext, WindowUnresponsiveRecord } from "../types";

const CONTEXT: FreezeContext = {
  commandsInFlight: {
    total: 1,
    commands: [
      {
        command: "fileStatus",
        lane: "in-process",
        phase: "waiting",
        ageMs: 3000,
        lockWaitWarned: false,
      },
    ],
  },
  openOperations: {
    total: 1,
    operations: [{ operationKind: "selectFile", trigger: "user", ageMs: 3100 }],
  },
};

const EVENTS = ["unresponsive", "responsive", "closed"];

function harness(
  opts: {
    context?: () => FreezeContext;
    emit?: (r: WindowUnresponsiveRecord) => void;
  } = {}
) {
  let t = 10_000;
  const records: WindowUnresponsiveRecord[] = [];
  const windows = createWindowResponsiveness({
    emit: opts.emit ?? ((r) => records.push(r)),
    now: () => t,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    context: opts.context ?? (() => CONTEXT),
    kindOf: windowKindOf,
  });
  return {
    windows,
    records,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const listenerTotal = (w: EventEmitter) =>
  EVENTS.reduce((n, e) => n + w.listenerCount(e), 0);

describe("window responsiveness", () => {
  it("dod2: records unresponsive with context, then responsive with its duration", () => {
    const h = harness();
    const win = new EventEmitter();
    setWindowKind(win, "main");
    h.windows.watch(win);

    win.emit("unresponsive");
    h.advance(2500);
    // Electron can repeat the event; the first one starts the freeze.
    win.emit("unresponsive");
    h.advance(1700);
    win.emit("responsive");
    win.emit("responsive");

    expect(h.records).toEqual([
      {
        kind: "windowUnresponsive",
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        windowKind: "main",
        event: "unresponsive",
        ...CONTEXT,
      },
      {
        kind: "windowUnresponsive",
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        windowKind: "main",
        event: "responsive",
        durationMs: 4200,
      },
    ]);
  });

  it("dod2: records a window still unresponsive at quit, once", () => {
    const h = harness();
    const frozen = new EventEmitter();
    const fine = new EventEmitter();
    h.windows.watch(frozen);
    h.windows.watch(fine);
    frozen.emit("unresponsive");
    h.advance(900);

    h.windows.flush();
    h.windows.flush();

    expect(h.records.map((r) => r.event)).toEqual([
      "unresponsive",
      "stillUnresponsiveAtQuit",
    ]);
    expect(h.records[1]).toMatchObject({
      windowKind: "other",
      durationMs: 900,
    });
  });

  it("dod2: reads windowKind at event time, so a window tagged after creation is named", () => {
    const h = harness();
    const main = new EventEmitter();
    const about = new EventEmitter();
    const other = new EventEmitter();
    for (const w of [main, about, other]) h.windows.watch(w);
    setWindowKind(main, "main");
    setWindowKind(about, "about");
    for (const w of [main, about, other]) w.emit("unresponsive");
    expect(h.records.map((r) => r.windowKind)).toEqual([
      "main",
      "about",
      "other",
    ]);
  });

  it("dod2: removes its listeners when the window closes", () => {
    const h = harness();
    const win = new EventEmitter();
    h.windows.watch(win);
    expect(listenerTotal(win)).toBe(3);
    win.emit("unresponsive");
    win.emit("closed");
    expect(listenerTotal(win)).toBe(0);
    h.windows.flush();
    expect(h.records.map((r) => r.event)).toEqual([
      "unresponsive",
      "closedWhileUnresponsive",
    ]);
  });

  it("dod2: records a window closed while unresponsive with its duration, then nothing more", () => {
    const h = harness();
    const win = new EventEmitter();
    setWindowKind(win, "main");
    h.windows.watch(win);
    win.emit("unresponsive");
    h.advance(3200);

    win.emit("closed");
    h.advance(500);
    win.emit("responsive");
    win.emit("closed");
    h.windows.flush();

    expect(h.records).toEqual([
      expect.objectContaining({ event: "unresponsive" }),
      {
        kind: "windowUnresponsive",
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        windowKind: "main",
        event: "closedWhileUnresponsive",
        durationMs: 3200,
      },
    ]);
  });

  it("dod2: records nothing when a responsive window closes", () => {
    const h = harness();
    const recovered = new EventEmitter();
    const fine = new EventEmitter();
    h.windows.watch(recovered);
    h.windows.watch(fine);
    recovered.emit("unresponsive");
    recovered.emit("responsive");
    h.records.length = 0;

    recovered.emit("closed");
    fine.emit("closed");
    h.windows.flush();

    expect(h.records).toEqual([]);
  });

  it("dod2: removes every listener on stop", () => {
    const h = harness();
    const a = new EventEmitter();
    const b = new EventEmitter();
    h.windows.watch(a);
    h.windows.watch(b);
    h.windows.stop();
    expect(listenerTotal(a) + listenerTotal(b)).toBe(0);
    a.emit("unresponsive");
    expect(h.records).toEqual([]);
  });

  it.each(["context", "emit"] as const)(
    "dod2: a throwing %s() never escapes the unresponsive handler",
    (which) => {
      const throwing = vi.fn(() => {
        throw new Error(`${which} failed`);
      });
      const h = harness({ [which]: throwing });
      const win = new EventEmitter();
      h.windows.watch(win);
      expect(() => win.emit("unresponsive")).not.toThrow();
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(() => win.emit("responsive")).not.toThrow();
    }
  );

  it("dod2: carries no title, URL or path", () => {
    const h = harness();
    const win = Object.assign(new EventEmitter(), {
      title: "secret-repo — Lore",
      url: "file:///work/secret-repo/index.html",
    });
    h.windows.watch(win);
    win.emit("unresponsive");
    win.emit("responsive");
    expect(JSON.stringify(h.records)).not.toContain("secret-repo");
  });
});
